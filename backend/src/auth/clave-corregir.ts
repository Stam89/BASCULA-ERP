// 🔒 Clave para corregir (pedido del dueño 2026-12-01): «todo lo que sea corregir, modificar, anular, que solo el
// administrador pueda; arriba de cada pantalla un espacio para poner la clave y que salgan esas opciones».
// La clave (números) la pone el administrador en Configuración. Quien la escribe recibe un PASE corto (minutos) para
// esa sesión: viaja en la cabecera X-Clave-Corregir y es lo que el servidor exige para anular / eliminar / corregir.
import type { Request } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { pool } from "../db/pool.js";

export const MINUTOS_PASE = 10;
const MAX_FALLOS = 5;
const BLOQUEO_MS = 15 * 60 * 1000;
export const CLAVE_VALIDA = /^\d{4,8}$/;
// Secreto aparte del de las sesiones: un pase nunca sirve como sesión ni al revés.
const SECRETO_PASE = () => `${env.jwtSecret}:clave-corregir`;

let cache: { hash: string | null; hasta: number } | null = null;

export async function hashClaveCorregir(): Promise<string | null> {
  if (cache && cache.hasta > Date.now()) return cache.hash;
  const r = await pool.query("SELECT clave_hash FROM clave_corregir WHERE id = 1");
  cache = { hash: r.rows[0]?.clave_hash ?? null, hasta: Date.now() + 30_000 };
  return cache.hash;
}

export async function guardarClaveCorregir(clave: string | null, userId: string | null): Promise<void> {
  if (clave === null) {
    await pool.query("DELETE FROM clave_corregir WHERE id = 1");
  } else {
    const hash = await bcrypt.hash(clave, 10);
    await pool.query(
      `INSERT INTO clave_corregir (id, clave_hash, updated_by, updated_at) VALUES (1, $1, $2, now())
       ON CONFLICT (id) DO UPDATE SET clave_hash = EXCLUDED.clave_hash, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [hash, userId]
    );
  }
  cache = null;
}

// Intentos fallidos por usuario: 5 seguidos bloquean 15 minutos (que nadie la adivine probando).
const fallos = new Map<string, { n: number; hasta: number }>();

export function bloqueadoHasta(userId: string): number {
  const f = fallos.get(userId);
  return f && f.n >= MAX_FALLOS && f.hasta > Date.now() ? f.hasta : 0;
}

/** Comprueba la clave; true = correcta. Cuenta los fallos. */
export async function probarClaveCorregir(userId: string, clave: string): Promise<boolean> {
  const hash = await hashClaveCorregir();
  if (!hash) return false;
  const ok = await bcrypt.compare(clave, hash);
  if (ok) { fallos.delete(userId); return true; }
  const f = fallos.get(userId);
  const n = f && f.hasta > Date.now() ? f.n + 1 : 1;
  fallos.set(userId, { n, hasta: Date.now() + BLOQUEO_MS });
  return false;
}

export function firmarPaseCorregir(userId: string): { pase: string; vence: string } {
  const pase = jwt.sign({ t: "corregir", uid: userId }, SECRETO_PASE(), { expiresIn: `${MINUTOS_PASE}m` });
  return { pase, vence: new Date(Date.now() + MINUTOS_PASE * 60_000).toISOString() };
}

/** ¿Esta petición trae un pase de corrección vigente, sacado por ESTE mismo usuario? */
export function tienePaseCorregir(req: Request): boolean {
  const pase = req.header("X-Clave-Corregir");
  const userId = (req as Request & { user?: { id?: string } }).user?.id;
  if (!pase || !userId) return false;
  try {
    const p = jwt.verify(pase, SECRETO_PASE()) as { t?: string; uid?: string };
    return p.t === "corregir" && p.uid === userId;
  } catch {
    return false;
  }
}
