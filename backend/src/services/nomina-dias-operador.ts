// 🌾 Pago por día del operador (dueño 2026-12-09): tarifa de día corto (≤ X QQ), días de CAUSA MAYOR (el día corto
// se paga completo) y DÍAS DE MANTENIMIENTO (se pagan aparte). La regla pura está en utils/campo.ts
// (pagoOperadorConDias); aquí se cargan tarifas y días marcados para la nómina.
import type { pool } from "../db/pool.js";
import { pagoOperadorConDias, type CampoUnidadNomina, type ReglaPagoOperador } from "../utils/campo.js";

type Q = { query: typeof pool.query };

export type TarifaOperador = {
  operador: string; activo_id: string; activo_nombre: string; activo_tipo: string;
  tarifa: number; unidad: CampoUnidadNomina;
  qq_minimo: number | null; tarifa_dia_corto: number | null; tarifa_mantenimiento: number | null;
};
export type DiaMarcado = {
  id: string; fecha: string; operador: string; activo_id: string | null; tipo: "MANTENIMIENTO" | "CAUSA_MAYOR";
  motivo: string | null; nota: string | null;
};

const num = (v: unknown) => (v == null ? null : Number(v));
const clave = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase();

export async function tarifasActivas(db: Q): Promise<TarifaOperador[]> {
  return (await db.query(
    `SELECT t.operador, t.activo_id, a.nombre AS activo_nombre, a.tipo AS activo_tipo, t.tarifa::float AS tarifa, t.unidad,
            t.qq_minimo::float AS qq_minimo, t.tarifa_dia_corto::float AS tarifa_dia_corto,
            t.tarifa_mantenimiento::float AS tarifa_mantenimiento
       FROM campo_tarifas_operador t JOIN campo_activos a ON a.id = t.activo_id
      WHERE t.activo = true
      ORDER BY a.nombre`
  )).rows;
}

/** La del operador en ESTA máquina; si no tiene, la suya de otra máquina del mismo tipo (igual que la nómina). */
export function tarifaPara(tarifas: TarifaOperador[], operador: string, activoId: string | null, activoTipo: string | null) {
  const mias = tarifas.filter((t) => clave(t.operador) === clave(operador));
  return mias.find((t) => t.activo_id === activoId) ?? mias.find((t) => activoTipo != null && t.activo_tipo === activoTipo) ?? null;
}

export function reglaDe(t: TarifaOperador | null, activoTipo: string | null): ReglaPagoOperador {
  return {
    unidad: (t?.unidad ?? (activoTipo === "cosechadora" ? "QQ" : activoTipo ? "VIAJE" : "DIA")) as CampoUnidadNomina,
    tarifa: num(t?.tarifa), qqMinimo: num(t?.qq_minimo), tarifaDiaCorto: num(t?.tarifa_dia_corto),
    tarifaMantenimiento: num(t?.tarifa_mantenimiento)
  };
}

/** Días marcados sin pagar (mantenimiento en el rango; causa mayor de cualquier fecha, se cruzan por operador y día). */
export async function diasMarcadosPendientes(db: Q, q: { from?: string; to?: string; ids?: string[]; forUpdate?: boolean }): Promise<DiaMarcado[]> {
  const conds = ["d.operador_pagado_at IS NULL"];
  const params: unknown[] = [];
  if (q.ids) { params.push(q.ids); conds.push(`d.id = ANY($${params.length}::uuid[])`); }
  if (q.from) { params.push(q.from); conds.push(`(d.tipo = 'CAUSA_MAYOR' OR d.fecha >= $${params.length})`); }
  if (q.to) { params.push(q.to); conds.push(`(d.tipo = 'CAUSA_MAYOR' OR d.fecha <= $${params.length})`); }
  return (await db.query(
    `SELECT d.id, to_char(d.fecha, 'YYYY-MM-DD') AS fecha, d.operador, d.activo_id, d.tipo, d.motivo, d.nota
       FROM campo_dias_operador d
      WHERE ${conds.join(" AND ")}
      ORDER BY d.fecha, d.created_at${q.forUpdate ? " FOR UPDATE" : ""}`,
    params
  )).rows;
}

/** Causa mayor marcada para estos operadores y días (aunque el día ya esté en otro pago). */
export async function causasMayores(db: Q, operador: string, fechas: string[]): Promise<Map<string, DiaMarcado>> {
  if (!fechas.length) return new Map();
  const rows: DiaMarcado[] = (await db.query(
    `SELECT id, to_char(fecha, 'YYYY-MM-DD') AS fecha, operador, activo_id, tipo, motivo, nota
       FROM campo_dias_operador
      WHERE lower(btrim(operador)) = lower(btrim($1)) AND fecha = ANY($2::date[]) AND tipo = 'CAUSA_MAYOR'`,
    [operador, fechas]
  )).rows;
  return new Map(rows.map((r) => [r.fecha, r]));
}

/** Cálculo de una fila de nómina: sus partes, las causas mayores de esos días y sus días de mantenimiento. */
export function calcularFilaOperador(o: {
  regla: ReglaPagoOperador;
  partes: Array<{ fecha: string; qq: number }>;
  causas: Iterable<string>;
  mantenimientos: DiaMarcado[];
}) {
  return pagoOperadorConDias({
    regla: o.regla, partes: o.partes, causaMayor: o.causas,
    mantenimiento: o.mantenimientos.filter((d) => d.tipo === "MANTENIMIENTO").map((d) => d.fecha)
  });
}
