import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";

const r2 = (n: number) => Math.round(n * 100) / 100;

const REGISTRO = { worker_payments: "worker_payments", cuadrilla_entries: "cuadrilla_entries" } as const;
export type FilaNomina = { id: string; rol: string; nombre: string; origen: string | null };

/** De los registros pagados a la misma hora, los que pagó ESTE egreso según su texto («Pago semana estibador TINTON»,
 *  «Pago cuadrilla AMILTON», «Pago bajada de carro · …»). null = el texto no dice de quién es. Lógica pura. */
export function losDeEstePago(descripcion: string | null, filas: FilaNomina[]): FilaNomina[] | null {
  const d = (descripcion ?? "").trim().toUpperCase();
  const es = (texto: string) => { const t = texto.trim().toUpperCase(); return d === t || d.startsWith(`${t} · `); };
  if (d.startsWith("PAGO BAJADA DE CARRO")) return filas.filter((f) => f.origen === "BASCULA");
  const suyas = filas.filter((f) => f.origen !== "BASCULA" && (es(`Pago semana ${f.rol} ${f.nombre}`) || es(`Pago ${f.rol} ${f.nombre}`) || es(`Pago cuadrilla ${f.nombre}`)));
  return suyas.length ? suyas : null;
}

/**
 * Los registros de Nómina (planta o cuadrilla) que pagó un egreso. Con «Pagar la semana» todos cobran en la MISMA
 * operación (misma hora y misma caja): hasta el 2026-12-17 anular el pago de UNA persona devolvía a pendiente a TODAS.
 */
export async function pagadosPor(client: PoolClient, movimientoId: string, tabla: keyof typeof REGISTRO): Promise<FilaNomina[]> {
  const m = (await client.query(
    `SELECT cm.description, cm.reference_id,
            (SELECT count(*)::int FROM cash_movements x WHERE x.cash_register_id = cm.cash_register_id AND x.created_at = cm.created_at
                AND x.reference_type = cm.reference_type AND x.reference_id IS NULL AND x.reversal_of IS NULL) AS juntos
       FROM cash_movements cm WHERE cm.id = $1`, [movimientoId]
  )).rows[0] as { description: string | null; reference_id: string | null; juntos: number } | undefined;
  if (!m) return [];
  const filas = (await client.query(
    tabla === "worker_payments"
      ? `SELECT wp.id, wp.worker_role AS rol, wp.worker_name AS nombre, NULL AS origen FROM worker_payments wp, cash_movements cm
          WHERE cm.id = $1 AND wp.status = 'PAID'
            AND (wp.id = cm.reference_id OR (cm.reference_id IS NULL AND wp.cash_register_id = cm.cash_register_id AND wp.paid_at = cm.created_at))`
      : `SELECT ce.id, 'CUADRILLA' AS rol, ce.worker_name AS nombre, ce.origen FROM cuadrilla_entries ce, cash_movements cm
          WHERE cm.id = $1 AND ce.cash_register_id = cm.cash_register_id AND ce.paid_at = cm.created_at`,
    [movimientoId]
  )).rows as FilaNomina[];
  if (m.reference_id || m.juntos <= 1 || !filas.length) return filas;
  const suyas = losDeEstePago(m.description, filas);
  if (!suyas) throw new ApiError(409, "Ese pago se hizo junto con los de otras personas y su texto ya no dice de quién es: escribe otra vez el nombre en la descripción (✏️ Corregir) y vuelve a intentarlo.");
  return suyas;
}

/**
 * Anular desde Caja un pago de NÓMINA lo deja otra vez PENDIENTE en Nómina.
 *
 * Los pagos no guardan el id del egreso: se reconocen porque Nómina los marca
 * pagados en la MISMA transacción que crea el egreso, así que su paid_at /
 * applied_at es exactamente el created_at del egreso (now() de la transacción,
 * al microsegundo) y en la misma caja. La comparación se hace dentro de SQL
 * (un Date de JS pierde los microsegundos).
 *
 *  · worker_payments (pilador, estibador, secador, polvillo): vuelven a PENDING y
 *    los anticipos que ese pago descontó vuelven a PENDING.
 *  · cuadrilla_entries (cuadrilla por persona y 🚚 bajada de carro): vuelven a
 *    no pagadas; lo que el pago descontó de anticipos regresa a su saldo.
 *  · admin_salary_payments (sueldos): el pago queda anulado (anulado_at) y el
 *    sueldo del período vuelve a salir por pagar.
 *  · worker_advances (anticipo): se cancela; si ya se descontó en un pago, hay que
 *    anular primero ese pago.
 *
 * Devuelve un texto para el aviso, o null si el egreso no era de Nómina.
 */
export async function reabrirPagoNomina(
  client: PoolClient,
  m: { id: string; reference_type?: string | null; reference_id?: string | null; amount: string | number }
): Promise<string | null> {
  const ref = String(m.reference_type ?? "");

  if (ref === "worker_payments") {
    const suyos = await pagadosPor(client, m.id, "worker_payments");
    const filas = await client.query(
      `UPDATE worker_payments SET status = 'PENDING', paid_at = NULL, cash_register_id = NULL
        WHERE id = ANY($1::uuid[]) RETURNING worker_role, worker_name`,
      [suyos.map((x) => x.id)]
    );
    if (!filas.rowCount) return null;
    const roles = filas.rows.map((f: { worker_role: string }) => f.worker_role);
    const nombres = filas.rows.map((f: { worker_name: string }) => f.worker_name);
    const anticipos = await client.query(
      `UPDATE worker_advances wa SET status = 'PENDING', applied_at = NULL
         FROM cash_movements cm
        WHERE cm.id = $1 AND wa.status = 'APPLIED' AND wa.applied_at = cm.created_at
          AND (wa.worker_role, wa.worker_name) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
      [m.id, roles, nombres]
    );
    const quien = [...new Set(filas.rows.map((f: { worker_role: string; worker_name: string }) => `${f.worker_name} (${f.worker_role.toLowerCase()})`))].join(", ");
    return `Nómina: el pago de ${quien} vuelve a pendiente (${filas.rowCount} registro${filas.rowCount === 1 ? "" : "s"}` +
      `${anticipos.rowCount ? `, ${anticipos.rowCount} anticipo${anticipos.rowCount === 1 ? "" : "s"} otra vez por descontar` : ""})`;
  }

  if (ref === "cuadrilla_entries") {
    // Trabajo registrado y pagado desde la hoja de Caja: se va con su pago (no queda como pendiente).
    if (m.reference_id) {
      const quitado = await client.query(
        "DELETE FROM cuadrilla_entries WHERE id = $1 AND origen = 'CAJA' RETURNING activity_name, worker_name", [m.reference_id]
      );
      if (quitado.rowCount) {
        const msg = `Nómina: se quitó el registro de ${quitado.rows[0].activity_name} de ${quitado.rows[0].worker_name}`;
        // 📦 Pago de estibada: también pagó estibadas de venta que estaban pendientes; vuelven a pendiente.
        const tambien = await client.query(
          `UPDATE cuadrilla_entries ce SET paid_at = NULL, cash_register_id = NULL
             FROM cash_movements cm
            WHERE cm.id = $1 AND ce.cash_register_id = cm.cash_register_id AND ce.paid_at = cm.created_at AND ce.origen = 'VENTA'`,
          [m.id]
        );
        return tambien.rowCount ? `${msg} y ${tambien.rowCount} estibada${tambien.rowCount === 1 ? "" : "s"} de venta vuelve${tambien.rowCount === 1 ? "" : "n"} a pendiente` : msg;
      }
    }
    const suyos = await pagadosPor(client, m.id, "cuadrilla_entries");
    const filas = await client.query(
      `UPDATE cuadrilla_entries SET paid_at = NULL, cash_register_id = NULL
        WHERE id = ANY($1::uuid[]) RETURNING worker_name, origen, subtotal::float AS subtotal`,
      [suyos.map((x) => x.id)]
    );
    if (!filas.rowCount) return null;
    const rows = filas.rows as Array<{ worker_name: string; origen: string | null; subtotal: number }>;
    if (rows.every((f) => f.origen === "BASCULA")) {
      return `Nómina: la bajada de carro vuelve a pendiente (${rows.length} ticket${rows.length === 1 ? "" : "s"})`;
    }
    // Pago de una cuadrilla (por persona): lo que se descontó de anticipos
    // (bruto − neto pagado) regresa al saldo de sus anticipos.
    const nombre = rows.find((f) => f.origen !== "BASCULA")!.worker_name;
    let resto = r2(rows.reduce((s, f) => s + Number(f.subtotal), 0) - Number(m.amount));
    if (resto > 0.004) {
      const advs = await client.query(
        `SELECT id, amount::float AS amount, balance::float AS balance FROM cuadrilla_advances
          WHERE worker_name = $1 AND balance < amount ORDER BY issued_at DESC FOR UPDATE`,
        [nombre]
      );
      for (const a of advs.rows as Array<{ id: string; amount: number; balance: number }>) {
        if (resto <= 0.004) break;
        const devolver = r2(Math.min(a.amount - a.balance, resto));
        const saldo = r2(a.balance + devolver);
        await client.query("UPDATE cuadrilla_advances SET balance = $2, status = $3 WHERE id = $1",
          [a.id, saldo, saldo >= a.amount - 0.004 ? "PENDING" : "PARTIAL"]);
        resto = r2(resto - devolver);
      }
    }
    return `Nómina: el pago de la cuadrilla ${nombre} vuelve a pendiente (${rows.length} registro${rows.length === 1 ? "" : "s"})`;
  }

  if (ref === "admin_salary_payments") {
    const filas = await client.query(
      `UPDATE admin_salary_payments sp SET anulado_at = now()
         FROM cash_movements cm
        WHERE cm.id = $1 AND sp.anulado_at IS NULL
          AND (sp.id = cm.reference_id
               -- Pagos viejos sin enlace: misma caja y misma hora.
               OR (cm.reference_id IS NULL AND sp.cash_register_id = cm.cash_register_id AND sp.paid_at = cm.created_at))
        RETURNING sp.worker_name, sp.periodo`,
      [m.id]
    );
    if (!filas.rowCount) return null;
    const f = filas.rows[0] as { worker_name: string; periodo: string | null };
    return `Nómina: el sueldo de ${f.worker_name}${f.periodo ? ` (${f.periodo})` : ""} vuelve a estar por pagar`;
  }

  if (ref === "worker_advances" && m.reference_id) {
    const a = await client.query("SELECT status, worker_name FROM worker_advances WHERE id = $1 FOR UPDATE", [m.reference_id]);
    if (!a.rowCount) return null;
    if (a.rows[0].status === "APPLIED") {
      throw new ApiError(409, "Este anticipo ya se descontó en un pago de Nómina. Anula primero ese pago en Caja y luego el anticipo.");
    }
    const up = await client.query("UPDATE worker_advances SET status = 'CANCELLED' WHERE id = $1 AND status = 'PENDING'", [m.reference_id]);
    return up.rowCount ? `Nómina: el anticipo de ${a.rows[0].worker_name} queda cancelado (ya no se descontará)` : null;
  }

  return null;
}
