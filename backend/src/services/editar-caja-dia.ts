// ✏️ Corregir un renglón de la 📒 Hoja del día con la clave (dueño 2026-12-08): la descripción siempre; el valor y la
// fecha solo en lo suelto (o un 🔄 traslado, sus dos patas) y con la caja abierta. Los saldos se calculan al leer, así
// que basta con cambiar el movimiento. Lo de antes → después queda en la bitácora (auditResumen).
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";

export type MovEditable = {
  id: string; reference_type: string | null; es_fondo: boolean | null; por_cuenta_de: string | null; ligado: boolean;
};

const TRASPASO = "traspaso_interno";

/** Por qué no se cambia el valor ni la fecha (null = sí se puede). Lógica pura. */
export function porQueNoCambiaValor(movs: MovEditable[], cajaAbierta: boolean): string | null {
  if (!cajaAbierta) return "Esa caja ya se cerró: el valor y la fecha ya no se cambian. Anúlalo y regístralo bien en la caja de hoy.";
  if (!movs.length) return "Este renglón no movió la caja (fiado, a su fomento, a crédito…): para cambiar el valor o la fecha anúlalo y escríbelo de nuevo.";
  const traslado = movs.every((m) => m.reference_type === TRASPASO);
  if (traslado ? movs.length !== 2 : movs.length !== 1) return "Este renglón movió varias cosas: para cambiar el valor o la fecha anúlalo y escríbelo de nuevo.";
  for (const m of movs) {
    if (m.reference_type && m.reference_type !== TRASPASO) return "Esto viene de otro registro (una venta, un cobro, un pago, un fomento…): para cambiar el valor o la fecha anúlalo y hazlo de nuevo.";
    if (m.es_fondo || m.por_cuenta_de || m.ligado) return "Esto está ligado a una cuenta o a un socio: para cambiar el valor o la fecha anúlalo y hazlo de nuevo.";
  }
  return null;
}

/** La fecha nueva tiene que caer dentro de la caja: desde que se abrió hasta hoy. */
export function porQueNoCambiaFecha(fecha: string, abierta: string, hoy: string): string | null {
  if (fecha > hoy) return "No se puede poner una fecha futura.";
  if (fecha < abierta) return `Esta caja se abrió el ${abierta.split("-").reverse().join("/")}: no se puede poner una fecha anterior.`;
  return null;
}

type Pedido = { clave: string; accionistaId: string | null; descripcion?: string; monto?: number; fecha?: string; hoy: string };
type Caja = { id: string; status: string; abierta: string };

async function cajaDe(client: PoolClient, cajaId: string, accionistaId: string | null): Promise<Caja> {
  const c = (await client.query(
    `SELECT id, status, ((opened_at AT TIME ZONE 'America/Guayaquil')::date)::text AS abierta FROM cash_registers
      WHERE id = $1 AND accionista_id = $2 FOR UPDATE`,
    [cajaId, accionistaId]
  )).rows[0] as Caja | undefined;
  if (!c) throw new ApiError(404, "Eso no es de esta caja. Refresca la hoja.");
  return c;
}

/** Los movimientos vivos (con su pata del 🔄 traslado) que se cambian juntos. */
async function movimientosDe(client: PoolClient, ids: string[]) {
  if (!ids.length) return [];
  const rows = (await client.query(
    `WITH base AS (SELECT id, reference_id FROM cash_movements WHERE id = ANY($1::uuid[]))
     SELECT m.id, m.reference_type, m.es_fondo, m.por_cuenta_de, m.description, m.amount::float AS amount,
            ((m.created_at AT TIME ZONE 'America/Guayaquil')::date)::text AS dia,
            EXISTS (SELECT 1 FROM cash_movement_cuentas c WHERE c.cash_movement_id = m.id) AS ligado
       FROM cash_movements m
      WHERE m.reversal_of IS NULL AND m.reversed_at IS NULL
        AND (m.id IN (SELECT id FROM base)
             OR (m.reference_type = '${TRASPASO}' AND (m.id IN (SELECT reference_id FROM base) OR m.reference_id IN (SELECT id FROM base))))
      ORDER BY m.created_at, m.id
      FOR UPDATE OF m`,
    [ids]
  )).rows as Array<MovEditable & { description: string | null; amount: number; dia: string }>;
  return rows;
}

const fechaTxt = (f: string) => f.split("-").reverse().join("/");
const dinero = (n: number) => `$${n.toFixed(2)}`;

export async function editarFilaDeLaHoja(client: PoolClient, o: Pedido) {
  const [tipo, id] = [o.clave.slice(0, 1), o.clave.slice(2)];
  if (!/^[0-9a-f-]{36}$/i.test(id) || (tipo !== "r" && tipo !== "m")) throw new ApiError(400, "Ese renglón no se puede corregir.");
  const descripcion = o.descripcion?.trim().replace(/\s+/g, " ");
  if (descripcion !== undefined && descripcion.length < 2) throw new ApiError(400, "Escribe la descripción.");

  let cajaId: string; let renglon: { id: string; detalle: string; monto: number; fecha: string } | null = null; let movIds: string[];
  if (tipo === "r") {
    const r = (await client.query(
      `SELECT id, cash_register_id, detalle, monto::float AS monto, fecha::text AS fecha, anulado_at FROM caja_renglones
        WHERE id = $1 AND accionista_id = $2 FOR UPDATE`,
      [id, o.accionistaId]
    )).rows[0];
    if (!r) throw new ApiError(404, "Ese renglón no existe o es de otra caja. Refresca la hoja.");
    if (r.anulado_at) throw new ApiError(409, "Ese renglón está anulado.");
    cajaId = r.cash_register_id; renglon = r;
    movIds = (await client.query(
      "SELECT id FROM cash_movements WHERE renglon_id = $1 AND reversal_of IS NULL AND reversed_at IS NULL", [id]
    )).rows.map((x: { id: string }) => x.id);
  } else {
    const m = (await client.query("SELECT cash_register_id, reversal_of, reversed_at FROM cash_movements WHERE id = $1", [id])).rows[0];
    if (!m) throw new ApiError(404, "Ese movimiento no existe. Refresca la hoja.");
    if (m.reversal_of || m.reversed_at) throw new ApiError(409, "Ese movimiento está anulado.");
    cajaId = m.cash_register_id; movIds = [id];
  }
  const caja = await cajaDe(client, cajaId, o.accionistaId);
  const movs = await movimientosDe(client, movIds);
  // Los «salió del banco» / «lo pagó el socio» que acompañan al renglón van con él; para el valor cuentan como otro registro.
  const principal = renglon ? movs : movs.filter((m) => movIds.includes(m.id) || m.reference_type === TRASPASO);

  const antes = {
    descripcion: renglon ? renglon.detalle : (principal[0]?.description ?? ""),
    monto: renglon ? renglon.monto : (principal[0]?.amount ?? 0),
    fecha: renglon ? renglon.fecha : (principal[0]?.dia ?? o.hoy)
  };
  const monto = o.monto === undefined ? antes.monto : round2(o.monto);
  const fecha = o.fecha ?? antes.fecha;
  const cambiaMonto = Math.abs(monto - antes.monto) >= 0.005;
  const cambiaFecha = fecha !== antes.fecha;
  const cambiaDescr = descripcion !== undefined && descripcion !== antes.descripcion;
  if (!cambiaMonto && !cambiaFecha && !cambiaDescr) throw new ApiError(400, "No cambiaste nada.");

  if (cambiaMonto || cambiaFecha) {
    const motivo = porQueNoCambiaValor(principal, caja.status === "OPEN");
    if (motivo) throw new ApiError(409, motivo);
    if (cambiaFecha) { const f = porQueNoCambiaFecha(fecha, caja.abierta, o.hoy); if (f) throw new ApiError(400, f); }
  }

  if (cambiaDescr) {
    if (renglon) {
      await client.query("UPDATE caja_renglones SET detalle = $2 WHERE id = $1", [renglon.id, descripcion]);
      // En el movimiento el detalle va dentro de un texto más largo: se cambia solo esa parte.
      if (antes.descripcion) {
        await client.query("UPDATE cash_movements SET description = replace(description, $2, $3) WHERE id = ANY($1::uuid[])",
          [movs.map((m) => m.id), antes.descripcion, descripcion]);
      }
    } else {
      await client.query("UPDATE cash_movements SET description = $2 WHERE id = ANY($1::uuid[])", [principal.map((m) => m.id), descripcion]);
    }
  }
  if (cambiaMonto) {
    await client.query("UPDATE cash_movements SET amount = $2 WHERE id = ANY($1::uuid[])", [principal.map((m) => m.id), monto]);
    if (renglon) await client.query("UPDATE caja_renglones SET monto = $2 WHERE id = $1", [renglon.id, monto]);
  }
  if (cambiaFecha) {
    // Misma hora del día, en la fecha nueva (hora de Ecuador).
    await client.query(
      `UPDATE cash_movements SET created_at = (($2::date + (created_at AT TIME ZONE 'America/Guayaquil')::time) AT TIME ZONE 'America/Guayaquil')
        WHERE id = ANY($1::uuid[])`,
      [movs.map((m) => m.id), fecha]
    );
    if (renglon) await client.query("UPDATE caja_renglones SET fecha = $2::date WHERE id = $1", [renglon.id, fecha]);
  }

  const partes: string[] = [];
  if (cambiaFecha) partes.push(`fecha ${fechaTxt(antes.fecha)} → ${fechaTxt(fecha)}`);
  if (cambiaDescr) partes.push(`«${antes.descripcion}» → «${descripcion}»`);
  if (cambiaMonto) partes.push(`valor ${dinero(antes.monto)} → ${dinero(monto)}`);
  return { antes, ahora: { descripcion: descripcion ?? antes.descripcion, monto, fecha }, resumen: partes.join(" · ") };
}
