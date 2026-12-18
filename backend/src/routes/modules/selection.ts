import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { anularFleteEnvejecido, registrarFleteEnvejecido, validarFleteEnvejecido, validarFleteRegreso, type FleteEnvejecido } from "../../services/campo-flete-envejecido.js";
import { tipoSacoEspecial } from "../../services/cargo-empaque.js";
import { nextCode } from "../../utils/codes.js";
import { requireAdmin, requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import type { PoolClient } from "pg";
import { consumeInventoryFIFO } from "../../services/inventory-consume.js";
import { traerDesdeAlla } from "../../services/traer-alla.js";
import { hoyEc } from "../../utils/fechas.js";
import { selectoraVigente } from "../../services/servicio-pilada.js";
import { crearPagosSelectadoAqui, ensureLaborTables } from "./labor.js";

export const selectionRouter = Router();

const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const TYPE_LABEL: Record<string, string> = {
  SELECCION: "Selección",
  ENVEJECIMIENTO: "Envejecido"
};

/**
 * Bodega «Allá: <proveedor>» (tipo EXTERNO): lo que el proveedor ya procesó pero QUEDÓ ALLÁ. Sigue siendo del
 * socio (inventario y balance) pero no se despacha desde la piladora hasta traerlo. Se crea la primera vez.
 */
export async function bodegaAlla(tx: PoolClient, providerId: string): Promise<string> {
  const ya = await tx.query("SELECT id FROM warehouses WHERE external_provider_id = $1", [providerId]);
  if (ya.rowCount) return ya.rows[0].id;
  const prov = await tx.query("SELECT name FROM external_providers WHERE id = $1", [providerId]);
  if (!prov.rowCount) throw new ApiError(404, "Proveedor externo no encontrado.");
  const nueva = await tx.query(
    `INSERT INTO warehouses (name, type, is_active, external_provider_id) VALUES ($1, 'EXTERNO', true, $2)
     ON CONFLICT (external_provider_id) WHERE external_provider_id IS NOT NULL DO UPDATE SET is_active = true
     RETURNING id`,
    [`Allá: ${prov.rows[0].name}`, providerId]
  );
  return nueva.rows[0].id;
}

// ── Proveedores externos ─────────────────────────────────────────────────────
// La persona ajena al negocio que hace la selección/envejecido y a la que se le
// queda debiendo. Catálogo compartido (no se segrega por accionista).
selectionRouter.get("/providers", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    "SELECT * FROM external_providers WHERE is_active = true ORDER BY name ASC"
  );
  res.json(result.rows);
}));

selectionRouter.post("/providers", asyncRoute(async (req, res) => {
  const body = z.object({
    name: z.string().min(2),
    identification: z.string().optional(),
    phone: z.string().optional(),
    notes: z.string().optional()
  }).parse(req.body);

  const result = await pool.query(
    `INSERT INTO external_providers (name, identification, phone, notes)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (lower(name)) DO UPDATE SET
       identification = COALESCE(EXCLUDED.identification, external_providers.identification),
       phone = COALESCE(EXCLUDED.phone, external_providers.phone),
       notes = COALESCE(EXCLUDED.notes, external_providers.notes),
       is_active = true
     RETURNING *`,
    [body.name.trim(), body.identification ?? null, body.phone ?? null, body.notes ?? null]
  );
  res.status(201).json(result.rows[0]);
}));

// ── Tarifas por defecto ──────────────────────────────────────────────────────
selectionRouter.get("/rates", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const q = z.object({
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const result = await pool.query("SELECT seleccion_rate, envejecimiento_rate FROM selection_rates WHERE singleton = true");
  const row = result.rows[0] ?? { seleccion_rate: 1.25, envejecimiento_rate: 3.5 };
  let seleccionRate = Number(row.seleccion_rate);
  let envejecimientoRate = Number(row.envejecimiento_rate);

  if (accionistaId) {
    const custom = await pool.query(
      `SELECT DISTINCT ON (servicio) servicio, precio_por_qq::float AS precio_por_qq
       FROM tarifario_servicio
       WHERE socio_id = $1
         AND servicio IN ('SELECCION', 'ENVEJECIMIENTO')
         AND is_active = true
         AND fecha_vigencia <= COALESCE($2::date, CURRENT_DATE)
       ORDER BY servicio, fecha_vigencia DESC, created_at DESC`,
      [accionistaId, q.fecha ?? null]
    );
    for (const tarifa of custom.rows) {
      if (tarifa.servicio === "SELECCION") seleccionRate = Number(tarifa.precio_por_qq);
      if (tarifa.servicio === "ENVEJECIMIENTO") envejecimientoRate = Number(tarifa.precio_por_qq);
    }
  }

  res.json({ seleccion_rate: seleccionRate, envejecimiento_rate: envejecimientoRate });
}));

selectionRouter.put("/rates", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    seleccion_rate: z.number().nonnegative(),
    envejecimiento_rate: z.number().nonnegative()
  }).parse(req.body);

  const result = await pool.query(
    `UPDATE selection_rates
     SET seleccion_rate = $1, envejecimiento_rate = $2, updated_at = now()
     WHERE singleton = true
     RETURNING seleccion_rate, envejecimiento_rate`,
    [body.seleccion_rate, body.envejecimiento_rate]
  );
  const row = result.rows[0];
  res.json({ seleccion_rate: Number(row.seleccion_rate), envejecimiento_rate: Number(row.envejecimiento_rate) });
}));

// ── Lotes de selección/envejecido ────────────────────────────────────────────
// Lista los lotes del accionista activo con sus entradas y salidas.
selectionRouter.get("/batches", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const q = z.object({
    status: z.enum(["IN_PROCESS", "COMPLETED", "CANCELLED"]).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);

  const result = await pool.query(
    `SELECT b.id, b.batch_number, b.service_date, b.service_type, b.status,
            b.input_qq, b.output_qq, b.merma_qq, b.rate_per_qq, b.total_cost, b.notes,
            b.started_at, b.finished_at, b.en_piladora, b.pilador_name, b.estibador_name,
            b.flete_tipo, b.flete_monto::float AS flete_monto, b.flete_prestador, fa.nombre AS flete_activo_nombre,
            pr.name AS provider_name,
            w.name AS warehouse_name,
            COALESCE(ap.balance, 0)::float AS saldo,
            COALESCE(ap.status, 'PAID') AS pago_estado,
            COALESCE((
              SELECT json_agg(json_build_object('product_id', i.product_id, 'product_name', p.name, 'quantity', i.quantity) ORDER BY p.name)
              FROM selection_batch_inputs i JOIN products p ON p.id = i.product_id
              WHERE i.batch_id = b.id
            ), '[]'::json) AS inputs,
            COALESCE((
              SELECT json_agg(json_build_object(
                'product_id', o.product_id, 'product_name', p.name,
                'quantity', o.quantity, 'is_reject', o.is_reject,
                'presentation', o.presentation, 'sack_weight_lb', o.sack_weight_lb, 'qty_alla', o.qty_alla
              ) ORDER BY o.is_reject, p.name)
              FROM selection_batch_outputs o JOIN products p ON p.id = o.product_id
              WHERE o.batch_id = b.id
            ), '[]'::json) AS outputs
     FROM selection_batches b
     JOIN external_providers pr ON pr.id = b.provider_id
     JOIN warehouses w ON w.id = b.warehouse_id
     LEFT JOIN accounts_payable ap ON ap.id = b.payable_id
     LEFT JOIN campo_activos fa ON fa.id = b.flete_activo_id
     WHERE b.accionista_id = $1
       AND ($2::text IS NULL OR b.status = $2)
       AND ($3::date IS NULL OR b.service_date >= $3)
       AND ($4::date IS NULL OR b.service_date <= $4)
     ORDER BY b.started_at DESC`,
    [accionistaId, q.status ?? null, q.from ?? null, q.to ?? null]
  );
  res.json({ rows: result.rows });
}));

const lineSchema = z.object({
  product_id: z.string().uuid(),
  quantity: z.number().positive()
});

async function resolveRate(client: PoolClient, serviceType: string, accionistaId: string, serviceDate?: string, override?: number): Promise<number> {
  if (override !== undefined) return override;
  const servicio = serviceType === "ENVEJECIMIENTO" ? "ENVEJECIMIENTO" : "SELECCION";
  const custom = await client.query(
    `SELECT precio_por_qq::float AS precio_por_qq
     FROM tarifario_servicio
     WHERE socio_id = $1
       AND servicio = $2
       AND is_active = true
       AND fecha_vigencia <= COALESCE($3::date, CURRENT_DATE)
     ORDER BY fecha_vigencia DESC, created_at DESC
     LIMIT 1`,
    [accionistaId, servicio, serviceDate ?? null]
  );
  if (custom.rowCount) return Number(custom.rows[0].precio_por_qq);

  const r = await client.query("SELECT seleccion_rate, envejecimiento_rate FROM selection_rates WHERE singleton = true");
  const row = r.rows[0] ?? { seleccion_rate: 1.25, envejecimiento_rate: 3.5 };
  return Number(serviceType === "ENVEJECIMIENTO" ? row.envejecimiento_rate : row.seleccion_rate);
}

// FASE 1 — Mandar a selectar: baja las entradas del inventario y genera la
// cuenta por pagar a la persona externa (sobre lo que sale). Queda IN_PROCESS.
selectionRouter.post("/batches", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "No hay accionista activo.");

  const body = z.object({
    provider_id: z.string().uuid(),
    service_type: z.enum(["SELECCION", "ENVEJECIMIENTO"]),
    warehouse_id: z.string().uuid(),
    rate_per_qq: z.number().nonnegative().optional(),
    service_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().optional(),
    created_by: z.string().uuid().optional(),
    // Flete (SOLO envejecimiento): 'propia' = carro de Transporte y Cosechadora; 'tercero' = carro externo.
    flete: z.object({
      tipo: z.enum(["propia", "tercero"]),
      monto: z.number().positive(),
      activo_id: z.string().uuid().optional(),
      prestador: z.string().trim().max(120).optional()
    }).optional(),
    inputs: z.array(lineSchema).min(1)
  }).parse(req.body);
  if (body.flete) validarFleteEnvejecido(body.flete as FleteEnvejecido, body.service_type);

  // El envejecido solo lo hace el accionista habilitado (regla del negocio).
  const acc = await pool.query(
    "SELECT name, puede_envejecer, COALESCE(modulo_envejecido_habilitado, puede_envejecer) AS modulo_envejecido_habilitado FROM accionistas WHERE id = $1",
    [accionistaId]
  );
  if (!acc.rowCount) throw new ApiError(404, "Accionista no encontrado.");
  if (body.service_type === "ENVEJECIMIENTO" && !acc.rows[0].modulo_envejecido_habilitado) {
    throw new ApiError(403, `El accionista ${acc.rows[0].name} no está habilitado para envejecer producto.`);
  }

  const provider = await pool.query("SELECT name FROM external_providers WHERE id = $1 AND is_active = true", [body.provider_id]);
  if (!provider.rowCount) throw new ApiError(404, "Proveedor externo no encontrado.");

  // Sale de la bodega de PRODUCTO TERMINADO de la piladora (no de «Allá» ni de materia prima).
  const bodega = await pool.query("SELECT type FROM warehouses WHERE id = $1 AND is_active = true", [body.warehouse_id]);
  if (bodega.rows[0]?.type !== "FINISHED_GOODS") throw new ApiError(400, "Se manda desde la bodega de producto terminado de la piladora.");
  // Solo arroz pilado y arrocillos (no cáscara, ni empacados por marca, ni polvillo/rechazo).
  const prods = await pool.query(
    "SELECT id, name, code, product_type FROM products WHERE id = ANY($1::uuid[])", [body.inputs.map((l) => l.product_id)]
  );
  for (const pr of prods.rows as Array<{ name: string; code: string; product_type: string }>) {
    const permitido = pr.product_type === "FINISHED_GOOD" || (pr.product_type === "BYPRODUCT" && /^ARROCILLO/i.test(pr.code));
    if (!permitido) throw new ApiError(400, `${pr.name} no se manda a selectar/envejecer (solo arroz pilado y arrocillos).`);
  }
  if (prods.rowCount !== new Set(body.inputs.map((l) => l.product_id)).size) throw new ApiError(400, "Hay un producto que no existe.");

  // Cambiar la tarifa del lote (distinta a la vigente) es «editar precios»: admin o PERM:EDITAR_PRECIOS.
  if (body.rate_per_qq !== undefined) {
    const vigente = await (async () => { const c = await pool.connect(); try { return await resolveRate(c, body.service_type, accionistaId, body.service_date); } finally { c.release(); } })();
    if (Math.abs(vigente - body.rate_per_qq) > 0.00001) {
      const u = await pool.query(
        `SELECT r.name AS role_name, ua.allowed_modules FROM users u LEFT JOIN roles r ON r.id = u.role_id
           LEFT JOIN user_accionistas ua ON ua.user_id = u.id AND ua.accionista_id = $2 WHERE u.id = $1`,
        [(req as AuthenticatedRequest).user?.id, accionistaId]
      );
      const fila = u.rows[0];
      if (fila?.role_name !== "ADMINISTRADOR" && !(fila?.allowed_modules ?? []).includes("PERM:EDITAR_PRECIOS")) {
        throw new ApiError(403, `La tarifa vigente es $${vigente}/QQ. Para usar otra necesitas el permiso «Editar Precios y Tarifas».`);
      }
    }
  }

  // No se puede mandar dos veces el mismo producto en un lote (suma las líneas).
  const seen = new Set<string>();
  for (const line of body.inputs) {
    if (seen.has(line.product_id)) throw new ApiError(400, "Hay un producto repetido en las entradas; súmalo en una sola línea.");
    seen.add(line.product_id);
  }

  const result = await inTransaction(async (tx) => {
    const rate = await resolveRate(tx, body.service_type, accionistaId, body.service_date, body.rate_per_qq);
    const inputQq = round3(body.inputs.reduce((s, l) => s + l.quantity, 0));
    const totalCost = round2(inputQq * rate);
    const label = TYPE_LABEL[body.service_type];
    const batchNumber = nextCode("SEL");

    const desc = `${label} ${batchNumber} — ${provider.rows[0].name}: ${inputQq} QQ`;
    const ap = await tx.query(
      `INSERT INTO accounts_payable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
       VALUES ($1, NULL, 'selection_batch', NULL, $2, $3, $3)
       RETURNING id`,
      [accionistaId, desc, totalCost]
    );
    const payableId = ap.rows[0].id;

    const batch = await tx.query(
      `INSERT INTO selection_batches
         (batch_number, accionista_id, provider_id, service_type, warehouse_id, status,
          rate_per_qq, input_qq, total_cost, payable_id, notes, service_date, created_by)
       VALUES ($1, $2, $3, $4, $5, 'IN_PROCESS', $6, $7, $8, $9, $10, COALESCE($11::date, CURRENT_DATE), $12)
       RETURNING *`,
      [batchNumber, accionistaId, body.provider_id, body.service_type, body.warehouse_id,
       rate, inputQq, totalCost, payableId, body.notes ?? null, body.service_date ?? null, body.created_by ?? null]
    );
    const batchId = batch.rows[0].id;
    await tx.query("UPDATE accounts_payable SET reference_id = $2 WHERE id = $1", [payableId, batchId]);

    let flete: Awaited<ReturnType<typeof registrarFleteEnvejecido>> | null = null;
    if (body.flete) {
      flete = await registrarFleteEnvejecido(tx, {
        batchId, batchNumber, accionistaId, fecha: body.service_date ?? hoyEc(),
        qq: inputQq, flete: body.flete as FleteEnvejecido, createdBy: body.created_by ?? null
      });
      await tx.query(
        `UPDATE selection_batches
            SET flete_tipo = $2, flete_monto = $3, flete_activo_id = $4, flete_prestador = $5, flete_payable_id = $6
          WHERE id = $1`,
        [batchId, flete.tipo, flete.monto, flete.activo_id, flete.prestador, flete.payable_id]
      );
    }

    for (const line of body.inputs) {
      const qty = round3(line.quantity);
      await tx.query(
        "INSERT INTO selection_batch_inputs (batch_id, product_id, quantity) VALUES ($1, $2, $3)",
        [batchId, line.product_id, qty]
      );
      // Sale del inventario (OUT = cantidad negativa).
      await consumeInventoryFIFO(tx, {
        productId: line.product_id,
        warehouseId: body.warehouse_id,
        accionistaId,
        quantity: qty,
        referenceType: "selection_batch",
        referenceId: batchId,
        notes: `${label}: enviado a selectar`,
        createdBy: body.created_by ?? null
      });
    }

    return { ...batch.rows[0], provider_name: provider.rows[0].name, flete };
  });

  res.status(201).json(result);
}));

// FASE 2 — Recibir lo procesado: ingresa las salidas al inventario y cierra el
// lote (COMPLETED). Las salidas pueden ser productos distintos a las entradas.
selectionRouter.post("/batches/:id/finish", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = z.object({
    finished_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    created_by: z.string().uuid().optional(),
    outputs: z.array(z.object({
      product_id: z.string().uuid(),
      warehouse_id: z.string().uuid().optional(),
      quantity: z.number().positive(),
      is_reject: z.boolean().optional(),
      // Presentación/tamaño de saco en que regresó (para descontar el saco exacto).
      presentation: z.string().optional(),
      sack_weight_lb: z.number().positive().optional(),
      // Empaque: TULA (por defecto, reutilizable), SACO o PROVEEDOR (saco del proveedor). `sack_id` = saco del
      // catálogo PROPIO del socio (envejecido): se descuenta de su inventario.
      empaque: z.enum(["TULA", "SACO", "PROVEEDOR"]).optional(),
      sack_id: z.string().uuid().optional(),
      // Parte de esta línea que QUEDÓ ALLÁ, donde el proveedor (no llegó a la piladora). 0 = llegó todo.
      qty_alla: z.number().nonnegative().optional()
    })).min(1)
  }).parse(req.body);
  for (const o of body.outputs) {
    if ((o.qty_alla ?? 0) > o.quantity + 0.0005) throw new ApiError(400, "Lo que quedó allá no puede ser más que lo que salió de ese producto.");
  }

  const result = await inTransaction(async (tx) => {
    const batch = await tx.query(
      "SELECT * FROM selection_batches WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionistaId]
    );
    if (!batch.rowCount) throw new ApiError(404, "Lote no encontrado para el accionista activo.");
    if (batch.rows[0].status !== "IN_PROCESS") throw new ApiError(409, "Este lote ya no está en proceso.");

    const label = TYPE_LABEL[batch.rows[0].service_type] ?? "Selección";
    const defaultWarehouse = batch.rows[0].warehouse_id;
    const outputQq = round3(body.outputs.reduce((s, o) => s + o.quantity, 0));
    // Puede volver MÁS de lo enviado (humedad, pesos del proveedor): se acepta y la merma queda negativa (pedido del
    // dueño 2026-11-09: «no quiero esa restricción»).
    const mermaQq = round3(Number(batch.rows[0].input_qq) - outputQq);

    const outputIds = body.outputs.map((o) => o.product_id);
    if (new Set(outputIds).size !== outputIds.length) {
      throw new ApiError(400, "Hay un producto repetido en el reingreso; registra su cantidad total en una sola linea.");
    }

    // Productos de las salidas (para saber cuáles son subproductos y qué saco
    // especial les toca: Arrocillo→Saco Usado, Polvillo→Saco Negro).
    const prodIds = [...new Set(outputIds)];
    const prodRows = prodIds.length
      ? await tx.query(
        "SELECT id, code, name FROM products WHERE id = ANY($1) AND is_active = true AND product_type IN ('FINISHED_GOOD', 'PACKAGED_GOOD', 'BYPRODUCT')",
        [prodIds]
      )
      : { rows: [] as Array<{ id: string; code: string; name: string }> };
    if (prodRows.rows.length !== prodIds.length) {
      throw new ApiError(400, "Uno de los productos resultantes no existe, esta inactivo o no pertenece al inventario de producto terminado.");
    }
    const prodMap = new Map(prodRows.rows.map((r: { id: string; code: string; name: string }) => [r.id, r]));

    // Sacos a descontar de la MATRIZ, por TIPO exacto, según la presentación
    // elegida por línea (solo producto NO rechazo). Subproductos → saco especial
    // (por producto); resto → "Saco N LB". sacos = QQ*100/peso_por_saco.
    const sacosPorTipo = new Map<string, number>();
    const sacosPropios: Array<{ tipo: string; sacos: number; nuevo_stock: number }> = [];
    const hayAlla = body.outputs.some((o) => (o.qty_alla ?? 0) > 0.0005);
    const widAlla = hayAlla ? await bodegaAlla(tx, batch.rows[0].provider_id) : null;
    for (const o of body.outputs) {
      const qty = round3(o.quantity);
      const alla = round3(Math.min(qty, o.qty_alla ?? 0));
      const wid = o.warehouse_id ?? defaultWarehouse;
      await tx.query(
        "INSERT INTO selection_batch_outputs (batch_id, product_id, warehouse_id, quantity, is_reject, presentation, sack_weight_lb, empaque, sack_id, qty_alla) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [req.params.id, o.product_id, wid, qty, o.is_reject ?? false, o.presentation ?? null, o.sack_weight_lb ?? null,
         o.empaque ?? null, o.sack_id ?? null, alla]
      );
      // SACOS PROPIOS del socio (envejecido, Cecibel…): aquí SOLO se anota en qué saco viene. Se descuentan
      // UNA vez, al VENDER (Confirmar Preparación del pedido con ese saco); así no se cuentan dos veces.
      if (o.sack_id && !o.is_reject) {
        const saco = await tx.query("SELECT 1 FROM sack_inventory WHERE id = $1 AND accionista_id = $2", [o.sack_id, accionistaId]);
        if (!saco.rowCount) throw new ApiError(403, "Ese saco no pertenece a tu catálogo propio de sacos.");
      }
      if (!o.is_reject && o.sack_weight_lb && o.sack_weight_lb > 0) {
        const p = prodMap.get(o.product_id);
        const tipo = tipoSacoEspecial(p?.code, p?.name) ?? `Saco ${o.sack_weight_lb} LB`;
        const nSacos = Math.round((qty * 100) / o.sack_weight_lb);
        if (nSacos > 0) sacosPorTipo.set(tipo, (sacosPorTipo.get(tipo) ?? 0) + nSacos);
      }
      // Reingresa al inventario (IN = cantidad positiva): lo que llegó, a la piladora; lo que quedó, a «Allá».
      const llego = round3(qty - alla);
      if (llego > 0.0005) {
        await tx.query(
          `INSERT INTO inventory_movements
           (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
           VALUES ($1, $2, 'IN', $3, 'selection_batch', $4, 'OWNED', $5, $6, $7)`,
          [o.product_id, wid, llego, req.params.id, `${label}: regresó procesado${o.is_reject ? " (rechazo)" : ""}`, body.created_by ?? null, accionistaId]
        );
      }
      if (alla > 0.0005 && widAlla) {
        await tx.query(
          `INSERT INTO inventory_movements
           (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
           VALUES ($1, $2, 'IN', $3, 'selection_batch', $4, 'OWNED', $5, $6, $7)`,
          [o.product_id, widAlla, alla, req.params.id, `${label}: procesado, QUEDÓ ALLÁ donde el proveedor${o.is_reject ? " (rechazo)" : ""}`, body.created_by ?? null, accionistaId]
        );
      }
    }

    // SACOS: desde 2026-09 se descuentan al VENDER (Confirmar Preparación del
    // pedido, por marca y peso). Selección ya no mueve el inventario de sacos; el
    // conteo por presentación (`sacosPorTipo`) queda solo como dato informativo.
    const sacosMatriz = [...sacosPorTipo.entries()].map(([tipo, sacos]) => ({ tipo, sacos, nuevo_stock: null as number | null }));

    const updated = await tx.query(
      `UPDATE selection_batches
       SET status = 'COMPLETED', output_qq = $2, merma_qq = $3,
           finished_at = now(), service_date = COALESCE($4::date, service_date)
       WHERE id = $1
       RETURNING *`,
      [req.params.id, outputQq, mermaQq, body.finished_date ?? null]
    );
    return { ...updated.rows[0], sacos_matriz: sacosMatriz, sacos_propios: sacosPropios };
  });

  res.json(result);
}));

// ── 🔁 SELECTAR AQUÍ EN LA PILADORA (dueño 2026-12-18) ─────────────────────────────────────────────────────────────
// «La selectora de JACOBO MACIAS está aquí en la piladora… cuando tenga que selectar algo lo hace el estibador de aquí con
// el pilador y no hay la opción en Selección para selectar el rechazo»: entra el rechazo (a veces otro producto), salen
// arrocillo 3/4, fino y rechazo, y el rechazo limpio cuenta como CORRIENTE. En un solo paso: baja lo que entra, sube lo
// que salió, la selectora cobra su tarifa por el corriente que SALE (Por Pagar del dueño del producto, como en Producción)
// y el pilador y el estibador cobran con las tarifas de una pilada sobre ese mismo corriente (nómina).
/** QQ sobre los que se cobra: el arroz pilado (corriente/0.11) que sale; si no sale, lo que salió sin rechazo ni polvillo. */
export function qqBaseSelectadoAqui(salidas: Array<{ code: string; quantity: number }>): number {
  const suma = (f: (c: string) => boolean) => round3(salidas.filter((l) => f(l.code)).reduce((s, l) => s + Number(l.quantity || 0), 0));
  const pilado = suma((c) => /^ARROZ-PILADO/.test(c));
  return pilado > 0 ? pilado : suma((c) => c !== "RECHAZO" && c !== "POLVILLO");
}
/** Lo que puede entrar a la selectora aquí: arroz pilado, arrocillos y el rechazo. */
export const ENTRA_AQUI = ["RECHAZO", "ARROZ-PILADO-CORRIENTE", "ARROZ-PILADO-011", "ARROCILLO-34", "ARROCILLO-FINO"];
/** Lo que sale: el rechazo limpio va como CORRIENTE. */
export const SALE_AQUI = ["ARROZ-PILADO-CORRIENTE", "ARROCILLO-34", "ARROCILLO-FINO", "RECHAZO", "ARROZ-PILADO-011", "POLVILLO"];

/** Datos del formulario: la selectora vigente, la bodega y lo que hay de cada producto. */
selectionRouter.get("/aqui", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const fecha = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query).fecha ?? hoyEc();
  const selectora = await selectoraVigente(pool, fecha);
  const bodega = (await pool.query("SELECT id, name FROM warehouses WHERE type = 'FINISHED_GOODS' AND is_active ORDER BY name LIMIT 1")).rows[0] ?? null;
  const productos = (await pool.query(
    `SELECT p.id, p.code, p.name,
            COALESCE((SELECT SUM(s.quantity) FROM inventory_stock s WHERE s.product_id = p.id AND s.accionista_id = $2 AND s.warehouse_id = $3), 0)::float AS stock
       FROM products p WHERE p.is_active AND p.code = ANY($1::text[]) ORDER BY p.name`,
    [[...new Set([...ENTRA_AQUI, ...SALE_AQUI])], accionistaId, bodega?.id ?? null]
  )).rows as Array<{ id: string; code: string; name: string; stock: number }>;
  res.json({
    selectora, bodega,
    entra: productos.filter((p) => ENTRA_AQUI.includes(p.code)),
    sale: productos.filter((p) => SALE_AQUI.includes(p.code))
  });
}));

selectionRouter.post("/aqui", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const accionistaId = r.accionistaId;
  if (!accionistaId) throw new ApiError(400, "No hay accionista activo.");
  const body = z.object({
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    pilador_name: z.string().trim().max(80).optional(),
    estibador_name: z.string().trim().max(80).optional(),
    notes: z.string().trim().max(300).optional(),
    inputs: z.array(lineSchema).min(1),
    outputs: z.array(lineSchema).min(1)
  }).parse(req.body);
  const fecha = body.fecha ?? hoyEc();
  if (fecha > hoyEc()) throw new ApiError(400, "La fecha no puede ser de mañana.");
  if (!body.pilador_name && !body.estibador_name) throw new ApiError(400, "Escriba quién lo hizo: el pilador o el estibador.");
  for (const lista of [body.inputs, body.outputs]) {
    if (new Set(lista.map((l) => l.product_id)).size !== lista.length) throw new ApiError(400, "Hay un producto repetido: súmelo en una sola línea.");
  }
  const prods = new Map(((await pool.query("SELECT id, code, name FROM products WHERE id = ANY($1::uuid[]) AND is_active",
    [[...body.inputs, ...body.outputs].map((l) => l.product_id)])).rows as Array<{ id: string; code: string; name: string }>).map((p) => [p.id, p]));
  for (const l of body.inputs) {
    const p = prods.get(l.product_id);
    if (!p || !ENTRA_AQUI.includes(p.code)) throw new ApiError(400, `${p?.name ?? "Ese producto"} no entra a la selectora (rechazo, arroz pilado o arrocillo).`);
  }
  for (const l of body.outputs) {
    const p = prods.get(l.product_id);
    if (!p || !SALE_AQUI.includes(p.code)) throw new ApiError(400, `${p?.name ?? "Ese producto"} no sale de la selectora.`);
  }
  const selectora = await selectoraVigente(pool, fecha);
  if (!selectora) throw new ApiError(409, "No hay selectora con tarifa vigente: póngala en Producción (tarifa de la selectora).");
  const bodega = (await pool.query("SELECT id FROM warehouses WHERE type = 'FINISHED_GOODS' AND is_active ORDER BY name LIMIT 1")).rows[0]?.id as string | undefined;
  if (!bodega) throw new ApiError(409, "No hay bodega de producto terminado.");
  await ensureLaborTables(); // DDL fuera de la transacción (ver ddl-perezoso)

  const out = await inTransaction(async (tx) => {
    const inputQq = round3(body.inputs.reduce((s, l) => s + l.quantity, 0));
    const outputQq = round3(body.outputs.reduce((s, l) => s + l.quantity, 0));
    const arrocillo = round3(body.outputs.filter((l) => /^ARROCILLO/.test(prods.get(l.product_id)!.code)).reduce((s, l) => s + l.quantity, 0));
    // Se cobra sobre el CORRIENTE (o 0.11) que SALE (dueño 2026-12-18: «JACOBO cobró sobre lo que sale… por el corriente
    // que sale el pilador y estibador»), como su Excel. Sin arroz pilado a la salida: lo que salió sin rechazo ni polvillo.
    const baseQq = qqBaseSelectadoAqui(body.outputs.map((l) => ({ code: prods.get(l.product_id)!.code, quantity: l.quantity })));
    const total = round2(baseQq * selectora.tarifa);
    const batchNumber = nextCode("SEL");
    const desc = `Selectora · ${selectora.proveedor} · 🔁 ${batchNumber} selectado aquí en la piladora: ${baseQq} QQ que salieron × $${selectora.tarifa}/QQ`;
    const ap = total > 0.005 ? (await tx.query(
      `INSERT INTO accounts_payable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
       VALUES ($1, NULL, 'selectora_servicio', NULL, $2, $3, $3) RETURNING id`, [accionistaId, desc, total])).rows[0].id as string : null;
    const batch = (await tx.query(
      `INSERT INTO selection_batches
         (batch_number, accionista_id, provider_id, service_type, warehouse_id, status, rate_per_qq, input_qq, output_qq, merma_qq,
          total_cost, payable_id, notes, service_date, finished_at, created_by, en_piladora, pilador_name, estibador_name)
       VALUES ($1, $2, $3, 'SELECCION', $4, 'COMPLETED', $5, $6, $7, $8, $9, $10, $11, $12::date, now(), $13, true, $14, $15)
       RETURNING *`,
      [batchNumber, accionistaId, selectora.provider_id, bodega, selectora.tarifa, inputQq, outputQq, round3(inputQq - outputQq),
       total, ap, body.notes || null, fecha, r.user?.id ?? null, body.pilador_name?.toUpperCase() || null, body.estibador_name?.toUpperCase() || null]
    )).rows[0];
    if (ap) {
      await tx.query("UPDATE accounts_payable SET reference_id = $2 WHERE id = $1", [ap, batch.id]);
      await tx.query(
        `INSERT INTO selectora_cargos (selection_batch_id, provider_id, accionista_id, quintales, tarifa_qq, total, payable_id, fecha)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date)`,
        [batch.id, selectora.provider_id, accionistaId, baseQq, selectora.tarifa, total, ap, fecha]);
    }
    for (const l of body.inputs) {
      const qty = round3(l.quantity);
      await tx.query("INSERT INTO selection_batch_inputs (batch_id, product_id, quantity) VALUES ($1, $2, $3)", [batch.id, l.product_id, qty]);
      await consumeInventoryFIFO(tx, {
        productId: l.product_id, warehouseId: bodega, accionistaId, quantity: qty,
        referenceType: "selection_batch", referenceId: batch.id, notes: `🔁 Selectado aquí ${batchNumber}: entró a la selectora`, createdBy: r.user?.id ?? null
      });
    }
    for (const l of body.outputs) {
      const p = prods.get(l.product_id)!;
      const qty = round3(l.quantity);
      await tx.query(
        "INSERT INTO selection_batch_outputs (batch_id, product_id, warehouse_id, quantity, is_reject, qty_alla) VALUES ($1, $2, $3, $4, $5, 0)",
        [batch.id, l.product_id, bodega, qty, p.code === "RECHAZO"]);
      await tx.query(
        `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
         VALUES ($1, $2, 'IN', $3, 'selection_batch', $4, 'OWNED', $5, $6, $7)`,
        [l.product_id, bodega, qty, batch.id, `🔁 Selectado aquí ${batchNumber}: salió de la selectora${p.code === "RECHAZO" ? " (rechazo)" : ""}`, r.user?.id ?? null, accionistaId]);
    }
    const pagos = await crearPagosSelectadoAqui(tx, {
      batchId: batch.id, accionistaId, fecha, piladorName: body.pilador_name, estibadorName: body.estibador_name,
      qq: baseQq, arrocillo, createdBy: r.user?.id ?? null
    });
    return { ...batch, selectora: { proveedor: selectora.proveedor, tarifa: selectora.tarifa, total }, pagos };
  });
  res.locals.auditResumen = `🔁 Selectado aquí ${out.batch_number}: entraron ${out.input_qq} QQ, salieron ${out.output_qq} QQ · selectora $${out.selectora.total.toFixed(2)} · `
    + out.pagos.map((p: { rol: string; nombre: string; monto: number }) => `${p.rol.toLowerCase()} ${p.nombre} $${p.monto.toFixed(2)}`).join(" · ");
  res.status(201).json(out);
}));

/** Anular un selectado aquí: devuelve lo que entró, saca lo que salió, quita la cuenta de la selectora y la nómina pendiente. */
async function anularSelectadoAqui(tx: PoolClient, batch: Record<string, unknown>, accionistaId: string, userId: string | null) {
  const id = String(batch.id);
  const pagados = (await tx.query("SELECT worker_role, worker_name FROM worker_payments WHERE reference_type = 'selection_batch' AND reference_id = $1 AND status = 'PAID'", [id])).rows;
  if (pagados.length) throw new ApiError(409, `Ya se le pagó a ${pagados.map((p) => p.worker_name).join(" y ")} en la nómina: anule primero ese pago.`);
  if (batch.payable_id) {
    const ap = (await tx.query("SELECT amount::float a, balance::float b FROM accounts_payable WHERE id = $1 FOR UPDATE", [batch.payable_id])).rows[0];
    if (ap && ap.b + 0.001 < ap.a) throw new ApiError(409, "La cuenta de la selectora ya tiene abonos: regularícela primero.");
    await tx.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1", [batch.payable_id]);
    await tx.query("DELETE FROM selectora_cargos WHERE selection_batch_id = $1", [id]);
  }
  await tx.query("DELETE FROM worker_payments WHERE reference_type = 'selection_batch' AND reference_id = $1 AND status <> 'PAID'", [id]);
  const outs = (await tx.query("SELECT product_id, warehouse_id, quantity::float q FROM selection_batch_outputs WHERE batch_id = $1", [id])).rows;
  for (const o of outs) {
    await consumeInventoryFIFO(tx, {
      productId: o.product_id, warehouseId: o.warehouse_id, accionistaId, quantity: round3(o.q), permitirNegativo: true,
      referenceType: "selection_batch_cancel", referenceId: id, notes: `🔁 Selectado aquí ${batch.batch_number}: anulado, sale lo que había salido`, createdBy: userId
    });
  }
  const ins = (await tx.query("SELECT product_id, quantity::float q FROM selection_batch_inputs WHERE batch_id = $1", [id])).rows;
  for (const i of ins) {
    await tx.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, accionista_id, created_by)
       VALUES ($1, $2, 'IN', $3, 'selection_batch_cancel', $4, 'OWNED', $5, $6, $7)`,
      [i.product_id, batch.warehouse_id, round3(i.q), id, `🔁 Selectado aquí ${batch.batch_number}: anulado, vuelve lo que entró`, accionistaId, userId]);
  }
  return (await tx.query("UPDATE selection_batches SET status = 'CANCELLED' WHERE id = $1 RETURNING *", [id])).rows[0];
}

// Cancelar un lote EN PROCESO: devuelve las entradas al inventario y anula la
// cuenta por pagar (solo si no se ha abonado nada).
selectionRouter.post("/batches/:id/cancel", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;

  const result = await inTransaction(async (tx) => {
    const batch = await tx.query(
      "SELECT * FROM selection_batches WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionistaId]
    );
    if (!batch.rowCount) throw new ApiError(404, "Lote no encontrado para el accionista activo.");
    if (batch.rows[0].en_piladora && batch.rows[0].status === "COMPLETED") {
      return anularSelectadoAqui(tx, batch.rows[0], String(accionistaId), (req as AuthenticatedRequest).user?.id ?? null);
    }
    if (batch.rows[0].status !== "IN_PROCESS") throw new ApiError(409, "Solo se puede cancelar un lote en proceso.");

    const label = TYPE_LABEL[batch.rows[0].service_type] ?? "Selección";

    // Si el lote llevaba flete (envejecido), se deshace primero; con cobros/abonos se bloquea.
    await anularFleteEnvejecido(tx, batch.rows[0]);

    // Anular la cuenta por pagar solo si no se le abonó nada.
    if (batch.rows[0].payable_id) {
      const ap = await tx.query("SELECT amount, balance FROM accounts_payable WHERE id = $1 FOR UPDATE", [batch.rows[0].payable_id]);
      if (ap.rowCount) {
        if (Number(ap.rows[0].balance) + 0.001 < Number(ap.rows[0].amount)) {
          throw new ApiError(409, "No se puede cancelar: la cuenta por pagar ya tiene abonos. Regularízala primero.");
        }
        await tx.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1", [batch.rows[0].payable_id]);
      }
    }

    // Devolver al inventario lo que había salido (IN por cada entrada).
    const inputs = await tx.query("SELECT product_id, quantity FROM selection_batch_inputs WHERE batch_id = $1", [req.params.id]);
    for (const inp of inputs.rows) {
      await tx.query(
        `INSERT INTO inventory_movements
         (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, accionista_id)
         VALUES ($1, $2, 'IN', $3, 'selection_batch_cancel', $4, 'OWNED', $5, $6)`,
        [inp.product_id, batch.rows[0].warehouse_id, round3(Number(inp.quantity)), req.params.id, `${label}: cancelado, devuelto a bodega`, accionistaId]
      );
    }

    const updated = await tx.query(
      "UPDATE selection_batches SET status = 'CANCELLED', finished_at = now() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    return updated.rows[0];
  });

  res.json(result);
}));

// ── ¿Dónde está el producto? En la piladora o ALLÁ donde el proveedor ─────────
// Por producto del accionista activo: QQ en la piladora (bodegas propias) y QQ allá (por proveedor), más los viajes.
selectionRouter.get("/ubicacion", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const filas = (await pool.query(
    `SELECT p.id AS product_id, p.name AS producto, p.code,
            w.type = 'EXTERNO' AS es_alla, w.external_provider_id AS provider_id, pr.name AS proveedor,
            SUM(m.quantity)::float AS qq
       FROM inventory_movements m
       JOIN products p ON p.id = m.product_id
       JOIN warehouses w ON w.id = m.warehouse_id
       LEFT JOIN external_providers pr ON pr.id = w.external_provider_id
      WHERE m.accionista_id = $1 AND m.ownership = 'OWNED'
        AND p.product_type IN ('FINISHED_GOOD', 'PACKAGED_GOOD', 'BYPRODUCT')
      GROUP BY p.id, p.name, p.code, w.type, w.external_provider_id, pr.name
     HAVING abs(SUM(m.quantity)) > 0.0005`,
    [accionistaId]
  )).rows as Array<{ product_id: string; producto: string; code: string; es_alla: boolean; provider_id: string | null; proveedor: string | null; qq: number }>;
  const porProducto = new Map<string, { product_id: string; producto: string; code: string; piladora: number; alla_total: number; alla: Array<{ provider_id: string; proveedor: string; qq: number }> }>();
  for (const f of filas) {
    const x = porProducto.get(f.product_id) ?? { product_id: f.product_id, producto: f.producto, code: f.code, piladora: 0, alla_total: 0, alla: [] };
    if (f.es_alla && f.provider_id) {
      x.alla.push({ provider_id: f.provider_id, proveedor: f.proveedor ?? "Proveedor", qq: round3(f.qq) });
      x.alla_total = round3(x.alla_total + f.qq);
    } else {
      x.piladora = round3(x.piladora + f.qq);
    }
    porProducto.set(f.product_id, x);
  }
  const traidas = (await pool.query(
    `SELECT t.id, t.fecha::text AS fecha, t.items, t.total_qq::float AS total_qq, t.notes, pr.name AS proveedor,
            t.flete_tipo, t.flete_monto::float AS flete_monto, t.flete_prestador, fa.nombre AS flete_activo_nombre,
            t.anulado_at, t.anulado_motivo
       FROM selection_traidas t JOIN external_providers pr ON pr.id = t.provider_id
       LEFT JOIN campo_activos fa ON fa.id = t.flete_activo_id
      WHERE t.accionista_id = $1 ORDER BY t.created_at DESC LIMIT 20`,
    [accionistaId]
  )).rows;
  res.json({
    productos: [...porProducto.values()].sort((a, b) => (b.alla_total - a.alla_total) || a.producto.localeCompare(b.producto)),
    traidas
  });
}));

// ── Traer a la piladora lo que quedó allá (un viaje) ──────────────────────────
selectionRouter.post("/traer", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "No hay accionista activo.");
  const body = z.object({
    provider_id: z.string().uuid(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().max(300).optional(),
    created_by: z.string().uuid().optional(),
    items: z.array(z.object({ product_id: z.string().uuid(), quantity: z.number().positive() })).min(1),
    // Flete de REGRESO: carro de Transporte y Cosechadora ('propia') o carro externo ('tercero').
    flete: z.object({
      tipo: z.enum(["propia", "tercero"]),
      monto: z.number().positive(),
      activo_id: z.string().uuid().optional(),
      prestador: z.string().trim().max(120).optional()
    }).optional()
  }).parse(req.body);
  if (body.flete) validarFleteRegreso(body.flete as FleteEnvejecido);
  const ids = body.items.map((i) => i.product_id);
  if (new Set(ids).size !== ids.length) throw new ApiError(400, "Hay un producto repetido; súmalo en una sola línea.");

  const result = await inTransaction((tx) => traerDesdeAlla(tx, {
    accionistaId, providerId: body.provider_id, items: body.items, fecha: body.fecha ?? null, notes: body.notes ?? null,
    createdBy: body.created_by ?? null, flete: (body.flete as FleteEnvejecido | undefined) ?? null
  }));
  res.status(201).json(result);
}));

// ── Anular un viaje traído (se registró mal): lo traído vuelve a «Allá» y se deshace su flete ──
selectionRouter.post("/traidas/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const { motivo } = z.object({ motivo: z.string().trim().min(5, "Escribe el motivo (mínimo 5 letras)") }).parse(req.body);
  const result = await inTransaction(async (tx) => {
    const t = (await tx.query("SELECT * FROM selection_traidas WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId])).rows[0];
    if (!t) throw new ApiError(404, "Viaje no encontrado para el accionista activo.");
    if (t.anulado_at) throw new ApiError(409, "Este viaje ya está anulado.");
    const alla = (await tx.query("SELECT id FROM warehouses WHERE external_provider_id = $1", [t.provider_id])).rows[0];
    if (!alla) throw new ApiError(409, "No se encontró la bodega «Allá» del proveedor.");

    // El flete de regreso primero (si ya se cobró/abonó, no deja: todo o nada).
    if (t.flete_tipo === "propia") {
      const sv = (await tx.query("SELECT id FROM campo_servicios WHERE origen_tipo = 'envejecido_regreso' AND origen_id = $1", [t.id])).rows.map((r: { id: string }) => r.id);
      if (sv.length) {
        const abonos = Number((await tx.query("SELECT COUNT(*)::int AS n FROM campo_movimientos WHERE servicio_id = ANY($1::uuid[])", [sv])).rows[0].n);
        if (abonos > 0) throw new ApiError(409, "El flete de este viaje ya tiene cobros en Transporte y Cosechadora. Reversa esos cobros primero.");
        await tx.query("DELETE FROM campo_servicios WHERE id = ANY($1::uuid[])", [sv]);
      }
    } else if (t.flete_tipo === "tercero" && t.flete_payable_id) {
      const ap = (await tx.query("SELECT amount, balance FROM accounts_payable WHERE id = $1 FOR UPDATE", [t.flete_payable_id])).rows[0];
      if (ap && Number(ap.balance) + 0.001 < Number(ap.amount)) throw new ApiError(409, "El flete de este viaje ya tiene abonos en Por Pagar. Anúlalos primero.");
      if (ap) await tx.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1", [t.flete_payable_id]);
    }

    // Lo traído sale de la piladora (si ya se vendió o se usó, no se puede: 409) y vuelve a «Allá».
    const planta = (await tx.query(
      `SELECT DISTINCT m.warehouse_id FROM inventory_movements m WHERE m.reference_type = 'selection_traida' AND m.reference_id = $1 AND m.quantity > 0`, [t.id]
    )).rows[0]?.warehouse_id;
    for (const it of (t.items ?? []) as Array<{ product_id: string; quantity: number }>) {
      const qty = round3(Number(it.quantity));
      await consumeInventoryFIFO(tx, {
        productId: it.product_id, warehouseId: planta, accionistaId: accionistaId!, quantity: qty,
        referenceType: "selection_traida_anulada", referenceId: t.id, notes: `Viaje anulado: ${motivo}`, createdBy: userId
      });
      await tx.query(
        `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
         VALUES ($1, $2, 'IN', $3, 'selection_traida_anulada', $4, 'OWNED', $5, $6, $7)`,
        [it.product_id, alla.id, qty, t.id, `Viaje anulado (vuelve a «Allá»): ${motivo}`, userId, accionistaId]
      );
    }
    await tx.query("UPDATE selection_traidas SET anulado_at = now(), anulado_motivo = $2, anulado_by = $3 WHERE id = $1", [t.id, motivo, userId]);
    return { ok: true, total_qq: Number(t.total_qq) };
  });
  res.json(result);
}));

// ── Reabrir un lote COMPLETADO (el informe se registró mal): lo recibido sale del inventario y el lote vuelve
//    a «En proceso» para registrarlo bien (o cancelarlo). La cuenta por pagar y el flete de ida no cambian. ──
selectionRouter.post("/batches/:id/reabrir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const { motivo } = z.object({ motivo: z.string().trim().min(5, "Escribe el motivo (mínimo 5 letras)") }).parse(req.body);
  const result = await inTransaction(async (tx) => {
    const b = (await tx.query("SELECT * FROM selection_batches WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId])).rows[0];
    if (!b) throw new ApiError(404, "Lote no encontrado para el accionista activo.");
    if (b.status !== "COMPLETED") throw new ApiError(409, "Solo se reabre un lote completado.");
    if (b.en_piladora) throw new ApiError(409, "Lo selectado aquí en la piladora no se reabre: anúlelo y regístrelo de nuevo.");
    const salidas = (await tx.query(
      "SELECT product_id, warehouse_id, quantity::float AS quantity, COALESCE(qty_alla, 0)::float AS qty_alla, is_reject, presentation, sack_weight_lb, empaque, sack_id FROM selection_batch_outputs WHERE batch_id = $1",
      [b.id]
    )).rows as Array<{ product_id: string; warehouse_id: string; quantity: number; qty_alla: number; sack_id: string | null; is_reject: boolean }>;
    const alla = (await tx.query("SELECT id FROM warehouses WHERE external_provider_id = $1", [b.provider_id])).rows[0];
    const label = TYPE_LABEL[b.service_type] ?? "Selección";
    for (const o of salidas) {
      const llego = round3(o.quantity - o.qty_alla);
      try {
        if (llego > 0.0005) {
          await consumeInventoryFIFO(tx, { productId: o.product_id, warehouseId: o.warehouse_id, accionistaId: accionistaId!, quantity: llego,
            referenceType: "selection_batch_reabierto", referenceId: b.id, notes: `${label} ${b.batch_number} reabierto: ${motivo}`, createdBy: userId });
        }
        if (o.qty_alla > 0.0005) {
          if (!alla) throw new ApiError(409, "No se encontró la bodega «Allá» del proveedor.");
          await consumeInventoryFIFO(tx, { productId: o.product_id, warehouseId: alla.id, accionistaId: accionistaId!, quantity: round3(o.qty_alla),
            referenceType: "selection_batch_reabierto", referenceId: b.id, notes: `${label} ${b.batch_number} reabierto: ${motivo}`, createdBy: userId });
        }
      } catch (e) {
        if (e instanceof ApiError && e.statusCode === 409) {
          throw new ApiError(409, `No se puede reabrir: parte de lo que regresó ya se vendió, se usó o se trajo de «Allá» (${e.message}). Anula primero esos movimientos.`);
        }
        throw e;
      }
      // Sacos propios del socio que se descontaron al recibir: vuelven a su inventario.
      if (o.sack_id && !o.is_reject) {
        const mov = (await tx.query("SELECT cantidad FROM sack_movements WHERE ref_selection = $1 AND sack_id = $2 AND movement = 'SALIDA' ORDER BY created_at DESC LIMIT 1", [b.id, o.sack_id])).rows[0];
        if (mov) {
          await tx.query("UPDATE sack_inventory SET stock = stock + $2, updated_at = now() WHERE id = $1", [o.sack_id, mov.cantidad]);
          await tx.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_selection) VALUES ($1, 'ENTRADA', $2, $3, $4)",
            [o.sack_id, mov.cantidad, `${label} ${b.batch_number} reabierto: vuelven los sacos`, b.id]);
        }
      }
    }
    await tx.query(
      "INSERT INTO selection_batch_reaperturas (batch_id, motivo, salidas, output_qq, created_by) VALUES ($1, $2, $3::jsonb, $4, $5)",
      [b.id, motivo, JSON.stringify(salidas), b.output_qq, userId]
    );
    await tx.query("DELETE FROM selection_batch_outputs WHERE batch_id = $1", [b.id]);
    const upd = await tx.query(
      "UPDATE selection_batches SET status = 'IN_PROCESS', output_qq = 0, merma_qq = 0, finished_at = NULL WHERE id = $1 RETURNING *", [b.id]
    );
    return upd.rows[0];
  });
  res.json(result);
}));
