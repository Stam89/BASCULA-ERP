export type CampoTipoServicio = "cosecha" | "flete";
export type CampoUnidadNomina = "QQ" | "VIAJE" | "DIA";

export function tipoServicioPorActivo(tipoActivo: string | null | undefined): CampoTipoServicio {
  return String(tipoActivo ?? "").toLowerCase() === "cosechadora" ? "cosecha" : "flete";
}

export function calcularNominaCampo(input: {
  unidad: CampoUnidadNomina;
  qq: number;
  viajes: number;
  dias: number;
  tarifa: number;
}) {
  const base = input.unidad === "QQ"
    ? input.qq
    : input.unidad === "DIA"
      ? input.dias
      : input.viajes;
  return {
    base,
    total: Math.round(base * input.tarifa * 100) / 100
  };
}

/** Tarifa del operador con las reglas del pago por día (dueño 2026-12-09). */
export type ReglaPagoOperador = {
  unidad: CampoUnidadNomina;
  tarifa: number | null;
  /** «Si ese día cosecha X QQ o menos…» (solo con unidad DIA). */
  qqMinimo: number | null;
  /** …se le paga esto en vez de la tarifa completa. */
  tarifaDiaCorto: number | null;
  /** Día de mantenimiento (no cosechó). Vacío = el del día corto. */
  tarifaMantenimiento: number | null;
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * Pago del operador por sus partes y sus días marcados:
 * - con unidad DIA y regla de día corto: el día con «qqMinimo o menos» paga la tarifa de día corto, salvo que ese
 *   día esté marcado como CAUSA MAYOR (botada lejos, máquina dañada…), que paga completo;
 * - cada DÍA DE MANTENIMIENTO paga la tarifa de mantenimiento (o la de día corto si no tiene);
 * - un día de mantenimiento que igual tiene partes de cosecha se toma como causa mayor (no se paga dos veces).
 * total = null cuando falta una tarifa (la nómina pide entonces la nota de cómo se calculó).
 */
export function pagoOperadorConDias(input: {
  regla: ReglaPagoOperador;
  partes: Array<{ fecha: string; qq: number }>;
  causaMayor: Iterable<string>;
  mantenimiento: Iterable<string>;
}) {
  const { regla } = input;
  const qqDia = new Map<string, number>();
  for (const p of input.partes) {
    const f = String(p.fecha).slice(0, 10);
    qqDia.set(f, (qqDia.get(f) ?? 0) + (Number(p.qq) || 0));
  }
  const causa = new Set([...input.causaMayor].map((f) => String(f).slice(0, 10)));
  const mantFechas = [...new Set([...input.mantenimiento].map((f) => String(f).slice(0, 10)))];
  for (const f of mantFechas) if (qqDia.has(f)) causa.add(f);
  const mant = mantFechas.filter((f) => !qqDia.has(f)).length;

  const reglaCorta = regla.unidad === "DIA" && regla.qqMinimo != null && regla.tarifaDiaCorto != null;
  let completos = 0, cortos = 0, porCausa = 0;
  if (regla.unidad === "DIA") {
    for (const [f, qq] of qqDia) {
      if (!reglaCorta || qq > Number(regla.qqMinimo) + 1e-9) completos++;
      else if (causa.has(f)) porCausa++;
      else cortos++;
    }
  }
  const tarifaMant = regla.tarifaMantenimiento ?? regla.tarifaDiaCorto ?? null;
  let sinTarifa = false;
  let total = 0;
  if (qqDia.size) {
    if (regla.tarifa == null) sinTarifa = true;
    else if (regla.unidad === "DIA") total += (completos + porCausa) * regla.tarifa + cortos * Number(regla.tarifaDiaCorto ?? 0);
    else total += calcularNominaCampo({ unidad: regla.unidad, qq: [...qqDia.values()].reduce((s, q) => s + q, 0),
      viajes: input.partes.length, dias: qqDia.size, tarifa: regla.tarifa }).total;
  }
  if (mant) {
    if (tarifaMant == null) sinTarifa = true;
    else total += mant * tarifaMant;
  }
  const partesTxt: string[] = [];
  if (regla.unidad === "DIA" && regla.tarifa != null) {
    if (completos) partesTxt.push(`${completos} día(s) × ${usd(regla.tarifa)}`);
    if (cortos) partesTxt.push(`${cortos} día(s) de ${regla.qqMinimo} QQ o menos × ${usd(Number(regla.tarifaDiaCorto))}`);
    if (porCausa) partesTxt.push(`${porCausa} día(s) corto(s) por causa mayor × ${usd(regla.tarifa)}`);
  }
  if (mant) partesTxt.push(`${mant} día(s) de mantenimiento${tarifaMant != null ? ` × ${usd(tarifaMant)}` : " (sin tarifa)"}`);
  return {
    total: sinTarifa ? null : r2(total),
    sin_tarifa: sinTarifa,
    completos, cortos, por_causa: porCausa, mantenimiento: mant,
    desglose: partesTxt.join(" · ")
  };
}

/** Total a pagar de una fila de la matriz de nómina: base + extras − descuentos (2 decimales). */
export function totalFilaNomina(f: { base: number; extras: number; descuentos: number }): number {
  return Math.round(((Number(f.base) || 0) + (Number(f.extras) || 0) - (Number(f.descuentos) || 0)) * 100) / 100;
}

/** Periodo semanal de nomina: lunes a domingo, ambos inclusive. */
export function esSemanaLunesDomingo(desde: string | undefined, hasta: string | undefined): boolean {
  if (!desde || !hasta) return false;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(desde);
  const hm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(hasta);
  if (!dm || !hm) return false;
  const ini = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
  const fin = Date.UTC(Number(hm[1]), Number(hm[2]) - 1, Number(hm[3]));
  return new Date(ini).getUTCDay() === 1 && fin - ini === 6 * 24 * 60 * 60 * 1000;
}

const sinTildes = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();

/**
 * ¿El concepto de un vale por rendir es de este operador? Palabra completa, sin
 * tildes ni mayúsculas («Anticipo Leonel diésel» → LEONEL). Los vales no guardan
 * a la persona: se reconocen por su nombre en el concepto.
 */
export function valeEsDeOperador(concepto: string | null | undefined, operador: string): boolean {
  const nombre = sinTildes(operador.trim());
  if (nombre.length < 3 || nombre === "OTROS") return false;
  const escapado = nombre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Z0-9])${escapado}([^A-Z0-9]|$)`).test(sinTildes(concepto ?? ""));
}
