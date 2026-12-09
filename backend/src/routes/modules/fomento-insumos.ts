// 🧪 Fomentos › Stock de insumos (dueño 2026-12-09). Ver services/stock-insumos-fomento.ts.
import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { inTransaction } from "../../db/transaction.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { resolverProveedor } from "../../services/proveedores.js";
import { hoyEc } from "../../utils/fechas.js";
import {
  ajustarStock, anularCompra, deudaPorProveedor, historial, listarStock, registrarCompra, registrarEntrega
} from "../../services/stock-insumos-fomento.js";

export const fomentoInsumosRouter = Router();

const acc = (req: Request) => {
  const a = (req as AuthenticatedRequest).accionistaId;
  if (!a) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  return a;
};
const usr = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const noFutura = (f: string) => { if (f > hoyEc()) throw new ApiError(400, "La fecha no puede ser futura."); return f; };

fomentoInsumosRouter.get("/", asyncRoute(async (req, res) => {
  const q = z.object({ supplier_id: z.string().uuid().optional() }).parse(req.query);
  const a = acc(req);
  const [productos, deuda] = await Promise.all([listarStock(pool, a, q.supplier_id), deudaPorProveedor(pool, a)]);
  res.json({ productos, deuda });
}));

fomentoInsumosRouter.get("/movimientos", asyncRoute(async (req, res) => {
  const q = z.object({ desde: fecha.optional(), hasta: fecha.optional(), insumo_id: z.string().uuid().optional() }).parse(req.query);
  res.json(await historial(pool, acc(req), { desde: q.desde, hasta: q.hasta, insumoId: q.insumo_id }));
}));

const compraSchema = z.object({
  supplier_id: z.string().uuid().optional(),
  proveedor: z.string().trim().min(2).max(160).optional(),
  fecha: fecha.optional(),
  detalle: z.string().trim().max(160).optional(),
  renglones: z.array(z.object({
    insumo_id: z.string().uuid().optional(),
    nombre: z.string().trim().max(120).optional(),
    unidad: z.string().trim().max(30).optional(),
    cantidad: z.number().positive().max(1_000_000),
    precio: z.number().min(0).max(1_000_000)
  })).min(1).max(100)
}).refine((b) => !!b.supplier_id || !!b.proveedor, { message: "Elige quién compró (proveedor)." });

fomentoInsumosRouter.post("/compra", asyncRoute(async (req, res) => {
  const b = compraSchema.parse(req.body);
  const r = await inTransaction(async (client) => {
    const prov = await resolverProveedor(client, b.supplier_id, b.proveedor);
    if (!prov) throw new ApiError(400, "Elige quién compró (proveedor).");
    return registrarCompra(client, { accionistaId: acc(req), supplierId: prov.id, fecha: noFutura(b.fecha ?? hoyEc()), renglones: b.renglones, detalle: b.detalle, userId: usr(req) });
  });
  res.status(201).json(r);
}));

const entregaSchema = z.object({
  fomento_id: z.string().uuid(),
  fecha: fecha.optional(),
  cultivo: z.string().trim().max(120).optional(),
  notas: z.string().trim().max(200).optional(),
  renglones: z.array(z.object({
    insumo_id: z.string().uuid(),
    cantidad: z.number().positive().max(1_000_000),
    precio: z.number().positive().max(1_000_000).optional()
  })).min(1).max(50)
});

fomentoInsumosRouter.post("/entrega", asyncRoute(async (req, res) => {
  const b = entregaSchema.parse(req.body);
  const r = await inTransaction((client) => registrarEntrega(client, {
    accionistaId: acc(req), fomentoId: b.fomento_id, fecha: noFutura(b.fecha ?? hoyEc()), renglones: b.renglones, cultivo: b.cultivo, notas: b.notas, userId: usr(req)
  }));
  res.status(201).json(r);
}));

fomentoInsumosRouter.post("/ajuste", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const b = z.object({ insumo_id: z.string().uuid(), contado: z.number().min(0).max(1_000_000), motivo: z.string().trim().min(3).max(160), fecha: fecha.optional() }).parse(req.body);
  res.json(await inTransaction((client) => ajustarStock(client, {
    accionistaId: acc(req), insumoId: b.insumo_id, fecha: noFutura(b.fecha ?? hoyEc()), contado: b.contado, motivo: b.motivo, userId: usr(req)
  })));
}));

// Precio o nombre/unidad del producto (no cambia lo ya cargado).
fomentoInsumosRouter.patch("/productos/:id", asyncRoute(async (req, res) => {
  const b = z.object({ precio: z.number().min(0).max(1_000_000).optional(), unidad: z.string().trim().min(1).max(30).optional(), activo: z.boolean().optional() }).parse(req.body);
  const r = await pool.query(
    `UPDATE fomento_insumos SET precio = COALESCE($3, precio), unidad = COALESCE(upper($4), unidad), activo = COALESCE($5, activo)
      WHERE id = $1 AND accionista_id = $2 RETURNING id`,
    [String(req.params.id), acc(req), b.precio ?? null, b.unidad ?? null, b.activo ?? null]
  );
  if (!r.rowCount) throw new ApiError(404, "Producto no encontrado.");
  res.json({ ok: true });
}));

fomentoInsumosRouter.post("/compra/:movId/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const b = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  res.json(await inTransaction((client) => anularCompra(client, { accionistaId: acc(req), movId: String(req.params.movId), motivo: b.motivo })));
}));
