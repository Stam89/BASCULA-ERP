// 🎁 Cortesías (pedido del dueño 2026-12-02): arroz que se regala.
// · Baja el stock del DUEÑO del arroz (la Matriz o un socio, si lo anota la Matriz).
// · NO mueve la caja.
// · Queda anotado con su valor al precio de venta: es el gasto «Cortesías» de ese dueño (reporte por mes).
// Va montado en /sales/cortesias: usa los permisos de Ventas / Caja › Venta detalle.
import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { consumeInventoryFIFO } from "../../services/inventory-consume.js";
import { round2 } from "../../utils/rice-formulas.js";
import { hoyEc } from "../../utils/fechas.js";

export const cortesiasRouter = Router();

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const nuevaSchema = z.object({
  product_id: z.string().uuid(),
  warehouse_id: z.string().uuid(),
  // Sin dato = el arroz es de quien la anota.
  dueno_id: z.string().uuid().optional(),
  unidad: z.enum(["QQ", "LIBRA"]),
  cantidad: z.number().positive().max(100000),
  precio_libra: z.number().nonnegative().max(1000),
  a_quien: z.string().trim().min(2).max(180),
  motivo: z.string().trim().max(300).optional(),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
});

async function esMatriz(accionistaId: string | undefined) {
  if (!accionistaId) return false;
  return (await pool.query("SELECT tipo FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.tipo === "MATRIZ";
}

cortesiasRouter.post("/", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const activo = r.accionistaId;
  if (!activo) throw new ApiError(400, "Elige primero con qué accionista estás trabajando.");
  const body = nuevaSchema.parse(req.body);
  const dueno = body.dueno_id ?? activo;
  if (dueno !== activo && !(await esMatriz(activo))) {
    throw new ApiError(403, "Solo la Matriz puede anotar una cortesía con arroz de otro socio.");
  }
  const hoy = hoyEc();
  const fecha = body.fecha ?? hoy;
  if (fecha > hoy) throw new ApiError(400, "La fecha de la cortesía no puede ser de un día que todavía no llega.");
  const qq = round3(body.unidad === "LIBRA" ? body.cantidad / 100 : body.cantidad);
  if (qq <= 0) throw new ApiError(400, "La cantidad es muy pequeña.");
  const valor = round2(qq * 100 * body.precio_libra);

  const hecha = await inTransaction(async (client) => {
    const d = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [dueno])).rows[0];
    if (!d) throw new ApiError(404, "El dueño del arroz no existe o está inactivo.");
    const prod = (await client.query("SELECT id, name FROM products WHERE id = $1", [body.product_id])).rows[0];
    if (!prod) throw new ApiError(404, "Producto no encontrado.");
    // Lo que tiene el dueño en esa bodega, para avisar si queda en negativo (igual se registra: el arroz ya se dio).
    const antes = Number((await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
        WHERE accionista_id = $1 AND product_id = $2 AND warehouse_id = $3 AND ownership = 'OWNED'`,
      [dueno, body.product_id, body.warehouse_id])).rows[0].q);
    const c = (await client.query(
      `INSERT INTO cortesias (accionista_id, registrado_en, product_id, warehouse_id, quantity_qq, unidad, cantidad,
                              precio_libra, valor, a_quien, motivo, fecha, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [dueno, activo, body.product_id, body.warehouse_id, qq, body.unidad, body.cantidad, body.precio_libra, valor,
       body.a_quien, body.motivo || null, fecha, r.user?.id ?? null])).rows[0];
    await consumeInventoryFIFO(client, {
      productId: body.product_id,
      warehouseId: body.warehouse_id,
      accionistaId: dueno,
      quantity: qq,
      referenceType: "cortesia",
      referenceId: c.id,
      createdBy: r.user?.id ?? null,
      notes: `🎁 Cortesía a ${body.a_quien}${body.motivo ? ` (${body.motivo})` : ""}`,
      permitirNegativo: true
    });
    // Otro día: la salida de inventario queda en ese día.
    if (fecha !== hoy) {
      const dia = "($2::date + (now() AT TIME ZONE 'America/Guayaquil')::time) AT TIME ZONE 'America/Guayaquil'";
      await client.query(`UPDATE inventory_movements SET created_at = ${dia} WHERE reference_type = 'cortesia' AND reference_id = $1`, [c.id, fecha]);
      await client.query(`UPDATE cortesias SET created_at = ${dia} WHERE id = $1`, [c.id, fecha]);
    }
    const quedan = round3(antes - qq);
    return { ...c, dueno_nombre: d.name, producto: prod.name, stock_queda: quedan, en_negativo: quedan < -0.0005 };
  });
  res.status(201).json(hecha);
}));

// Reporte por mes: cada cortesía y el total por dueño (el gasto «Cortesías»). La Matriz ve todas; un socio, las suyas.
cortesiasRouter.get("/", asyncRoute(async (req, res) => {
  const activo = (req as AuthenticatedRequest).accionistaId;
  const q = z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(req.query);
  const mes = q.mes ?? hoyEc().slice(0, 7);
  const todas = await esMatriz(activo);
  const filas = (await pool.query(
    `SELECT c.id, c.fecha::text AS fecha, c.accionista_id, a.name AS dueno, c.product_id, p.name AS producto,
            c.unidad, c.cantidad::float AS cantidad, c.quantity_qq::float AS qq, c.precio_libra::float AS precio_libra,
            c.valor::float AS valor, c.a_quien, c.motivo, c.created_at, u.name AS registrado_por, ra.name AS registrado_en,
            c.anulada_at, c.anulada_motivo
       FROM cortesias c
       JOIN accionistas a ON a.id = c.accionista_id
       JOIN products p ON p.id = c.product_id
       LEFT JOIN accionistas ra ON ra.id = c.registrado_en
       LEFT JOIN users u ON u.id = c.created_by
      WHERE to_char(c.fecha, 'YYYY-MM') = $1
        AND ($2::boolean OR c.accionista_id = $3::uuid OR c.registrado_en = $3::uuid)
      ORDER BY c.fecha DESC, c.created_at DESC`,
    [mes, todas, activo ?? null])).rows;
  const porDueno = new Map<string, { accionista_id: string; dueno: string; qq: number; valor: number; n: number }>();
  for (const f of filas) {
    if (f.anulada_at) continue;
    const t = porDueno.get(f.accionista_id) ?? { accionista_id: f.accionista_id, dueno: f.dueno, qq: 0, valor: 0, n: 0 };
    t.qq = round3(t.qq + f.qq); t.valor = round2(t.valor + f.valor); t.n += 1;
    porDueno.set(f.accionista_id, t);
  }
  const totales = [...porDueno.values()].sort((a, b) => b.valor - a.valor);
  res.json({
    mes,
    cortesias: filas,
    por_dueno: totales,
    total_qq: round3(totales.reduce((s, t) => s + t.qq, 0)),
    total_valor: round2(totales.reduce((s, t) => s + t.valor, 0))
  });
}));

// Anular (se equivocaron): el arroz vuelve al stock del dueño y sale del gasto. Necesita la clave para corregir.
cortesiasRouter.post("/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const id = z.string().uuid().parse(req.params.id);
  const motivo = z.object({ motivo: z.string().trim().max(300).optional() }).parse(req.body ?? {}).motivo ?? null;
  const todas = await esMatriz(r.accionistaId);
  await inTransaction(async (client) => {
    const c = (await client.query("SELECT * FROM cortesias WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!c) throw new ApiError(404, "Esa cortesía no existe.");
    if (!todas && c.accionista_id !== r.accionistaId && c.registrado_en !== r.accionistaId) {
      throw new ApiError(403, "Esa cortesía es de otro accionista.");
    }
    if (c.anulada_at) throw new ApiError(409, "Esa cortesía ya estaba anulada.");
    // Devolver al stock exactamente lo que salió (mismo lote, bodega y saco).
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id,
                                        ownership, notes, created_by, accionista_id, sack_weight_lb)
       SELECT product_id, warehouse_id, lot_id, 'REVERSAL', -quantity, 'cortesia', reference_id, ownership,
              'Anulada la cortesía: el arroz vuelve al stock', $2, accionista_id, sack_weight_lb
         FROM inventory_movements
        WHERE reference_type = 'cortesia' AND reference_id = $1 AND movement <> 'REVERSAL'`,
      [id, r.user?.id ?? null]);
    await client.query("UPDATE cortesias SET anulada_at = now(), anulada_por = $2, anulada_motivo = $3 WHERE id = $1",
      [id, r.user?.id ?? null, motivo]);
  });
  res.json({ ok: true });
}));
