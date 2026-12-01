import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { generarCodigoLicencia, leerLlavePrivada, llavePublicaDe, normalizarCodigoTablet } from "../../services/pesaya-licencias.js";

// 📟 Licencias de PesaYa: solo el administrador. Ver services/pesaya-licencias.ts.
export const pesayaRouter = Router();

pesayaRouter.get("/licencias", requireAdmin, asyncRoute(async (_req, res) => {
  const pem = leerLlavePrivada();
  const r = await pool.query(
    `SELECT id::text, cliente, telefono, codigo_tablet, vence::text, codigo, notas, creado_por, created_at, anulada_at
       FROM pesaya_licencias ORDER BY created_at DESC LIMIT 300`
  );
  res.json({ llave_lista: !!pem, llave_publica: pem ? llavePublicaDe(pem) : null, items: r.rows });
}));

pesayaRouter.post("/licencias", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    cliente: z.string().trim().min(2, "Escriba el nombre del cliente").max(120),
    telefono: z.string().trim().max(40).optional().nullable(),
    codigo_tablet: z.string().trim().min(8).max(20),
    vence: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    notas: z.string().trim().max(500).optional().nullable()
  }).parse(req.body);
  const pem = leerLlavePrivada();
  if (!pem) throw new ApiError(409, "Falta la llave de licencias (backend/.pesaya-licencias.pem). Pídasela a soporte.");
  let tablet: string;
  try { tablet = normalizarCodigoTablet(body.codigo_tablet); } catch (e) { throw new ApiError(400, (e as Error).message); }
  if (body.vence) {
    const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
    if (body.vence < hoy) throw new ApiError(400, "La fecha de vencimiento ya pasó.");
  }
  const codigo = generarCodigoLicencia(tablet, body.vence, pem);
  const usuario = (req as AuthenticatedRequest).user?.username ?? null;
  const r = await pool.query(
    `INSERT INTO pesaya_licencias (cliente, telefono, codigo_tablet, vence, codigo, notas, creado_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id::text, cliente, telefono, codigo_tablet, vence::text, codigo, notas, creado_por, created_at, anulada_at`,
    [body.cliente.toUpperCase(), body.telefono || null, tablet, body.vence, codigo, body.notas || null, usuario]
  );
  res.status(201).json(r.rows[0]);
}));

/** Solo marca el registro (el código ya entregado sigue valiendo en esa tablet hasta su fecha: no hay internet de por medio). */
pesayaRouter.post("/licencias/:id/anular", requireAdmin, asyncRoute(async (req, res) => {
  const r = await pool.query("UPDATE pesaya_licencias SET anulada_at = now() WHERE id = $1 AND anulada_at IS NULL", [req.params.id]);
  if (!r.rowCount) throw new ApiError(404, "No se encontró esa licencia o ya estaba anulada.");
  res.json({ ok: true });
}));
