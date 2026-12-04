// 🏷️ MARCA DEL SACO EN PRODUCCIÓN (pedido del dueño 2026-12-02: «10 y 25 LB van siempre en marca; que no sea doble
// trabajo»). El renglón SACO del pilado lleva el saco de marca con que se llenó:
//  · el arroz de ese renglón entra como BULTOS LLENOS de la marca (producto de la marca + sack_weight_lb), no como
//    arroz suelto 0.11 / Corriente;
//  · los sacos vacíos de esa marca y peso bajan en ese momento (una sola vez);
//  · al preparar el pedido de esa marca y peso, esos bultos salen primero y NO se vuelven a gastar sacos (ya existía).
// Lo usan el «Proceso guardado» (ref_draft = túnel o lote) y el cierre del proceso (ref_batch).
import { revisarMinimoSaco } from "./sacos-alerta.js";
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";

export type SacoMarca = { id: string; tipo: string; product_id: string; peso_lb: number; calidad: string; accionista_id: string | null };

const BASE_DE_CALIDAD: Record<string, string> = { "0.11": "ARROZ-PILADO-011", "CORRIENTE": "ARROZ-PILADO-CORRIENTE" };

/** Código del arroz base que va en un saco de marca de esa calidad. */
export const baseDeCalidad = (calidad: unknown): string | null => BASE_DE_CALIDAD[String(calidad ?? "").toUpperCase()] ?? null;

/** Bultos de un renglón: QQ × 100 ÷ libras del saco (redondeado al bulto). */
export const bultosDe = (qq: number, pesoLb: number): number => (pesoLb > 0 && qq > 0 ? Math.round((qq * 100) / pesoLb) : 0);

/**
 * Sacos de marca elegidos en el pilado, ya revisados: de marca, activos, con su producto, de la Matriz o del dueño del
 * arroz, y de la misma calidad que el arroz pilado. `estricto` (al cerrar) avisa el problema; sin él (proceso guardado)
 * el renglón inválido simplemente cuenta como arroz suelto, para no trabar el guardado.
 */
export async function sacosMarcaDelPilado(
  client: Pick<PoolClient, "query">,
  sackIds: Array<string | null | undefined>,
  opts: { baseCode: string; accionistaId: string | null; estricto: boolean }
): Promise<Map<string, SacoMarca>> {
  const ids = [...new Set(sackIds.filter((x): x is string => Boolean(x)))];
  const out = new Map<string, SacoMarca>();
  if (!ids.length) return out;
  const rows = (await client.query(
    `SELECT id, tipo, categoria, product_id, peso_lb::float AS peso_lb, calidad, accionista_id, activo
       FROM sack_inventory WHERE id = ANY($1::uuid[])`,
    [ids]
  )).rows as Array<SacoMarca & { categoria: string; activo: boolean }>;
  for (const id of ids) {
    const s = rows.find((x) => x.id === id);
    let problema: string | null = null;
    if (!s) problema = "El saco de marca elegido ya no existe. Vuelve a elegir la marca.";
    else if (s.categoria !== "MARCA" || !s.product_id) problema = `«${s.tipo}» no es un saco de marca con su producto: elige otra marca o «Sin marca».`;
    else if (!s.activo) problema = `«${s.tipo}» está desactivado en el catálogo de sacos.`;
    else if (!(Number(s.peso_lb) > 0)) problema = `«${s.tipo}» no tiene peso en el catálogo de sacos.`;
    else if (baseDeCalidad(s.calidad) !== opts.baseCode) problema = `«${s.tipo}» es para arroz ${s.calidad ?? "de otra calidad"}: no corresponde a este pilado.`;
    else if (s.accionista_id && s.accionista_id !== opts.accionistaId) problema = `«${s.tipo}» es de otro socio: no se puede usar con este arroz.`;
    if (problema) {
      if (opts.estricto) throw new ApiError(400, problema);
      continue;
    }
    out.set(id, { id: s!.id, tipo: s!.tipo, product_id: s!.product_id, peso_lb: Number(s!.peso_lb), calidad: s!.calidad, accionista_id: s!.accionista_id });
  }
  return out;
}

/** Baja (cantidad > 0) o devuelve (cantidad < 0) sacos con su renglón en el kárdex. Permite saldo negativo (avisa la alerta de compra). */
export async function moverSacosMarca(
  client: Pick<PoolClient, "query">,
  sackId: string,
  cantidad: number,
  concepto: string,
  ref: { refBatch?: string | null; refDraft?: string | null }
): Promise<number> {
  const c = Math.round(cantidad);
  if (!c) return NaN;
  const upd = await client.query(
    "UPDATE sack_inventory SET stock = stock - $2, updated_at = now() WHERE id = $1 RETURNING stock::float AS stock",
    [sackId, c]
  );
  await client.query(
    `INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_batch, ref_draft)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [sackId, c > 0 ? "SALIDA" : "ENTRADA", Math.abs(c), concepto.slice(0, 250), ref.refBatch ?? null, ref.refDraft ?? null]
  );
  if (c > 0) await revisarMinimoSaco(client, sackId, c);
  return Number(upd.rows[0]?.stock ?? 0);
}

/**
 * Deja los sacos que tiene bajados un «Proceso guardado» iguales a `objetivo` (saco → bultos). Con un mapa vacío los
 * devuelve todos (finalizado, descartado o sin marca). Inserta solo las diferencias.
 */
export async function sincronizarSacosBorrador(
  client: Pick<PoolClient, "query">,
  draftId: string,
  objetivo: Map<string, number>,
  etiqueta: string
): Promise<void> {
  const actual = (await client.query(
    `SELECT m.sack_id, s.tipo, SUM(CASE WHEN m.movement = 'SALIDA' THEN m.cantidad ELSE -m.cantidad END)::float AS neto
       FROM sack_movements m JOIN sack_inventory s ON s.id = m.sack_id
      WHERE m.ref_draft = $1 GROUP BY m.sack_id, s.tipo`,
    [draftId]
  )).rows as Array<{ sack_id: string; tipo: string; neto: number }>;
  const ids = new Set([...objetivo.keys(), ...actual.map((a) => a.sack_id)]);
  for (const id of ids) {
    const tiene = Number(actual.find((a) => a.sack_id === id)?.neto ?? 0);
    const delta = Math.round((objetivo.get(id) ?? 0) - tiene);
    if (!delta) continue;
    await moverSacosMarca(client, id, delta,
      delta > 0 ? `🏷️ Producción (proceso guardado) · ${etiqueta}` : `Proceso guardado: vuelven (finalizado, descartado o corregido) · ${etiqueta}`,
      { refDraft: draftId });
  }
}
