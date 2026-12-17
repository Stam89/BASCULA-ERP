// 📅 Corregir la FECHA de cualquier movimiento de la caja (pedido del dueño 2026-12-08: «a uno sí me sale corregir y a otro
// no, ya que lo ingresé con fecha mal; que salga todo lo que se pueda corregir»).
// Todo lo que nació en la MISMA operación lleva la misma hora exacta (created_at = now() de su transacción): el
// movimiento, su pata del banco o del otro socio, la venta y su salida de inventario, la cuenta por cobrar o por pagar,
// el pago de nómina, la entrega de fomento… Se pasa TODO eso al día nuevo (misma hora de Ecuador), así nada queda en
// días distintos. Solo dentro de cajas que ya estaban abiertas ese día y en meses sin cierre (el de antes y el nuevo).
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";

const TZ = "America/Guayaquil";
/** Tablas de operaciones (no catálogos ni bitácora) cuyo created_at marca el día de la operación. */
const TABLAS = [
  "cash_movements", "cash_movement_cuentas", "sales", "inventory_movements", "ventas_detalle_por_asignar", "accounts_receivable",
  "accounts_payable", "equipment_maintenance", "campo_movimientos", "campo_servicios", "campo_cxp", "fomento_entregas", "fomento_pagos",
  "worker_payments", "worker_advances", "cuadrilla_entries", "dinero_entre_socios", "cruces_entre_socios", "cortesias", "expenses",
  "repuesto_movimientos", "sack_movements", "insumo_movements", "advance_applications", "prestamo_descuentos", "matriz_packaging_charges",
  "matriz_service_charges", "deudas_manuales", "caja_renglones", "campo_mantenimientos", "campo_compensaciones", "liquidations"
] as const;
/** Además del created_at, su columna `fecha` es el día de la operación. */
// Transporte (2026-12-09): el gasto (campo_cxp), el servicio y la hoja de vida de la máquina también llevan su `fecha`;
// antes solo se movía el created_at y el gasto quedaba en un día y su cruce en otro.
const CON_FECHA = new Set(["fomento_entregas", "fomento_pagos", "campo_movimientos", "caja_renglones", "campo_cxp", "campo_servicios", "campo_mantenimientos", "campo_compensaciones"]);
/** Columnas que guardan el momento del pago con el mismo now() de la operación. Anular un pago de nómina lo reconoce por
 *  esa hora exacta (nomina-reabrir.ts): si una se queda atrás, el sueldo, la bajada o su anticipo ya no vuelven a pendiente. */
const OTRAS = [
  ["worker_payments", "paid_at"], ["worker_advances", "applied_at"], ["cuadrilla_entries", "paid_at"], ["cuadrilla_advances", "issued_at"],
  ["farmer_advances", "issued_at"], ["admin_salary_payments", "paid_at"], ["prestamo_cuotas", "pagada_at"], ["sales_orders", "delivered_at"],
  ["cuenta_saldo_eventos", "creado"]
] as const;

/** Por qué no se puede poner esa fecha (null = sí). Lógica pura. */
export function porQueNoFecha(o: { fecha: string; antes: string; hoy: string; abiertas: Array<{ nombre: string; abierta: string; cerrada?: string | null }>; mesesCerrados: string[] }): string | null {
  if (o.fecha === o.antes) return "Esa ya es su fecha.";
  if (o.fecha > o.hoy) return "No se puede poner una fecha futura.";
  for (const c of o.abiertas) {
    if (o.fecha < c.abierta) return `La caja de ${c.nombre} se abrió el ${c.abierta.split("-").reverse().join("/")}: no se puede poner una fecha anterior. Anúlalo y regístralo en la caja de ese día.`;
    if (c.cerrada && o.fecha > c.cerrada) return `La caja de ${c.nombre} se cerró el ${c.cerrada.split("-").reverse().join("/")}: no se puede poner una fecha posterior.`;
  }
  if (o.mesesCerrados.length) return `El mes ${o.mesesCerrados[0]} ya tiene su cierre: para mover algo de ese mes, primero anula el cierre.`;
  return null;
}

const nuevoDia = (col: string) => `(($2::date + (${col} AT TIME ZONE '${TZ}')::time) AT TIME ZONE '${TZ}')`;

/** Pasa a `fecha` (misma hora de Ecuador) todo lo que guardó exactamente esa hora. `hora` va en texto: un Date de
 *  JavaScript pierde los microsegundos y ya no sería la misma. Devuelve cuántas filas cambió. */
const moverLoDeEsaHora = (client: PoolClient, hora: string, fecha: string) => mover(client, hora, fecha, nuevoDia, "$2::date");

/** ✏️ Igual, pero a una hora exacta: lo corregido queda en el lugar (día y hora) de lo que reemplaza. */
export const moverAEsaHora = (client: PoolClient, hora: string, destino: string) =>
  mover(client, hora, destino, () => "$2::timestamptz", `($2::timestamptz AT TIME ZONE '${TZ}')::date`);

async function mover(client: PoolClient, hora: string, valor: string, nuevo: (col: string) => string, dia: string): Promise<number> {
  const existentes = new Set((await client.query(
    `SELECT table_name || '.' || column_name AS k FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = ANY($1::text[])`,
    [["created_at", "fecha", ...new Set(OTRAS.map(([, col]) => col))]]
  )).rows.map((x: { k: string }) => x.k));
  let filas = 0;
  for (const t of TABLAS) {
    if (!existentes.has(`${t}.created_at`)) continue;
    const conFecha = CON_FECHA.has(t) && existentes.has(`${t}.fecha`);
    // En la hoja de vida de Transporte `fecha` es «📅 se hizo el»: si era otro día que el del pago, se respeta.
    const suDia = t === "campo_mantenimientos" ? `CASE WHEN fecha = (created_at AT TIME ZONE '${TZ}')::date THEN ${dia} ELSE fecha END` : dia;
    const r = await client.query(
      `UPDATE ${t} SET ${conFecha ? `fecha = ${suDia}, ` : ""}created_at = ${nuevo("created_at")} WHERE created_at = $1::timestamptz`,
      [hora, valor]
    );
    filas += r.rowCount ?? 0;
  }
  for (const [t, col] of OTRAS) {
    if (existentes.has(`${t}.${col}`)) await client.query(`UPDATE ${t} SET ${col} = ${nuevo(col)} WHERE ${col} = $1::timestamptz`, [hora, valor]);
  }
  return filas;
}

/** Lo que registró la transacción actual (su hora es now()) queda en ese día. Lo usa el renglón de la 📒 Hoja del día. */
export async function pasarLoDeAhoraA(client: PoolClient, fecha: string): Promise<void> {
  const ahora = (await client.query("SELECT now()::text AS h")).rows[0].h as string;
  await moverLoDeEsaHora(client, ahora, fecha);
}

/** Meses con cierre vigente entre esos días, para cada accionista («12/2026»). */
async function mesesCerrados(client: PoolClient, accionistas: Iterable<string>, dias: string[]): Promise<string[]> {
  const cerrados: string[] = [];
  for (const acc of new Set(accionistas)) {
    for (const ym of new Set(dias.map((d) => d.slice(0, 7)))) {
      const [anio, mes] = ym.split("-").map(Number);
      const c = await client.query("SELECT 1 FROM cierres_mes WHERE accionista_id = $1 AND anio = $2 AND mes = $3 AND anulado_at IS NULL LIMIT 1", [acc, anio, mes]);
      if (c.rowCount) cerrados.push(`${String(mes).padStart(2, "0")}/${anio}`);
    }
  }
  return cerrados;
}

/**
 * 📅 Fecha de un renglón de la 📒 Hoja del día (dueño 2026-12-17: «y no me deja cambiar la fecha», la quincena de LENIN):
 * lo que movió en la caja y lo que dejó en otro lado (la quincena en Nómina, el fomento, la cuenta…) pasan juntos a ese
 * día. Si se escribió para un día anterior, sus movimientos ya están en ese día pero otras tablas guardan la hora en que
 * se escribió (la del renglón): por eso se mueven las dos horas.
 */
export async function cambiarFechaDeRenglon(client: PoolClient, o: { id: string; accionistaId: string | null | undefined; fecha: string; hoy: string }) {
  const r = (await client.query(
    `SELECT r.id, r.created_at::text AS t, r.fecha::text AS dia, r.accionista_id, a.name AS nombre, r.detalle, r.quien, r.monto::float AS monto, r.anulado_at,
            ((c.opened_at AT TIME ZONE '${TZ}')::date)::text AS abierta, ((c.closed_at AT TIME ZONE '${TZ}')::date)::text AS cerrada
       FROM caja_renglones r JOIN cash_registers c ON c.id = r.cash_register_id JOIN accionistas a ON a.id = r.accionista_id
      WHERE r.id = $1 AND r.accionista_id = $2 FOR UPDATE OF r`,
    [o.id, o.accionistaId ?? null]
  )).rows[0];
  if (!r) throw new ApiError(404, "Ese renglón no existe o es de otra caja. Refresca la hoja.");
  if (r.anulado_at) throw new ApiError(409, "Ese renglón está anulado.");
  // Puede haber movido también la caja de otro socio (cobro o pago por su cuenta): con uno por hora basta.
  const movs = (await client.query(
    `SELECT DISTINCT ON (m.created_at) m.id, c.accionista_id FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id
      WHERE m.renglon_id = $1 AND m.reversal_of IS NULL AND m.reversed_at IS NULL ORDER BY m.created_at, (c.accionista_id <> $2), m.id`,
    [r.id, r.accionista_id]
  )).rows as Array<{ id: string; accionista_id: string }>;
  const otras = new Set<string>();
  let movimientos = 0;
  for (const m of movs) {
    const x = await cambiarFechaDeMovimiento(client, { id: m.id, accionistaId: m.accionista_id, fecha: o.fecha, hoy: o.hoy });
    movimientos += x.movimientos;
    x.otras_cajas.forEach((n) => otras.add(n));
  }
  if (!movs.length) {
    const motivo = porQueNoFecha({
      fecha: o.fecha, antes: r.dia, hoy: o.hoy, abiertas: [{ nombre: r.nombre, abierta: r.abierta, cerrada: r.cerrada }],
      mesesCerrados: await mesesCerrados(client, [r.accionista_id], [o.fecha, r.dia])
    });
    if (motivo) throw new ApiError(motivo.startsWith("Esa ya") ? 400 : 409, motivo);
    // Sin caja (fiado, a crédito, a su fomento): lo que dejó guarda la hora de ese día.
    for (const h of await horasDeLoQueDejo(client, r.id)) await moverLoDeEsaHora(client, h, o.fecha);
  }
  await moverLoDeEsaHora(client, r.t, o.fecha);
  await client.query("UPDATE caja_renglones SET fecha = $2::date WHERE id = $1", [r.id, o.fecha]);
  return { antes: r.dia as string, ahora: o.fecha, movimientos, otras_cajas: [...otras] };
}

/** Las horas exactas de lo que dejó un renglón que no movió la caja (datos.refs). */
async function horasDeLoQueDejo(client: PoolClient, renglonId: string): Promise<string[]> {
  const refs = (await client.query(
    `SELECT e->>'t' AS t, e->>'id' AS id FROM caja_renglones r
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.datos->'refs') = 'array' THEN r.datos->'refs' ELSE '[]'::jsonb END) e
      WHERE r.id = $1`, [renglonId]
  )).rows as Array<{ t: string; id: string }>;
  const TABLA: Record<string, string> = { accounts_payable: "accounts_payable", accounts_receivable: "accounts_receivable", sales: "sales", por_asignar: "ventas_detalle_por_asignar", fomento_entregas: "fomento_entregas", fomento_pagos: "fomento_pagos" };
  const horas = new Set<string>();
  for (const x of refs) {
    if (!TABLA[x.t]) continue;
    const h = (await client.query(`SELECT created_at::text AS h FROM ${TABLA[x.t]} WHERE id = $1`, [x.id])).rows[0]?.h as string | undefined;
    if (h) horas.add(h);
  }
  return [...horas];
}

export async function cambiarFechaDeMovimiento(client: PoolClient, o: { id: string; accionistaId: string | null | undefined; fecha: string; hoy: string }) {
  const m = (await client.query(
    `SELECT m.id, m.created_at::text AS t, m.reversal_of, m.reversed_at, m.description, m.amount::float AS amount,
            ((m.created_at AT TIME ZONE '${TZ}')::date)::text AS dia
       FROM cash_movements m JOIN cash_registers r ON r.id = m.cash_register_id
      WHERE m.id = $1 AND r.accionista_id = $2 FOR UPDATE OF m`,
    [o.id, o.accionistaId ?? null]
  )).rows[0];
  if (!m) throw new ApiError(404, "Ese movimiento no es de esta caja. Refresca la hoja.");
  if (m.reversal_of) throw new ApiError(400, "Esa fila es una anulación: no se le cambia la fecha.");
  if (m.reversed_at) throw new ApiError(409, "Ese movimiento está anulado.");

  // Lo que se movió en la misma operación (en esta caja o en la de otro socio).
  const grupo = (await client.query(
    `SELECT m.id, m.reversed_at, r.id AS caja, a.name AS nombre, a.id AS accionista_id,
            ((r.opened_at AT TIME ZONE '${TZ}')::date)::text AS abierta, ((r.closed_at AT TIME ZONE '${TZ}')::date)::text AS cerrada
       FROM cash_movements m JOIN cash_registers r ON r.id = m.cash_register_id JOIN accionistas a ON a.id = r.accionista_id
      WHERE m.created_at = $1::timestamptz AND m.reversal_of IS NULL FOR UPDATE OF m`,
    // En texto: un Date de JavaScript pierde los microsegundos y ya no sería la misma hora.
    [m.t]
  )).rows as Array<{ id: string; reversed_at: Date | null; caja: string; nombre: string; accionista_id: string; abierta: string; cerrada: string | null }>;
  if (!grupo.length) throw new ApiError(409, "No se encontró la operación de ese movimiento. Refresca la hoja.");
  if (grupo.some((g) => g.reversed_at)) throw new ApiError(409, "Parte de esa operación ya se anuló: anula lo que quede y regístralo de nuevo con la fecha correcta.");
  const cajas = [...new Map(grupo.map((g) => [g.caja, g])).values()];
  const cerrados = await mesesCerrados(client, cajas.map((c) => c.accionista_id), [o.fecha, String(m.dia)]);
  const motivo = porQueNoFecha({ fecha: o.fecha, antes: m.dia, hoy: o.hoy, abiertas: cajas, mesesCerrados: cerrados });
  if (motivo) throw new ApiError(motivo.startsWith("Esa ya") ? 400 : 409, motivo);

  const filas = await moverLoDeEsaHora(client, m.t, o.fecha);
  // El renglón de la 📒 Hoja del día que lo escribió (pudo nacer en otro momento que sus movimientos).
  await client.query(
    "UPDATE caja_renglones SET fecha = $2::date WHERE id IN (SELECT renglon_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND renglon_id IS NOT NULL)",
    [grupo.map((g) => g.id), o.fecha]
  );
  return {
    antes: m.dia as string, ahora: o.fecha, movimientos: grupo.length, otras_cajas: cajas.filter((c) => c.accionista_id !== o.accionistaId).map((c) => c.nombre),
    registros: filas, descripcion: m.description as string | null, monto: m.amount as number
  };
}

/** 📅 Pasa a `fecha` TODO lo que la transacción actual registró (created_at = now()), en cualquier caja (también la del
 *  otro socio). Sin fecha o con la de hoy no hace nada. Las reglas son las de «corregir fecha» (cajas abiertas ese día,
 *  meses sin cierre). Dueño 2026-12-10: abono por pilada, cuentas entre socios, traslado y cobro que recibió otro socio. */
export async function fecharOperacionActual(client: PoolClient, fecha: string | null | undefined, hoy: string): Promise<void> {
  if (!fecha || fecha === hoy) return;
  if (fecha > hoy) throw new ApiError(400, "La fecha del movimiento no puede ser futura.");
  const m = (await client.query(
    `SELECT m.id, r.accionista_id FROM cash_movements m JOIN cash_registers r ON r.id = m.cash_register_id
      WHERE m.created_at = now() AND m.reversal_of IS NULL ORDER BY m.id LIMIT 1`
  )).rows[0] as { id: string; accionista_id: string } | undefined;
  if (!m) return; // no movió ninguna caja (p. ej. un cruce sin plata): no hay nada que fechar
  await cambiarFechaDeMovimiento(client, { id: m.id, accionistaId: m.accionista_id, fecha, hoy });
}
