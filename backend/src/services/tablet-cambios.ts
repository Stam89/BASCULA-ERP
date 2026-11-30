// ✏️ HISTORIAL DE CAMBIOS QUE HACE LA TABLET A UN TICKET (2026-11-30).
// Cada vez que llega una versión nueva de un ticket que el ERP ya tenía, se compara con la anterior y se anota qué cambió.
// Completar el 2º pesaje (tara, bruto o calificación que estaban en 0, placa vacía) NO es un cambio.
// «Grave» = otro cliente, otra placa o un peso que ya tenía valor: puede ser OTRO camión encima de un ticket en espera
// (#577: LUIS LOZANO 9,280 kg pasó a LIBERATO 3,710 kg y el primero se perdió). Esos salen arriba en Báscula hasta «Visto».
import type { PoolClient } from "pg";

type Db = Pick<PoolClient, "query">;

export type VersionTicket = {
  cliente: string; placa: string; bruto: number; tara: number; calificacion: number; calidad: string;
  enEspera: boolean; fecha: string;
};

const txt = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toUpperCase();
const placaNormal = (v: unknown) => txt(v).replace(/[^A-Z0-9]/g, "");
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export const CAMPO_NOMBRE: Record<string, string> = {
  cliente: "Cliente", placa: "Placa", bruto: "Peso bruto", tara: "Tara", calificacion: "Calificación", calidad: "Calidad",
};

/** Qué cambió de una versión a otra. null = nada (o solo se completó lo que faltaba). */
export function cambiosDeTablet(a: VersionTicket, d: VersionTicket): { campos: string[]; grave: boolean } | null {
  const campos: string[] = [];
  let grave = false;
  if (txt(a.cliente) && txt(a.cliente) !== txt(d.cliente)) { campos.push("cliente"); grave = true; }
  if (placaNormal(a.placa) && placaNormal(a.placa) !== placaNormal(d.placa)) { campos.push("placa"); grave = true; }
  for (const k of ["bruto", "tara"] as const) {
    if (num(a[k]) > 0 && Math.abs(num(a[k]) - num(d[k])) > 0.0001) { campos.push(k); grave = true; }
  }
  if (num(a.calificacion) > 0 && Math.abs(num(a.calificacion) - num(d.calificacion)) > 0.0001) campos.push("calificacion");
  if (txt(a.calidad) && txt(a.calidad) !== txt(d.calidad)) campos.push("calidad");
  return campos.length ? { campos, grave } : null;
}

/** La versión que el ERP tiene guardada de un ticket (mismo negocio, modo y número), o null si es nuevo. */
export async function versionGuardada(db: Db, negocio: string, modo: string, numero: string): Promise<{ id: string; version: VersionTicket } | null> {
  const r = await db.query(
    `SELECT id, raw_payload->>'cliente' AS cliente, raw_payload->>'placa' AS placa, gross_weight, tare_weight, qualification,
            raw_payload->>'calidad' AS calidad, en_espera, raw_payload->>'fecha' AS fecha
       FROM mobile_synced_tickets
      WHERE COALESCE(NULLIF(raw_payload->>'firebaseNegocioId', ''), 'principal') = $1
        AND lower(COALESCE(NULLIF(raw_payload->>'modo', ''), 'principal')) = lower($2)
        AND COALESCE(NULLIF(ltrim(regexp_replace(COALESCE(raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '0'), ''), '0') = $3
      LIMIT 1`,
    [negocio, modo || "principal", numero]
  );
  const o = r.rows[0];
  if (!o) return null;
  return {
    id: String(o.id),
    version: {
      cliente: o.cliente ?? "", placa: o.placa ?? "", bruto: num(o.gross_weight), tara: num(o.tare_weight),
      calificacion: num(o.qualification), calidad: o.calidad ?? "", enEspera: !!o.en_espera, fecha: o.fecha ?? "",
    },
  };
}

/** Anota el cambio (si hubo). Devuelve true si era grave. */
export async function anotarCambioTablet(db: Db, p: {
  ticketId: string; numero: string; deviceId: string; antes: VersionTicket; despues: VersionTicket; cambiadoEnMs?: number;
}): Promise<boolean> {
  const c = cambiosDeTablet(p.antes, p.despues);
  if (!c) return false;
  await db.query(
    `INSERT INTO bascula_ticket_cambios (mobile_ticket_id, numero, antes, despues, campos, grave, device_id, cambiado_en)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8::bigint IS NULL THEN now() ELSE to_timestamp($8::bigint / 1000.0) END)`,
    [p.ticketId, p.numero, JSON.stringify(p.antes), JSON.stringify(p.despues), c.campos, c.grave, p.deviceId, p.cambiadoEnMs ?? null]
  );
  return c.grave;
}

export type CambioTablet = {
  id: string; ticket_id: string; numero: string | null; antes: VersionTicket; despues: VersionTicket; campos: string[];
  grave: boolean; cambiado_en: string; visto_at: string | null; visto_por: string | null;
  en_espera: boolean; ingresado: boolean; quitado: boolean;
};

const SELECT_CAMBIOS = `SELECT c.id::text, c.mobile_ticket_id AS ticket_id, c.numero, c.antes, c.despues, c.campos, c.grave,
       c.cambiado_en, c.visto_at, c.visto_por, t.en_espera, (t.weighing_ticket_id IS NOT NULL) AS ingresado,
       (t.quitado_at IS NOT NULL) AS quitado
  FROM bascula_ticket_cambios c JOIN mobile_synced_tickets t ON t.id = c.mobile_ticket_id`;

/** Cambios graves sin revisar (los últimos 30 días): salen arriba en Báscula. */
export async function cambiosTabletPorRevisar(db: Db): Promise<CambioTablet[]> {
  return (await db.query(`${SELECT_CAMBIOS}
     WHERE c.grave AND c.visto_at IS NULL AND c.created_at > now() - interval '30 days'
     ORDER BY c.cambiado_en DESC LIMIT 50`)).rows;
}

/** Todo lo que la tablet le cambió a un ticket, del más viejo al más nuevo. */
export async function cambiosTabletDeTicket(db: Db, ticketId: string): Promise<CambioTablet[]> {
  return (await db.query(`${SELECT_CAMBIOS} WHERE c.mobile_ticket_id = $1 ORDER BY c.cambiado_en, c.id`, [ticketId])).rows;
}

export async function marcarCambioTabletVisto(db: Db, id: string, usuario: string | null): Promise<boolean> {
  const r = await db.query(
    "UPDATE bascula_ticket_cambios SET visto_at = now(), visto_por = $2 WHERE id = $1::bigint AND visto_at IS NULL",
    [id, usuario]
  );
  return (r.rowCount ?? 0) > 0;
}
