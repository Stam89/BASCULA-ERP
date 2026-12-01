import { Router } from "express";
import { z } from "zod";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, type AuthenticatedRequest } from "../../auth/require-auth.js";
import {
  CLAVE_VALIDA, MINUTOS_PASE, bloqueadoHasta, firmarPaseCorregir, guardarClaveCorregir, hashClaveCorregir, probarClaveCorregir
} from "../../auth/clave-corregir.js";

// 🔒 Clave para corregir (ver auth/clave-corregir.ts). Cualquier sesión puede ESCRIBIR la clave (el administrador
// puede estar en la PC o el celular de un trabajador); solo el administrador la pone o la cambia.
export const correccionRouter = Router();

correccionRouter.get("/estado", asyncRoute(async (_req, res) => {
  res.json({ configurada: !!(await hashClaveCorregir()), minutos: MINUTOS_PASE });
}));

correccionRouter.post("/abrir", asyncRoute(async (req, res) => {
  const userId = (req as AuthenticatedRequest).user?.id;
  if (!userId) throw new ApiError(401, "Sesión requerida");
  const { clave } = z.object({ clave: z.string().trim().max(20) }).parse(req.body);
  if (!(await hashClaveCorregir())) throw new ApiError(409, "Todavía no hay clave para corregir: el administrador la pone en Configuración › Respaldos y seguridad.");
  const bloqueo = bloqueadoHasta(userId);
  if (bloqueo) {
    const min = Math.ceil((bloqueo - Date.now()) / 60_000);
    throw new ApiError(429, `Demasiados intentos con clave equivocada. Espere ${min} minuto${min === 1 ? "" : "s"}.`);
  }
  if (!(await probarClaveCorregir(userId, clave))) throw new ApiError(403, "Clave equivocada.");
  res.json(firmarPaseCorregir(userId));
}));

correccionRouter.put("/clave", requireAdmin, asyncRoute(async (req, res) => {
  const { clave } = z.object({
    clave: z.string().trim().regex(CLAVE_VALIDA, "La clave debe ser de 4 a 8 números.")
  }).parse(req.body);
  await guardarClaveCorregir(clave, (req as AuthenticatedRequest).user?.id ?? null);
  res.json({ ok: true });
}));

correccionRouter.post("/clave/quitar", requireAdmin, asyncRoute(async (_req, res) => {
  await guardarClaveCorregir(null, null);
  res.json({ ok: true });
}));
