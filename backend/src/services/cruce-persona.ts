// ⇄ Cruce A MANO con una misma persona (dueño 2026-12-10): JACOBO MACIAS le debe arroz a STALYN (Por Cobrar) y
// STALYN le debe la selectora (Por Pagar). «Hacerle los descuentos manual, no automático»: el usuario escribe cuánto
// y bajan las DOS deudas en ese monto, sin caja (es un descuento, no entra ni sale plata). Se reparte de la cuenta más
// vieja a la más nueva en cada lado. Se puede anular (vuelven a deber lo mismo).
// La persona se reconoce igual que en el estado de cuenta: por el nombre con que aparece en Por Cobrar y Por Pagar.
// No entran las cuentas entre socios ni las de Transporte (esas tienen su propio cruce y su espejo).
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { filasDeLaCuenta } from "./estado-cuenta.js";
import type { pool as Pool } from "../db/pool.js";

type Db = Pick<typeof Pool, "query"> | PoolClient;
type Pendiente = { id: string; concepto: string; saldo: number; fecha: string };

const cruzable = (r: Record<string, unknown>) =>
  ["CONFIRMED", "PARTIAL"].includes(String(r.status)) && Number(r.balance) > 0.005 && !r.entre_socios
  && r.reference_type !== "campo_cxp" && !r.por_confirmar;

const aPendiente = (r: Record<string, unknown>): Pendiente => ({
  id: String(r.id), saldo: round2(Number(r.balance)), fecha: new Date(r.created_at as string).toISOString(),
  concepto: String(r.detalle_humano || r.description || (r.sale_number ? `Venta ${r.sale_number}` : "") || "Cuenta")
});

/** Lo que se puede cruzar con esa persona en la cuenta activa, y los cruces ya hechos (para anularlos). */
export async function consultarCruce(db: Db, accionistaId: string, nombre: string) {
  const [cxc, cxp] = await Promise.all([
    filasDeLaCuenta(db as never, "CXC", accionistaId, nombre),
    filasDeLaCuenta(db as never, "CXP", accionistaId, nombre)
  ]);
  const porOrden = (a: Pendiente, b: Pendiente) => a.fecha.localeCompare(b.fecha);
  const pc = (cxc as Array<Record<string, unknown>>).filter(cruzable).map(aPendiente).sort(porOrden);
  const pp = (cxp as Array<Record<string, unknown>>).filter(cruzable).map(aPendiente).sort(porOrden);
  const hechos = (await db.query(
    `SELECT lote, to_char(MIN(created_at) AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha,
            (SUM(monto) FILTER (WHERE tabla = 'accounts_receivable'))::float AS monto, MAX(nota) AS nota
       FROM cruces_persona
      WHERE accionista_id = $1 AND upper(trim(nombre)) = upper(trim($2)) AND anulado_at IS NULL
      GROUP BY lote ORDER BY MIN(created_at) DESC LIMIT 20`,
    [accionistaId, nombre]
  )).rows;
  const meDebe = round2(pc.reduce((s, x) => s + x.saldo, 0));
  const leDebo = round2(pp.reduce((s, x) => s + x.saldo, 0));
  return { nombre, me_debe: meDebe, le_debo: leDebo, maximo: round2(Math.min(meDebe, leDebo)), por_cobrar: pc, por_pagar: pp, cruces: hechos };
}

export async function cruzarConPersona(client: PoolClient, o: { accionistaId: string; nombre: string; monto: number; nota?: string; userId: string | null }) {
  const info = await consultarCruce(client, o.accionistaId, o.nombre);
  const monto = round2(o.monto);
  if (info.por_cobrar.length === 0) throw new ApiError(409, `${o.nombre} no te debe nada en esta cuenta.`);
  if (info.por_pagar.length === 0) throw new ApiError(409, `No le debes nada a ${o.nombre} en esta cuenta.`);
  if (monto > info.maximo + 0.001) throw new ApiError(409, `Lo más que se puede cruzar es $${info.maximo.toFixed(2)} (lo menor entre lo que te debe y lo que le debes).`);
  const lote = randomUUID();
  const aplicar = async (tabla: "accounts_receivable" | "accounts_payable", cuentas: Pendiente[]) => {
    // Candado y saldo actual de cada cuenta (otra persona pudo cobrar/pagar mientras tanto).
    const vivos = (await client.query(
      `SELECT id, amount::float AS amount, balance::float AS balance FROM ${tabla}
        WHERE id = ANY($1::uuid[]) AND accionista_id = $2 AND status::text IN ('CONFIRMED', 'PARTIAL') FOR UPDATE`,
      [cuentas.map((c) => c.id), o.accionistaId]
    )).rows as Array<{ id: string; amount: number; balance: number }>;
    const de = new Map(vivos.map((v) => [v.id, v]));
    let falta = monto;
    for (const c of cuentas) {
      const v = de.get(c.id);
      if (!v || falta < 0.005) continue;
      const parte = round2(Math.min(falta, v.balance));
      if (parte < 0.005) continue;
      const nuevo = round2(v.balance - parte);
      await client.query(
        `UPDATE ${tabla} SET balance = $2, status = (CASE WHEN $2 < 0.01 THEN 'PAID' ELSE 'PARTIAL' END)::document_status WHERE id = $1`,
        [v.id, nuevo]
      );
      await client.query(
        `INSERT INTO cruces_persona (lote, accionista_id, nombre, tabla, cuenta_id, monto, nota, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [lote, o.accionistaId, o.nombre, tabla, v.id, parte, o.nota ?? null, o.userId]
      );
      falta = round2(falta - parte);
    }
    if (falta > 0.005) throw new ApiError(409, "Las cuentas cambiaron mientras tanto: vuelve a abrir y revisa los saldos.");
  };
  await aplicar("accounts_receivable", info.por_cobrar);
  await aplicar("accounts_payable", info.por_pagar);
  return { lote, monto, me_debe: round2(info.me_debe - monto), le_debo: round2(info.le_debo - monto) };
}

/** Deshace un cruce: las dos deudas vuelven a quedar como estaban. */
export async function anularCruce(client: PoolClient, lote: string, accionistaId: string, userId: string | null) {
  const filas = (await client.query(
    "SELECT id, tabla, cuenta_id, monto::float AS monto FROM cruces_persona WHERE lote = $1 AND accionista_id = $2 AND anulado_at IS NULL FOR UPDATE",
    [lote, accionistaId]
  )).rows as Array<{ id: string; tabla: string; cuenta_id: string; monto: number }>;
  if (!filas.length) throw new ApiError(404, "Ese cruce ya no está vigente.");
  for (const x of filas) {
    const tabla = x.tabla === "accounts_payable" ? "accounts_payable" : "accounts_receivable";
    await client.query(
      `UPDATE ${tabla} SET balance = balance + $2,
              status = (CASE WHEN balance + $2 >= amount - 0.005 THEN 'CONFIRMED' ELSE 'PARTIAL' END)::document_status
        WHERE id = $1`,
      [x.cuenta_id, x.monto]
    );
  }
  await client.query("UPDATE cruces_persona SET anulado_at = now(), anulado_by = $2 WHERE lote = $1 AND anulado_at IS NULL", [lote, userId]);
  return { ok: true, monto: round2(filas.filter((x) => x.tabla === "accounts_receivable").reduce((s, x) => s + x.monto, 0)) };
}
