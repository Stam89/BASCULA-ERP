// 📒 Estado de cuenta (kardex) de un acreedor o deudor de la cuenta activa — ver services/estado-cuenta.ts.
// Solo lee: los cargos se agregan con /deudas-manuales y los abonos con los pagos/cobros de siempre (espejo entre socios incluido).
import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { inTransaction } from "../../db/transaction.js";
import { anularCruce, consultarCruce, cruzarConPersona } from "../../services/cruce-persona.js";
import { cuentasSaldadas, estadoDeCuenta } from "../../services/estado-cuenta.js";

export const estadoCuentaRouter = Router();

const accionista = (req: unknown) => {
  const id = (req as AuthenticatedRequest).accionistaId;
  if (!id) throw new ApiError(400, "Elige en «Trabajando en» la cuenta.");
  return id;
};

estadoCuentaRouter.get("/", asyncRoute(async (req, res) => {
  const q = z.object({ lado: z.enum(["CXC", "CXP"]), nombre: z.string().trim().min(1).max(200) }).parse(req.query);
  res.json(await estadoDeCuenta(pool, q.lado, accionista(req), q.nombre));
}));

estadoCuentaRouter.get("/saldadas", asyncRoute(async (req, res) => {
  const q = z.object({ lado: z.enum(["CXC", "CXP"]) }).parse(req.query);
  res.json(await cuentasSaldadas(pool, q.lado, accionista(req)));
}));

// ⇄ Cruce a mano con la misma persona: lo que me debe contra lo que le debo (sin caja). Ver services/cruce-persona.ts.
estadoCuentaRouter.get("/cruce", asyncRoute(async (req, res) => {
  const q = z.object({ nombre: z.string().trim().min(1).max(200) }).parse(req.query);
  res.json(await consultarCruce(pool, accionista(req), q.nombre));
}));

estadoCuentaRouter.post("/cruce", asyncRoute(async (req, res) => {
  const body = z.object({ nombre: z.string().trim().min(1).max(200), monto: z.number().positive(), nota: z.string().trim().max(200).optional() }).parse(req.body);
  const acc = accionista(req);
  res.status(201).json(await inTransaction((client) => cruzarConPersona(client, {
    accionistaId: acc, nombre: body.nombre, monto: body.monto, nota: body.nota, userId: (req as AuthenticatedRequest).user?.id ?? null
  })));
}));

estadoCuentaRouter.post("/cruce/:lote/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const lote = z.string().uuid().parse(req.params.lote);
  const acc = accionista(req);
  res.json(await inTransaction((client) => anularCruce(client, lote, acc, (req as AuthenticatedRequest).user?.id ?? null)));
}));
