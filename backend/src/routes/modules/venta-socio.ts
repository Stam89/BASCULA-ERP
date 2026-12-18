// 🤝 VENTA A OTRO SOCIO (pedido del dueño 2026-12-18: «un socio quiere vender unos de sus productos a otro socio»:
// cualquier producto, entra al stock del que compra y sale del que vende, se paga de cualquier modo, entre todos los del
// ERP, «directamente de venta a detalle»).
// · Es una VENTA del que vende: Historial de ventas, su resultado del mes y su salida de inventario.
// · Entra al inventario del que compra, en la misma bodega y al precio de la venta (Kardex «Compra a socio»).
// · Deja la deuda entre los dos (Por Cobrar del que vende ↔ Por Pagar del que compra, «compra_producto_socio»).
// · Si pagó ahora (todo o una parte, efectivo o transferencia): sale de la caja del que compra, entra a la del que vende
//   y baja esa deuda. Es plata entre socios: ni gasto ni ingreso de caja (la venta ya cuenta como venta).
// · Lo que quedó debiendo se ve en la hoja de la caja del que vende; se paga después desde Por Pagar o «Cruzar cuentas».
// · El arroz en cáscara va por lote: se pasa con «🔄 Transferir lote» en Inventario.
// Va montado en /sales/a-socio: usa los permisos de Ventas / Caja › Venta detalle.
import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { avisarSobregiro, exigirCajaAbiertaDelAccionista, fechaValidaDeCaja } from "../../services/caja.js";
import { pasarLoDeAhoraA } from "../../services/fecha-movimiento.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { round2 } from "../../utils/rice-formulas.js";
import { hoyEc } from "../../utils/fechas.js";
import { crearVenta } from "./sales.js";
import { anularVentaCompleta } from "./caja-dia-anular.js";

export const ventaSocioRouter = Router();

export const ventaSocioSchema = z.object({
  /** Caja abierta del que vende (la de esta pantalla). */
  cash_register_id: z.string().uuid(),
  comprador_id: z.string().uuid(),
  items: z.array(z.object({
    product_id: z.string().uuid(),
    warehouse_id: z.string().uuid(),
    quantity_qq: z.number().positive().max(100000),
    precio_qq: z.number().positive().max(100000)
  })).min(1).max(20),
  /** Cuánto pagó ahora (0 = queda debiendo todo). */
  pagado: z.number().nonnegative().max(100000000).default(0),
  medio: z.enum(["EFECTIVO", "BANCO"]).default("EFECTIVO"),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  nota: z.string().trim().max(200).optional()
});
export type VentaSocioEntrada = z.infer<typeof ventaSocioSchema>;

const qq = (n: number) => `${round2(n).toFixed(2)} QQ`;

/** «Arrocillo 3/4 2.50 QQ + Producto 0.11 2.00 QQ». Lógica pura. */
export function detalleVentaSocio(lineas: Array<{ nombre: string; quantity_qq: number }>): string {
  return lineas.map((l) => `${l.nombre} ${qq(l.quantity_qq)}`).join(" + ");
}

/** Lo que pagó ahora no puede pasar del total; lo que falta queda debiendo. Lógica pura. */
export function repartoPago(total: number, pagado: number): { pagado: number; debe: number } | string {
  const p = round2(pagado), t = round2(total);
  if (p > t + 0.005) return `Pagó ${dinero(p)}, pero la venta es de ${dinero(t)}.`;
  return { pagado: p, debe: round2(Math.max(0, t - p)) };
}

/** El que compra también tiene sus cierres de mes: lo cerrado no se mueve. */
async function exigirMesAbierto(client: PoolClient, socio: { id: string; name: string }, fecha: string): Promise<void> {
  const [anio, mes] = fecha.split("-").map(Number);
  const cerrado = await client.query("SELECT 1 FROM cierres_mes WHERE accionista_id = $1 AND anio = $2 AND mes = $3 AND anulado_at IS NULL LIMIT 1", [socio.id, anio, mes]);
  if (cerrado.rowCount) throw new ApiError(409, `El mes de ${socio.name} ya tiene su cierre: para registrar o anular algo ahí, primero anula el cierre.`);
}

async function tieneAcceso(client: PoolClient, req: AuthenticatedRequest, accionistaId: string): Promise<boolean> {
  if (req.user?.role_name === "ADMINISTRADOR") return true;
  return !!(await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [req.user?.id ?? null, accionistaId])).rowCount;
}

/** El cliente de la venta es el socio que compra: un cliente «SOCIO» con su nombre (no sale en la lista de clientes del mostrador). */
async function clienteDelSocio(client: PoolClient, nombre: string): Promise<string> {
  const hay = (await client.query(
    "SELECT id FROM customers WHERE customer_type = 'SOCIO' AND upper(trim(full_name)) = upper(trim($1)) ORDER BY created_at LIMIT 1", [nombre]
  )).rows[0];
  if (hay) return String(hay.id);
  return String((await client.query("INSERT INTO customers (full_name, customer_type) VALUES ($1, 'SOCIO') RETURNING id", [nombre])).rows[0].id);
}

/** Registra la venta entera (va dentro de una transacción). */
export async function venderASocio(client: PoolClient, req: AuthenticatedRequest, body: VentaSocioEntrada) {
  const vendedorId = req.accionistaId;
  if (!vendedorId) throw new ApiError(400, "Elige primero con qué accionista estás trabajando.");
  if (body.comprador_id === vendedorId) throw new ApiError(400, "El que compra tiene que ser otro socio.");
  const caja = await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, vendedorId);
  const socios = (await client.query("SELECT id, name, is_active FROM accionistas WHERE id = ANY($1::uuid[])", [[vendedorId, body.comprador_id]])).rows;
  const vendedor = socios.find((a) => a.id === vendedorId) as { id: string; name: string } | undefined;
  const comprador = socios.find((a) => a.id === body.comprador_id && a.is_active) as { id: string; name: string } | undefined;
  if (!vendedor) throw new ApiError(404, "No se encontró el accionista que vende.");
  if (!comprador) throw new ApiError(404, "Ese socio no existe o está inactivo.");

  const prods = new Map((await client.query("SELECT id, name, product_type FROM products WHERE id = ANY($1::uuid[])", [body.items.map((i) => i.product_id)])).rows.map((p) => [String(p.id), p]));
  const bodegas = new Map((await client.query("SELECT id, name, type FROM warehouses WHERE id = ANY($1::uuid[])", [body.items.map((i) => i.warehouse_id)])).rows.map((w) => [String(w.id), w]));
  const lineas = body.items.map((i) => {
    const p = prods.get(i.product_id), w = bodegas.get(i.warehouse_id);
    if (!p) throw new ApiError(404, "Algún producto ya no existe. Refresca la pantalla.");
    if (p.product_type === "RAW_MATERIAL") {
      throw new ApiError(400, `${p.name} es arroz en cáscara y va por lote: para pasárselo a otro socio usa «🔄 Transferir lote» en Inventario.`);
    }
    if (!w) throw new ApiError(404, "Alguna bodega ya no existe. Refresca la pantalla.");
    if (w.type === "RAW_MATERIAL") throw new ApiError(400, `Elige la bodega donde está ${p.name} (no la de materia prima).`);
    const cantidad = Math.round(i.quantity_qq * 1000) / 1000;
    return { ...i, quantity_qq: cantidad, nombre: String(p.name), externa: w.type === "EXTERNO", total: round2(cantidad * i.precio_qq) };
  });
  const total = round2(lineas.reduce((s, l) => s + l.total, 0));
  const reparto = repartoPago(total, body.pagado);
  if (typeof reparto === "string") throw new ApiError(400, reparto);
  const { pagado, debe } = reparto;
  const detalle = detalleVentaSocio(lineas);
  const nota = body.nota ? ` · «${body.nota}»` : "";

  // 📅 Otro día: vale en las dos cuentas (caja abierta ese día y mes sin cierre).
  const hoy = hoyEc();
  const fecha = body.fecha && body.fecha !== hoy ? body.fecha : null;
  if (fecha) {
    await fechaValidaDeCaja(client, caja.id, fecha);
    await exigirMesAbierto(client, comprador, fecha);
  }

  // 💵 Lo que pagó ahora sale de la caja del que compra (antes de escribir nada: el aviso de sobregiro lo deshace todo).
  let cajaComprador: { id: string; tipo: string } | null = null;
  if (pagado > 0) {
    if (!(await tieneAcceso(client, req, comprador.id))) {
      throw new ApiError(403, `No tienes acceso a la caja de ${comprador.name}: elige «Queda debiendo» y que ${comprador.name} lo pague desde su Por Pagar.`);
    }
    cajaComprador = (await client.query(
      "SELECT id, tipo FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [comprador.id]
    )).rows[0] ?? null;
    if (!cajaComprador) throw new ApiError(409, `${comprador.name} no tiene la caja abierta: ábrela para registrar lo que pagó, o elige «Queda debiendo».`);
    if (body.medio === "EFECTIVO" && (caja.tipo === "BANCO" || cajaComprador.tipo === "BANCO")) {
      throw new ApiError(400, `La caja de ${caja.tipo === "BANCO" ? vendedor.name : comprador.name} es solo de banco: elige «Transferencia».`);
    }
    if (fecha) await fechaValidaDeCaja(client, cajaComprador.id, fecha);
    await avisarSobregiro(client, cajaComprador.id, pagado, req);
  }

  // 🧾 La venta del que vende (su cliente = el socio que compra) y su salida de inventario. Como la venta detalle, la
  // piladora puede quedar en negativo (arroz que se está pilando); lo de «allá» no.
  const venta = await crearVenta(client, vendedorId, {
    customer_id: await clienteDelSocio(client, comprador.name),
    payment_method: "CASH",
    sack_weight_lb: 100,
    created_by: req.user?.id,
    description: `🤝 Venta a ${comprador.name}: ${detalle}`,
    items: lineas.map((l) => ({ product_id: l.product_id, warehouse_id: l.warehouse_id, quantity: l.quantity_qq, unit_price: l.precio_qq }))
  }, { permitirNegativo: !lineas.some((l) => l.externa) });

  // 📦 Entra al inventario del que compra: lo mismo que salió (bodega y peso del saco), al precio de la venta.
  const precio = new Map<string, { qq: number; total: number }>();
  for (const l of lineas) {
    const k = `${l.product_id}:${l.warehouse_id}`;
    const x = precio.get(k) ?? { qq: 0, total: 0 };
    precio.set(k, { qq: x.qq + l.quantity_qq, total: x.total + l.total });
  }
  const salidas = (await client.query(
    `SELECT product_id, warehouse_id, sack_weight_lb, (-SUM(quantity))::float AS qq FROM inventory_movements
      WHERE reference_type = 'sales' AND reference_id = $1 AND movement = 'OUT'
      GROUP BY product_id, warehouse_id, sack_weight_lb`, [venta.id]
  )).rows as Array<{ product_id: string; warehouse_id: string; sack_weight_lb: number | null; qq: number }>;
  for (const s of salidas) {
    const p = precio.get(`${s.product_id}:${s.warehouse_id}`);
    if (!p || !(s.qq > 0)) continue;
    const costo = Math.round((p.total / p.qq) * 10000) / 10000;
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership,
                                        cost_unit, total_cost, notes, created_by, accionista_id, sack_weight_lb)
       VALUES ($1, $2, NULL, 'IN', $3, 'compra_producto_socio', $4, 'OWNED', $5, $6, $7, $8, $9, $10)`,
      [s.product_id, s.warehouse_id, s.qq, venta.id, costo, round2(s.qq * costo), `🤝 Comprado a ${vendedor.name} (venta ${venta.sale_number})`,
       req.user?.id ?? null, comprador.id, s.sack_weight_lb]
    );
  }

  // 🤝 La deuda entre los dos (se salda como cualquier deuda entre socios). Cada lado empieza con el nombre del otro.
  const ar = String((await client.query(
    `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED') RETURNING id`,
    [vendedorId, venta.id, `${comprador.name}: te compró ${detalle} (venta ${venta.sale_number})${nota}`, total]
  )).rows[0].id);
  const ap = String((await client.query(
    `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status, created_by)
     VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED', $5) RETURNING id`,
    [comprador.id, venta.id, `${vendedor.name}: compra de ${detalle} (venta ${venta.sale_number})${nota}`, total, req.user?.id ?? null]
  )).rows[0].id);

  // 💵 Lo que pagó ahora: sale de la caja del que compra, entra a la del que vende y baja la deuda de los dos lados.
  // (Mismo par que deja un pago entre socios: anular cualquiera de las dos filas anula la otra y la deuda vuelve.)
  if (pagado > 0 && cajaComprador) {
    await client.query("SELECT set_config('app.medio_pago', $1, true)", [body.medio]);
    const estado = debe < 0.01 ? "PAID" : "PARTIAL";
    await client.query("UPDATE accounts_payable SET balance = $2, status = $3 WHERE id = $1", [ap, debe, estado]);
    await client.query("UPDATE accounts_receivable SET balance = $2, status = $3 WHERE id = $1", [ar, debe, estado]);
    const egreso = (await client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
       VALUES ($1, 'EXPENSE', 'PAGO_ENTRE_SOCIOS', 'accounts_payable', $2, $3, $4, $5) RETURNING id`,
      [cajaComprador.id, ap, pagado, `🤝 Compra a ${vendedor.name}: ${detalle} (venta ${venta.sale_number})${nota}`, req.user?.id ?? null]
    )).rows[0].id;
    await client.query("INSERT INTO cash_movement_cuentas (cash_movement_id, tabla, cuenta_id, monto) VALUES ($1, 'accounts_payable', $2, $3)", [egreso, ap, pagado]);
    await client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
       VALUES ($1, 'INCOME', 'COBRO_ENTRE_SOCIOS', 'accounts_receivable', $2, $3, $4, $5)`,
      [caja.id, ar, pagado, `🤝 Venta a ${comprador.name}: ${detalle} (venta ${venta.sale_number})${nota}`, req.user?.id ?? null]
    );
  }

  // 📋 En la hoja de la caja del que vende (lo que quedó debiendo; lo pagado ya es su fila de caja).
  await client.query("UPDATE sales SET caja_origen_id = $2, venta_a_cuenta = 'SOCIO', pagado_al_vender = $3 WHERE id = $1", [venta.id, caja.id, pagado]);
  // 📅 Todo queda en ese día: la venta, el inventario de los dos, la deuda y el dinero de las dos cajas.
  if (fecha) await pasarLoDeAhoraA(client, fecha);

  await notificar(client, {
    accionistaId: comprador.id, tipo: "PAGO",
    titulo: `${vendedor.name} te vendió producto`,
    mensaje: `${vendedor.name} te vendió ${detalle} por ${dinero(total)}: ya está en tu inventario.` +
      `${pagado > 0 ? ` Salieron ${dinero(pagado)} de tu caja${body.medio === "BANCO" ? " (transferencia)" : ""}.` : ""}` +
      `${debe > 0.005 ? ` Le debes ${dinero(debe)} (Por Pagar).` : ""}`,
    monto: total, referenciaTipo: "sales", referenciaId: venta.id
  });
  return { id: String(venta.id), sale_number: String(venta.sale_number), total, pagado, debe, vendedor: vendedor.name, comprador: comprador.name, detalle };
}

ventaSocioRouter.post("/", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = ventaSocioSchema.parse(req.body);
  const out = await inTransaction((client) => venderASocio(client, auth, body));
  res.locals.auditResumen = `Venta a otro socio ${out.sale_number}: ${out.vendedor} → ${out.comprador} · ${out.detalle} · ${dinero(out.total)}` +
    ` (pagó ${dinero(out.pagado)}, debe ${dinero(out.debe)})`;
  res.status(201).json(out);
}));

// Las ventas entre socios donde el accionista activo vendió o compró (las más nuevas primero), con lo que se debe hoy.
ventaSocioRouter.get("/", asyncRoute(async (req, res) => {
  const activo = (req as AuthenticatedRequest).accionistaId;
  const q = z.object({ dias: z.coerce.number().int().min(1).max(400).default(60) }).parse(req.query);
  const filas = (await pool.query(
    `SELECT s.id, s.sale_number, ((s.created_at AT TIME ZONE 'America/Guayaquil')::date)::text AS fecha,
            s.accionista_id AS vendedor_id, av.name AS vendedor, ap.accionista_id AS comprador_id, ac.name AS comprador,
            s.total_amount::float AS total, COALESCE(s.pagado_al_vender, 0)::float AS pagado_al_vender, ap.balance::float AS debe,
            COALESCE((SELECT json_agg(json_build_object('producto', p.name, 'qq', si.quantity::float, 'precio', si.unit_price::float,
                                                        'total', si.total::float, 'bodega', w.name) ORDER BY p.name)
                        FROM sale_items si JOIN products p ON p.id = si.product_id LEFT JOIN warehouses w ON w.id = si.warehouse_id
                       WHERE si.sale_id = s.id), '[]'::json) AS lineas
       FROM sales s
       JOIN accounts_payable ap ON ap.reference_type = 'compra_producto_socio' AND ap.reference_id = s.id AND ap.status <> 'CANCELLED'
       JOIN accionistas av ON av.id = s.accionista_id
       JOIN accionistas ac ON ac.id = ap.accionista_id
      WHERE s.venta_a_cuenta = 'SOCIO' AND s.sale_status <> 'CANCELLED'
        AND (s.accionista_id = $1 OR ap.accionista_id = $1)
        AND s.created_at >= now() - ($2::int * interval '1 day')
      ORDER BY s.created_at DESC`,
    [activo ?? null, q.dias]
  )).rows;
  res.json(filas);
}));

// Anular la venta entera (se equivocaron): el producto vuelve al que vendió y sale del que compró, la deuda se anula y lo
// que pagó al llevarla vuelve a su caja. Necesita la clave para corregir.
ventaSocioRouter.post("/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const id = z.string().uuid().parse(req.params.id);
  const { motivo } = z.object({ motivo: z.string().trim().min(3).max(300) }).parse(req.body ?? {});
  const out = await inTransaction(async (client) => {
    const v = (await client.query(
      `SELECT s.id, s.sale_number, s.sale_status, s.venta_a_cuenta, s.accionista_id, s.caja_origen_id,
              ((s.created_at AT TIME ZONE 'America/Guayaquil')::date)::text AS dia
         FROM sales s WHERE s.id = $1 FOR UPDATE`, [id]
    )).rows[0];
    if (!v || v.venta_a_cuenta !== "SOCIO") throw new ApiError(404, "Esa venta a otro socio no existe.");
    if (v.sale_status === "CANCELLED") throw new ApiError(409, "Esa venta ya está anulada.");
    if (!(await tieneAcceso(client, auth, v.accionista_id))) throw new ApiError(403, "No tienes acceso a la cuenta del que vendió.");
    // Con el mes ya cerrado (del que vendió o del que compró) no se toca.
    if (v.caja_origen_id) await fechaValidaDeCaja(client, v.caja_origen_id, v.dia);
    const comprador = (await client.query(
      `SELECT a.id, a.name FROM accounts_payable ap JOIN accionistas a ON a.id = ap.accionista_id
        WHERE ap.reference_type = 'compra_producto_socio' AND ap.reference_id = $1 LIMIT 1`, [v.id]
    )).rows[0] as { id: string; name: string } | undefined;
    if (comprador) await exigirMesAbierto(client, comprador, v.dia);
    await anularVentaCompleta(client, v.id, { user: auth.user, motivo, propia: v.accionista_id, renglonId: null });
    return { ok: true, sale_number: String(v.sale_number) };
  });
  res.locals.auditResumen = `Anuló la venta a otro socio ${out.sale_number}: ${motivo}`;
  res.json(out);
}));
