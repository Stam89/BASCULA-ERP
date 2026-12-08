import type { PoolClient } from "pg";
import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { inTransaction } from "../../db/transaction.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { hoyEc } from "../../utils/fechas.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { pagarCuentasEnGrupo } from "./cash.js";

// 🧾 Cheques emitidos a proveedores desde «Cuentas → Por Pagar» (pedido del dueño 2026-12-08, p. ej. Gas Elías).
//  · Registrar: queda PENDIENTE con su fecha de cobro. NO baja la deuda ni toca el banco (el cheque aún no se cobra).
//  · Aviso: en Por Pagar (vencido / hoy / pronto) y en la campanita el día que llega su fecha.
//  · Cobrado: se paga la deuda por el BANCO de la caja abierta, una sola vez (el cheque queda COBRADO con su movimiento).
//    Si ese pago se anula en Caja, el cheque vuelve a PENDIENTE.
//  · Anular: no se usó; la deuda sigue igual.
export const chequesPagarRouter = Router();

const r2 = (n: number) => Math.round(n * 100) / 100;
type Db = Pick<PoolClient, "query">;

/** Pagos de cheques que se anularon en Caja: el cheque vuelve a esperar (la deuda ya volvió a deber). */
async function reabrirChequesAnulados(db: Db, accionistaId: string): Promise<void> {
  await db.query(
    `UPDATE cheques_por_pagar c SET estado = 'PENDIENTE', cobrado_at = NULL, cobrado_caja_id = NULL, cash_movement_id = NULL
       FROM cash_movements m
      WHERE c.accionista_id = $1 AND c.estado = 'COBRADO' AND m.id = c.cash_movement_id AND m.reversed_at IS NOT NULL`,
    [accionistaId]
  );
}

/** 🔔 La campanita: un aviso por cheque el día que llega (o ya pasó) su fecha de cobro. Se llama al leer los avisos. */
export async function avisarChequesDelDia(db: Db, accionistaId: string | null | undefined): Promise<void> {
  if (!accionistaId) return;
  const r = await db.query(
    `UPDATE cheques_por_pagar SET avisado_at = now()
      WHERE accionista_id = $1 AND estado = 'PENDIENTE' AND avisado_at IS NULL
        AND fecha_cobro <= (now() AT TIME ZONE 'America/Guayaquil')::date
      RETURNING id, acreedor, monto::float AS monto, numero, to_char(fecha_cobro, 'DD/MM/YYYY') AS fecha`,
    [accionistaId]
  );
  for (const c of r.rows as Array<{ id: string; acreedor: string; monto: number; numero: string | null; fecha: string }>) {
    await notificar(db, {
      accionistaId, tipo: "CHEQUE", titulo: `🧾 Cheque por cobrar: ${c.acreedor}`,
      mensaje: `El cheque${c.numero ? ` N.º ${c.numero}` : ""} de ${dinero(c.monto)} a ${c.acreedor} es del ${c.fecha}. Cuando lo cobren, márcalo «✅ Cobrado» en Cuentas → Por Pagar para bajar la deuda.`,
      monto: c.monto, referenciaTipo: "cheques_por_pagar", referenciaId: c.id
    });
  }
}

/** Lo que ya está comprometido en cheques pendientes sobre estas cuentas (para no emitir dos veces lo mismo). */
async function enChequesPendientes(db: Db, accionistaId: string, payableIds: string[], salvo: string | null = null): Promise<number> {
  return Number((await db.query(
    `SELECT COALESCE(SUM(monto), 0)::float AS t FROM cheques_por_pagar
      WHERE accionista_id = $1 AND estado = 'PENDIENTE' AND payable_ids && $2::uuid[] AND ($3::uuid IS NULL OR id <> $3)`,
    [accionistaId, payableIds, salvo]
  )).rows[0].t) || 0;
}

chequesPagarRouter.get("/", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  await reabrirChequesAnulados(pool, accionistaId);
  const hoy = hoyEc();
  const r = await pool.query(
    `SELECT id, payable_ids, acreedor, monto::float AS monto, numero, banco, to_char(fecha_emision, 'YYYY-MM-DD') AS fecha_emision,
            to_char(fecha_cobro, 'YYYY-MM-DD') AS fecha_cobro, estado, comentario, cobrado_at, anulado_at, anulado_motivo,
            (fecha_cobro - $2::date)::int AS dias
       FROM cheques_por_pagar
      WHERE accionista_id = $1 AND (estado = 'PENDIENTE' OR COALESCE(cobrado_at, anulado_at) > now() - interval '30 days')
      ORDER BY (estado = 'PENDIENTE') DESC, fecha_cobro ASC, created_at ASC`,
    [accionistaId, hoy]
  );
  const cheques = r.rows.map((c: { estado: string; dias: number }) => ({
    ...c,
    // VENCIDO: ya pasó su fecha y sigue sin marcarse · HOY · PRONTO (3 días o menos) · ESPERA.
    alerta: c.estado !== "PENDIENTE" ? null : c.dias < 0 ? "VENCIDO" : c.dias === 0 ? "HOY" : c.dias <= 3 ? "PRONTO" : "ESPERA"
  }));
  res.json({ cheques, hoy });
}));

chequesPagarRouter.post("/", asyncRoute(async (req, res) => {
  const body = z.object({
    payable_ids: z.array(z.string().uuid()).min(1).max(200),
    monto: z.number().positive().max(100_000_000).transform(r2),
    numero: z.string().trim().max(40).optional(),
    banco: z.string().trim().max(80).optional(),
    fecha_cobro: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    fecha_emision: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    comentario: z.string().trim().max(300).optional(),
    acreedor: z.string().trim().max(200).optional()
  }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const accionistaId = auth.accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  const out = await inTransaction(async (client) => {
    const cuentas = (await client.query(
      `SELECT ap.id, ap.balance::float AS balance, ap.reference_type, COALESCE(f.full_name, sup.name, ap.description) AS acreedor
         FROM accounts_payable ap
         LEFT JOIN farmers f ON f.id = ap.farmer_id
         LEFT JOIN suppliers sup ON sup.id = ap.supplier_id
        WHERE ap.id = ANY($1::uuid[]) AND ap.accionista_id = $2 AND ap.balance > 0.005 AND ap.status NOT IN ('PAID', 'CANCELLED')
        ORDER BY ap.created_at
        FOR UPDATE OF ap`,
      [body.payable_ids, accionistaId]
    )).rows as Array<{ id: string; balance: number; reference_type: string | null; acreedor: string }>;
    if (!cuentas.length) throw new ApiError(404, "Esas cuentas ya no tienen saldo por pagar.");
    const debe = r2(cuentas.reduce((s, c) => s + c.balance, 0));
    const comprometido = await enChequesPendientes(client, accionistaId, cuentas.map((c) => c.id));
    const libre = r2(debe - comprometido);
    if (body.monto > libre + 0.005) {
      throw new ApiError(409, comprometido > 0
        ? `Ya hay cheques pendientes por ${dinero(comprometido)} sobre esta deuda de ${dinero(debe)}: este cheque puede ser de hasta ${dinero(Math.max(0, libre))}.`
        : `El cheque supera lo que se debe (${dinero(debe)}).`);
    }
    const nombre = body.acreedor || cuentas[0].acreedor || "Proveedor";
    const c = (await client.query(
      `INSERT INTO cheques_por_pagar (accionista_id, payable_ids, acreedor, monto, numero, banco, fecha_emision, fecha_cobro, comentario, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::date, (now() AT TIME ZONE 'America/Guayaquil')::date), $8, $9, $10) RETURNING id`,
      [accionistaId, cuentas.map((x) => x.id), String(nombre).slice(0, 200), body.monto, body.numero || null, body.banco || null,
       body.fecha_emision ?? null, body.fecha_cobro, body.comentario || null, auth.user?.id ?? null]
    )).rows[0];
    return { id: c.id, acreedor: nombre, debe, comprometido: r2(comprometido + body.monto) };
  });
  res.locals.auditResumen = `Cheque ${body.numero ? `N.º ${body.numero} ` : ""}de ${dinero(body.monto)} a ${out.acreedor} para cobrar el ${body.fecha_cobro}`;
  res.status(201).json(out);
}));

// ✅ Ya se cobró: baja la deuda en Por Pagar por el BANCO de la caja abierta (una sola vez).
chequesPagarRouter.post("/:id/cobrado", asyncRoute(async (req, res) => {
  const body = z.object({ cash_register_id: z.string().uuid() }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const accionistaId = auth.accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  const out = await inTransaction(async (client) => {
    const c = (await client.query(
      "SELECT * FROM cheques_por_pagar WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId]
    )).rows[0];
    if (!c) throw new ApiError(404, "Cheque no encontrado.");
    if (c.estado !== "PENDIENTE") throw new ApiError(409, c.estado === "COBRADO" ? "Este cheque ya se marcó cobrado: la deuda ya bajó." : "Este cheque está anulado.");
    const monto = Number(c.monto);
    const vivas = (await client.query(
      `SELECT id, balance::float AS balance FROM accounts_payable
        WHERE id = ANY($1::uuid[]) AND accionista_id = $2 AND balance > 0.005 AND status NOT IN ('PAID', 'CANCELLED') ORDER BY created_at`,
      [c.payable_ids, accionistaId]
    )).rows as Array<{ id: string; balance: number }>;
    const debe = r2(vivas.reduce((s, x) => s + x.balance, 0));
    if (monto > debe + 0.005) {
      throw new ApiError(409, `La deuda ya bajó por otro lado: ahora se deben ${dinero(debe)} y el cheque es de ${dinero(monto)}. Anula el cheque o corrige la deuda antes de marcarlo cobrado.`);
    }
    // El dinero sale del lado BANCO de la caja (el disparador de la caja lo lee de la transacción).
    await client.query("SELECT set_config('app.medio_pago', 'BANCO', true)");
    const pago = await pagarCuentasEnGrupo(client, auth, {
      payable_ids: vivas.map((x) => x.id), cash_register_id: body.cash_register_id, amount: monto, medio_pago: "BANCO",
      comentario: `Cheque${c.numero ? ` N.º ${c.numero}` : ""}${c.banco ? ` ${c.banco}` : ""} cobrado`.slice(0, 200)
    });
    const mov = (await client.query(
      `SELECT id FROM cash_movements WHERE cash_register_id = $1 AND reference_type = 'accounts_payable' AND reference_id = ANY($2::uuid[])
          AND created_at = now() ORDER BY id DESC LIMIT 1`,
      [body.cash_register_id, vivas.map((x) => x.id)]
    )).rows[0];
    await client.query(
      "UPDATE cheques_por_pagar SET estado = 'COBRADO', cobrado_at = now(), cobrado_caja_id = $2, cash_movement_id = $3 WHERE id = $1",
      [c.id, body.cash_register_id, mov?.id ?? null]
    );
    return { acreedor: c.acreedor, monto, quedan: pago.remaining };
  });
  res.locals.auditResumen = `Cheque de ${dinero(out.monto)} a ${out.acreedor} cobrado: bajó la deuda por el banco`;
  res.json(out);
}));

chequesPagarRouter.post("/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const r = await pool.query(
    `UPDATE cheques_por_pagar SET estado = 'ANULADO', anulado_at = now(), anulado_motivo = $3
      WHERE id = $1 AND accionista_id = $2 AND estado = 'PENDIENTE' RETURNING acreedor, monto::float AS monto`,
    [req.params.id, accionistaId, body.motivo]
  );
  if (!r.rowCount) throw new ApiError(409, "Solo se anula un cheque pendiente (uno cobrado se corrige anulando su pago en Caja).");
  res.locals.auditResumen = `Anuló el cheque de ${dinero(r.rows[0].monto)} a ${r.rows[0].acreedor}: ${body.motivo}`;
  res.json({ ok: true });
}));
