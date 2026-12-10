import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { getMatrizId } from "../../services/matriz.js";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { exigirCajaAbiertaDelAccionista, fechaValidaDeCaja, medioParaCaja } from "../../services/caja.js";
import { cambiarFechaDeMovimiento } from "../../services/fecha-movimiento.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { round2 } from "../../utils/rice-formulas.js";
import { bajarPayableHermanaSinCaja, espejarAbonoEnContraparte } from "../../services/cuentas-vinculadas.js";
import { requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { anularCruce, aplicarCruce, listarCruces, resumenCruce } from "../../services/cruce-socios.js";
import { pagarCuentasEnGrupo } from "./cash.js";
import { registrarPrestamoPersona } from "../../services/prestamo-persona.js";
import { abonarPilada, saldoAFavorPilada } from "../../services/abono-pilada.js";
import { registrarCobroEnBanco } from "../../services/pagado-con-banco.js";
import { confirmarPagoDeVenta } from "../../services/venta-por-confirmar.js";
import { hoyEc } from "../../utils/fechas.js";

export const receivableRouter = Router();

// GET cuentas por cobrar pendientes
/** Por Cobrar vigentes de un accionista, con el nombre de quien debe (también las usa la Caja del día). */
export async function listarPorCobrar(db: { query: typeof pool.query }, accionistaId: string | null | undefined, opts: { todas?: boolean } = {}) {
  const result = await db.query(
    `SELECT ar.*,
            -- Nombre de QUIEN DEBE, resuelto según el origen de la cuenta:
            --  · venta            -> el cliente (customers)
            --  · traspaso de lote -> el accionista que recibió el lote
            --  · servicio pilado  -> el socio cliente (pilado_services)
            --  · cobro de matriz  -> el socio (matriz_service_charges)
            --  · cargo por sacos  -> el socio (matriz_packaging_charges)
            -- Antes estas cuentas salían sin nombre y se veían como "—".
            -- fr: cliente de servicio (agricultor) para pilado maquila y solo-secado.
            -- soc_ret: socio operativo responsable de una retención de báscula →
            -- así TODAS las retenciones de un socio se agrupan en su única tarjeta.
            -- 🚜 Lo que Transporte le debe (gastos que pagó la caja por ella): una sola tarjeta con el detalle adentro.
            COALESCE(CASE WHEN ar.reference_type = 'campo_cxp' THEN 'Transporte y Cosechadora' END,
                     par.name, c.full_name, dest.name, ps_acc.name, ps.client_name,
                     msc_acc.name, mpc_acc.name, soc_ret.name, fr.full_name) AS customer_name,
            -- Deuda entre socios / Matriz (se espeja con la Por Pagar del otro).
            (ar.reference_type IN ('fomento_cruce', 'retencion_matriz', 'packaging_charge', 'pilado_service', 'lot_transfer', 'service_charge', 'saldo_inicial_socio', 'compra_producto_socio', 'cobro_por_socio', 'pago_por_socio', 'anticipo_pilado')
              OR lt.id IS NOT NULL OR ps.client_accionista_id IS NOT NULL OR msc.id IS NOT NULL OR mpc.id IS NOT NULL) AS entre_socios,
            c.phone     AS customer_phone,
            s.sale_number,
            -- Rendimiento del lote (subproductos entregados al cliente), en QQ.
            -- Solo existe cuando el lote fue pilado (produccion). QQ = kg / 45.359237.
            ROUND((py.white_rice_kg      / 45.359237)::numeric, 2)::float AS rinde_flor_qq,
            ROUND((py.broken_rice_kg     / 45.359237)::numeric, 2)::float AS rinde_medio_qq,
            ROUND((py.fine_broken_rice_kg/ 45.359237)::numeric, 2)::float AS rinde_fino_qq,
            ROUND((py.bran_kg            / 45.359237)::numeric, 2)::float AS rinde_polvillo_qq
     FROM accounts_receivable ar
     LEFT JOIN customers c ON c.id = ar.customer_id
     LEFT JOIN farmers fr  ON fr.id = ar.farmer_id
     LEFT JOIN sales s     ON s.id = ar.sale_id
     LEFT JOIN lot_transfers lt ON lt.receivable_id = ar.id
     LEFT JOIN accionistas dest ON dest.id = lt.to_accionista_id
     LEFT JOIN pilado_services ps ON ps.receivable_id = ar.id
     LEFT JOIN accionistas ps_acc ON ps_acc.id = ps.client_accionista_id
     LEFT JOIN matriz_service_charges msc ON msc.receivable_id = ar.id
     LEFT JOIN accionistas msc_acc ON msc_acc.id = msc.client_accionista_id
     LEFT JOIN matriz_packaging_charges mpc ON mpc.receivable_id = ar.id
     LEFT JOIN accionistas mpc_acc ON mpc_acc.id = mpc.client_accionista_id
     LEFT JOIN liquidations liq_ret ON ar.reference_type = 'retencion_matriz' AND liq_ret.id = ar.reference_id
     LEFT JOIN accionistas soc_ret ON soc_ret.id = liq_ret.accionista_id
     LEFT JOIN LATERAL (
       SELECT a.name FROM accounts_payable h JOIN accionistas a ON a.id = h.accionista_id
        WHERE ar.reference_type IN ('fomento_cruce', 'saldo_inicial_socio', 'compra_producto_socio', 'cobro_por_socio', 'pago_por_socio', 'anticipo_pilado')
          AND h.reference_type = ar.reference_type AND h.reference_id = ar.reference_id
          AND h.accionista_id IS DISTINCT FROM ar.accionista_id
        LIMIT 1
     ) par ON true
     LEFT JOIN LATERAL (
       SELECT py0.white_rice_kg, py0.broken_rice_kg, py0.fine_broken_rice_kg, py0.bran_kg
       FROM production_yields py0
       WHERE py0.lot_id = ps.lot_id
       ORDER BY py0.created_at DESC
       LIMIT 1
     ) py ON true
     WHERE ${opts.todas ? "TRUE" : "ar.status IN ('CONFIRMED','PARTIAL') AND ar.balance > 0"}
       AND ar.accionista_id = $1
     ORDER BY ar.created_at DESC`,
    [accionistaId]
  );
  return result.rows;
}

receivableRouter.get("/", asyncRoute(async (req, res) => {
  res.json(await listarPorCobrar(pool, (req as AuthenticatedRequest).accionistaId));
}));

// ── CRUCE DE CUENTAS ENTRE ACCIONISTAS ───────────────────────────────────────
// La Matriz le debe a un socio y el socio a la Matriz: se compensa sin mover caja (ver services/cruce-socios.ts).
const contexto = (req: unknown) => {
  const r = req as AuthenticatedRequest;
  if (!r.accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  return { accionistaId: r.accionistaId, userId: r.user?.id ?? null };
};
receivableRouter.get("/cruce-socios/resumen", asyncRoute(async (req, res) => {
  const { accionistaId } = contexto(req);
  const { contraparte_id } = z.object({ contraparte_id: z.string().uuid() }).parse(req.query);
  const client = await pool.connect();
  try { res.json(await resumenCruce(client, accionistaId, contraparte_id)); } finally { client.release(); }
}));
receivableRouter.get("/cruce-socios", asyncRoute(async (req, res) => {
  const { accionistaId } = contexto(req);
  res.json(await listarCruces(pool, accionistaId));
}));
receivableRouter.post("/cruce-socios", asyncRoute(async (req, res) => {
  const { accionistaId, userId } = contexto(req);
  const body = z.object({
    contraparte_id: z.string().uuid(),
    monto: z.number().positive().max(10_000_000).optional(),
    nota: z.string().trim().max(300).optional()
  }).parse(req.body);
  const out = await inTransaction((client) => aplicarCruce(client, {
    accionistaId, contraparteId: body.contraparte_id, monto: body.monto, nota: body.nota ?? null, userId
  }));
  res.status(201).json(out);
}));
receivableRouter.post("/cruce-socios/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const { accionistaId } = contexto(req);
  const { motivo } = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  await inTransaction((client) => anularCruce(client, String(req.params.id), accionistaId, motivo));
  res.json({ ok: true });
}));

// GET historial completo (incluye pagadas)
receivableRouter.get("/history", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(
    `SELECT ar.*,
            c.full_name AS customer_name,
            s.sale_number
     FROM accounts_receivable ar
     LEFT JOIN customers c ON c.id = ar.customer_id
     LEFT JOIN sales s     ON s.id = ar.sale_id
     WHERE ar.accionista_id = $1
     ORDER BY ar.created_at DESC
     LIMIT 200`,
    [accionistaId]
  );
  res.json(result.rows);
}));

// Baja el saldo de la cuenta POR PAGAR hermana (si existe) SIN mover caja: el
// cruce se pagó con producto, no con efectivo. Mantiene los libros sincronizados
// cuando la deuda es entre socios y avisa al que debía (ver cuentas-vinculadas).
async function bajarPayableHermana(client: import("pg").PoolClient, receivableId: string, abono: number): Promise<void> {
  await bajarPayableHermanaSinCaja(client, receivableId, abono, "compra de producto cruzada con tu deuda");
}

// POST comprar producto/subproducto a un cliente y CRUZARLO contra su deuda de
// servicio (CxC). No mueve caja: el pago es en especie. Efectos:
//   1) Abono/nota de crédito sobre las cuentas por cobrar indicadas del cliente
//      (más antiguas primero). Si el monto cubre todo y sobra, el excedente queda
//      como CRÉDITO A FAVOR del cliente (cuenta por pagar de la matriz).
//   2) Ingreso del producto al inventario del socio/matriz COMPRADOR.
receivableRouter.post("/comprar-producto", asyncRoute(async (req, res) => {
  const provider = (req as AuthenticatedRequest).accionistaId ?? null;
  if (!provider) throw new ApiError(400, "Selecciona un accionista.");
  // Nuevo contrato: `items` = varias líneas [{product_id, quintals, price_per_qq}].
  // Retrocompat: si llegan los campos sueltos (product_id/quintals/price_per_qq),
  // se tratan como una sola línea. Se genera UNA compra (varios ingresos de
  // inventario) y UN SOLO cruce de CxC por el gran total.
  const lineItemSchema = z.object({
    product_id: z.string().uuid(),
    quintals: z.number().positive(),
    price_per_qq: z.number().nonnegative()
  });
  const body = z.object({
    buyer_accionista_id: z.string().uuid(),
    items: z.array(lineItemSchema).optional(),
    product_id: z.string().uuid().optional(),
    quintals: z.number().positive().optional(),
    price_per_qq: z.number().nonnegative().optional(),
    receivable_ids: z.array(z.string().uuid()).min(1),
    // Nombre del beneficiario (cliente) tal como lo agrupa Por Cobrar: se usa para
    // que el crédito a favor en CxP quede a nombre del agricultor, no genérico.
    cliente_nombre: z.string().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const lineas = (body.items && body.items.length > 0)
    ? body.items
    : (body.product_id && body.quintals != null && body.price_per_qq != null
        ? [{ product_id: body.product_id, quintals: body.quintals, price_per_qq: body.price_per_qq }]
        : []);
  if (lineas.length === 0) throw new ApiError(400, "Agrega al menos un ítem a comprar.");

  // Gran total = suma de subtotales (cantidad × precio) de todas las líneas.
  const monto = round2(lineas.reduce((s, it) => s + round2(round2(it.quintals) * it.price_per_qq), 0));
  if (monto <= 0) throw new ApiError(400, "El monto total debe ser mayor a 0 (revisa cantidades y precios).");

  const result = await inTransaction(async (client) => {
    const buyer = await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [body.buyer_accionista_id]);
    if (!buyer.rowCount) throw new ApiError(404, "Socio/Matriz comprador no encontrado o inactivo.");

    // Cuentas por cobrar del cliente a cruzar: solo las del proveedor activo con
    // saldo, de más antigua a más nueva.
    const cuentas = await client.query(
      `SELECT id, farmer_id, customer_id, balance, description
       FROM accounts_receivable
       WHERE id = ANY($1::uuid[]) AND accionista_id = $2 AND balance > 0
       ORDER BY created_at ASC
       FOR UPDATE`,
      [body.receivable_ids, provider]
    );

    // UN SOLO cruce por el GRAN TOTAL contra las deudas del cliente.
    let restante = monto;
    let aplicado = 0;
    const afectadas: string[] = [];
    for (const c of cuentas.rows) {
      if (restante <= 0.001) break;
      const saldo = Number(c.balance);
      const abono = round2(Math.min(restante, saldo));
      if (abono <= 0.001) continue;
      const nuevo = round2(saldo - abono);
      await client.query(
        "UPDATE accounts_receivable SET balance = $2, status = $3 WHERE id = $1",
        [c.id, nuevo, nuevo < 0.01 ? "PAID" : "PARTIAL"]
      );
      await bajarPayableHermana(client, c.id, abono);
      restante = round2(restante - abono);
      aplicado = round2(aplicado + abono);
      afectadas.push(c.id);
    }

    // Ingreso al inventario del comprador: UN movimiento POR CADA ítem (Kardex).
    const nombresProductos: string[] = [];
    let qqTotal = 0;
    for (const it of lineas) {
      const prod = await client.query("SELECT id, code, name, product_type, unit FROM products WHERE id = $1 AND is_active = true", [it.product_id]);
      if (!prod.rowCount) throw new ApiError(404, "Producto no encontrado o inactivo.");
      const product = prod.rows[0];
      const qq = round2(it.quintals);
      const subtotal = round2(qq * it.price_per_qq);
      const whType = product.product_type === "RAW_MATERIAL" ? "RAW_MATERIAL" : "FINISHED_GOODS";
      const wh = await client.query("SELECT id FROM warehouses WHERE type = $1 AND is_active = true ORDER BY name ASC LIMIT 1", [whType]);
      if (!wh.rowCount) throw new ApiError(400, `No existe una bodega de tipo ${whType}. Créala en Inventario.`);
      await client.query(
        `INSERT INTO inventory_movements
         (product_id, warehouse_id, movement, quantity, unit, reference_type, ownership, cost_unit, total_cost, notes, created_by, accionista_id)
         VALUES ($1, $2, 'IN', $3, $4, 'compra_producto_cxc', 'OWNED', $5, $6, $7, $8, $9)`,
        [product.id, wh.rows[0].id, qq, product.unit, round2(it.price_per_qq), subtotal,
         `Compra de ${qq} QQ de ${product.name} cruzada contra CxC (parte de un total de $${monto.toFixed(2)})`,
         body.created_by ?? null, body.buyer_accionista_id]
      );
      nombresProductos.push(product.name);
      qqTotal = round2(qqTotal + qq);
    }

    // Excedente = crédito a favor del cliente (cuenta por pagar de la matriz).
    const credito = round2(monto - aplicado);
    let creditoRegistrado = false;
    if (credito > 0.01) {
      const ref = cuentas.rows[0] ?? null;
      // Nombre del BENEFICIARIO (agricultor/cliente): (1) el que manda el front
      // (grupo de Por Cobrar), (2) el farmer del CxC cruzado, (3) el customer del
      // CxC, y como último recurso la descripción del CxC. Nunca "cliente".
      let beneficiario = (body.cliente_nombre ?? "").trim();
      if (!beneficiario && ref?.farmer_id) {
        beneficiario = ((await client.query("SELECT full_name FROM farmers WHERE id = $1", [ref.farmer_id])).rows[0]?.full_name ?? "").trim();
      }
      if (!beneficiario && ref?.customer_id) {
        beneficiario = ((await client.query("SELECT full_name FROM customers WHERE id = $1", [ref.customer_id])).rows[0]?.full_name ?? "").trim();
      }
      if (!beneficiario) beneficiario = (ref?.description as string | null)?.trim() || "Cliente";
      const listaProd = nombresProductos.join(", ");
      // Formato explícito solicitado: "<NOMBRE> - Crédito a favor por excedente…".
      const desc = `${beneficiario} - Crédito a favor por excedente en compra de subproductos${listaProd ? ` (${listaProd})` : ""}`;
      await client.query(
        `INSERT INTO accounts_payable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, $2, 'credito_producto', NULL, $3, $4, $4, 'CONFIRMED')`,
        [provider, ref?.farmer_id ?? null, desc, credito]
      );
      creditoRegistrado = true;
    }

    // El producto se lo quedó OTRO socio/Matriz: ese comprador le debe el valor a quien cobraba
    // (el que cobraba dio por pagada la deuda —y el excedente— a cambio de un producto que no recibió).
    let deudaEntreSocios: { deudor: string; monto: number } | null = null;
    if (body.buyer_accionista_id !== provider) {
      const ref = (await client.query("SELECT gen_random_uuid() AS id")).rows[0].id;
      const prov = (await client.query("SELECT name FROM accionistas WHERE id = $1", [provider])).rows[0]?.name ?? "el socio";
      const detalle = `${qqTotal} QQ de ${nombresProductos.join(", ")} recibidos de ${body.cliente_nombre?.trim() || "un cliente"}`;
      await client.query(
        `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [provider, ref, `${buyer.rows[0].name} se quedó ${detalle} (pago de su deuda contigo)`, monto]
      );
      await client.query(
        `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [body.buyer_accionista_id, ref, `Producto para ti: ${detalle}, que le debían a ${prov}`, monto]
      );
      deudaEntreSocios = { deudor: buyer.rows[0].name, monto };
    }

    return {
      deuda_entre_socios: deudaEntreSocios,
      monto, aplicado, credito_a_favor: credito, credito_registrado: creditoRegistrado,
      cuentas_afectadas: afectadas.length,
      comprador: buyer.rows[0].name,
      producto: nombresProductos.join(", "),
      items: lineas.length,
      quintals: qqTotal
    };
  });

  res.status(201).json(result);
}));

// 📲 Transferencias / cheques de pedidos despachados que el de caja aún no confirma.
// ⏳ Ventas por confirmar (pedido del dueño 2026-12-08): toda venta con plata queda en Por Cobrar del dueño del arroz
// hasta que el encargado confirme si pagó y a qué caja entró. Trae lo que dijo el cajero y los socios con caja.
receivableRouter.get("/por-confirmar", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const ventas = (await pool.query(
    `SELECT ar.id, ar.balance::float AS monto, ar.amount::float AS total, ar.por_confirmar, ar.por_confirmar_desde, ar.description,
            COALESCE(c.full_name, f.full_name) AS cliente, o.order_number, s.sale_number, ar.sale_id,
            ar.pc_efectivo::float AS pc_efectivo, ar.pc_banco::float AS pc_banco, ar.pc_caja_id, ar.pc_dia::text AS pc_dia,
            ca.accionista_id AS caja_de_id, cs.name AS caja_de,
            (SELECT string_agg(p.name || ' ' || round(si.quantity::numeric, 2)::text || ' QQ', ' + ')
               FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id) AS productos
       FROM accounts_receivable ar
       LEFT JOIN customers c ON c.id = ar.customer_id
       LEFT JOIN farmers f ON f.id = ar.farmer_id
       LEFT JOIN sales s ON s.id = ar.sale_id
       LEFT JOIN LATERAL (SELECT order_number FROM sales_orders WHERE receivable_id = ar.id OR (ar.sale_id IS NOT NULL AND sale_id = ar.sale_id) LIMIT 1) o ON true
       LEFT JOIN cash_registers ca ON ca.id = ar.pc_caja_id
       LEFT JOIN accionistas cs ON cs.id = ca.accionista_id
      WHERE ar.accionista_id = $1 AND ar.por_confirmar IS NOT NULL AND ar.status IN ('CONFIRMED', 'PARTIAL') AND ar.balance > 0.005
      ORDER BY COALESCE(ar.pc_dia, ar.por_confirmar_desde::date), ar.por_confirmar_desde`,
    [accionistaId]
  )).rows;
  const socios = (await pool.query(
    `SELECT a.id, a.name, a.tipo, EXISTS (SELECT 1 FROM cash_registers r WHERE r.accionista_id = a.id AND r.status = 'OPEN') AS caja_abierta
       FROM accionistas a WHERE a.is_active = true AND a.tipo IN ('MATRIZ', 'SOCIO') ORDER BY (a.tipo = 'MATRIZ') DESC, a.name`
  )).rows;
  res.json({ ventas, socios });
}));
// ✅ Pagó: entra a la caja del socio que la recibió (por defecto, la de la caja donde se anotó) con su fecha.
receivableRouter.post("/:id/confirmar-pago", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = z.object({
    efectivo: z.number().nonnegative().max(100000000).default(0),
    banco: z.number().nonnegative().max(100000000).default(0),
    recibido_por: z.string().uuid().optional(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.body);
  const out = await inTransaction((client) => confirmarPagoDeVenta(client, auth, cobrarCuentasEnGrupo, {
    arId: String(req.params.id), efectivo: body.efectivo, banco: body.banco, recibidoPor: body.recibido_por ?? null,
    fecha: body.fecha ?? null, hoy: hoyEc()
  }));
  res.json(out);
}));
// 📝 No pagó: deja de estar por confirmar y queda como cualquier cuenta por cobrar (el cliente la debe).
receivableRouter.post("/:id/no-llego", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const r = await pool.query(
    `UPDATE accounts_receivable SET por_confirmar = NULL,
            description = left(REPLACE(REPLACE(COALESCE(description, ''), 'transferencia por confirmar', 'transferencia NO llegó'), 'cheque por confirmar', 'cheque NO llegó')
              || ' · 📝 no pagó: queda por cobrar', 500)
      WHERE id = $1 AND accionista_id = $2 AND por_confirmar IS NOT NULL RETURNING id`,
    [req.params.id, accionistaId]
  );
  if (!r.rowCount) throw new ApiError(404, "Esa cuenta no está por confirmar.");
  res.json({ ok: true });
}));

// POST registrar pago de cuenta por cobrar
receivableRouter.post("/:id/pay", asyncRoute(async (req, res) => {
  const body = z.object({
    amount:           z.number().positive(),
    cash_register_id: z.string().uuid().optional(),
    concepto:         z.string().optional()
  }).parse(req.body);

  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await inTransaction(async (client) => {
    // Solo se cobran cuentas del accionista activo: cada socio con su plata.
    const ar = await client.query(
      "SELECT * FROM accounts_receivable WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionistaId]
    );
    if (!ar.rows[0]) throw new ApiError(404, "Cuenta no encontrada para el accionista seleccionado");
    if (ar.rows[0].reference_type === "campo_cxp") {
      throw new ApiError(409, "Esta cuenta la paga Transporte y Cosechadora: regístralo allá (pago de su Por Pagar) o se descuenta sola con los fletes.");
    }
    // Un abono SIEMPRE entra a una caja abierta: sin caja bajaba la deuda y el dinero no aparecía en ningún lado.
    if (!body.cash_register_id) throw new ApiError(400, "Abre una caja para registrar el abono: el dinero tiene que entrar a una caja.");
    await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);

    const current = Number(ar.rows[0].balance);
    if (body.amount > current + 0.01) {
      throw new ApiError(409, `El monto ($${body.amount}) supera el saldo pendiente ($${current.toFixed(2)})`);
    }

    const newBalance = Math.max(0, round2(current - body.amount));
    const newStatus  = newBalance < 0.01 ? "PAID" : "PARTIAL";

    // Confirmada (o cobrada): ya no está «por confirmar».
    await client.query(
      "UPDATE accounts_receivable SET balance=$2, status=$3, por_confirmar = CASE WHEN $2 < 0.01 THEN NULL ELSE por_confirmar END WHERE id=$1",
      [req.params.id, newBalance, newStatus]
    );

    // Registrar ingreso en caja si hay una abierta
    if (body.cash_register_id) {
      const cust = await client.query(
        `SELECT COALESCE(c.full_name, f.full_name) AS full_name, s.sale_number
         FROM accounts_receivable ar
         LEFT JOIN customers c ON c.id = ar.customer_id
         LEFT JOIN farmers f ON f.id = ar.farmer_id
         LEFT JOIN sales s ON s.id = ar.sale_id
         WHERE ar.id = $1`,
        [req.params.id]
      );
      await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description)
         VALUES ($1,'INCOME','COBRO_CREDITO','accounts_receivable',$2,$3,$4)`,
        [body.cash_register_id, req.params.id, body.amount,
         `Cobro crédito: ${cust.rows[0]?.full_name ?? "cliente"} - ${cust.rows[0]?.sale_number ?? ""}`]
      );
    }

    // Si esta cuenta tiene contraparte (pilado o traspaso entre socios), el
    // abono baja también la POR PAGAR del otro y sale de su caja.
    const espejo = await espejarAbonoEnContraparte(client, {
      desde: "receivable",
      cuentaId: String(req.params.id),
      monto: body.amount,
      descripcion: body.concepto ?? "Abono de cuenta entre accionistas"
    });

    return { paid: body.amount, remaining: newBalance, status: newStatus, espejo };
  });

  res.json(result);
}));

// POST cobrar VARIAS cuentas de un mismo deudor con UN solo ingreso de caja (todo o nada).
// Se aplica de la más antigua a la más nueva. El desglose (cash_movement_cuentas) permite que, si se
// anula el ingreso en Caja, TODAS las cuentas vuelvan a deber lo suyo (y sus espejos entre socios).
//
// COBRO QUE RECIBIÓ OTRO SOCIO (`recibido_por`): el cliente de este socio le depositó a otro (casi siempre a la
// Matriz). El cliente deja de deber aquí, el dinero entra a la caja ABIERTA del que lo recibió (categoría
// COBRO_POR_SOCIO, por defecto al banco) y nace la deuda entre los dos: Por Pagar del que recibió ↔ Por Cobrar
// de este socio (reference_type 'cobro_por_socio', reference_id = el ingreso). Se salda como cualquier deuda
// entre socios. No es venta ni ingreso del que recibió: es dinero ajeno de paso.
// Cobro de varias cuentas (también el que RECIBIÓ OTRO socio): función reutilizable por /pay-group y por el
// cobro con pagos por socio (POST /cobro-y-pagos-por-socio). Va DENTRO de una transacción.
export const cobroGrupoSchema = z.object({
    receivable_ids:   z.array(z.string().uuid()).min(1),
    amount:           z.number().positive().transform(round2),
    cash_register_id: z.string().uuid().optional(),
    concepto:         z.string().max(200).optional(),
    recibido_por:     z.string().uuid().optional(),
    medio_pago:       z.enum(["EFECTIVO", "BANCO"]).optional()
  });
export type CobroGrupo = z.infer<typeof cobroGrupoSchema>;
export async function cobrarCuentasEnGrupo(client: PoolClient, auth: AuthenticatedRequest, body: CobroGrupo) {
  const accionistaId = auth.accionistaId;
  const otroSocio = body.recibido_por && body.recibido_por !== accionistaId ? body.recibido_por : null;

    let cajaId: string;
    let receptor: { id: string; name: string; caja_tipo: string } | null = null;
    if (otroSocio) {
      const acc = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [otroSocio])).rows[0];
      if (!acc) throw new ApiError(404, "El socio que recibió el dinero no existe o está inactivo.");
      if (auth.user?.role_name !== "ADMINISTRADOR") {
        const acceso = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [auth.user?.id ?? null, otroSocio]);
        if (!acceso.rowCount) throw new ApiError(403, `No tienes acceso a la caja de ${acc.name}: pide al administrador que registre este depósito.`);
      }
      const caja = (await client.query(
        "SELECT id, tipo FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [otroSocio]
      )).rows[0];
      if (!caja) throw new ApiError(409, `${acc.name} no tiene la caja abierta: ábrela para registrar el dinero que recibió.`);
      cajaId = caja.id;
      receptor = { id: acc.id, name: acc.name, caja_tipo: caja.tipo };
    } else {
      if (!body.cash_register_id) throw new ApiError(400, "Abre una caja para registrar el cobro: el dinero tiene que entrar a una caja.");
      await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
      cajaId = body.cash_register_id;
    }
    const cuentas = (await client.query(
      `SELECT ar.id, ar.balance, ar.status, ar.description, ar.reference_type, COALESCE(c.full_name, f.full_name) AS nombre
         FROM accounts_receivable ar
         LEFT JOIN customers c ON c.id = ar.customer_id
         LEFT JOIN farmers f ON f.id = ar.farmer_id
        WHERE ar.id = ANY($1::uuid[]) AND ar.accionista_id = $2
        ORDER BY ar.created_at ASC, ar.id
        FOR UPDATE OF ar`,
      [body.receivable_ids, accionistaId]
    )).rows as Array<{ id: string; balance: string; status: string; description: string | null; nombre: string | null }>;
    if (cuentas.length !== new Set(body.receivable_ids).size) {
      throw new ApiError(404, "Alguna cuenta no existe o es de otro accionista. Refresca la pantalla.");
    }
    if (cuentas.some((c) => (c as { reference_type?: string | null }).reference_type === "campo_cxp")) {
      throw new ApiError(409, "Lo que debe Transporte y Cosechadora se registra allá (pago de su Por Pagar) o se descuenta solo con los fletes.");
    }
    const vivas = cuentas.filter((c) => c.status !== "CANCELLED" && Number(c.balance) > 0.005);
    const pendiente = round2(vivas.reduce((s, c) => s + Number(c.balance), 0));
    if (body.amount > pendiente + 0.005) {
      throw new ApiError(409, `El monto ($${body.amount.toFixed(2)}) supera el saldo pendiente ($${pendiente.toFixed(2)})`);
    }

    let restante = body.amount;
    const desglose: Array<{ id: string; monto: number }> = [];
    for (const c of vivas) {
      if (restante <= 0.005) break;
      const abono = round2(Math.min(restante, Number(c.balance)));
      const nuevo = Math.max(0, round2(Number(c.balance) - abono));
      await client.query("UPDATE accounts_receivable SET balance = $2, status = $3, por_confirmar = CASE WHEN $2 < 0.01 THEN NULL ELSE por_confirmar END WHERE id = $1",
        [c.id, nuevo, nuevo < 0.01 ? "PAID" : "PARTIAL"]);
      desglose.push({ id: c.id, monto: abono });
      restante = round2(restante - abono);
    }

    const nombre = vivas[0]?.nombre ?? vivas[0]?.description ?? "cliente";
    const dueno = receptor
      ? (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "el socio"
      : null;
    const mov = receptor
      ? await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio)
         VALUES ($1, 'INCOME', 'COBRO_POR_SOCIO', 'accounts_receivable', $2, $3, $4, $5) RETURNING id`,
        [cajaId, desglose[0].id, body.amount,
         `Cobro de ${nombre} para ${dueno} (se lo debes)${desglose.length > 1 ? ` · ${desglose.length} cuentas` : ""}`,
         medioParaCaja(receptor.caja_tipo, body.medio_pago ?? "BANCO")])
      : await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description)
         VALUES ($1, 'INCOME', 'COBRO_CREDITO', 'accounts_receivable', $2, $3, $4) RETURNING id`,
        [cajaId, desglose[0].id, body.amount,
         `Cobro crédito: ${nombre}${desglose.length > 1 ? ` (${desglose.length} cuentas)` : ""}`]);
    // 💳 Transferencia que llegó a la cuenta de un socio con caja de solo EFECTIVO (la Matriz): sin esto entraba a la gaveta
    // (caso KATTYA RIVAS 02/12: $120 por transferencia sumados al efectivo de CEYRO). Igual que el cobro de fomento.
    if (receptor && receptor.caja_tipo === "EFECTIVO" && (body.medio_pago ?? "BANCO") === "BANCO") {
      await registrarCobroEnBanco(client, {
        cajaId, ingresoId: String(mov.rows[0].id), monto: body.amount,
        concepto: `Cobro de ${nombre} para ${dueno}`, userId: auth.user?.id ?? null
      });
    }
    for (const d of desglose) {
      await client.query(
        "INSERT INTO cash_movement_cuentas (cash_movement_id, tabla, cuenta_id, monto) VALUES ($1, 'accounts_receivable', $2, $3)",
        [mov.rows[0].id, d.id, d.monto]
      );
    }
    // Deudas entre socios: cada abono baja también la Por Pagar del otro y sale de su caja.
    const espejos = [];
    for (const d of desglose) {
      const e = await espejarAbonoEnContraparte(client, {
        desde: "receivable", cuentaId: d.id, monto: d.monto,
        descripcion: body.concepto ?? "Abono de cuenta entre accionistas"
      });
      if (e) espejos.push(e);
    }

    // El que recibió el dinero ahora se lo debe a este socio (CxC ↔ CxP espejo, ligadas al ingreso).
    let deudaEntreSocios: { deudor: string; monto: number } | null = null;
    if (receptor) {
      const movId = mov.rows[0].id;
      const cxc = await client.query(
        `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED') RETURNING id`,
        [accionistaId, movId, `${receptor.name} recibió el pago de ${nombre}${body.concepto ? ` · ${body.concepto}` : ""}`, body.amount]
      );
      const cxp = await client.query(
        `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED') RETURNING id`,
        [receptor.id, movId, `Recibiste el pago de ${nombre}, cliente de ${dueno}${body.concepto ? ` · ${body.concepto}` : ""}`, body.amount]
      );
      await notificar(client, {
        accionistaId: receptor.id, tipo: "PAGO",
        titulo: `Entró un pago para ${dueno}`,
        mensaje: `${nombre} te depositó ${dinero(body.amount)} que eran para ${dueno}. Quedó en tu caja y en tu Por Pagar a ${dueno}.`,
        monto: body.amount, referenciaTipo: "accounts_payable", referenciaId: cxp.rows[0].id
      });
      await notificar(client, {
        accionistaId, titulo: `${receptor.name} recibió un pago tuyo`,
        mensaje: `${nombre} pagó ${dinero(body.amount)} a ${receptor.name}. Tu cliente ya no lo debe; ahora te lo debe ${receptor.name} (Por Cobrar).`,
        monto: body.amount, referenciaTipo: "accounts_receivable", referenciaId: cxc.rows[0].id
      });
      deudaEntreSocios = { deudor: receptor.name, monto: body.amount };
    }
    return { paid: body.amount, cuentas: desglose.length, remaining: round2(pendiente - body.amount), espejos, deuda_entre_socios: deudaEntreSocios };
}

// 💈 Abono por pilada de un socio (services/abono-pilada.ts): paga lo que debe de pilada y lo que pase queda a su favor.
receivableRouter.get("/abono-pilada/:socioId", asyncRoute(async (req, res) => {
  const matrizId = await getMatrizId();
  const socioId = z.string().uuid().parse(req.params.socioId);
  const debe = (await pool.query(
    `SELECT COALESCE(SUM(ar.balance), 0)::float AS s FROM accounts_receivable ar JOIN pilado_services ps ON ps.receivable_id = ar.id
      WHERE ar.accionista_id = $1 AND ps.client_accionista_id = $2 AND ar.reference_type = 'pilado_service' AND ar.status <> 'CANCELLED'`,
    [matrizId, socioId]
  )).rows[0].s;
  res.json({ debe: round2(Number(debe)), a_favor: await saldoAFavorPilada(pool, socioId) });
}));
receivableRouter.post("/abono-pilada", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = z.object({
    socio_id: z.string().uuid(),
    monto: z.number().positive().max(10_000_000),
    cash_register_id: z.string().uuid(),
    medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
    nota: z.string().trim().max(200).optional()
  }).parse(req.body);
  res.status(201).json(await inTransaction((client) => abonarPilada(client, auth,
    { socioId: body.socio_id, monto: body.monto, cashRegisterId: body.cash_register_id, medio: body.medio, nota: body.nota ?? null },
    (ids, monto) => cobrarCuentasEnGrupo(client, auth, { receivable_ids: ids, amount: round2(monto), cash_register_id: body.cash_register_id, concepto: `Abono por pilada${body.nota ? ` · ${body.nota}` : ""}`, medio_pago: body.medio })
  )));
}));

receivableRouter.post("/pay-group", asyncRoute(async (req, res) => {
  // 📅 Cobro de otro día (dueño 2026-12-10: «en un lado sí se puede y en otro no»): igual que el pago en Por Pagar.
  const { fecha, ...body } = cobroGrupoSchema.extend({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  res.json(await inTransaction(async (client) => {
    const propia = !body.recibido_por || body.recibido_por === auth.accionistaId;
    if (fecha && fecha !== hoyEc() && !(propia && body.cash_register_id)) throw new ApiError(400, "Para poner otra fecha, el cobro tiene que entrar a esta caja.");
    const fechaMov = propia && body.cash_register_id ? await fechaValidaDeCaja(client, body.cash_register_id, fecha) : null;
    const r = await cobrarCuentasEnGrupo(client, auth, body);
    if (fechaMov) {
      const mid = (await client.query(
        "SELECT id FROM cash_movements WHERE cash_register_id = $1 AND created_at = now() AND reversal_of IS NULL ORDER BY id LIMIT 1", [body.cash_register_id]
      )).rows[0]?.id as string | undefined;
      if (mid) await cambiarFechaDeMovimiento(client, { id: mid, accionistaId: auth.accionistaId, fecha: fechaMov, hoy: hoyEc() });
    }
    return r;
  }));
}));

// 🏦 «Llegó a la Matriz» (pedido del dueño 2026-11-09): la transferencia de un pedido de un socio llegó a la cuenta de la
// Matriz y no a la del socio. En un paso: deja de estar por confirmar, el cliente deja de deber, el dinero entra a la caja
// abierta de la Matriz (banco) y la Matriz queda debiéndoselo al socio (cobro_por_socio, igual que «¿Quién recibió el
// dinero? · Le depositaron a…» en Por Cobrar).
// 💸 Préstamo a una persona (sin interés, no es fomento): Por Cobrar del que presta; el dinero sale de su caja o de la
// de otro socio que lo puso (services/prestamo-persona.ts).
receivableRouter.post("/prestamo-persona", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = z.object({
    persona: z.string().trim().max(160).default(""),
    customer_id: z.string().uuid().optional(),
    monto: z.number().positive().max(10_000_000),
    medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
    pagado_por: z.string().uuid().optional(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    nota: z.string().trim().max(200).optional(),
    // 👷 Anticipo al personal: va a la carpeta «Anticipos al personal» de Por Cobrar.
    anticipo: z.boolean().optional()
  }).parse(req.body);
  if (!auth.accionistaId) throw new ApiError(400, "Elige el accionista que presta.");
  const out = await inTransaction((client) => registrarPrestamoPersona(client, req, {
    prestaId: auth.accionistaId!, persona: body.persona, customerId: body.customer_id ?? null, monto: body.monto,
    medio: body.medio ?? null, pagadoPor: body.pagado_por ?? null, fecha: body.fecha ?? null, nota: body.nota ?? null, userId: auth.user?.id ?? null,
    anticipo: body.anticipo === true
  }));
  res.status(201).json(out);
}));

receivableRouter.post("/:id/llego-a-matriz", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction(async (client) => {
    const matrizId = await getMatrizId(client);
    if (!matrizId) throw new ApiError(409, "No hay una Matriz configurada.");
    if (matrizId === auth.accionistaId) throw new ApiError(409, "Esta cuenta ya es de la Matriz: usa «✅ Llegó».");
    const ar = (await client.query(
      `SELECT id, balance::float AS balance, por_confirmar FROM accounts_receivable
        WHERE id = $1 AND accionista_id = $2 AND por_confirmar IS NOT NULL AND status IN ('CONFIRMED', 'PARTIAL') FOR UPDATE`,
      [req.params.id, auth.accionistaId]
    )).rows[0] as { id: string; balance: number; por_confirmar: string } | undefined;
    if (!ar) throw new ApiError(404, "Esa cuenta no está por confirmar.");
    if (!(ar.balance > 0.005)) throw new ApiError(409, "Esa cuenta ya no tiene saldo.");
    await client.query(
      `UPDATE accounts_receivable SET por_confirmar = NULL,
              description = REPLACE(REPLACE(description, 'transferencia por confirmar', 'transferencia llegó a la Matriz'), 'cheque por confirmar', 'cheque llegó a la Matriz')
        WHERE id = $1`, [ar.id]);
    return cobrarCuentasEnGrupo(client, auth, {
      receivable_ids: [ar.id], amount: Math.round(ar.balance * 100) / 100, recibido_por: matrizId, medio_pago: "BANCO",
      concepto: ar.por_confirmar === "CHECK" ? "Cheque del pedido que llegó a la Matriz" : "Transferencia del pedido que llegó a la Matriz"
    });
  });
  res.json(out);
}));

// ── COBRO RECIBIDO POR OTRO SOCIO + PAGOS QUE HIZO CON ESA PLATA (un solo paso) ──────────────────────
// Caso real: el cliente de un socio (el que vendió, el que registra) le transfiere a OTRO socio, y ese otro
// con esa plata paga deudas del que vendió (cáscara a agricultores, cosecha/transporte, proveedores).
//  1) Cobro: baja la Por Cobrar del cliente, entra a la caja del que recibió (banco) y nace «el que recibió
//     le debe al que vendió» (cobro_por_socio).
//  2) Cada pago: baja la deuda del que vendió, sale de la caja del que recibió y se DESCUENTA de lo anterior
//     (cruces_entre_socios); si pagó más de lo que recibió, la diferencia queda como «el que vendió le debe»
//     (pago_por_socio). Todo en UNA transacción: se guarda completo o nada.
receivableRouter.post("/cobro-y-pagos-por-socio", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = z.object({
    receivable_ids: z.array(z.string().uuid()).min(1),
    amount: z.number().positive().transform(round2),
    recibido_por: z.string().uuid(),
    medio_pago: z.enum(["EFECTIVO", "BANCO"]).default("BANCO"),
    concepto: z.string().max(200).optional(),
    pagos: z.array(z.object({
      payable_ids: z.array(z.string().uuid()).min(1),
      amount: z.number().positive().transform(round2)
    })).max(30).default([]),
    // Lo que este socio le DEBE al que recibió el dinero se descuenta con esa misma plata (cruce, sin mover caja):
    // p. ej. el cliente de STALYN le depositó a ROVINSON y STALYN le debía a ROVINSON.
    cruzar_con_receptor: z.number().positive().transform(round2).optional()
  }).parse(req.body);
  if (body.recibido_por === auth.accionistaId) throw new ApiError(400, "Elige el socio que recibió el dinero (no tú).");
  const out = await inTransaction(async (client) => {
    const cobro = await cobrarCuentasEnGrupo(client, auth, {
      receivable_ids: body.receivable_ids, amount: body.amount, recibido_por: body.recibido_por,
      medio_pago: body.medio_pago, concepto: body.concepto
    });
    let descontado = 0, deudaNueva = 0, pagado = 0;
    for (const p of body.pagos) {
      const r = await pagarCuentasEnGrupo(client, auth, {
        payable_ids: p.payable_ids, amount: p.amount, pagado_por: body.recibido_por, medio_pago: body.medio_pago
      });
      pagado = round2(pagado + r.paid);
      descontado = round2(descontado + (r.pago_por_socio?.descontado ?? 0));
      deudaNueva = round2(deudaNueva + (r.pago_por_socio?.deuda_nueva ?? 0));
    }
    let cruzado = 0;
    if (body.cruzar_con_receptor) {
      const c = await aplicarCruce(client, {
        accionistaId: String(auth.accionistaId), contraparteId: body.recibido_por, monto: body.cruzar_con_receptor,
        nota: `Con el pago del cliente que recibió (${body.concepto ?? "cobro recibido por otro socio"})`, userId: auth.user?.id ?? null
      });
      cruzado = c.monto;
    }
    const receptor = (await client.query("SELECT name FROM accionistas WHERE id = $1", [body.recibido_por])).rows[0]?.name ?? "el socio";
    // Saldo TOTAL entre los dos después de la operación (todas sus deudas enlazadas, no solo esta).
    const saldo = await resumenCruce(client, String(auth.accionistaId), body.recibido_por);
    return {
      cobrado: cobro.paid, pagado, receptor, descontado, deuda_nueva: deudaNueva, cruzado,
      el_receptor_te_debe: saldo.total_me_debe,
      tu_le_debes: saldo.total_le_debo,
      se_puede_cruzar: saldo.maximo
    };
  });
  res.status(201).json(out);
}));
