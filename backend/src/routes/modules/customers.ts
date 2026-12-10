import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { requireAdmin, requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { inTransaction } from "../../db/transaction.js";
import { ApiError } from "../../http/error-handler.js";
import { listarPersonasVentaDetalle } from "../../services/venta-detalle-personas.js";

export const customersRouter = Router();

// GET buscar clientes por nombre (autocompletado)
customersRouter.get("/search", asyncRoute(async (req, res) => {
  const query = (req.query.q as string || "").trim();

  if (query.length < 2) {
    res.json([]);
    return;
  }

  const result = await pool.query(
    `SELECT id, full_name, phone, identification FROM customers
     WHERE full_name ILIKE $1 OR phone ILIKE $1 OR identification ILIKE $1
     ORDER BY full_name ASC
     LIMIT 10`,
    [`%${query}%`]
  );
  res.json(result.rows);
}));

// Directorio unificado para Venta al detalle. Conserva los catálogos de origen
// y muestra en una sola búsqueda a clientes, agricultores y trabajadores.
customersRouter.get("/directorio-venta-detalle", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  res.json(await listarPersonasVentaDetalle(pool, accionistaId));
}));

// GET todos los clientes
customersRouter.get("/", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT id, full_name, phone, identification, address, customer_type, descuento_qq::float AS descuento_qq FROM customers ORDER BY full_name`
  );
  res.json(result.rows);
}));

// Venta Detalle por QQ: descuento en dólares por quintal PROPIO de este cliente
// (null = usa el por defecto de Configuración → Tarifas por libra). Solo admin.
customersRouter.patch("/:id/descuento-qq", requireAdmin, asyncRoute(async (req, res) => {
  const { descuento_qq } = z.object({ descuento_qq: z.union([z.null(), z.number().min(0).max(1000)]) }).parse(req.body);
  const r = await pool.query(
    "UPDATE customers SET descuento_qq = $2 WHERE id = $1 RETURNING id, full_name, descuento_qq::float AS descuento_qq",
    [req.params.id, descuento_qq == null ? null : Math.round(descuento_qq * 100) / 100]
  );
  if (!r.rows[0]) { res.status(404).json({ error: "Cliente no encontrado" }); return; }
  res.json(r.rows[0]);
}));

// GET detalle de un cliente
customersRouter.get("/:id", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM customers WHERE id = $1`,
    [req.params.id]
  );
  if (!result.rows[0]) { res.status(404).json({ error: "Cliente no encontrado" }); return; }
  res.json(result.rows[0]);
}));

// POST crear cliente rápido (solo nombre y teléfono)
customersRouter.post("/quick", asyncRoute(async (req, res) => {
  const body = z.object({
    full_name: z.string().min(2),
    phone: z.string().optional()
  }).parse(req.body);

  const result = await pool.query(
    `INSERT INTO customers (full_name, phone, customer_type)
     VALUES ($1, $2, 'RETAIL')
     RETURNING id, full_name, phone, customer_type, created_at`,
    [body.full_name, body.phone || null]
  );
  res.status(201).json(result.rows[0]);
}));

// POST crear cliente completo
customersRouter.post("/", asyncRoute(async (req, res) => {
  const body = z.object({
    full_name: z.string().min(2),
    phone: z.string().optional(),
    identification: z.string().optional(),
    address: z.string().optional(),
    customer_type: z.string().default("RETAIL")
  }).parse(req.body);

  const result = await pool.query(
    `INSERT INTO customers (full_name, phone, identification, address, customer_type)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [body.full_name, body.phone || null, body.identification || null, body.address || null, body.customer_type]
  );
  res.status(201).json(result.rows[0]);
}));

// PUT actualizar datos de un cliente (incluye datos fiscales: RUC/CI y dirección)
customersRouter.put("/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    full_name: z.string().min(2),
    phone: z.string().optional(),
    identification: z.string().optional(),
    address: z.string().optional(),
    customer_type: z.string().optional()
  }).parse(req.body);

  try {
    const result = await pool.query(
      `UPDATE customers
         SET full_name = $2,
             phone = $3,
             identification = $4,
             address = $5,
             customer_type = COALESCE($6, customer_type)
       WHERE id = $1
       RETURNING id, full_name, phone, identification, address, customer_type`,
      [
        req.params.id,
        body.full_name,
        body.phone || null,
        body.identification || null,
        body.address || null,
        body.customer_type || null
      ]
    );
    if (!result.rows[0]) { res.status(404).json({ error: "Cliente no encontrado" }); return; }
    res.json(result.rows[0]);
  } catch (err: unknown) {
    // 23505 = unique_violation (identification duplicado)
    if (typeof err === "object" && err !== null && (err as { code?: string }).code === "23505") {
      res.status(409).json({ error: "Ya existe un cliente con esa identificación (RUC/CI)" });
      return;
    }
    throw err;
  }
}));

// GET presentaciones de un producto
customersRouter.get("/product/:productId/presentations", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, name, weight_lb FROM product_presentations
     WHERE product_id = $1 ORDER BY weight_lb`,
    [req.params.productId]
  );
  res.json(result.rows);
}));

// 🔗 Unir dos clientes que son la MISMA persona (dueño 2026-12-10: «JACOBO» y «JACOBO MACIAS»). Todo lo del cliente
// que sobra (ventas, Por Cobrar, pedidos, guías, tarifas…) pasa al que queda y el que sobra se borra. Así su estado de
// cuenta queda en una sola cuenta. Solo el administrador con la clave para corregir. Queda anotado en clientes_unidos.
customersRouter.post("/:id/unir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const origen = z.string().uuid().parse(req.params.id);
  const { destino_id: destino } = z.object({ destino_id: z.string().uuid() }).parse(req.body);
  if (origen === destino) throw new ApiError(400, "Elige otro cliente: es el mismo.");
  const r = await inTransaction(async (client) => {
    const cl = (await client.query("SELECT * FROM customers WHERE id = ANY($1::uuid[]) FOR UPDATE", [[origen, destino]])).rows;
    const o = cl.find((x) => x.id === origen);
    const d = cl.find((x) => x.id === destino);
    if (!o || !d) throw new ApiError(404, "No se encontró uno de los dos clientes.");
    // Todas las tablas que apuntan a un cliente (se leen de la base: si mañana hay una nueva, también se mueve).
    const fks = (await client.query(
      `SELECT cl.relname AS tabla, a.attname AS col
         FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
        WHERE con.contype = 'f' AND con.confrelid = 'customers'::regclass`
    )).rows as Array<{ tabla: string; col: string }>;
    const movidos: Record<string, number> = {};
    for (const f of fks) {
      const u = await client.query(`UPDATE "${f.tabla}" SET "${f.col}" = $1 WHERE "${f.col}" = $2`, [destino, origen]);
      if (u.rowCount) movidos[`${f.tabla}.${f.col}`] = u.rowCount;
    }
    // Datos que el que queda no tenía (cédula, teléfono, dirección).
    await client.query(
      `UPDATE customers SET identification = COALESCE(NULLIF(identification, ''), $2), phone = COALESCE(NULLIF(phone, ''), $3),
              address = COALESCE(NULLIF(address, ''), $4) WHERE id = $1`,
      [destino, o.identification ?? null, o.phone ?? null, o.address ?? null]
    );
    await client.query(
      "INSERT INTO clientes_unidos (origen_id, origen_nombre, destino_id, destino_nombre, detalle, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [origen, o.full_name, destino, d.full_name, JSON.stringify({ movidos, origen: o }), (req as AuthenticatedRequest).user?.id ?? null]
    );
    await client.query("DELETE FROM customers WHERE id = $1", [origen]);
    return { ok: true, queda: d.full_name, se_unio: o.full_name, movidos };
  });
  res.json(r);
}));
