import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";

/**
 * ✏️ Cambiar el nombre de un socio (dueño 2026-12-04: «aquí tenemos personal con ese mismo nombre»).
 * Casi todo va enlazado por el id del socio y cambia solo. Lo que se busca por el NOMBRE escrito se cambia aquí, en la
 * misma transacción, para que nada se pierda:
 *   · Transporte reconoce al socio como cliente «piladora» por su nombre (campo_clientes, campo_cxp.acreedor, partes);
 *   · tarifario de servicios y saldos iniciales guardan el nombre para mostrarlo.
 * Y en los textos guardados (detalle de caja, cuentas, notificaciones, Transporte, sacos, inventario) se cambia la palabra
 * completa del nombre viejo, SIN tocar a personas cuyo nombre la contiene (p. ej. «STALYN MARIN» del personal).
 * La bitácora (audit_logs) no se toca: es historia.
 */
export type ResultadoRenombre = { anterior: string; nuevo: string; enlaces: number; textos: number };

const TEXTOS: Array<[tabla: string, columna: string]> = [
  ["cash_movements", "description"], ["cash_movements", "reversed_reason"],
  ["accounts_receivable", "description"], ["accounts_payable", "description"],
  ["notificaciones", "titulo"], ["notificaciones", "mensaje"],
  ["campo_movimientos", "concepto"], ["campo_cxp", "concepto"], ["campo_mantenimientos", "observaciones"],
  ["sack_movements", "concepto"], ["inventory_movements", "notes"], ["prestamos_bancarios", "descripcion"]
];
const PERSONAS: Array<[tabla: string, columna: string]> = [
  ["admin_staff", "worker_name"], ["worker_payments", "worker_name"], ["cuadrilla_entries", "worker_name"],
  ["farmers", "full_name"], ["customers", "full_name"], ["users", "name"], ["campo_clientes", "nombre"]
];

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Reemplaza la palabra completa `viejo` por `nuevo`, dejando intactas las frases protegidas (nombres de otras personas). */
export function cambiarPalabra(texto: string, viejo: string, nuevo: string, protegidas: string[]): string {
  const guardadas: string[] = [];
  let t = texto;
  for (const f of protegidas) {
    t = t.replace(new RegExp(escRe(f), "giu"), (m) => { guardadas.push(m); return `\u0000${guardadas.length - 1}\u0000`; });
  }
  t = t.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(viejo)}(?=$|[^\\p{L}\\p{N}])`, "giu"), (_m, antes: string) => `${antes}${nuevo}`);
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => guardadas[Number(i)]);
}

async function existe(client: Pick<PoolClient, "query">, tabla: string, columna: string): Promise<boolean> {
  return Boolean((await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [tabla, columna]
  )).rowCount);
}

export async function renombrarSocio(client: PoolClient, accionistaId: string, nombreNuevo: string): Promise<ResultadoRenombre | null> {
  const nuevo = nombreNuevo.trim().replace(/\s+/g, " ");
  const fila = (await client.query("SELECT name FROM accionistas WHERE id = $1 FOR UPDATE", [accionistaId])).rows[0];
  if (!fila) throw new ApiError(404, "Accionista no encontrado");
  const anterior = String(fila.name).trim();
  if (anterior === nuevo) return null;
  const mismo = anterior.toUpperCase() === nuevo.toUpperCase();
  if (!mismo) {
    if ((await client.query("SELECT 1 FROM accionistas WHERE id <> $1 AND upper(btrim(name)) = upper($2)", [accionistaId, nuevo])).rowCount) {
      throw new ApiError(409, `Ya hay otro socio que se llama «${nuevo}».`);
    }
    if ((await client.query("SELECT 1 FROM campo_clientes WHERE lower(trim(nombre)) = lower($1)", [nuevo])).rowCount) {
      throw new ApiError(409, `En Transporte ya hay un cliente que se llama «${nuevo}»: elige otro nombre para no mezclar sus cuentas.`);
    }
  }

  let enlaces = 0;
  const n = async (sql: string, p: unknown[]) => { enlaces += (await client.query(sql, p)).rowCount ?? 0; };
  await n("UPDATE accionistas SET name = $2 WHERE id = $1", [accionistaId, nuevo]);
  await n("UPDATE campo_clientes SET nombre = $2 WHERE lower(trim(nombre)) = lower(trim($1))", [anterior, nuevo]);
  await n("UPDATE campo_cxp SET acreedor = $2 WHERE lower(trim(acreedor)) = lower(trim($1))", [anterior, nuevo]);
  if (await existe(client, "campo_partes", "cliente")) {
    await n("UPDATE campo_partes SET cliente = $2 WHERE lower(trim(cliente)) = lower(trim($1))", [anterior, nuevo]);
  }
  if (await existe(client, "tarifario_servicio", "cliente_nombre")) {
    await n("UPDATE tarifario_servicio SET cliente_nombre = $2 WHERE socio_id = $1", [accionistaId, nuevo]);
  }
  if (await existe(client, "saldos_iniciales", "contraparte_nombre")) {
    await n("UPDATE saldos_iniciales SET contraparte_nombre = $2 WHERE upper(btrim(contraparte_nombre)) = upper(btrim($1))", [anterior, nuevo]);
  }
  if (mismo) return { anterior, nuevo, enlaces, textos: 0 };

  // Nombres de OTRAS personas que contienen el nombre viejo como palabra («STALYN MARIN»): no se tocan.
  const palabra = new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(anterior)}(?=$|[^\\p{L}\\p{N}])`, "iu");
  const protegidas = new Set<string>();
  for (const [t, c] of PERSONAS) {
    if (!(await existe(client, t, c))) continue;
    const rows = (await client.query(
      `SELECT DISTINCT btrim("${c}") AS v FROM "${t}" WHERE "${c}" ILIKE $1 AND upper(btrim("${c}")) <> upper($2) AND upper(btrim("${c}")) <> upper($3)`,
      [`%${anterior}%`, anterior, nuevo]
    )).rows as Array<{ v: string }>;
    for (const r of rows) if (r.v && palabra.test(r.v)) protegidas.add(r.v);
  }
  const lista = [...protegidas].sort((a, b) => b.length - a.length);

  let textos = 0;
  for (const [t, c] of TEXTOS) {
    if (!(await existe(client, t, c))) continue;
    const rows = (await client.query(`SELECT id, "${c}" AS v FROM "${t}" WHERE "${c}" ILIKE $1`, [`%${anterior}%`])).rows as Array<{ id: string; v: string }>;
    for (const r of rows) {
      const v2 = cambiarPalabra(r.v, anterior, nuevo, lista);
      if (v2 !== r.v) { await client.query(`UPDATE "${t}" SET "${c}" = $2 WHERE id = $1`, [r.id, v2]); textos++; }
    }
  }
  return { anterior, nuevo, enlaces, textos };
}
