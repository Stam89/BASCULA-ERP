import fs from "fs";
import path from "path";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../http/error-handler.js";
import { getMatrizId } from "./matriz.js";
import { notificar } from "./notificaciones.js";
import { esJpeg, rutaDeFoto } from "./ticket-fotos.js";

// 🚚 PESAJE DE SALIDA DE PEDIDOS (dueño 2026-12-04): el camión que viene a retirar un pedido se pesa VACÍO al entrar y
// LLENO al salir, en la tablet de báscula. QQ = (lleno − vacío) × 2.2046 ÷ 100 (quintal de 100 libras, sin calificación).
// Serie aparte en la tablet (S-000 001…) y no se mezcla con los tickets de entrada de arroz (mobile_synced_tickets).
// En el ERP se compara con lo pedido.

type Db = Pick<Pool | PoolClient, "query">;

export const LIBRAS_POR_KG = 2.2046;
export const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
/** QQ de un pesaje de salida: (lleno − vacío) × 2.2046 ÷ 100. Sin el lleno todavía, 0. */
export function qqDeSalida(vacio: number, lleno: number): number {
  if (!(lleno > 0) || !(vacio >= 0)) return 0;
  return r2(((lleno - vacio) * LIBRAS_POR_KG) / 100);
}

/** Medio quintal: los sacos y la báscula no cuadran al gramo (la web usa la misma en PesoBascula). */
export const TOLERANCIA_QQ_SALIDA = 0.5;
/** Lo pesado (todos los camiones del pedido) contra lo pedido: «✓ cuadra», «sobran 0.70 QQ» o «faltan 1.20 QQ». */
export function comparacionConPedido(qqPesado: number, qqPedido: number): string {
  const dif = r2(qqPesado - qqPedido);
  if (Math.abs(dif) <= TOLERANCIA_QQ_SALIDA) return "✓ cuadra";
  return `${dif > 0 ? "sobran" : "faltan"} ${Math.abs(dif).toFixed(2)} QQ`;
}

// Una sola preparación por proceso, COMPARTIDA: la web pide /orders y /orders/cola-global a la vez y dos
// CREATE TABLE IF NOT EXISTS simultáneos chocan en Postgres («llave duplicada … pg_type_typname_nsp_index»;
// pasó el 07/12 a las 9:36 y la cola de pedidos dio error). Si falla, la próxima petición vuelve a intentar.
let preparacion: Promise<void> | null = null;
export function ensureBasculaDespachos(db: Db): Promise<void> {
  if (!preparacion) {
    preparacion = crearTablasDespachos(db).catch((e) => {
      preparacion = null;
      throw e;
    });
  }
  return preparacion;
}

async function crearTablasDespachos(db: Db): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS bascula_despachos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      numero text NOT NULL UNIQUE,
      device_id text,
      sales_order_id uuid REFERENCES sales_orders(id) ON DELETE SET NULL,
      order_number text,
      cliente text,
      placa text,
      chofer text,
      peso_vacio numeric(12,2) NOT NULL DEFAULT 0,
      peso_lleno numeric(12,2) NOT NULL DEFAULT 0,
      peso_neto numeric(12,2) NOT NULL DEFAULT 0,
      qq numeric(12,2) NOT NULL DEFAULT 0,
      estado text NOT NULL DEFAULT 'espera',
      fecha text,
      vacio_at timestamptz,
      lleno_at timestamptz,
      actualizado_en bigint NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
  await db.query("CREATE INDEX IF NOT EXISTS bascula_despachos_pedido_idx ON bascula_despachos (sales_order_id)");
  // 📷 Fotos del camión de la salida (dueño 2026-12-04). El archivo va en la misma carpeta que las de los tickets
  // (C:\BASCULA-Fotos, 6 meses); la limpieza diaria también cuenta estas.
  await db.query(`
    CREATE TABLE IF NOT EXISTS bascula_despacho_fotos (
      id uuid PRIMARY KEY,
      numero text NOT NULL,
      archivo text NOT NULL,
      bytes integer NOT NULL DEFAULT 0,
      tomada_en timestamptz NOT NULL,
      device_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await db.query("CREATE INDEX IF NOT EXISTS bascula_despacho_fotos_numero_idx ON bascula_despacho_fotos (numero)");
}

/** Pedidos que la tablet puede elegir: los pendientes y los despachados en los últimos 3 días (el camión a veces sale
 *  después de registrar el despacho en el ERP). */
export async function pedidosParaTablet(db: Db) {
  const r = await db.query(
    `SELECT o.id, o.order_number, o.status, c.full_name AS cliente, a.name AS socio,
            COALESCE(o.vehiculo_placa, '') AS placa, COALESCE(o.transportista_nombre, '') AS chofer,
            to_char(o.delivery_date, 'DD/MM/YYYY') AS entrega,
            COALESCE((SELECT SUM(i.quantity) FROM sales_order_items i WHERE i.order_id = o.id), 0)::float AS qq,
            COALESCE((SELECT string_agg(rtrim(rtrim(i.quantity::numeric::text, '0'), '.') || ' QQ ' || p.name
                                        || COALESCE(' (' || NULLIF(i.presentation_name, '') || ')', ''), ', ' ORDER BY p.name)
                        FROM sales_order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = o.id), '') AS detalle,
            COALESCE((SELECT SUM(d.qq) FROM bascula_despachos d WHERE d.sales_order_id = o.id AND d.estado = 'completo'), 0)::float AS ya_pesado
       FROM sales_orders o
       JOIN customers c ON c.id = o.customer_id
       JOIN accionistas a ON a.id = o.accionista_id
      WHERE o.anulado_at IS NULL
        AND (o.status = 'PENDING' OR (o.status = 'DELIVERED' AND o.delivered_at > now() - interval '3 days'))
      ORDER BY (o.status = 'PENDING') DESC, o.delivery_date NULLS LAST, o.created_at
      LIMIT 200`
  );
  return r.rows;
}

export const despachoTabletSchema = z.object({
  numero: z.string().trim().min(1).max(30),
  pedidoId: z.string().uuid().nullable().optional(),
  pedido: z.string().trim().max(60).optional().default(""),
  cliente: z.string().trim().max(160).optional().default(""),
  placa: z.string().trim().max(30).optional().default(""),
  chofer: z.string().trim().max(120).optional().default(""),
  pesoVacio: z.coerce.number().min(0).max(200000),
  pesoLleno: z.coerce.number().min(0).max(200000).optional().default(0),
  estado: z.enum(["espera", "completo", "anulado"]),
  fecha: z.string().trim().max(40).optional().default(""),
  vacioEn: z.coerce.number().int().nonnegative().optional().default(0),
  llenoEn: z.coerce.number().int().nonnegative().optional().default(0),
  actualizadoEn: z.coerce.number().int().nonnegative()
});
export type DespachoTablet = z.infer<typeof despachoTabletSchema>;

/** Guarda (o actualiza) un pesaje de salida. Idempotente por número; una versión más vieja no pisa a una más nueva. */
export async function guardarDespachoDeTablet(db: Db, d: DespachoTablet, deviceId: string | null) {
  const lleno = d.estado === "espera" ? 0 : d.pesoLleno;
  const neto = lleno > 0 ? r2(lleno - d.pesoVacio) : 0;
  const qq = qqDeSalida(d.pesoVacio, lleno);
  // Solo se enlaza a un pedido que exista (si lo borraron, queda el número escrito).
  const pedidoId = d.pedidoId
    ? ((await db.query("SELECT id FROM sales_orders WHERE id = $1", [d.pedidoId])).rows[0]?.id ?? null)
    : null;
  const ms = (v: number) => (v > 0 ? new Date(v) : null);
  // ¿Ya había salido lleno? El aviso va solo la PRIMERA vez que llega completo: reenvíos y correcciones no avisan otra vez.
  const antes = (await db.query("SELECT estado FROM bascula_despachos WHERE numero = $1 FOR UPDATE", [d.numero])).rows[0]?.estado ?? null;
  const r = await db.query(
    `INSERT INTO bascula_despachos (numero, device_id, sales_order_id, order_number, cliente, placa, chofer,
        peso_vacio, peso_lleno, peso_neto, qq, estado, fecha, vacio_at, lleno_at, actualizado_en)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (numero) DO UPDATE SET
        device_id = EXCLUDED.device_id, sales_order_id = EXCLUDED.sales_order_id, order_number = EXCLUDED.order_number,
        cliente = EXCLUDED.cliente, placa = EXCLUDED.placa, chofer = EXCLUDED.chofer,
        peso_vacio = EXCLUDED.peso_vacio, peso_lleno = EXCLUDED.peso_lleno, peso_neto = EXCLUDED.peso_neto, qq = EXCLUDED.qq,
        estado = EXCLUDED.estado, fecha = EXCLUDED.fecha, vacio_at = EXCLUDED.vacio_at, lleno_at = EXCLUDED.lleno_at,
        actualizado_en = EXCLUDED.actualizado_en, updated_at = now()
      WHERE bascula_despachos.actualizado_en <= EXCLUDED.actualizado_en
     RETURNING id`,
    [d.numero, deviceId, pedidoId, d.pedido || null, d.cliente || null, d.placa || null, d.chofer || null,
      r2(d.pesoVacio), r2(lleno), neto, qq, d.estado, d.fecha || null, ms(d.vacioEn), ms(d.llenoEn), d.actualizadoEn]
  );
  const guardado = (r.rowCount ?? 0) > 0;
  if (guardado && d.estado === "completo" && antes !== "completo") {
    await avisarSalidaDelCamion(db, { numero: d.numero, pedidoId, pedido: d.pedido, cliente: d.cliente, placa: d.placa, qq });
  }
  return { numero: d.numero, guardado, qq };
}

/**
 * 🔔 El camión salió lleno (dueño 2026-12-07) → aviso en la campanita de la MATRIZ (ahí está la Cola de Despachos) y del
 * socio dueño del pedido. Al tocarlo abre la Cola. Un camión que sale SIN pedido también avisa a la Matriz.
 */
async function avisarSalidaDelCamion(
  db: Db,
  s: { numero: string; pedidoId: string | null; pedido: string; cliente: string; placa: string; qq: number }
): Promise<void> {
  const matrizId = await getMatrizId(db);
  const placa = s.placa ? ` · placa ${s.placa}` : "";
  const qq = `${s.qq.toFixed(2)} QQ`;
  if (!s.pedidoId) {
    await notificar(db, {
      accionistaId: matrizId,
      tipo: "SALIDA",
      titulo: `🚚 Salió un camión SIN pedido · ${qq}`,
      mensaje: `${s.cliente || "Sin cliente"}${placa}: ${qq} en la báscula (ticket ${s.numero}).`
        + (s.pedido ? ` Decía el pedido ${s.pedido}, que ya no está en el ERP.` : " No se eligió ningún pedido del ERP.")
    });
    return;
  }
  const p = (await db.query(
    `SELECT o.order_number, o.accionista_id, c.full_name AS cliente,
            COALESCE((SELECT SUM(i.quantity) FROM sales_order_items i WHERE i.order_id = o.id), 0)::float AS qq_pedido,
            COALESCE((SELECT SUM(d.qq) FROM bascula_despachos d WHERE d.sales_order_id = o.id AND d.estado = 'completo'), 0)::float AS qq_pesado,
            (SELECT count(*)::int FROM bascula_despachos d WHERE d.sales_order_id = o.id AND d.estado = 'completo') AS camiones
       FROM sales_orders o JOIN customers c ON c.id = o.customer_id
      WHERE o.id = $1`,
    [s.pedidoId]
  )).rows[0] as { order_number: string; accionista_id: string | null; cliente: string; qq_pedido: number; qq_pesado: number; camiones: number } | undefined;
  if (!p) return;
  const comparacion = comparacionConPedido(p.qq_pesado, p.qq_pedido);
  const varios = p.camiones > 1 ? ` Con los ${p.camiones} camiones van ${p.qq_pesado.toFixed(2)} QQ.` : "";
  const aviso = {
    tipo: "SALIDA",
    titulo: `🚚 Salió el camión del pedido ${p.order_number} · ${qq} · ${comparacion}`,
    mensaje: `${p.cliente}${placa}: ${qq} en la báscula (ticket ${s.numero}).${varios} Pedido ${p.qq_pedido.toFixed(2)} QQ: ${comparacion}.`,
    referenciaTipo: "sales_orders",
    referenciaId: s.pedidoId
  };
  await notificar(db, { accionistaId: matrizId, ...aviso });
  if (p.accionista_id && p.accionista_id !== matrizId) await notificar(db, { accionistaId: p.accionista_id, ...aviso });
}

export const MAX_FOTOS_SALIDA = 4;

/** Guarda una foto del camión de una salida. Repetir el envío no la duplica; si la salida aún no llegó, 404 (la tablet reintenta). */
export async function guardarFotoDeSalida(
  db: Db,
  f: { id: string; numero: string; tomadaEn: number; deviceId: string | null; contenido: Buffer }
): Promise<{ estado: "guardada" | "repetida" }> {
  if ((await db.query("SELECT 1 FROM bascula_despacho_fotos WHERE id = $1", [f.id])).rowCount) return { estado: "repetida" };
  if (!esJpeg(f.contenido)) throw new ApiError(400, "Eso no es una foto JPG.");
  if (!(await db.query("SELECT 1 FROM bascula_despachos WHERE numero = $1", [f.numero])).rowCount) {
    throw new ApiError(404, "Esa salida aún no está en el ERP.");
  }
  const n = Number((await db.query("SELECT count(*)::int AS n FROM bascula_despacho_fotos WHERE numero = $1", [f.numero])).rows[0].n);
  if (n >= MAX_FOTOS_SALIDA) throw new ApiError(409, `Esa salida ya tiene ${MAX_FOTOS_SALIDA} fotos.`);
  const tomada = new Date(Math.min(Math.max(f.tomadaEn, Date.UTC(2026, 0, 1)), Date.now()));
  const archivo = `${new Date().toISOString().slice(0, 7)}/${f.id}.jpg`;
  const ruta = rutaDeFoto(archivo);
  await fs.promises.mkdir(path.dirname(ruta), { recursive: true });
  await fs.promises.writeFile(ruta, f.contenido);
  await db.query(
    "INSERT INTO bascula_despacho_fotos (id, numero, archivo, bytes, tomada_en, device_id) VALUES ($1, $2, $3, $4, $5, $6)",
    [f.id, f.numero, archivo, f.contenido.length, tomada, f.deviceId]
  );
  return { estado: "guardada" };
}

/** Pesajes de salida de un pedido (para verlos junto al pedido en el ERP). */
export const SQL_BASCULA_DE_PEDIDO = `COALESCE((
  SELECT json_agg(json_build_object('numero', d.numero, 'estado', d.estado, 'placa', d.placa, 'peso_vacio', d.peso_vacio::float,
           'peso_lleno', d.peso_lleno::float, 'peso_neto', d.peso_neto::float, 'qq', d.qq::float, 'fecha', d.fecha,
           'fotos', (SELECT count(*)::int FROM bascula_despacho_fotos f WHERE f.numero = d.numero)) ORDER BY d.created_at)
    FROM bascula_despachos d WHERE d.sales_order_id = o.id AND d.estado <> 'anulado'), '[]'::json)`;
