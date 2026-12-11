// 📎 Nota de venta / factura de un gasto de la Caja (dueño 2026-12-11: «ponla también en Compra y Gasto»).
// El navegador guarda el gasto como siempre (cualquier camino: contado, crédito, abono, estibada, Transporte…) y
// después sube la foto. Para no tocar cada camino, antes de guardar pide una «marca» (el número de transacción de
// la base) y al subir busca lo que ESE usuario creó o tocó en ESA caja después de la marca.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import type { Pool, PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { signUploadUrl } from "../auth/upload-sign.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../uploads/caja");
const TIPOS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };

/** Guarda el archivo (data URL) en uploads/caja y devuelve su ruta «/uploads/caja/…». */
export function guardarArchivoComprobante(dataUrl: string): string {
  const m = dataUrl.match(/^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i);
  const ext = m ? TIPOS[m[1].toLowerCase()] : undefined;
  if (!m || !ext) throw new ApiError(400, "Sube una foto (JPG/PNG) o un PDF.");
  const buffer = Buffer.from(m[2], "base64");
  if (buffer.length > 1_400_000) throw new ApiError(413, "El archivo es muy grande (máximo 1.4 MB). Si es PDF, sube una foto de la nota.");
  fs.mkdirSync(dir, { recursive: true });
  const archivo = `comprobante-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
  fs.writeFileSync(path.join(dir, archivo), buffer);
  return `/uploads/caja/${archivo}`;
}

/** Marca de «desde aquí»: número de transacción actual (32 bits, como xmin). */
export async function marcaComprobante(db: Pool | PoolClient): Promise<number> {
  return Number((await db.query("SELECT (txid_current() % 4294967296)::bigint AS x")).rows[0].x);
}

/** Lo que el usuario dejó en esa caja después de la marca: egresos/ingresos vivos; si no hubo (a crédito), sus CxP. */
export async function filasDesdeMarca(db: Pool | PoolClient, registerId: string, userId: string | null, marca: number): Promise<string[]> {
  // Muchos egresos no guardan created_by: se acepta el del usuario o sin usuario, y solo la ÚLTIMA operación
  // (las filas que comparten la hora del último registro), para no pegarle la nota a lo de otra persona.
  const movs = (await db.query(
    `WITH c AS (
       SELECT id, created_at, registro FROM cash_movements
        WHERE cash_register_id = $1 AND (created_by IS NULL OR created_by = $2::uuid)
          AND reversal_of IS NULL AND reversed_at IS NULL AND COALESCE(reference_type, '') <> 'reversal'
          AND xmin::text::bigint >= $3)
     SELECT id FROM c WHERE created_at = (SELECT created_at FROM c ORDER BY registro DESC LIMIT 1) LIMIT 20`, [registerId, userId, marca]
  )).rows.map((r) => r.id as string);
  const aps = (await db.query(
    `SELECT id FROM accounts_payable
      WHERE (created_by IS NULL OR created_by = $2::uuid) AND xmin::text::bigint >= $3
        AND origen_cash_register_id = $1
        AND (amount = balance OR $4::boolean)
      LIMIT 20`, [registerId, userId, marca, movs.length === 0]
  )).rows.map((r) => r.id as string);
  return [...new Set([...movs, ...aps])];
}

export async function insertarComprobantes(db: Pool | PoolClient, refs: string[], url: string, nombre: string | null, userId: string | null) {
  for (const ref of refs) {
    await db.query("INSERT INTO caja_comprobantes (ref_id, archivo_url, nombre, created_by) VALUES ($1, $2, $3, $4)", [ref, url, nombre, userId]);
  }
}

/** URL firmada del último comprobante de cada id. */
export async function comprobantesCaja(db: Pool | PoolClient, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const limpios = [...new Set(ids.filter(Boolean))];
  if (!limpios.length) return out;
  const rows = (await db.query(
    "SELECT ref_id, archivo_url FROM caja_comprobantes WHERE ref_id = ANY($1::uuid[]) ORDER BY created_at", [limpios]
  )).rows as Array<{ ref_id: string; archivo_url: string }>;
  for (const r of rows) out.set(r.ref_id, signUploadUrl(r.archivo_url.replace(/^\/uploads\//, "")));
  return out;
}

/** Pone `comprobante_url` en cada fila que tenga nota. */
export async function conComprobante<T extends { id: string }>(db: Pool | PoolClient, rows: T[]): Promise<Array<T & { comprobante_url?: string }>> {
  const m = await comprobantesCaja(db, rows.map((r) => r.id));
  return rows.map((r) => (m.has(r.id) ? { ...r, comprobante_url: m.get(r.id) } : r));
}
