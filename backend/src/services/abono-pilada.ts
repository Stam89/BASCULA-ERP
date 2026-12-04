import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import type { AuthenticatedRequest } from "../auth/require-auth.js";
import { round2 } from "../utils/rice-formulas.js";
import { getMatrizId } from "./matriz.js";
import { dinero, notificar } from "./notificaciones.js";

/**
 * 💈 ABONO POR PILADA (dueño 2026-12-04: «un dinero que le voy a abonar por servicio de pilada, no importa si queda en
 * contra, ya que se va a seguir pilando y ahí se debería ir bajando»).
 *
 * El socio le entrega plata a la Matriz por el servicio de pilada:
 *  1) primero paga lo que debe de pilada (de lo más viejo a lo más nuevo), como un cobro normal entre socios;
 *  2) lo que pase queda como SALDO A FAVOR del socio: la Matriz le debe ese servicio (Por Pagar 'anticipo_pilado') y el
 *     socio lo tiene por cobrar (espejo, misma referencia). La plata entra a la caja de la Matriz y sale de la del socio.
 *  3) cada pilada NUEVA de ese socio se descuenta sola de ese saldo a favor (aplicarSaldoAFavorPilada), sin caja.
 * Las deudas de sacos y báscula NO se tocan.
 */
export const REF_ANTICIPO_PILADA = "anticipo_pilado";

type Db = Pick<PoolClient, "query">;

/** Lo que el socio tiene a favor por pilada (lo que la Matriz le debe en servicio). */
export async function saldoAFavorPilada(db: Db, socioId: string): Promise<number> {
  const matrizId = await getMatrizId(db as PoolClient);
  const r = await db.query(
    `SELECT COALESCE(SUM(ap.balance), 0)::float AS s
       FROM accounts_payable ap
       JOIN accounts_receivable ar ON ar.reference_type = $3 AND ar.reference_id = ap.reference_id AND ar.accionista_id = $2
      WHERE ap.reference_type = $3 AND ap.accionista_id = $1 AND ap.status <> 'CANCELLED'`,
    [matrizId, socioId, REF_ANTICIPO_PILADA]
  );
  return round2(Number(r.rows[0].s));
}

/** Pilada pendiente del socio con la Matriz (Por Cobrar de la Matriz), de la más vieja a la más nueva. */
async function piladaPendiente(db: Db, matrizId: string, socioId: string) {
  return (await db.query(
    `SELECT ar.id, ar.balance::float AS balance
       FROM accounts_receivable ar
       JOIN pilado_services ps ON ps.receivable_id = ar.id
      WHERE ar.accionista_id = $1 AND ps.client_accionista_id = $2 AND ar.reference_type = 'pilado_service'
        AND ar.status <> 'CANCELLED' AND ar.balance > 0.005
      ORDER BY ar.created_at
      FOR UPDATE OF ar`,
    [matrizId, socioId]
  )).rows as Array<{ id: string; balance: number }>;
}

export type AbonoPiladaInput = { socioId: string; monto: number; cashRegisterId: string; medio?: "EFECTIVO" | "BANCO"; nota?: string | null };

export async function abonarPilada(
  client: PoolClient,
  auth: AuthenticatedRequest,
  input: AbonoPiladaInput,
  cobrar: (ids: string[], monto: number) => Promise<unknown>
) {
  const matrizId = await getMatrizId(client);
  if (auth.accionistaId !== matrizId) throw new ApiError(409, "El abono por pilada se recibe en la caja de la Matriz.");
  const socio = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active", [input.socioId])).rows[0];
  if (!socio || socio.id === matrizId) throw new ApiError(400, "Elige el socio que abona.");
  const monto = round2(input.monto);
  if (!(monto > 0)) throw new ApiError(400, "Escribe cuánto abona.");
  const caja = (await client.query(
    "SELECT id, status, accionista_id FROM cash_registers WHERE id = $1 FOR UPDATE", [input.cashRegisterId]
  )).rows[0];
  if (!caja || caja.accionista_id !== matrizId || caja.status !== "OPEN") throw new ApiError(409, "Abre la caja de la Matriz para recibir el abono.");

  // 1) Lo que debe de pilada.
  const pend = await piladaPendiente(client, matrizId, socio.id);
  const debe = round2(pend.reduce((s, x) => s + x.balance, 0));
  const aplicado = round2(Math.min(debe, monto));
  if (aplicado > 0.005) await cobrar(pend.map((p) => p.id), aplicado);

  // 2) Lo que pasa: saldo a favor del socio.
  const aFavor = round2(monto - aplicado);
  let movimientoId: string | null = null;
  if (aFavor > 0.005) {
    const nota = input.nota?.trim() ? ` · ${input.nota.trim()}` : "";
    const desc = `Abono adelantado por pilada de ${socio.name}: queda a su favor${nota}`;
    movimientoId = (await client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, amount, description, medio, created_by)
       VALUES ($1, 'INCOME', 'COBRO_ENTRE_SOCIOS', $2, $3, $4, $5, $6) RETURNING id`,
      [caja.id, REF_ANTICIPO_PILADA, aFavor, desc, input.medio ?? null, auth.user?.id ?? null]
    )).rows[0].id;
    await client.query(
      `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
       VALUES ($1, $2, $3, $4, $5, $5, 'CONFIRMED')`,
      [matrizId, REF_ANTICIPO_PILADA, movimientoId, `Saldo a favor de ${socio.name} por pilada (se descuenta de sus próximas piladas)`, aFavor]
    );
    const matrizNombre = (await client.query("SELECT name FROM accionistas WHERE id = $1", [matrizId])).rows[0]?.name ?? "la Matriz";
    await client.query(
      `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
       VALUES ($1, $2, $3, $4, $5, $5, 'CONFIRMED')`,
      [socio.id, REF_ANTICIPO_PILADA, movimientoId, `Pilada pagada por adelantado a ${matrizNombre} (se descuenta de tus próximas piladas)`, aFavor]
    );
    // La plata sale de la caja abierta del socio (si la tiene).
    const cajaSocio = (await client.query(
      "SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY (tipo = 'EFECTIVO') DESC, opened_at DESC LIMIT 1", [socio.id]
    )).rows[0];
    if (cajaSocio) {
      const sale = (await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
         VALUES ($1, 'EXPENSE', 'PAGO_ENTRE_SOCIOS', $2, $3, $4, $5, $6) RETURNING id`,
        [cajaSocio.id, REF_ANTICIPO_PILADA, movimientoId, aFavor, `Abono adelantado por pilada a ${matrizNombre}: queda a tu favor${nota}`, auth.user?.id ?? null]
      )).rows[0].id;
      await client.query("UPDATE cash_movements SET reference_id = $2 WHERE id = $1", [movimientoId, sale]);
    }
    await notificar(client, {
      accionistaId: socio.id,
      titulo: `Abono por pilada a ${matrizNombre}`,
      mensaje: `Abonaste ${dinero(monto)} por pilada${aplicado > 0.005 ? `: ${dinero(aplicado)} pagaron lo que debías` : ""} y ${dinero(aFavor)} quedan a tu favor. Se descuentan solos de tus próximas piladas.`,
      monto: aFavor, referenciaTipo: "cash_movements", referenciaId: movimientoId
    });
  }
  return { socio: socio.name, debia: debe, aplicado, a_favor: aFavor, saldo_a_favor: await saldoAFavorPilada(client, socio.id), movimiento_id: movimientoId };
}

/**
 * Pilada NUEVA de un socio: se descuenta sola de su saldo a favor (sin caja). Baja por igual la pilada (Por Cobrar de la
 * Matriz y Por Pagar del socio) y el saldo a favor (Por Pagar de la Matriz y Por Cobrar del socio); la pilada lo dice en
 * su detalle.
 */
export async function aplicarSaldoAFavorPilada(client: Db, socioId: string | null | undefined, receivableId: string, payableId: string | null) {
  if (!socioId || !payableId) return 0;
  const matrizId = await getMatrizId(client as PoolClient);
  const pilada = (await client.query("SELECT balance::float AS b FROM accounts_receivable WHERE id = $1 FOR UPDATE", [receivableId])).rows[0];
  let resta = round2(Number(pilada?.b ?? 0));
  if (!(resta > 0.005)) return 0;
  const favores = (await client.query(
    `SELECT ap.id AS ap_id, ar.id AS ar_id, ap.balance::float AS saldo
       FROM accounts_payable ap
       JOIN accounts_receivable ar ON ar.reference_type = $3 AND ar.reference_id = ap.reference_id AND ar.accionista_id = $2 AND ar.status <> 'CANCELLED'
      WHERE ap.reference_type = $3 AND ap.accionista_id = $1 AND ap.status <> 'CANCELLED' AND ap.balance > 0.005
      ORDER BY ap.created_at
      FOR UPDATE OF ap, ar`,
    [matrizId, socioId, REF_ANTICIPO_PILADA]
  )).rows as Array<{ ap_id: string; ar_id: string; saldo: number }>;
  let total = 0;
  const bajar = async (tabla: string, id: string, x: number) => {
    await client.query(
      `UPDATE ${tabla} SET balance = round((balance - $2::numeric), 2),
              status = (CASE WHEN balance - $2::numeric < 0.01 THEN 'PAID' ELSE 'PARTIAL' END)::document_status WHERE id = $1`,
      [id, x]
    );
  };
  for (const f of favores) {
    if (resta <= 0.005) break;
    const x = round2(Math.min(resta, f.saldo));
    await bajar("accounts_receivable", receivableId, x);
    await bajar("accounts_payable", payableId, x);
    await bajar("accounts_payable", f.ap_id, x);
    await bajar("accounts_receivable", f.ar_id, x);
    resta = round2(resta - x);
    total = round2(total + x);
  }
  if (total > 0.005) {
    const nota = ` · se descontó $${total.toFixed(2)} de lo abonado por adelantado`;
    await client.query("UPDATE accounts_receivable SET description = left(description || $2, 1000) WHERE id = $1", [receivableId, nota]);
    await client.query("UPDATE accounts_payable SET description = left(description || $2, 1000) WHERE id = $1", [payableId, nota]);
  }
  return total;
}

/** Anular en Caja el abono adelantado (cualquiera de sus dos líneas): se anula el saldo a favor si no se usó todavía. */
export async function anularAbonoPilada(client: PoolClient, m: { id: string; movement: string; reference_id: string | null }) {
  const matrizMovId = m.movement === "INCOME" ? m.id : m.reference_id;
  if (!matrizMovId) return null;
  const cuentas = [
    ...(await client.query(`SELECT id, amount, balance, status, 'accounts_payable' AS t FROM accounts_payable WHERE reference_type = $2 AND reference_id = $1 FOR UPDATE`, [matrizMovId, REF_ANTICIPO_PILADA])).rows,
    ...(await client.query(`SELECT id, amount, balance, status, 'accounts_receivable' AS t FROM accounts_receivable WHERE reference_type = $2 AND reference_id = $1 FOR UPDATE`, [matrizMovId, REF_ANTICIPO_PILADA])).rows
  ].filter((c) => c.status !== "CANCELLED");
  const usada = cuentas.find((c) => Number(c.balance) < Number(c.amount) - 0.005);
  if (usada) throw new ApiError(409, `Ese saldo a favor ya se usó en una pilada (${dinero(Number(usada.amount) - Number(usada.balance))}): no se puede anular el abono.`);
  for (const c of cuentas) await client.query(`UPDATE ${c.t} SET balance = 0, status = 'CANCELLED' WHERE id = $1`, [c.id]);
  // La otra línea (la caja del otro): id de la pareja.
  const otraId = m.movement === "INCOME" ? m.reference_id : matrizMovId;
  return otraId;
}
