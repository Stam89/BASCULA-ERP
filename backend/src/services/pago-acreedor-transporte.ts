import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { repartirCompensacion } from "../utils/campo-cuentas.js";

/**
 * 💸 Un socio le paga DIRECTO a un acreedor de Transporte con lo que él le debe a Transporte (dueño 2026-12-04: «STALYN va
 * a hacer un pago a LOZANO de lo que le debe STALYN a Transporte, y Transporte a LOZANO»).
 *  · El dinero sale de la caja del socio (eso lo registra el pago de su Por Pagar).
 *  · En Transporte NO entra plata a su caja: por la cuenta interna CRUCE PILADORA entra el abono al servicio del socio
 *    y sale el pago a la Por Pagar del acreedor (las dos con el cliente del socio, así el cruce queda en cero).
 *  · Los movimientos llevan `referencia = cash_movements:<id>`: al anular ese pago en Caja se borran y todo vuelve.
 */
const CRUCE = "CRUCE PILADORA";
const r2 = (n: number) => Math.round(n * 100) / 100;
export const refPagoDirecto = (movId: string) => `cash_movements:${movId}`;

type Db = Pick<PoolClient, "query">;

export async function saldoAcreedorTransporte(client: Db, acreedor: string): Promise<Array<{ id: string; saldo: number }>> {
  await client.query("SELECT id FROM campo_cxp WHERE lower(trim(acreedor)) = lower(trim($1)) ORDER BY fecha, created_at FOR UPDATE", [acreedor]);
  return (await client.query(
    `SELECT p.id, (p.monto - COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m WHERE m.cxp_id = p.id AND m.signo = 'salida'), 0))::float AS saldo
       FROM campo_cxp p WHERE lower(trim(p.acreedor)) = lower(trim($1)) ORDER BY p.fecha, p.created_at`, [acreedor]
  )).rows.map((x) => ({ id: String(x.id), saldo: r2(Number(x.saldo)) })).filter((x) => x.saldo > 0.005);
}

export async function pagarAcreedorDeTransporte(
  client: PoolClient,
  o: { abonos: Array<{ payableId: string; monto: number }>; acreedor: string; movimientoId: string; socio: string; userId?: string | null }
): Promise<{ acreedor: string; monto: number; saldo_acreedor: number }> {
  const total = r2(o.abonos.reduce((s, a) => s + a.monto, 0));
  const deudas = await saldoAcreedorTransporte(client, o.acreedor);
  const debe = r2(deudas.reduce((s, d) => s + d.saldo, 0));
  if (total > debe + 0.005) {
    throw new ApiError(409, `Transporte le debe a ${o.acreedor} solo ${debe.toFixed(2)}: no se le puede pagar ${total.toFixed(2)} por aquí.`);
  }
  const puente = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = $1", [CRUCE])).rows[0]?.id;
  if (!puente) throw new ApiError(409, "Falta la cuenta interna CRUCE PILADORA en Transporte.");
  const ref = refPagoDirecto(o.movimientoId);
  let clienteSocio: string | null = null;
  // El pago ya salió de la caja del socio: el disparador no debe sacarlo otra vez.
  await client.query("SELECT set_config('bascula.origen_pago', 'erp', true)");
  for (const a of o.abonos) {
    const ap = (await client.query("SELECT reference_id FROM accounts_payable WHERE id = $1 AND reference_type = 'campo_servicio'", [a.payableId])).rows[0];
    if (!ap) throw new ApiError(409, "Solo lo que se le debe a Transporte se puede pagar directo a un acreedor de Transporte.");
    await client.query("SELECT 1 FROM campo_servicios WHERE id = $1 FOR UPDATE", [ap.reference_id]);
    const s = (await client.query("SELECT s.cliente_id, v.saldo_pendiente::float AS saldo FROM campo_servicios s JOIN campo_servicios_saldo v ON v.id = s.id WHERE s.id = $1", [ap.reference_id])).rows[0];
    if (!s) throw new ApiError(404, "El servicio de Transporte de esta cuenta ya no existe.");
    clienteSocio = s.cliente_id;
    const monto = r2(Math.min(a.monto, Number(s.saldo)));
    if (!(monto > 0)) continue;
    await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, servicio_id, cliente_id, referencia, created_by)
       VALUES ((now() AT TIME ZONE 'America/Guayaquil')::date, $1, 'entrada', $2, $3, $4, $5, $6, $7)`,
      [puente, monto, `${o.socio} le pagó directo a ${o.acreedor} por Transporte`, ap.reference_id, s.cliente_id, ref, o.userId ?? null]
    );
  }
  await client.query("SELECT set_config('bascula.origen_pago', '', true)");
  for (const a of repartirCompensacion(deudas, total)) {
    await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, cxp_id, cliente_id, proveedor, referencia, created_by)
       VALUES ((now() AT TIME ZONE 'America/Guayaquil')::date, $1, 'salida', $2, $3, $4, $5, $6, $7, $8)`,
      [puente, a.monto, `Pagado por ${o.socio} (de lo que le debe a Transporte)`, a.id, clienteSocio, o.acreedor, ref, o.userId ?? null]
    );
  }
  return { acreedor: o.acreedor, monto: total, saldo_acreedor: r2(debe - total) };
}

/** Al anular en Caja el pago: se borran sus dos lados en Transporte (los saldos se recalculan solos). true si era uno de estos. */
export async function deshacerPagoAcreedorDeTransporte(client: Db, movimientoId: string): Promise<boolean> {
  const r = await client.query("DELETE FROM campo_movimientos WHERE referencia = $1", [refPagoDirecto(movimientoId)]);
  return (r.rowCount ?? 0) > 0;
}
