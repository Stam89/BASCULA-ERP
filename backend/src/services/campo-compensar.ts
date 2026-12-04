import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { repartirCompensacion } from "../utils/campo-cuentas.js";
import { getMatrizId } from "./matriz.js";

type Db = Pick<PoolClient, "query">;
const CRUCE = "CRUCE PILADORA";

/**
 * 🔁 Compensa lo que una persona le debe a Transporte (sus servicios) con lo que Transporte le debe a ella (sus Por
 * Pagar en Transporte), sin mover caja, por la cuenta interna CRUCE PILADORA. Devuelve el id del comprobante o null
 * si no hay saldo en los dos lados. Los Por Pagar/Por Cobrar espejo de la piladora los siguen los triggers.
 */
export async function compensarClienteCampo(
  client: Db, clienteId: string, o: { fecha?: string | null; userId?: string | null; concepto?: string } = {}
): Promise<{ id: string; monto: number } | null> {
  const persona = (await client.query("SELECT id, nombre FROM campo_clientes WHERE id = $1 FOR UPDATE", [clienteId])).rows[0];
  if (!persona) throw new ApiError(404, "Persona no encontrada.");
  // Deudas históricas con el mismo nombre exacto (no adivina parecidos).
  await client.query("UPDATE campo_cxp SET cliente_id = $1 WHERE cliente_id IS NULL AND lower(trim(acreedor)) = lower(trim($2))", [persona.id, persona.nombre]);
  await client.query("SELECT id FROM campo_servicios WHERE cliente_id = $1 ORDER BY fecha, created_at FOR UPDATE", [persona.id]);
  await client.query("SELECT id FROM campo_cxp WHERE cliente_id = $1 ORDER BY fecha, created_at FOR UPDATE", [persona.id]);
  const servicios = (await client.query(
    `SELECT s.id, v.saldo_pendiente::float AS saldo
       FROM campo_servicios s JOIN campo_servicios_saldo v ON v.id = s.id
      WHERE s.cliente_id = $1 AND v.saldo_pendiente > 0.005
      ORDER BY s.fecha, s.created_at`, [persona.id]
  )).rows.map((r) => ({ id: String(r.id), saldo: Number(r.saldo) }));
  const deudas = (await client.query(
    `SELECT p.id, (p.monto - COALESCE(SUM(m.monto) FILTER (WHERE m.signo = 'salida'), 0))::float AS saldo
       FROM campo_cxp p LEFT JOIN campo_movimientos m ON m.cxp_id = p.id
      WHERE p.cliente_id = $1
      GROUP BY p.id
     HAVING p.monto - COALESCE(SUM(m.monto) FILTER (WHERE m.signo = 'salida'), 0) > 0.005
      ORDER BY p.fecha, p.created_at`, [persona.id]
  )).rows.map((r) => ({ id: String(r.id), saldo: Number(r.saldo) }));
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const cxc = r2(servicios.reduce((s, x) => s + x.saldo, 0));
  const cxp = r2(deudas.reduce((s, x) => s + x.saldo, 0));
  const monto = r2(Math.min(cxc, cxp));
  if (!(monto > 0.005)) return null;
  const puente = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = $1", [CRUCE])).rows[0];
  if (!puente) throw new ApiError(409, "Falta la cuenta interna CRUCE PILADORA.");
  const fecha = o.fecha ?? null;
  const comp = (await client.query(
    `INSERT INTO campo_compensaciones (fecha, cliente_id, monto, cxc_antes, cxp_antes, created_by)
     VALUES (COALESCE($1::date, (now() AT TIME ZONE 'America/Guayaquil')::date), $2, $3, $4, $5, $6) RETURNING id`,
    [fecha, persona.id, monto, cxc, cxp, o.userId ?? null]
  )).rows[0];
  for (const a of repartirCompensacion(servicios, monto)) {
    await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, servicio_id, cliente_id, compensacion_id, created_by)
       VALUES (COALESCE($1::date, (now() AT TIME ZONE 'America/Guayaquil')::date), $2, 'entrada', $3, $4, $5, $6, $7, $8)`,
      [fecha, puente.id, a.monto, o.concepto ?? "Compensación CxC contra CxP", a.id, persona.id, comp.id, o.userId ?? null]
    );
  }
  for (const a of repartirCompensacion(deudas, monto)) {
    await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, cxp_id, cliente_id, compensacion_id, created_by)
       VALUES (COALESCE($1::date, (now() AT TIME ZONE 'America/Guayaquil')::date), $2, 'salida', $3, $4, $5, $6, $7, $8)`,
      [fecha, puente.id, a.monto, o.concepto ?? "Compensación CxP contra CxC", a.id, persona.id, comp.id, o.userId ?? null]
    );
  }
  return { id: String(comp.id), monto };
}

/**
 * 🔁 Cruce AUTOMÁTICO Matriz ↔ Transporte (dueño 2026-12-04: «la Piladora le debe a Transporte: lo que Transporte le
 * debe se debería ir bajando de esa deuda»). Si `accionistaId` es la Matriz y hay saldo en los dos lados, se compensa.
 * Los socios NO (sus deudas por pilada, sacos y báscula no se bajan solas).
 */
export async function cruzarMatrizConTransporte(client: Db, accionistaId: string | null | undefined, userId?: string | null) {
  if (!accionistaId) return null;
  const matrizId = await getMatrizId(client as PoolClient);
  if (accionistaId !== matrizId) return null;
  const nombre = (await client.query("SELECT name FROM accionistas WHERE id = $1", [matrizId])).rows[0]?.name;
  if (!nombre) return null;
  const cli = (await client.query("SELECT id FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($1)) LIMIT 1", [nombre])).rows[0];
  if (!cli) return null;
  return compensarClienteCampo(client, String(cli.id), { userId, concepto: `Cruce automático: ${nombre} ↔ Transporte` });
}
