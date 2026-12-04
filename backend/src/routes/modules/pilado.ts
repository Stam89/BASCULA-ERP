import { aplicarSaldoAFavorPilada } from "../../services/abono-pilada.js";
import { Router } from "express";
import { requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { exigirCajaAbiertaDelAccionista } from "../../services/caja.js";
import { espejarAbonoEnContraparte } from "../../services/cuentas-vinculadas.js";
import { getMatriz, getMatrizId } from "../../services/matriz.js";
import { fechaEc, hoyEc } from "../../utils/fechas.js";
import { aplicarMinimoServicio, parametrosServicioPilada, selectoraVigente, type LineaServicio } from "../../services/servicio-pilada.js";

export const piladoRouter = Router();

const round2 = (n: number) => Math.round(n * 100) / 100;

// Lista servicios de pilado en un rango, con nombres de accionistas.
piladoRouter.get("/services", asyncRoute(async (req, res) => {
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const today = new Date();
  const from = q.from ?? fechaEc(new Date(today.getFullYear(), today.getMonth(), 1));
  const to = q.to ?? fechaEc(today);

  const result = await pool.query(
    `SELECT s.id, s.service_date, s.quintals, s.rate_per_qq, s.total, s.notes,
            COALESCE(pc.name, s.client_name, 'Cliente') AS cliente,
            (s.client_accionista_id IS NULL) AS externo,
            COALESCE(ar.balance, 0)::float AS saldo,
            COALESCE(ar.status, 'PAID') AS estado
     FROM pilado_services s
     LEFT JOIN accionistas pc ON pc.id = s.client_accionista_id
     LEFT JOIN accounts_receivable ar ON ar.id = s.receivable_id
     WHERE s.service_date BETWEEN $1 AND $2
     ORDER BY s.service_date DESC, s.created_at DESC`,
    [from, to]
  );
  const total = result.rows.reduce((sm, r) => sm + Number(r.total), 0);
  const pendiente = result.rows.reduce((sm, r) => sm + Number(r.saldo), 0);
  res.json({ range: { from, to }, rows: result.rows, total: round2(total), pendiente: round2(pendiente) });
}));

// Detalle de un servicio de pilado para entregar informe al cliente.
piladoRouter.get("/services/:id", asyncRoute(async (req, res) => {
  const serviceResult = await pool.query(
    `SELECT s.id, s.service_date, s.quintals, s.rate_per_qq, s.total, s.notes, s.detalle,
            s.created_at, s.processing_batch_id,
            COALESCE(pc.name, s.client_name, 'Cliente') AS cliente,
            (s.client_accionista_id IS NULL) AS externo,
            COALESCE(ar.balance, 0)::float AS saldo,
            COALESCE(ar.status, 'PAID') AS estado,
            ar.id AS receivable_id
     FROM pilado_services s
     LEFT JOIN accionistas pc ON pc.id = s.client_accionista_id
     LEFT JOIN accounts_receivable ar ON ar.id = s.receivable_id
     WHERE s.id = $1`,
    [req.params.id]
  );
  if (!serviceResult.rowCount) throw new ApiError(404, "Servicio no encontrado");
  const service = serviceResult.rows[0];

  const [outputs, yields] = await Promise.all([
    pool.query(
      `SELECT po.product_id, p.name AS product_name, po.quantity, po.unit, po.presentation, po.sack_weight_lb, po.is_byproduct
       FROM processing_outputs po
       JOIN products p ON p.id = po.product_id
       WHERE po.processing_batch_id = $1
       ORDER BY po.is_byproduct, po.presentation NULLS LAST`,
      [service.processing_batch_id]
    ),
    pool.query(
      `SELECT y.input_paddy_kg, y.white_rice_qty, y.white_rice_unit, y.broken_rice_qty, y.fine_broken_rice_qty,
              y.bran_qty, y.total_output_kg, y.process_loss_kg, y.yield_percent, y.qq_de_tulas
       FROM production_yields y
       WHERE y.processing_batch_id = $1`,
      [service.processing_batch_id]
    )
  ]);

  res.json({
    ...service,
    outputs: outputs.rows,
    yield: yields.rows[0] ?? null
  });
}));

// Saldo pendiente que cada cliente (accionista o externo) le debe a la matriz.
piladoRouter.get("/balances", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT COALESCE(a.name, s.client_name, 'Cliente') AS name,
            (s.client_accionista_id IS NULL) AS externo,
            COALESCE(SUM(ar.balance), 0)::float AS saldo
     FROM pilado_services s
     JOIN accounts_receivable ar ON ar.id = s.receivable_id
     LEFT JOIN accionistas a ON a.id = s.client_accionista_id
     WHERE ar.status IN ('CONFIRMED', 'PARTIAL') AND ar.balance > 0
     GROUP BY 1, 2
     ORDER BY saldo DESC`
  );
  res.json(result.rows);
}));

// Registra un servicio de pilado (secado + pilado) que la matriz le presta a otro
// accionista: genera cuenta por cobrar para la matriz y por pagar para el cliente.
piladoRouter.post("/services", asyncRoute(async (req, res) => {
  const body = z.object({
    client_accionista_id: z.string().uuid().optional(),
    client_name: z.string().optional(),
    service_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    quintals: z.number().positive(),
    rate_per_qq: z.number().nonnegative(),
    lot_id: z.string().uuid().optional(),
    notes: z.string().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  // Cliente: un accionista (genera también cuenta por pagar) o uno externo por
  // nombre (solo cuenta por cobrar para la matriz).
  const matriz = await getMatriz();
  let clientName: string;
  if (body.client_accionista_id) {
    if (body.client_accionista_id === matriz.id) throw new ApiError(400, "El servicio se le cobra a otro cliente, no a la matriz.");
    const client = await pool.query("SELECT name FROM accionistas WHERE id = $1", [body.client_accionista_id]);
    if (!client.rowCount) throw new ApiError(404, "Accionista cliente no encontrado");
    clientName = client.rows[0].name;
  } else {
    const name = (body.client_name ?? "").trim();
    if (name.length < 2) throw new ApiError(400, "Elige un accionista o escribe el nombre del cliente externo.");
    clientName = name;
  }

  const total = round2(body.quintals * body.rate_per_qq);
  const desc = `Servicio de pilado (secado + pilado) a ${clientName}: ${body.quintals} QQ`;

  const result = await inTransaction(async (tx) => {
    // Ingreso / cuenta por cobrar para la matriz (siempre).
    const ar = await tx.query(
      `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance)
       VALUES ($1, 'pilado_service', NULL, $2, $3, $3)
       RETURNING id`,
      [matriz.id, desc, total]
    );
    // Cuenta por pagar solo si el cliente es un accionista.
    let payableId: string | null = null;
    if (body.client_accionista_id) {
      const ap = await tx.query(
        `INSERT INTO accounts_payable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
         VALUES ($1, NULL, 'pilado_service', NULL, $2, $3, $3)
         RETURNING id`,
        [body.client_accionista_id, desc, total]
      );
      payableId = ap.rows[0].id;
    }
    const service = await tx.query(
      `INSERT INTO pilado_services
         (service_date, provider_accionista_id, client_accionista_id, client_name, lot_id, quintals, rate_per_qq, total, receivable_id, payable_id, notes, created_by)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [body.service_date ?? null, matriz.id, body.client_accionista_id ?? null, body.client_accionista_id ? null : clientName,
       body.lot_id ?? null, body.quintals, body.rate_per_qq, total, ar.rows[0].id, payableId, body.notes ?? null, body.created_by ?? null]
    );
    await tx.query("UPDATE accounts_receivable SET reference_id = $2 WHERE id = $1", [ar.rows[0].id, service.rows[0].id]);
    if (payableId) await tx.query("UPDATE accounts_payable SET reference_id = $2 WHERE id = $1", [payableId, service.rows[0].id]);
    // 💈 Si el socio abonó por adelantado, esta pilada se descuenta sola de su saldo a favor.
    if (payableId) await aplicarSaldoAFavorPilada(tx, body.client_accionista_id, ar.rows[0].id, payableId);
    return service.rows[0];
  });

  res.status(201).json({ ...result, cliente: clientName, total });
}));

// Registra el pago (total o parcial) de un servicio de pilado. CONTABLEMENTE:
//   · Baja la cuenta por COBRAR de la matriz e INGRESA la plata a su caja (INCOME).
//   · Si el cliente es un accionista, el espejo baja su cuenta por PAGAR y SACA
//     la plata de su caja (EXPENSE). Si es cliente externo, solo cobra CEYRO.
// Antes solo bajaba los saldos y NO tocaba la caja: la plata cobrada nunca
// aparecía como ingreso. Ese era el bug (dinero saldado que no subía a caja).
// ⚖️ Recalcular el cobro de una pilada a CLIENTE ya subida (pedido del dueño 2026-10-30): con la tarifa y el mínimo por
// rendimiento vigentes en Parámetros de planta. Actualiza el servicio, su Por Cobrar (el saldo cambia por la diferencia),
// la orden de maquila y el monto del servicio en el rendimiento (Costos). Solo el administrador.
piladoRouter.post("/services/:id/aplicar-minimo", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(3).max(200).optional() }).parse(req.body ?? {});
  const out = await inTransaction(async (tx) => {
    const s = (await tx.query(
      `SELECT ps.id, ps.lot_id, ps.processing_batch_id, ps.client_accionista_id, ps.receivable_id, ps.payable_id,
              ps.total::float AS total, ps.detalle, COALESCE(ps.client_name, 'Cliente') AS cliente,
              pb.input_quantity::float AS kg
         FROM pilado_services ps LEFT JOIN processing_batches pb ON pb.id = ps.processing_batch_id
        WHERE ps.id = $1 FOR UPDATE OF ps`, [req.params.id]
    )).rows[0];
    if (!s) throw new ApiError(404, "Servicio no encontrado");
    if (s.client_accionista_id) throw new ApiError(400, "El mínimo por rendimiento es para servicios a clientes; a los socios se les cobra con su tarifa.");
    if (!s.processing_batch_id || !(Number(s.kg) > 0)) throw new ApiError(409, "Este servicio no tiene la pilada con los kg que entraron: no se puede calcular el mínimo.");
    const ps = await parametrosServicioPilada(tx);
    const lineas = (Array.isArray(s.detalle) ? s.detalle : []) as LineaServicio[];
    const base = ps.tarifa ?? Number(lineas[0]?.precio_base_qq ?? 0);
    if (!(base > 0)) throw new ApiError(409, "Configura la tarifa de pilado en Parámetros de planta.");
    const aj = aplicarMinimoServicio(lineas.length ? lineas : [], { base, kgEntrada: Number(s.kg), minimoPct: ps.minimoPct });
    const delta = round2(aj.total - Number(s.total));
    if (Math.abs(delta) < 0.005) return { ...aj, antes: Number(s.total), delta: 0, sin_cambio: true };

    const ar = (await tx.query("SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable WHERE id = $1 FOR UPDATE", [s.receivable_id])).rows[0];
    if (ar && ar.balance + delta < -0.005) throw new ApiError(409, `El cliente ya pagó más de lo que quedaría (${ar.amount - ar.balance} pagado): revisa el cobro antes de bajar el valor.`);
    const nota = aj.aplico_minimo ? ` · mínimo por rendimiento: salieron ${aj.qq_reales} QQ, se cobran ${aj.qq_minimo} QQ` : "";
    const desc = `Servicio de pilada a ${s.cliente}: ${aj.quintales} QQ × $${base}/QQ = $${aj.total}${nota}${body.motivo ? ` · ${body.motivo}` : ""}`;
    await tx.query("UPDATE pilado_services SET quintals = $2, rate_per_qq = $3, total = $4, detalle = $5 WHERE id = $1",
      [s.id, aj.quintales, aj.tarifa_promedio_qq, aj.total, JSON.stringify(aj.detalle)]);
    if (ar) {
      const saldo = round2(ar.balance + delta);
      await tx.query(
        `UPDATE accounts_receivable SET amount = $2, balance = $3, description = left($4, 500),
                status = CASE WHEN $3 <= 0.005 THEN 'PAID'::document_status WHEN $3 < $2 - 0.005 THEN 'PARTIAL'::document_status ELSE 'CONFIRMED'::document_status END
          WHERE id = $1`, [ar.id, aj.total, saldo, desc]);
    }
    if (s.payable_id) {
      await tx.query("UPDATE accounts_payable SET amount = amount + $2, balance = balance + $2, description = left($3, 500) WHERE id = $1", [s.payable_id, delta, desc]);
    }
    await tx.query(
      `UPDATE maquila_orders SET total_service_amount = $2, price_per_quintal = $3
        WHERE lot_id = $1 AND service_type = 'PILADO_MAQUILA' AND ABS(total_service_amount - $4) < 0.01`,
      [s.lot_id, aj.total, aj.tarifa_promedio_qq, Number(s.total)]
    );
    await tx.query("UPDATE production_yields SET service_amount = $2, service_rate_per_qq = $3 WHERE processing_batch_id = $1",
      [s.processing_batch_id, aj.total, aj.tarifa_promedio_qq]);
    return { ...aj, antes: Number(s.total), delta };
  });
  res.json(out);
}));

piladoRouter.post("/services/:id/settle", asyncRoute(async (req, res) => {
  const body = z.object({
    amount: z.number().positive().optional(),
    cash_register_id: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (tx) => {
    const svc = await tx.query(
      `SELECT ps.receivable_id, ps.provider_accionista_id,
              COALESCE(a.name, ps.client_name, 'Cliente') AS cliente
       FROM pilado_services ps
       LEFT JOIN accionistas a ON a.id = ps.client_accionista_id
       WHERE ps.id = $1`,
      [req.params.id]
    );
    if (!svc.rowCount) throw new ApiError(404, "Servicio no encontrado");
    const { receivable_id, provider_accionista_id, cliente } = svc.rows[0];

    // La cuenta por cobrar de la matriz existe siempre; es la fuente del saldo.
    const ar = await tx.query("SELECT balance FROM accounts_receivable WHERE id = $1 FOR UPDATE", [receivable_id]);
    const balance = Number(ar.rows[0]?.balance ?? 0);
    if (balance <= 0) throw new ApiError(400, "Este servicio ya está pagado.");

    const pay = round2(Math.min(body.amount ?? balance, balance));
    const newBalance = round2(balance - pay);
    const newStatus = newBalance < 0.01 ? "PAID" : "PARTIAL";

    await tx.query("UPDATE accounts_receivable SET balance = $2, status = $3 WHERE id = $1", [receivable_id, newBalance, newStatus]);

    // INGRESO en la caja de la matriz (quien cobra): la indicada, o su caja abierta.
    if (body.cash_register_id) await exigirCajaAbiertaDelAccionista(tx, body.cash_register_id, provider_accionista_id);
    let cajaId: string | null = body.cash_register_id ?? null;
    if (!cajaId) {
      const caja = await tx.query(
        `SELECT id FROM cash_registers
         WHERE accionista_id = $1 AND status = 'OPEN'
         ORDER BY (tipo = 'EFECTIVO') DESC, opened_at DESC
         LIMIT 1`,
        [provider_accionista_id]
      );
      cajaId = caja.rows[0]?.id ?? null;
    }
    let cajaRegistrada = false;
    if (cajaId) {
      await tx.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description)
         VALUES ($1, 'INCOME', 'COBRO_SERVICIO_PILADO', 'accounts_receivable', $2, $3, $4)`,
        [cajaId, receivable_id, pay, `Cobro servicio de pilado a ${cliente}`]
      );
      cajaRegistrada = true;
    }

    // Espejo: si el cliente es accionista, baja su POR PAGAR y saca la plata de
    // su caja (EXPENSE). Para cliente externo no hay contraparte (devuelve null).
    const espejo = await espejarAbonoEnContraparte(tx, {
      desde: "receivable",
      cuentaId: String(receivable_id),
      monto: pay,
      descripcion: "Pago de servicio de pilado a la matriz"
    });

    return { paid: pay, remaining: newBalance, status: newStatus, caja_registrada: cajaRegistrada, espejo };
  });

  res.json(result);
}));

// ── 🌾 Tarifa a clientes externos y 🧹 selectora (Configuración › Tarifario de Servicios) ─────────────────────────────
piladoRouter.get("/servicio-config", asyncRoute(async (_req, res) => {
  const [ps, selectora, historial, pendiente] = await Promise.all([
    parametrosServicioPilada(pool),
    selectoraVigente(pool, hoyEc()),
    pool.query(
      `SELECT t.id, t.provider_id, pr.name AS proveedor, t.precio_por_qq::float AS precio_por_qq, t.fecha_vigencia::text AS fecha_vigencia
         FROM selectora_tarifas t JOIN external_providers pr ON pr.id = t.provider_id
        ORDER BY t.fecha_vigencia DESC LIMIT 12`
    ),
    pool.query(
      `SELECT pr.name AS proveedor, a.name AS accionista, COALESCE(SUM(ap.balance), 0)::float AS saldo
         FROM selectora_cargos c
         JOIN accounts_payable ap ON ap.id = c.payable_id
         JOIN external_providers pr ON pr.id = c.provider_id
         JOIN accionistas a ON a.id = c.accionista_id
        WHERE ap.status IN ('CONFIRMED', 'PARTIAL') AND ap.balance > 0
        GROUP BY pr.name, a.name ORDER BY pr.name, a.name`
    )
  ]);
  res.json({ tarifa_clientes: ps.tarifa ?? 0, minimo_pct: ps.minimoPct, selectora, historial: historial.rows, pendiente: pendiente.rows });
}));

// La tarifa de clientes es una sola, la de la Matriz: no depende del accionista activo.
piladoRouter.put("/tarifa-clientes", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({ precio_por_qq: z.number().positive().max(9999) }).parse(req.body);
  const r = await pool.query(
    "UPDATE app_settings SET tarifa_pilado_qq = $1, updated_at = now() WHERE socio_id IS NULL RETURNING tarifa_pilado_qq::float AS tarifa_clientes",
    [body.precio_por_qq]
  );
  if (!r.rowCount) throw new ApiError(409, "Falta la configuración de la Matriz.");
  res.json(r.rows[0]);
}));

// Una tarifa por fecha: guardar otra con la misma fecha la reemplaza. En $0 se deja de generar la cuenta desde esa fecha.
piladoRouter.post("/selectora", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    provider_id: z.string().uuid(),
    precio_por_qq: z.number().nonnegative().max(9999),
    fecha_vigencia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  }).parse(req.body);
  const prov = await pool.query("SELECT 1 FROM external_providers WHERE id = $1 AND is_active = true", [body.provider_id]);
  if (!prov.rowCount) throw new ApiError(404, "Esa persona no está en el catálogo.");
  const r = await pool.query(
    `INSERT INTO selectora_tarifas (provider_id, precio_por_qq, fecha_vigencia, created_by) VALUES ($1, $2, $3::date, $4)
     ON CONFLICT (fecha_vigencia) DO UPDATE SET provider_id = EXCLUDED.provider_id, precio_por_qq = EXCLUDED.precio_por_qq
     RETURNING id`,
    [body.provider_id, body.precio_por_qq, body.fecha_vigencia, (req as AuthenticatedRequest).user?.id ?? null]
  );
  res.status(201).json(r.rows[0]);
}));

// ── Tarifario dinamico de servicios (F-B) ────────────────────────────────────
// Precio por QQ configurable por socio, servicio y fecha de vigencia. El form de
// Servicio Pilado autocompleta con la tarifa vigente, pero el usuario puede
// editarla en la transaccion (retrocompat: si no hay tarifa, sigue como antes).
const SERVICIOS = ["PILADO", "SECADO", "FLETE", "SELECCION", "ENVEJECIMIENTO"] as const;

// GET tarifa VIGENTE para socio+servicio en una fecha (la de mayor fecha_vigencia
// <= fecha, activa). Devuelve { precio_por_qq } o null si no hay configurada.
piladoRouter.get("/tarifa-vigente", asyncRoute(async (req, res) => {
  const q = z.object({
    socio_id: z.string().uuid(),
    servicio: z.enum(SERVICIOS).default("PILADO"),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const r = await pool.query(
    `SELECT precio_por_qq::float AS precio_por_qq, fecha_vigencia
     FROM tarifario_servicio
     WHERE socio_id = $1 AND servicio = $2 AND is_active = true
       AND fecha_vigencia <= COALESCE($3::date, CURRENT_DATE)
     ORDER BY fecha_vigencia DESC, created_at DESC
     LIMIT 1`,
    [q.socio_id, q.servicio, q.fecha ?? null]
  );
  res.json(r.rows[0] ?? null);
}));

// Entidades para el autocomplete del tarifario: SOCIOS (accionistas no matriz) +
// CLIENTES (customers). Etiqueta unificada {tipo, id, nombre, extra}.
piladoRouter.get("/entidades", asyncRoute(async (_req, res) => {
  const [socios, clientes] = await Promise.all([
    pool.query("SELECT id, name FROM accionistas WHERE tipo <> 'MATRIZ' ORDER BY name"),
    pool.query("SELECT id, full_name, identification FROM customers ORDER BY full_name")
  ]);
  res.json([
    ...socios.rows.map((s) => ({ tipo: "SOCIO", id: s.id, nombre: s.name, extra: null })),
    ...clientes.rows.map((c) => ({ tipo: "CLIENTE", id: c.id, nombre: c.full_name, extra: c.identification }))
  ]);
}));

// Resuelve la entidad (socio o cliente) a columnas + nombre denormalizado.
async function resolverEntidadTarifa(tipo: "SOCIO" | "CLIENTE", id: string) {
  if (tipo === "SOCIO") {
    if (id === await getMatrizId()) throw new ApiError(400, "La matriz no recibe una tarifa de servicio como cliente.");
    const a = await pool.query("SELECT name FROM accionistas WHERE id = $1", [id]);
    if (!a.rowCount) throw new ApiError(404, "Socio no encontrado");
    return { socio_id: id, customer_id: null as string | null, cliente_nombre: a.rows[0].name as string };
  }
  const c = await pool.query("SELECT full_name FROM customers WHERE id = $1", [id]);
  if (!c.rowCount) throw new ApiError(404, "Cliente no encontrado");
  return { socio_id: null as string | null, customer_id: id, cliente_nombre: c.rows[0].full_name as string };
}

// GET listado de tarifas (socios Y clientes), con nombre y tipo unificados.
piladoRouter.get("/tarifas", asyncRoute(async (req, res) => {
  const q = z.object({
    socio_id: z.string().uuid().optional(),
    servicio: z.enum(SERVICIOS).optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: any[] = [];
  if (q.socio_id) { params.push(q.socio_id); conds.push(`t.socio_id = $${params.length}`); }
  if (q.servicio) { params.push(q.servicio); conds.push(`t.servicio = $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const r = await pool.query(
    `SELECT t.id, t.socio_id, t.customer_id, t.cliente_tipo,
            COALESCE(t.cliente_nombre, a.name, c.full_name) AS cliente_nombre,
            COALESCE(t.cliente_nombre, a.name, c.full_name) AS socio_name,
            COALESCE(t.socio_id, t.customer_id) AS entity_id,
            t.servicio, t.precio_por_qq::float AS precio_por_qq,
            t.fecha_vigencia, t.is_active, t.notes, t.created_at
     FROM tarifario_servicio t
     LEFT JOIN accionistas a ON a.id = t.socio_id
     LEFT JOIN customers   c ON c.id = t.customer_id
     ${where}
     ORDER BY t.servicio, cliente_nombre, t.fecha_vigencia DESC`,
    params
  );
  res.json(r.rows);
}));

// POST crear/registrar una tarifa vigente desde una fecha (socio o cliente).
piladoRouter.post("/tarifas", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    cliente_tipo: z.enum(["SOCIO", "CLIENTE"]).optional(),
    entity_id: z.string().uuid().optional(),
    socio_id: z.string().uuid().optional(), // compat: llamadas antiguas
    servicio: z.enum(SERVICIOS).default("PILADO"),
    precio_por_qq: z.number().nonnegative(),
    fecha_vigencia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().optional()
  }).parse(req.body);
  const tipo = body.cliente_tipo ?? "SOCIO";
  const id = body.entity_id ?? body.socio_id;
  if (!id) throw new ApiError(400, "Elige el cliente o socio.");
  const ent = await resolverEntidadTarifa(tipo, id);
  const r = await pool.query(
    `INSERT INTO tarifario_servicio (socio_id, customer_id, cliente_tipo, cliente_nombre, servicio, precio_por_qq, fecha_vigencia, notes)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::date, CURRENT_DATE), $8)
     RETURNING *`,
    [ent.socio_id, ent.customer_id, tipo, ent.cliente_nombre, body.servicio, body.precio_por_qq, body.fecha_vigencia ?? null, body.notes ?? null]
  );
  res.status(201).json(r.rows[0]);
}));

// PATCH editar una tarifa: precio, servicio, fecha, notas, activar/desactivar y
// (opcional) reasignar el cliente/socio. Actualiza in-place (edición del form).
piladoRouter.patch("/tarifas/:id", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    precio_por_qq: z.number().nonnegative().optional(),
    servicio: z.enum(SERVICIOS).optional(),
    fecha_vigencia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    is_active: z.boolean().optional(),
    notes: z.string().optional(),
    // Reasignación opcional de la entidad (ambos juntos).
    cliente_tipo: z.enum(["SOCIO", "CLIENTE"]).optional(),
    entity_id: z.string().uuid().optional()
  }).parse(req.body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["precio_por_qq", "servicio", "fecha_vigencia", "is_active", "notes"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k]); }
  }
  if (body.cliente_tipo && body.entity_id) {
    const ent = await resolverEntidadTarifa(body.cliente_tipo, body.entity_id);
    fields.push(`socio_id = $${i++}`); values.push(ent.socio_id);
    fields.push(`customer_id = $${i++}`); values.push(ent.customer_id);
    fields.push(`cliente_tipo = $${i++}`); values.push(body.cliente_tipo);
    fields.push(`cliente_nombre = $${i++}`); values.push(ent.cliente_nombre);
  }
  if (fields.length === 0) throw new ApiError(400, "Sin cambios");
  values.push(req.params.id);
  const r = await pool.query(`UPDATE tarifario_servicio SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`, values);
  if (!r.rows[0]) throw new ApiError(404, "Tarifa no encontrada");
  res.json(r.rows[0]);
}));
