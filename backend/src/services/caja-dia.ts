import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { hoyEc } from "../utils/fechas.js";
import { round2 } from "../utils/rice-formulas.js";
import { REF_PAGADO_CON_BANCO } from "./pagado-con-banco.js";
import { comprobantesCaja } from "./comprobantes-caja.js";

// 📒 CAJA DEL DÍA: la hoja de un día como el Excel del dueño. Saldo anterior + ingresos − egresos de la piladora − egresos
// de Transporte = saldo disponible, SOLO efectivo de la gaveta. Lo que no la mueve (banco, fiado, a su fomento, a crédito, lo
// pagó un socio) se ve en su renglón pero no suma. El día siguiente arranca con el saldo de libros, no con el conteo.

type Db = { query: PoolClient["query"] };
export type Bloque = "INGRESO" | "EGRESO" | "TRANSPORTE";
/** Motivo con que ✏️ Corregir deshace la fila vieja: en la hoja se ve solo la nueva (la vieja queda en la bitácora). */
export const MOTIVO_CORREGIDO = "✏️ Corregido en la hoja";
/** fiado y dueno solo los usan las ventas detalle hechas en otra pantalla (un renglón escrito aquí usa los demás). */
export type SinGaveta = "" | "banco" | "credito" | "socio" | "cuenta" | "fiado" | "dueno" | "confirmar" | "venta_socio";

/** 📝 Venta detalle anotada en esta caja que no movió la gaveta: FIADO (lo que quedó debiendo), POR_ASIGNAR (fiada de
 *  «decidir después», aún sin dueño), DUENO (la plata la recibió el dueño del arroz en su caja), AGRICULTOR o FOMENTO
 *  (a su cuenta). Pedido del dueño 2026-12-07: que se vean en la hoja como las que se escriben aquí. */
export type VentaSinPlata = {
  id: string; tipo: string; cliente: string | null; dueno: string | null;
  /** El arroz es de esta misma caja (no hace falta decir de quién es). */
  propia: boolean;
  productos: string | null; monto: number; pagado: number; created_at: Date;
  /** ⏳ Su cuenta sigue por confirmar (sin dato = sí). */
  sin_confirmar?: boolean;
};

const dinero = (n: number) => `$${round2(n).toFixed(2)}`;

/** Qué se hizo, en palabras de la hoja. Lógica pura. */
export function detalleVentaSinPlata(v: VentaSinPlata): string {
  const que = (v.productos ?? "").trim() || "venta detalle";
  const de = v.dueno && !v.propia ? ` (de ${v.dueno})` : "";
  if (v.tipo === "FIADO") return `${que}${de}${v.pagado > 0.005 ? ` · pagó ${dinero(v.pagado)} aparte` : ""}`;
  // ⏳ 2026-12-08: dijo que pagó, pero no entra a la gaveta hasta que el encargado lo confirme en Por Cobrar.
  if (v.tipo === "POR_CONFIRMAR") return `${que}${de} · ${v.sin_confirmar === false ? `✅ dijo que pagó ${dinero(v.pagado)}: ya revisado en Por Cobrar` : `⏳ dijo que pagó ${dinero(v.pagado)}: por confirmar`}`;
  if (v.tipo === "POR_ASIGNAR_FO") return `${que} · a su fomento · de quién es el arroz se decide después`;
  if (v.tipo === "POR_ASIGNAR_PC") return `${que} · de quién es el arroz se decide después · ⏳ dijo que pagó ${dinero(v.pagado)}: por confirmar`;
  if (v.tipo === "POR_ASIGNAR") return `${que} · de quién es el arroz se decide después${v.pagado > 0.005 ? ` · pagó ${dinero(v.pagado)} aparte` : ""}`;
  if (v.tipo === "DUENO") return `${que}${de}`;
  // 🤝 Venta a otro socio (2026-12-18): lo que quedó debiendo queda entre los dos socios (Por Cobrar ↔ Por Pagar).
  if (v.tipo === "SOCIO") return `${que} · 🤝 venta a otro socio${v.pagado > 0.005 ? ` · pagó ${dinero(v.pagado)} aparte` : ""} · lo demás queda debiendo`;
  return `${que}${de} · ${v.tipo === "AGRICULTOR" ? "a su cuenta de agricultor" : "a su fomento"}`;
}

const sinGavetaDeVenta = (tipo: string): SinGaveta => (tipo === "POR_CONFIRMAR" || tipo === "POR_ASIGNAR_PC" ? "confirmar"
  : tipo === "POR_ASIGNAR_FO" ? "cuenta" : tipo === "FIADO" || tipo === "POR_ASIGNAR" ? "fiado" : tipo === "DUENO" ? "dueno" : tipo === "SOCIO" ? "venta_socio" : "cuenta");

export type FilaDia = {
  k: string;
  /** hoja = escrito aquí; otro = lo registró otro módulo. */
  origen: "hoja" | "otro";
  bloque: Bloque;
  quien: string;
  detalle: string;
  monto: number;
  /** Lo que movió la gaveta: + entró, − salió, 0 no la movió. */
  efecto: number;
  /** Lo que movió el banco (caja mixta): + entró, − salió, 0 no lo movió. */
  banco: number;
  /** 🔄 Traslado entre la gaveta y el banco de la misma caja: no es ingreso ni gasto. */
  traslado: boolean;
  sin_gaveta: SinGaveta;
  flujo: string;
  /** Nombre de la categoría del movimiento. */
  categoria: string | null;
  datos: Record<string, unknown>;
  reportar: string | null;
  reportado_at: string | null;
  reportado_nota: string | null;
  anulado: boolean;
  anulado_motivo: string | null;
  hora: string;
  /** Orden en que se registró (la hora de otro módulo puede ser de un día anterior). */
  registro: number;
  por: string | null;
  movimientos: string[];
  maquina: string | null;
  socio: string | null;
};

type Mov = {
  id: string; movement: "INCOME" | "EXPENSE"; category: string; categoria_nombre: string | null; amount: number; description: string | null; reference_type: string | null;
  reference_id: string | null; created_at: Date; reversal_of: string | null; reversed_at: Date | null; reversed_reason: string | null; medio: string; renglon_id: string | null;
  registro?: string | number | null; maq_activo: string | null; area: string | null; por: string | null; socio: string | null; original_dia: string | null; anulado_dia: string | null; borrado?: boolean;
};

// Lo que otro módulo dejó en la caja, leído de su descripción: quién y qué se hizo.
const PATRONES: Array<[RegExp, (m: RegExpMatchArray) => [string, string]]> = [
  [/^Venta detalle por asignar: (.+) · (.+?)(?: \(abono.*\))?$/, (m) => [m[2], m[1]]],
  [/^Venta detalle de (.+?): (.+) · (.+?)(?: \(se lo debes\))?$/, (m) => [m[3], `${m[2]} (de ${m[1]})`]],
  [/^Venta detalle (.+) · (.+)$/, (m) => [m[2], m[1]]],
  [/^Cobro crédito: (.+?)(?: · 💬 (.+))?$/, (m) => [m[1], m[2] ?? "cobro de cuenta"]],
  [/^Cobro de (.+?) para (.+?) \(se lo debes\)/, (m) => [m[1], `cobro para ${m[2]}`]],
  [/^Abono de (.+?) para (.+?): (.+?) \(se lo debes\)$/, (m) => [m[1], `abono ${m[3]} (de ${m[2]})`]],
  [/^Pago por (.+?): (.+?)(?: · 💬 (.+))?$/, (m) => [m[2], m[3] ?? `pago por ${m[1]}`]],
  [/^Pago semana (\S+) (.+)$/i, (m) => [m[2], `semana ${m[1].toLowerCase()}`]],
  [/^Pago cuadrilla (?!de caja)(.+)$/i, (m) => [m[1], "cuadrilla"]],
  [/^Pago a (.+?)(?: · 💬 (.+))?$/, (m) => [m[1], m[2] ?? "pago de cuenta"]],
  [/^Anticipo al personal · ([^·]+?)(?: · (.+))?$/, (m) => [m[1], m[2] ?? "anticipo al personal"]],
  [/^Préstamo a (.+?) \(sin interés\)(?: · (.+))?$/, (m) => [m[1], m[2] ?? "préstamo"]],
  [/^Fomento de (.+?) entregado a ([^·]+?)(?: · (.+))?$/, (m) => [m[2], m[3] ?? "fomento"]],
  [/^Fomento entregado a ([^·]+?)(?: · (.+))?$/, (m) => [m[1], m[2] ?? "fomento"]],
  [/^Pago de fomento de (.+)$/, (m) => [m[1], "devuelve fomento"]],
  [/^Arroz de (.+?): (.+)$/, (m) => ["", `${m[2]} (de ${m[1]})`]],
  [/^Gasto de (.+?): (.+)$/, (m) => [m[1], m[2]]],
  [/^Transporte y Cosechadora · (.+)$/, (m) => ["", m[1]]],
  [/^Mantenimiento ([^/]+)\/([^:]+): (.+)$/, (m) => [m[2], m[3]]],
  [/^🤝 Venta a (.+?): (.+)$/u, (m) => [m[1], `🤝 le vendió ${m[2]}`]],
  [/^🤝 Compra a (.+?): (.+)$/u, (m) => [m[1], `🤝 le compró ${m[2]}`]]
];

/** Quién y qué se hizo, leído de la descripción que escribió otro módulo. Lógica pura. */
export function quienYQue(descripcion: string | null, categoria: string | null): [string, string] {
  const d = (descripcion ?? "").trim();
  if (!d) return ["", categoria ?? ""];
  // 💬 Lo que se escribió al corregir: es el «qué se hizo»; quién es sale del texto de siempre.
  const i = d.indexOf(" · 💬 ");
  if (i > 0) {
    const [q, x] = quienYQue(d.slice(0, i), categoria), nota = d.slice(i + " · 💬 ".length).trim();
    return q ? [q, nota] : ["", `${x} · 💬 ${nota}`];
  }
  for (const [re, f] of PATRONES) {
    const m = d.match(re);
    if (m) { const [q, x] = f(m); return [q.trim(), x.trim()]; }
  }
  const corte = d.indexOf(" · ");
  return corte > 0 && corte <= 40 ? [d.slice(0, corte).trim(), d.slice(corte + 3).trim()] : ["", d];
}

/** Qué es un movimiento que no se escribió en la hoja (mismos nombres que usa la pantalla). Lógica pura. */
export function flujoDeMovimiento(m: { category: string; reference_type: string | null; maq_activo?: string | null }): string {
  const c = m.category;
  const r = m.reference_type ?? "";
  if (r === "campo_cxp" || c === "GASTO_DE_TRANSPORTE") return "transporte";
  if (r === "fomento_entregas" || c === "FOMENTO_ENTREGA") return "fomento";
  if (r === "fomento_pagos" || c === "PAGO_FOMENTO") return "fomento_dev";
  if (r === "sales" || r === "venta_detalle_por_asignar" || c === "VENTA" || c === "VENTA_DETALLE_POR_ASIGNAR") return "venta";
  if (c === "COBRO_CREDITO" || c === "COBRO_POR_SOCIO" || (c === "COBRO_ENTRE_SOCIOS" && r === "accounts_receivable")) return "cobro";
  if (c === "PAGO_MANO_OBRA") return "nomina";
  if (r === "equipment_maintenance" || r === "repuesto_compra" || m.maq_activo) return "maquina";
  if (r === "farmer_advances" || c === "ANTICIPO_AGRICULTOR" || c === "PAGO_AGRICULTOR" || c === "LIQUIDACION_AGRICULTOR") return "agricultor";
  if (c === "GASTO_POR_SOCIO") return "socio";
  if (c === "PAGO_POR_SOCIO" || r === "accounts_payable") return "pago";
  if (c === "TRASPASO_INTERNO" || c === "RETIRO_BANCO") return "banco";
  if (r === "prestamo_persona" || r === "anticipo_personal") return "prestamo";
  if (c === "FALTANTE_CAJA" || c === "SOBRANTE_CAJA") return "arqueo";
  return "otro";
}

/** «13*20», «50+20», «3*0,25»: lo que suma una línea del conteo (sin eval). Lógica pura. */
export function cuentaLinea(texto: unknown): number {
  const t = String(texto ?? "").replace(/,/g, ".").replace(/[^\d.+*]/g, "");
  if (!t) return 0;
  return round2(t.split("+").reduce((s, parte) => s + (parte ? parte.split("*").reduce((m, x) => m * (Number(x) || 0), 1) : 0), 0));
}

const DIA = (col: string) => `(${col} AT TIME ZONE 'America/Guayaquil')::date`;

export type CajaHoja = { id: string; name: string; accionista_id: string; tipo: string; status: string; abierta: string; es_matriz: boolean };

export async function cajaDeLaHoja(db: Db, cajaId: string, accionistaId: string | null | undefined): Promise<CajaHoja> {
  const c = (await db.query(
    `SELECT r.id, r.name, r.accionista_id, r.tipo, r.status, ${DIA("r.opened_at")}::text AS abierta, a.tipo = 'MATRIZ' AS es_matriz
       FROM cash_registers r JOIN accionistas a ON a.id = r.accionista_id WHERE r.id = $1 AND r.accionista_id = $2`,
    [cajaId, accionistaId ?? null]
  )).rows[0] as CajaHoja | undefined;
  if (!c) throw new ApiError(404, "Caja no disponible para el accionista activo");
  return c;
}

// Un movimiento y su anulación, en la misma caja, cuenta y mes, es como una fila borrada del Excel: ninguno de los dos
// cuenta en ningún día. Antes la plata «volvía» el día en que se anuló y los saldos anteriores no cuadraban con la hoja
// del dueño (2026-12-17). En otra caja o ya en otro mes se queda en su fecha: lo cerrado no se mueve.
export const BORRADO = `((m.reversed_at IS NOT NULL OR m.reversal_of IS NOT NULL) AND EXISTS (
  SELECT 1 FROM cash_movements z WHERE (z.reversal_of = m.id OR z.id = m.reversal_of) AND z.cash_register_id = m.cash_register_id
     AND COALESCE(z.medio, 'EFECTIVO') = COALESCE(m.medio, 'EFECTIVO') AND z.amount = m.amount AND z.movement <> m.movement
     AND date_trunc('month', z.created_at AT TIME ZONE 'America/Guayaquil') = date_trunc('month', m.created_at AT TIME ZONE 'America/Guayaquil')))`;

/** Lo anulado otro día se ve como anulado en SU día, y su contra-asiento no sale en el día en que se anuló. */
export function marcarBorrados<T extends Pick<Mov, "borrado" | "reversal_of" | "original_dia" | "anulado_dia">>(movs: T[], fecha: string): T[] {
  for (const m of movs) if (m.borrado) { if (m.reversal_of) m.original_dia = fecha; else m.anulado_dia = fecha; }
  return movs;
}

/** Efectivo de la gaveta al empezar un día (todo lo de antes de las 00:00 de ese día en Ecuador). */
export async function saldoGavetaAntesDe(db: Db, cajaId: string, fecha: string): Promise<number> {
  const r = (await db.query(
    `SELECT COALESCE(cr.opening_balance_cash, CASE WHEN cr.tipo = 'BANCO' THEN 0 ELSE cr.opening_balance END, 0)::float AS apertura,
            COALESCE((SELECT sum(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END) FROM cash_movements m
                       WHERE m.cash_register_id = cr.id AND COALESCE(m.medio, 'EFECTIVO') = 'EFECTIVO' AND ${DIA("m.created_at")} < $2::date AND NOT ${BORRADO}), 0)::float AS antes
       FROM cash_registers cr WHERE cr.id = $1`,
    [cajaId, fecha]
  )).rows[0] as { apertura: number; antes: number } | undefined;
  return r ? round2(r.apertura + r.antes) : 0;
}

/** Banco de una caja mixta al empezar un día (mismo cálculo que saldosDeCaja, hasta ese día). */
export async function saldoBancoAntesDe(db: Db, cajaId: string, fecha: string): Promise<number> {
  const r = (await db.query(
    `SELECT COALESCE(cr.opening_balance_bank, CASE WHEN cr.tipo = 'BANCO' THEN cr.opening_balance ELSE 0 END, 0)::float AS apertura,
            COALESCE((SELECT sum(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END) FROM cash_movements m
                       WHERE m.cash_register_id = cr.id AND m.medio = 'BANCO' AND ${DIA("m.created_at")} < $2::date AND NOT ${BORRADO}), 0)::float AS antes
       FROM cash_registers cr WHERE cr.id = $1`,
    [cajaId, fecha]
  )).rows[0] as { apertura: number; antes: number } | undefined;
  return r ? round2(r.apertura + r.antes) : 0;
}

const efectoDe = (m: Mov): number => (m.medio === "EFECTIVO" ? (m.movement === "INCOME" ? m.amount : -m.amount) : 0);
const bancoDe = (m: Mov): number => (m.medio === "BANCO" ? (m.movement === "INCOME" ? m.amount : -m.amount) : 0);
const esTraspaso = (m: Mov): boolean => m.reference_type === "traspaso_interno";
const maquinaDe = (m: Mov): string => [m.area, m.maq_activo].filter(Boolean).join(" · ");

type RenglonFila = {
  id: string; bloque: Bloque; quien: string; detalle: string; monto: number; sin_gaveta: SinGaveta; flujo: string; datos: Record<string, unknown> | null; reportar: string | null;
  reportado_at: Date | null; reportado_nota: string | null; anulado_at: Date | null; anulado_motivo: string | null; created_at: Date; registro?: string | number | null; por: string | null;
};

/** Arma las filas de un día con lo que hay en la base. Lógica pura (probada aparte). */
export function armarFilas(fecha: string, movs: Mov[], renglones: RenglonFila[], ventas: VentaSinPlata[] = []): { filas: FilaDia[]; anulados: FilaDia[] } {
  const filas: FilaDia[] = [];
  const anulados: FilaDia[] = [];
  const usados = new Set<string>();

  // 1 · Lo escrito en la hoja.
  for (const r of renglones) {
    const suyos = movs.filter((m) => m.renglon_id === r.id && !m.reversal_of);
    const ids = new Set(suyos.map((m) => m.id));
    for (const m of movs) if (ids.has(m.id) || (m.reversal_of && ids.has(m.reversal_of))) usados.add(m.id);
    const vigentes = suyos.filter((m) => !(m.reversed_at && m.anulado_dia === fecha));
    const anulado = !!r.anulado_at || (suyos.length > 0 && vigentes.length === 0);
    (anulado ? anulados : filas).push({
      k: `r:${r.id}`, origen: "hoja", bloque: r.bloque, quien: r.quien, detalle: r.detalle, monto: r.monto,
      efecto: anulado ? 0 : round2(vigentes.reduce((s, m) => s + efectoDe(m), 0)), banco: anulado ? 0 : round2(vigentes.reduce((s, m) => s + bancoDe(m), 0)),
      traslado: suyos.some(esTraspaso), sin_gaveta: r.sin_gaveta, flujo: r.flujo, categoria: suyos[0]?.categoria_nombre ?? null,
      datos: r.datos ?? {}, reportar: r.reportar, reportado_at: r.reportado_at?.toISOString() ?? null, reportado_nota: r.reportado_nota,
      anulado, anulado_motivo: r.anulado_motivo ?? suyos.find((m) => m.reversed_reason)?.reversed_reason ?? null, hora: r.created_at.toISOString(), registro: Number(r.registro ?? 0), por: r.por,
      movimientos: suyos.filter((m) => !m.reversed_at).map((m) => m.id), maquina: suyos.map(maquinaDe).find(Boolean) ?? null, socio: suyos.map((m) => m.socio).find(Boolean) ?? null
    });
  }

  // 2 · Lo que registró otro módulo.
  const libres = movs.filter((m) => !usados.has(m.id));
  // Líneas espejo que no son otro renglón: «lo pagó el socio» y «salió del banco / llegó al banco».
  const espejo = new Set<string>();
  const sinGaveta = new Map<string, SinGaveta>();
  for (const m of libres) {
    if (m.reversal_of || !m.reference_id) continue;
    if (m.reference_type === "pagado_por_socio" && m.movement === "INCOME") { espejo.add(m.id); sinGaveta.set(m.reference_id, "socio"); }
    if (m.reference_type === REF_PAGADO_CON_BANCO) { espejo.add(m.id); sinGaveta.set(m.reference_id, "banco"); }
  }
  // 🔄 Traspaso efectivo ↔ banco: una sola fila (la de la gaveta) que también dice lo que movió el banco.
  const bancoDelPar = new Map<string, number>();
  const pataBanco = new Set<string>();
  for (const m of libres) {
    if (!esTraspaso(m) || m.medio !== "BANCO" || m.reversal_of) continue;
    const par = m.reference_id ?? libres.find((x) => esTraspaso(x) && x.reference_id === m.id)?.id;
    const pataGaveta = par ? libres.find((x) => x.id === par && x.medio === "EFECTIVO") : undefined;
    if (!pataGaveta) continue;
    pataBanco.add(m.id);
    bancoDelPar.set(pataGaveta.id, bancoDe(m));
  }
  for (const m of libres) {
    if (espejo.has(m.id) || pataBanco.has(m.id)) continue;
    // Anulado en el mismo día: ni el movimiento ni su contra-asiento.
    if (m.reversal_of && m.original_dia === fecha) continue;
    const anuladoHoy = !!m.reversed_at && m.anulado_dia === fecha;
    const sin: SinGaveta = sinGaveta.get(m.id) ?? (m.medio === "EFECTIVO" ? "" : "banco");
    const [quien, detalle] = m.reversal_of ? ["", m.description ?? "Anulación"] : quienYQue(m.description, m.categoria_nombre);
    const flujo = m.reversal_of ? "anulacion" : flujoDeMovimiento(m);
    (anuladoHoy ? anulados : filas).push({
      k: `m:${m.id}`, origen: "otro", bloque: m.movement === "INCOME" ? "INGRESO" : flujo === "transporte" ? "TRANSPORTE" : "EGRESO",
      quien, detalle, monto: m.amount, efecto: anuladoHoy || sin ? 0 : efectoDe(m), banco: anuladoHoy ? 0 : (bancoDelPar.get(m.id) ?? bancoDe(m)),
      traslado: esTraspaso(m) && !m.reversal_of, sin_gaveta: esTraspaso(m) ? "" : sin, flujo, categoria: m.categoria_nombre, datos: {},
      reportar: null, reportado_at: null, reportado_nota: null, anulado: anuladoHoy, anulado_motivo: m.reversed_reason, hora: m.created_at.toISOString(), registro: Number(m.registro ?? 0), por: m.por,
      movimientos: m.reversal_of || m.reversed_at ? [] : [m.id], maquina: maquinaDe(m) || null, socio: m.socio
    });
  }

  // 3 · Ventas detalle que no movieron la gaveta: se ven, no suman. No tienen número de registro: van justo después de lo
  // último que se registró antes de su hora (contra lo de los pasos 1 y 2, para no saltar unas sobre otras).
  const conHora = [...filas];
  for (const v of ventas) {
    const hora = v.created_at.toISOString();
    const previo = conHora.filter((f) => f.hora <= hora).reduce((n, f) => Math.max(n, f.registro), 0);
    filas.push({
      k: `v:${v.id}`, origen: "otro", bloque: "INGRESO", quien: (v.cliente ?? "").trim(), detalle: detalleVentaSinPlata(v), monto: round2(v.monto),
      efecto: 0, banco: 0, traslado: false, sin_gaveta: sinGavetaDeVenta(v.tipo), flujo: "venta", categoria: null, datos: {}, reportar: null, reportado_at: null, reportado_nota: null,
      anulado: false, anulado_motivo: null, hora, registro: previo + 0.5, por: null, movimientos: [], maquina: null, socio: null
    });
  }
  const porRegistro =(a: FilaDia, b: FilaDia) => a.registro - b.registro || (a.hora < b.hora ? -1 : a.hora > b.hora ? 1 : 0);
  return { filas: filas.sort(porRegistro), anulados: anulados.filter((f) => f.anulado_motivo !== MOTIVO_CORREGIDO).sort(porRegistro) };
}

/** Ventas detalle de este día anotadas en esta caja que no movieron la gaveta (las mismas que ve la hoja de la sesión en
 *  GET /cash/registers/:id/sin-caja). Las que se escribieron en esta hoja ya son su renglón (refs): no se repiten. */
async function ventasSinPlata(db: Db, caja: CajaHoja, fecha: string): Promise<VentaSinPlata[]> {
  const yaEscritas = new Set((await db.query(
    `SELECT DISTINCT e->>'id' AS id FROM caja_renglones r
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.datos->'refs') = 'array' THEN r.datos->'refs' ELSE '[]'::jsonb END) e
      WHERE r.cash_register_id = $1 AND e->>'t' IN ('sales', 'por_asignar')`,
    [caja.id]
  )).rows.map((x) => String(x.id)));
  const ventas = (await db.query(
    `SELECT s.id, COALESCE(s.venta_a_cuenta, 'FOMENTO') AS tipo, c.full_name AS cliente, a.name AS dueno, s.accionista_id = $3 AS propia,
            (SELECT string_agg(DISTINCT p.name, ' + ') FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id) AS productos,
            (CASE WHEN s.venta_a_cuenta IN ('FIADO', 'SOCIO') THEN GREATEST(0, s.total_amount - COALESCE(s.pagado_al_vender, 0)) ELSE s.total_amount END)::float AS monto,
            COALESCE(s.pagado_al_vender, 0)::float AS pagado, s.created_at,
            (SELECT v.id FROM ventas_detalle_por_asignar v WHERE v.sale_id = s.id LIMIT 1) AS por_asignar_id,
            EXISTS (SELECT 1 FROM accounts_receivable ar WHERE ar.sale_id = s.id AND ar.por_confirmar IS NOT NULL AND ar.status IN ('CONFIRMED', 'PARTIAL')) AS sin_confirmar
       FROM sales s JOIN accionistas a ON a.id = s.accionista_id LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.caja_origen_id = $1 AND s.sale_status <> 'CANCELLED' AND ${DIA("s.created_at")} = $2::date
     UNION ALL
     SELECT v.id, CASE WHEN v.cash_movement_id IS NULL AND COALESCE(v.pagado, v.total) > 0.005 THEN 'POR_ASIGNAR_PC' ELSE 'POR_ASIGNAR' END,
            v.customer_name, NULL, true, v.product_name,
            (CASE WHEN v.cash_movement_id IS NULL THEN v.total ELSE GREATEST(0, v.total - COALESCE(v.pagado, 0)) END)::float,
            COALESCE(v.pagado, 0)::float, v.created_at, v.id, true
       FROM ventas_detalle_por_asignar v LEFT JOIN cash_movements m ON m.id = v.cash_movement_id
      WHERE v.cash_register_id = $1 AND v.asignado_at IS NULL AND v.anulado_at IS NULL AND (m.id IS NULL OR m.reversed_at IS NULL)
        AND (v.cash_movement_id IS NULL OR (v.pagado IS NOT NULL AND v.pagado < v.total - 0.005)) AND ${DIA("v.created_at")} = $2::date
      ORDER BY created_at`,
    [caja.id, fecha, caja.accionista_id]
  )).rows as Array<VentaSinPlata & { por_asignar_id: string | null }>;
  return ventas.filter((v) => v.monto > 0.005 && !yaEscritas.has(v.id) && !(v.por_asignar_id && yaEscritas.has(v.por_asignar_id)));
}

export async function leerDia(db: Db, caja: CajaHoja, fecha: string) {
  const anterior = await saldoGavetaAntesDe(db, caja.id, fecha);
  const movs = (await db.query(
    `SELECT m.id, m.movement, m.category, k.nombre AS categoria_nombre, m.amount::float AS amount, m.description, m.reference_type, m.reference_id, m.created_at,
            m.reversal_of, m.reversed_at, m.reversed_reason, COALESCE(m.medio, 'EFECTIVO') AS medio, m.renglon_id, m.registro, m.maq_activo, m.area, u.name AS por, s.name AS socio,
            ${DIA("o.created_at")}::text AS original_dia,
            (SELECT ${DIA("x.created_at")}::text FROM cash_movements x WHERE x.reversal_of = m.id ORDER BY x.created_at LIMIT 1) AS anulado_dia,
            ${BORRADO} AS borrado
       FROM cash_movements m
       LEFT JOIN cash_categories k ON k.codigo = COALESCE(m.categoria_por_cuenta, m.category)
       LEFT JOIN users u ON u.id = m.created_by
       LEFT JOIN accionistas s ON s.id = m.por_cuenta_de
       LEFT JOIN cash_movements o ON o.id = m.reversal_of
      WHERE m.cash_register_id = $1 AND ${DIA("m.created_at")} = $2::date
      ORDER BY m.created_at, m.registro`,
    [caja.id, fecha]
  )).rows as Mov[];
  marcarBorrados(movs, fecha);
  const renglones = (await db.query(
    `SELECT r.id, r.bloque, r.quien, r.detalle, r.monto::float AS monto, r.sin_gaveta, r.flujo, r.datos, r.reportar, r.reportado_at, r.reportado_nota,
            r.anulado_at, r.anulado_motivo, r.created_at, r.registro, u.name AS por
       FROM caja_renglones r LEFT JOIN users u ON u.id = r.created_by
      WHERE r.cash_register_id = $1 AND r.fecha = $2::date ORDER BY r.created_at, r.id`,
    [caja.id, fecha]
  )).rows as RenglonFila[];
  const { filas, anulados } = armarFilas(fecha, movs, renglones, await ventasSinPlata(db, caja, fecha));
  // 📎 Foto de la nota de venta, si la subieron (clave = renglón o movimiento de la fila).
  const notas = await comprobantesCaja(db as never, filas.map((f) => f.k.slice(2)).filter((x) => /^[0-9a-f-]{36}$/i.test(x)));
  for (const f of filas) { const u = notas.get(f.k.slice(2)); if (u) (f as FilaDia & { comprobante_url?: string }).comprobante_url = u; }
  // Los traslados efectivo ↔ banco no son ingreso ni egreso: van aparte (dueño 2026-12-08).
  const op = filas.filter((f) => !f.traslado);
  const tr = filas.filter((f) => f.traslado);
  const suma = (b: Bloque, signo: 1 | -1) => round2(op.filter((f) => f.bloque === b && f.efecto * signo > 0).reduce((s, f) => s + Math.abs(f.efecto), 0));
  const pos = (l: FilaDia[], k: "efecto" | "banco") => round2(l.filter((f) => f[k] > 0).reduce((s, f) => s + f[k], 0));
  const neg = (l: FilaDia[], k: "efecto" | "banco") => round2(l.filter((f) => f[k] < 0).reduce((s, f) => s - f[k], 0));
  const entro = pos(op, "efecto");
  const salio = neg(op, "efecto");
  // La verdad es la suma de los movimientos en efectivo del día; las filas solo la explican (descuadre debe ser 0).
  const neto = round2(movs.filter((m) => !m.borrado).reduce((s, m) => s + efectoDe(m), 0));
  const disponible = round2(anterior + neto);
  const tieneBanco = caja.tipo !== "EFECTIVO";
  const anteriorBanco = tieneBanco ? await saldoBancoAntesDe(db, caja.id, fecha) : 0;
  const netoBanco = round2(movs.filter((m) => !m.borrado).reduce((s, m) => s + bancoDe(m), 0));
  const conteo = (await db.query(
    "SELECT lineas, apartado, contado::float AS contado, disponible::float AS disponible, diferencia::float AS diferencia, nota, updated_at FROM caja_conteos WHERE cash_register_id = $1 AND fecha = $2",
    [caja.id, fecha]
  )).rows[0] ?? null;
  const porReportar = (await db.query(
    `SELECT id, fecha::text AS fecha, quien, detalle, monto::float AS monto, reportar, flujo FROM caja_renglones
      WHERE cash_register_id = $1 AND reportar IS NOT NULL AND reportado_at IS NULL AND anulado_at IS NULL AND fecha <= $2::date ORDER BY fecha, created_at`,
    [caja.id, fecha]
  )).rows;
  return {
    caja: { id: caja.id, nombre: caja.name, tipo: caja.tipo, abierta: caja.abierta, estado: caja.status, es_matriz: caja.es_matriz },
    fecha, hoy: hoyEc(), anterior, filas, anulados,
    totales: {
      entro, salio, ingresos: suma("INGRESO", 1), piladora: suma("EGRESO", -1), transporte: suma("TRANSPORTE", -1), disponible,
      traslado_entra: pos(tr, "efecto"), traslado_sale: neg(tr, "efecto"),
      descuadre: round2(neto - (entro - salio + pos(tr, "efecto") - neg(tr, "efecto")))
    },
    banco: tieneBanco ? {
      anterior: anteriorBanco, entro: pos(op, "banco"), salio: neg(op, "banco"), traslado_entra: pos(tr, "banco"), traslado_sale: neg(tr, "banco"),
      disponible: round2(anteriorBanco + netoBanco)
    } : null,
    conteo, por_reportar: porReportar,
    // ⏳ Lo que el cajero dijo que cobró ese día en esta caja y todavía nadie confirma (no está en la gaveta).
    por_confirmar: (await db.query(
      `SELECT COALESCE(SUM(ar.pc_efectivo), 0)::float AS efectivo, COALESCE(SUM(ar.pc_banco), 0)::float AS banco, COUNT(*)::int AS n
         FROM accounts_receivable ar
        WHERE ar.pc_caja_id = $1 AND ar.pc_dia = $2::date AND ar.por_confirmar IS NOT NULL AND ar.status IN ('CONFIRMED', 'PARTIAL')`,
      [caja.id, fecha]
    )).rows[0]
  };
}
