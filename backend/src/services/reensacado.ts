import type { PoolClient } from "pg";
import { consumeInventoryFIFO } from "./inventory-consume.js";
import { marcasDelArrozBase, pesoExplicito } from "./empacado.js";

/**
 * 🔁 REENSACAR (pedido del dueño 2026-12-08: «cuando está en otro saco y se necesita armar un pedido se reensaca»).
 * Al preparar un pedido, si no alcanzan los bultos de esa marca y peso ni el arroz suelto, se abren bultos llenos del
 * MISMO arroz base (otra marca u otro peso: Flor 25 lb, Oso 100 lb… → 0.11) y ese arroz pasa a suelto para el pedido.
 * Los sacos abiertos se reutilizan: los grandes (≥ 50 lb) van a «Saco Usado (Arrocillo)»; los chicos, a la venta por libra
 * (sin inventario). Todo queda ligado al pedido y se deshace si se revierte la preparación o se anula.
 */

type Db = { query: PoolClient["query"] };
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 0.0005;

/** Desde este peso, el saco abierto vuelve como «Saco Usado (Arrocillo)». */
export const PESO_SACO_GRANDE = 50;

export type BultoAbierto = { productId: string; marca: string; peso: number; bultos: number; qq: number };

/** QQ de `peso` lb que caben en `bultos` sacos. */
const qqDeBultos = (bultos: number, peso: number) => round3((bultos * peso) / 100);

/**
 * Qué bultos se abren para cubrir `qq` del arroz base. No escribe nada.
 * Orden: primero lo que SOBRA frente a otros pedidos pendientes del mismo dueño (no dejarles faltante), luego los sacos
 * más grandes (menos bultos que abrir, y el saco grande vuelve como «Saco Usado»), luego la misma marca del pedido. Se
 * abren bultos enteros: lo que sobra del último queda suelto en la piladora.
 */
export async function planReensacado(db: Db, opts: {
  orderId: string;
  accionistaId: string | null | undefined;
  baseProductId: string;
  warehouseId: string;
  qq: number;
  /** Marcas que pide este pedido (se prefieren). */
  marcasPedido: Set<string>;
  /** Bultos de esta bodega que el mismo pedido ya toma como llenos, por `${product_id}|${peso}`. */
  tomados: Map<string, number>;
}): Promise<BultoAbierto[]> {
  const falta = round3(opts.qq);
  if (!(falta > EPS)) return [];
  const base = (await db.query("SELECT code FROM products WHERE id = $1", [opts.baseProductId])).rows[0];
  const marcas = base ? await marcasDelArrozBase(db, String(base.code)) : [];
  if (!marcas.length) return [];

  const hay = await db.query(
    `SELECT m.product_id, p.name, m.sack_weight_lb::float AS peso, SUM(m.quantity)::float AS q
       FROM inventory_movements m JOIN products p ON p.id = m.product_id
      WHERE m.product_id = ANY($1::uuid[]) AND m.warehouse_id = $2 AND m.accionista_id IS NOT DISTINCT FROM $3
        AND m.ownership = 'OWNED' AND m.sack_weight_lb IS NOT NULL
      GROUP BY m.product_id, p.name, m.sack_weight_lb
     HAVING SUM(m.quantity) > ${EPS}`,
    [marcas, opts.warehouseId, opts.accionistaId ?? null]
  );
  if (!hay.rowCount) return [];

  // Lo que piden los OTROS pedidos pendientes (sin preparar) del mismo dueño, por marca y peso.
  const otros = await db.query(
    `SELECT i.product_id, i.presentation_id, i.presentation_name, SUM(i.quantity)::float AS q
       FROM sales_order_items i JOIN sales_orders o ON o.id = i.order_id
      WHERE o.status = 'PENDING' AND o.prepared_at IS NULL AND o.id <> $2
        AND o.accionista_id IS NOT DISTINCT FROM $1 AND i.product_id = ANY($3::uuid[])
      GROUP BY i.product_id, i.presentation_id, i.presentation_name`,
    [opts.accionistaId ?? null, opts.orderId, marcas]
  );
  const demanda = new Map<string, number>();
  for (const r of otros.rows) {
    const peso = await pesoExplicito(db, r.presentation_id ?? null, r.presentation_name ?? null);
    if (!peso) continue;
    const k = `${r.product_id}|${peso}`;
    demanda.set(k, round3((demanda.get(k) ?? 0) + Number(r.q)));
  }

  const candidatos = hay.rows.map((r) => {
    const peso = Number(r.peso);
    const k = `${r.product_id}|${peso}`;
    const libre = round3(Number(r.q) - (opts.tomados.get(k) ?? 0));
    return {
      productId: String(r.product_id), marca: String(r.name), peso, libre,
      sobra: round3(Math.max(0, libre - (demanda.get(k) ?? 0))),
      preferida: opts.marcasPedido.has(String(r.product_id))
    };
  }).filter((c) => c.libre > EPS && c.peso > 0);
  candidatos.sort((a, b) =>
    Number(b.sobra > EPS) - Number(a.sobra > EPS) || b.peso - a.peso
    || Number(b.preferida) - Number(a.preferida) || b.libre - a.libre);

  const tomado = new Map<string, number>(); // QQ abiertos por candidato
  let resta = falta;
  // 1.ª vuelta: solo lo que sobra; 2.ª: lo que esperan otros pedidos (al que llegue primero se le despacha).
  for (const vuelta of ["sobra", "resto"] as const) {
    for (const c of candidatos) {
      if (resta <= EPS) break;
      const k = `${c.productId}|${c.peso}`;
      const ya = tomado.get(k) ?? 0;
      const tope = round3((vuelta === "sobra" ? c.sobra : c.libre) - ya);
      if (tope <= EPS) continue;
      const enteros = qqDeBultos(Math.ceil((resta * 100) / c.peso - 1e-6), c.peso);
      const abre = round3(Math.min(tope, enteros));
      if (abre <= EPS) continue;
      tomado.set(k, round3(ya + abre));
      resta = round3(resta - abre);
    }
  }
  return candidatos
    .filter((c) => (tomado.get(`${c.productId}|${c.peso}`) ?? 0) > EPS)
    .map((c) => {
      const qq = tomado.get(`${c.productId}|${c.peso}`)!;
      return { productId: c.productId, marca: c.marca, peso: c.peso, qq, bultos: Math.ceil((qq * 100) / c.peso - 1e-6) };
    });
}

/** Abre los bultos: salen como bultos llenos de su marca y entran como arroz base suelto, ligados al pedido. */
export async function ejecutarReensacado(client: PoolClient, opts: {
  orderId: string; orderNumber?: string | null; accionistaId: string | null | undefined;
  warehouseId: string; baseProductId: string; bultos: BultoAbierto[]; createdBy?: string | null;
}): Promise<void> {
  if (!opts.bultos.length) return;
  const pedido = opts.orderNumber ? ` ${opts.orderNumber}` : "";
  for (const b of opts.bultos) {
    const nota = `🔁 Reensacado para el pedido${pedido}: ${b.bultos} bultos de ${b.marca} ${b.peso} lb abiertos`;
    await consumeInventoryFIFO(client, {
      productId: b.productId, warehouseId: opts.warehouseId, accionistaId: opts.accionistaId, quantity: b.qq, sackWeightLb: b.peso,
      referenceType: "reensacado", referenceId: opts.orderId, createdBy: opts.createdBy ?? null, notes: nota
    });
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
       VALUES ($1, $2, 'IN', $3, 'reensacado', $4, 'OWNED', $5, $6, $7)`,
      [opts.baseProductId, opts.warehouseId, b.qq, opts.orderId, nota, opts.createdBy ?? null, opts.accionistaId ?? null]
    );
  }
  // Los sacos grandes abiertos se reutilizan para el arrocillo.
  const grandes = opts.bultos.filter((b) => b.peso >= PESO_SACO_GRANDE).reduce((s, b) => s + b.bultos, 0);
  if (grandes > 0) {
    const s = (await client.query(
      `SELECT id FROM sack_inventory WHERE accionista_id IS NULL AND categoria = 'SUBPRODUCTO' AND tipo ILIKE 'Saco Usado%' AND activo IS NOT FALSE
        ORDER BY tipo LIMIT 1 FOR UPDATE`
    )).rows[0];
    if (s) {
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'ENTRADA', $2, $3)",
        [s.id, grandes, `Sacos abiertos al reensacar · Pedido${pedido} [reensacado:${opts.orderId}]`]);
      await client.query("UPDATE sack_inventory SET stock = stock + $2, updated_at = now() WHERE id = $1", [s.id, grandes]);
    }
  }
}

/** Deshace el reensacado de un pedido (revertir preparación, anular, separar saldo): los bultos vuelven a estar llenos. */
export async function deshacerReensacado(client: PoolClient, orderId: string): Promise<void> {
  await client.query("DELETE FROM inventory_movements WHERE reference_type = 'reensacado' AND reference_id = $1", [orderId]);
  const marca = `%[reensacado:${orderId}]%`;
  const netos = await client.query(
    `SELECT sack_id, SUM(CASE WHEN movement = 'ENTRADA' THEN cantidad ELSE -cantidad END)::float AS neto
       FROM sack_movements WHERE concepto LIKE $1 GROUP BY sack_id`,
    [marca]
  );
  for (const r of netos.rows) {
    const neto = Number(r.neto);
    if (!(neto > 0)) continue;
    await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'SALIDA', $2, $3)",
      [r.sack_id, neto, `Se deshizo el reensacado (preparación revertida o pedido anulado) [reensacado:${orderId}]`]);
    await client.query("UPDATE sack_inventory SET stock = stock - $2, updated_at = now() WHERE id = $1", [r.sack_id, neto]);
  }
}
