// ✏️ Corregir un renglón de la 📒 Hoja del día con la clave (dueño 2026-12-08): la descripción y la fecha siempre (2026-12-17:
// la fecha pasa toda la operación a ese día, ver fecha-movimiento.ts); el valor solo en lo suelto (o un 🔄 traslado, sus dos
// patas) y con la caja abierta. Cambiar el valor, la persona, la cuenta o «qué es» en lo demás rehace la fila (caja-dia-anular.ts). Los saldos se calculan al leer, así que basta con cambiar el movimiento. Lo de antes →
// después queda en la bitácora (auditResumen).
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { quienYQue } from "./caja-dia.js";
import { cambiarFechaDeMovimiento, cambiarFechaDeRenglon } from "./fecha-movimiento.js";

export type MovEditable = {
  id: string; reference_type: string | null; es_fondo: boolean | null; por_cuenta_de: string | null; ligado: boolean;
};

const TRASPASO = "traspaso_interno";

/** Por qué no se cambia el valor (null = sí se puede). Lógica pura. */
export function porQueNoCambiaValor(movs: MovEditable[], cajaAbierta: boolean): string | null {
  if (!cajaAbierta) return "Esa caja ya se cerró: el valor ya no se cambia. Anúlalo y regístralo bien en la caja de hoy.";
  if (!movs.length) return "Este renglón no movió la caja (fiado, a su fomento, a crédito…): para cambiar el valor anúlalo y escríbelo de nuevo.";
  const traslado = movs.every((m) => m.reference_type === TRASPASO);
  if (traslado ? movs.length !== 2 : movs.length !== 1) return "Este renglón movió varias cosas: para cambiar el valor anúlalo y escríbelo de nuevo.";
  for (const m of movs) {
    if (m.reference_type && m.reference_type !== TRASPASO) return "Esto viene de otro registro (una venta, un cobro, un pago, un fomento…): para cambiar el valor anúlalo y hazlo de nuevo.";
    if (m.es_fondo || m.por_cuenta_de || m.ligado) return "Esto está ligado a una cuenta o a un socio: para cambiar el valor anúlalo y hazlo de nuevo.";
  }
  return null;
}

type Texto = { quien: string; detalle: string };
const junto = (x: Texto) => [x.quien, x.detalle].filter(Boolean).join(" · ");
const ultima = (t: string, viejo: string, nuevo: string) => { const i = t.lastIndexOf(viejo); return i < 0 ? t : t.slice(0, i) + nuevo + t.slice(i + viejo.length); };

/**
 * El texto nuevo de un movimiento cuando se corrige quién o qué se hizo. Lógica pura.
 *  · suelto (no viene de otro registro): es «QUIÉN · QUÉ SE HIZO», se escribe entero;
 *  · de otro registro (un cobro, un pago, la nómina…): su texto dice de quién es y otros lo leen, así que solo cambia la
 *    parte del detalle; si el detalle no estaba escrito ahí, queda como comentario « · 💬 …».
 */
export function textoCorregido(descripcion: string | null, antes: Texto, ahora: Texto, suelto: boolean, conservar = false): string {
  const d = descripcion ?? "";
  if (junto(antes) === junto(ahora)) return d;
  if (suelto) return junto(ahora);
  // Lo que se escribió en la hoja va completo dentro del texto.
  if (antes.quien && antes.detalle && d.includes(junto(antes))) return ultima(d, junto(antes), junto(ahora));
  if (antes.detalle === ahora.detalle) return d;
  // Por ese texto se sabe de quién es un pago de nómina, un descuento, un cobro…: no se borra, lo nuevo va como comentario.
  if (conservar) {
    const todo = d.replace(/ · 💬 .*$/, ""), nota = (ahora.detalle.startsWith(todo) ? ahora.detalle.slice(todo.length) : ahora.detalle).replace(/^[\s·💬]+/u, "");
    return nota ? `${todo} · 💬 ${nota}` : todo;
  }
  if (antes.detalle && d.includes(antes.detalle)) return ultima(d, ahora.detalle ? antes.detalle : d.includes(` · ${antes.detalle}`) ? ` · ${antes.detalle}` : antes.detalle, ahora.detalle).trim();
  const base = d.replace(/ · 💬 .*$/, "");
  return ahora.detalle ? `${base} · 💬 ${ahora.detalle}` : base;
}

// Lo que nació con el movimiento y repite su texto (la cuenta, la entrega del fomento, la hoja de vida, Transporte).
const CON_TEXTO: Array<[string, string]> = [["accounts_payable", "description"], ["accounts_receivable", "description"], ["fomento_entregas", "concepto"], ["equipment_maintenance", "description"],
  ["campo_cxp", "concepto"], ["campo_mantenimientos", "detalle"], ["campo_movimientos", "concepto"]];

/** Lo que nació con un texto libre: se escribe de nuevo sin perder nada. */
const SE_REESCRIBE = new Set(["fomento_entregas", "fomento_pagos", "equipment_maintenance", "repuesto_compra", "campo_cxp", "farmer_advances"]);

/** 📅 «Se hizo el»: el día del trabajo en la hoja de vida de la máquina (planta o Transporte). */
export async function cambiarFechaDeTrabajo(client: PoolClient, movimientos: string[], fecha: string): Promise<void> {
  await client.query(
    `UPDATE equipment_maintenance em SET fecha_trabajo = $2 FROM cash_movements m
      WHERE m.id = ANY($1::uuid[]) AND (em.cash_movement_id = m.id OR (m.reference_type = 'equipment_maintenance' AND em.id = m.reference_id))`, [movimientos, fecha]
  );
  await client.query(
    "UPDATE campo_mantenimientos mt SET fecha = $2 FROM cash_movements m WHERE m.id = ANY($1::uuid[]) AND m.reference_type = 'campo_cxp' AND mt.cxp_id = m.reference_id", [movimientos, fecha]
  );
}

type Pedido = {
  clave: string; accionistaId: string | null; quien?: string; detalle?: string; monto?: number; fecha?: string; fecha_trabajo?: string; hoy: string;
  /** Pantallas de antes del 2026-12-17: mandaban solo el detalle. */
  descripcion?: string;
};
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
            (SELECT k.nombre FROM cash_categories k WHERE k.codigo = COALESCE(m.categoria_por_cuenta, m.category)) AS categoria,
            ((m.created_at AT TIME ZONE 'America/Guayaquil')::date)::text AS dia,
            EXISTS (SELECT 1 FROM cash_movement_cuentas c WHERE c.cash_movement_id = m.id) AS ligado
       FROM cash_movements m
      WHERE m.reversal_of IS NULL AND m.reversed_at IS NULL
        AND (m.id IN (SELECT id FROM base)
             OR (m.reference_type = '${TRASPASO}' AND (m.id IN (SELECT reference_id FROM base) OR m.reference_id IN (SELECT id FROM base))))
      ORDER BY m.created_at, m.id
      FOR UPDATE OF m`,
    [ids]
  )).rows as Array<MovEditable & { description: string | null; categoria: string | null; amount: number; dia: string }>;
  return rows;
}

const leido = (d: string | null, categoria: string | null): Texto => { const [quien, detalle] = quienYQue(d, categoria); return { quien, detalle }; };
const fechaTxt = (f: string) => f.split("-").reverse().join("/");
const dinero = (n: number) => `$${n.toFixed(2)}`;

export async function editarFilaDeLaHoja(client: PoolClient, o: Pedido) {
  const [tipo, id] = [o.clave.slice(0, 1), o.clave.slice(2)];
  if (!/^[0-9a-f-]{36}$/i.test(id) || (tipo !== "r" && tipo !== "m")) throw new ApiError(400, "Ese renglón no se puede corregir.");
  const pulir = (x: string | undefined) => x?.trim().replace(/\s+/g, " ");
  const quien = pulir(o.quien), detalle = pulir(o.detalle ?? o.descripcion);
  if (o.fecha_trabajo && o.fecha_trabajo > o.hoy) throw new ApiError(400, "El trabajo no puede tener fecha futura.");

  let cajaId: string; let renglon: { id: string; quien: string; detalle: string; monto: number; fecha: string } | null = null; let movIds: string[];
  if (tipo === "r") {
    const r = (await client.query(
      `SELECT id, cash_register_id, quien, detalle, monto::float AS monto, fecha::text AS fecha, anulado_at FROM caja_renglones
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

  const texto: Texto = renglon ? { quien: renglon.quien, detalle: renglon.detalle } : leido(principal[0]?.description ?? null, principal[0]?.categoria ?? null);
  const textoNuevo: Texto = { quien: quien ?? texto.quien, detalle: detalle ?? texto.detalle };
  if (junto(textoNuevo).length < 2) throw new ApiError(400, "Escribe quién o qué se hizo.");
  const antes = {
    ...texto,
    monto: renglon ? renglon.monto : (principal[0]?.amount ?? 0),
    fecha: renglon ? renglon.fecha : (principal[0]?.dia ?? o.hoy)
  };
  const monto = o.monto === undefined ? antes.monto : round2(o.monto);
  const fecha = o.fecha ?? antes.fecha;
  const cambiaMonto = Math.abs(monto - antes.monto) >= 0.005;
  const cambiaFecha = fecha !== antes.fecha;
  const cambiaTexto = textoNuevo.quien !== texto.quien || textoNuevo.detalle !== texto.detalle;
  if (!cambiaMonto && !cambiaFecha && !cambiaTexto && !o.fecha_trabajo) throw new ApiError(400, "No cambiaste nada.");

  if (cambiaMonto) {
    const motivo = porQueNoCambiaValor(principal, caja.status === "OPEN");
    if (motivo) throw new ApiError(409, motivo);
  }

  if (cambiaTexto) {
    if (renglon) await client.query("UPDATE caja_renglones SET quien = $2, detalle = $3 WHERE id = $1", [renglon.id, textoNuevo.quien, textoNuevo.detalle]);
    let cambio = !!renglon;
    for (const m of renglon ? movs : principal) {
      const nuevo = textoCorregido(m.description, texto, textoNuevo, !m.reference_type || m.reference_type === TRASPASO, !SE_REESCRIBE.has(m.reference_type ?? ""));
      if (nuevo === (m.description ?? "")) continue;
      cambio = true;
      await client.query("UPDATE cash_movements SET description = $2 WHERE id = $1", [m.id, nuevo.slice(0, 500)]);
    }
    if (!cambio) throw new ApiError(409, "Ese nombre viene de la cuenta o de la persona: cámbialo en «¿De quién?» para que pase a la correcta.");
    const viejo = texto.detalle.length >= 4 ? texto.detalle : "";
    if (viejo && textoNuevo.detalle) {
      for (const [tabla, columna] of CON_TEXTO) {
        await client.query(
          `UPDATE ${tabla} x SET ${columna} = replace(x.${columna}, $2, $3)
            WHERE position($2 in x.${columna}) > 0 AND x.created_at IN (SELECT created_at FROM cash_movements WHERE id = ANY($1::uuid[]))`,
          [movs.map((m) => m.id), viejo, textoNuevo.detalle]
        );
      }
      await client.query(
        `UPDATE farmer_advances x SET concept = replace(x.concept, $2, $3) FROM cash_movements m
          WHERE m.id = ANY($1::uuid[]) AND m.reference_type = 'farmer_advances' AND m.reference_id = x.id AND position($2 in x.concept) > 0`, [movs.map((m) => m.id), viejo, textoNuevo.detalle]
      );
    }
  }
  if (cambiaMonto) {
    await client.query("UPDATE cash_movements SET amount = $2 WHERE id = ANY($1::uuid[])", [principal.map((m) => m.id), monto]);
    if (renglon) await client.query("UPDATE caja_renglones SET monto = $2 WHERE id = $1", [renglon.id, monto]);
  }
  if (o.fecha_trabajo) {
    if (renglon) await client.query("UPDATE caja_renglones SET datos = datos || jsonb_build_object('fecha_trabajo', $2::text) WHERE id = $1", [renglon.id, o.fecha_trabajo]);
    await cambiarFechaDeTrabajo(client, movs.map((m) => m.id), o.fecha_trabajo);
  }
  // 📅 Toda la operación pasa a ese día: la caja, y lo que dejó en Nómina, Fomentos, Cuentas, Transporte o la otra caja.
  const dia = !cambiaFecha ? null : renglon
    ? await cambiarFechaDeRenglon(client, { id: renglon.id, accionistaId: o.accionistaId, fecha, hoy: o.hoy })
    : await cambiarFechaDeMovimiento(client, { id: movIds[0], accionistaId: o.accionistaId, fecha, hoy: o.hoy });

  const partes: string[] = [];
  if (dia) partes.push(`fecha ${fechaTxt(antes.fecha)} → ${fechaTxt(fecha)}${dia.otras_cajas.length ? ` (también en la caja de ${dia.otras_cajas.join(", ")})` : ""}`);
  if (cambiaTexto) partes.push(`«${junto(texto)}» → «${junto(textoNuevo)}»`);
  if (cambiaMonto) partes.push(`valor ${dinero(antes.monto)} → ${dinero(monto)}`);
  if (o.fecha_trabajo) partes.push(`el trabajo se hizo el ${fechaTxt(o.fecha_trabajo)}`);
  return { antes, ahora: { ...textoNuevo, monto, fecha }, resumen: partes.join(" · ") };
}
