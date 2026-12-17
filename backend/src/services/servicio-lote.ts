import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { loteAfectaInventarioPropio } from "./patrimonial-inventory.js";

// 🔁 Cambiar el TIPO DE SERVICIO de un lote (2026-12-17, JOSE PIZA #609: entró como compra y era servicio de pilada).
// El arroz de una compra está en el stock de cáscara del socio; el de un servicio es del cliente. Por eso al cambiar
// también sale (o vuelve a entrar) la cáscara que entró con el ticket de báscula.

export const REF_CAMBIO_SERVICIO = "cambio_servicio";
export type TipoServicio = "COMPRA" | "SECADO" | "SECADO_PILADO";
const r2 = (n: number) => Math.round(n * 100) / 100;

export async function cambiarServicioDeLote(client: PoolClient, lotId: string, op: TipoServicio, quien: { id?: string | null; nombre?: string | null }) {
  const lot = (await client.query("SELECT id, lot_code, operation_type, status, saldo_inicial, farmer_id FROM lots WHERE id = $1 FOR UPDATE", [lotId])).rows[0];
  if (!lot) throw new ApiError(404, "Lote no encontrado");
  const antes = String(lot.operation_type ?? "COMPRA").toUpperCase();
  if (antes === op) return { lot_code: lot.lot_code as string, antes, operation_type: op, cascara_qq: 0, cobro_anulado: 0, abonado: 0 };

  const nombre = `El lote ${lot.lot_code}`;
  if (["PROCESSED", "LIQUIDATED", "CLOSED", "CANCELLED"].includes(String(lot.status))) {
    throw new ApiError(409, lot.status === "LIQUIDATED"
      ? `${nombre} ya se liquidó al agricultor: anula primero la liquidación.`
      : `${nombre} ya fue procesado (pilado): no se puede cambiar el tipo de servicio.`);
  }
  if ((await client.query(
    `SELECT 1 FROM processing_batches b WHERE b.status <> 'CANCELLED'
        AND (b.lot_id = $1 OR b.id IN (SELECT x.processing_batch_id FROM processing_batch_drying_lots x WHERE x.lot_id = $1)) LIMIT 1`, [lotId]
  )).rowCount) throw new ApiError(409, `${nombre} ya entró a Producción: no se puede cambiar el tipo de servicio.`);
  if ((await client.query(
    `SELECT 1 FROM milling_drafts md WHERE md.lot_id = $1
        OR md.drying_report_id IN (SELECT d.id FROM drying_tunnel_reports d WHERE d.lot_id = $1
                                   UNION SELECT x.drying_report_id FROM drying_tunnel_report_lots x WHERE x.lot_id = $1) LIMIT 1`, [lotId]
  )).rowCount) throw new ApiError(409, `${nombre} tiene un «Proceso guardado» en Producción: descártalo primero y vuelve a intentarlo.`);
  if ((await client.query(
    `SELECT 1 FROM liquidations WHERE status <> 'CANCELLED'
        AND (lot_id = $1 OR weighing_ticket_id IN (SELECT id FROM weighing_tickets WHERE lot_id = $1)) LIMIT 1`, [lotId]
  )).rowCount) throw new ApiError(409, `${nombre} ya se liquidó al agricultor: anula primero la liquidación.`);
  if (lot.saldo_inicial) throw new ApiError(409, `${nombre} es del saldo inicial: no tiene tipo de servicio.`);
  if (op !== "COMPRA") {
    const personas = Number((await client.query("SELECT count(DISTINCT farmer_id)::int AS n FROM weighing_tickets WHERE lot_id = $1", [lotId])).rows[0].n);
    if (personas > 1) throw new ApiError(409, `${nombre} tiene arroz de ${personas} personas: el servicio se le cobra a una sola. Sepáralo antes de cambiarlo.`);
  }

  // 1) Cáscara del socio: sale al pasar a servicio, vuelve al pasar a compra (solo lo que entró con su ticket).
  const eraPropio = loteAfectaInventarioPropio(antes), seraPropio = loteAfectaInventarioPropio(op);
  let cascara = 0;
  if (eraPropio !== seraPropio) {
    const stock = (await client.query(
      `SELECT m.product_id, m.warehouse_id, m.ownership, m.accionista_id,
              sum(m.quantity) FILTER (WHERE m.reference_type = 'weighing_tickets')::float AS entro, sum(m.quantity)::float AS hay
         FROM inventory_movements m JOIN products p ON p.id = m.product_id
        WHERE m.lot_id = $1 AND p.product_type = 'RAW_MATERIAL'
        GROUP BY 1, 2, 3, 4`, [lotId]
    )).rows as Array<{ product_id: string; warehouse_id: string; ownership: string; accionista_id: string | null; entro: number | null; hay: number }>;
    if (seraPropio && !stock.some((s) => (s.entro ?? 0) > 0.0005)) {
      throw new ApiError(409, `${nombre} entró como servicio: su arroz nunca estuvo en el stock. Regresa el ticket a Báscula e ingrésalo como Compra.`);
    }
    for (const s of stock) {
      const mueve = seraPropio ? Math.round(((s.entro ?? 0) - s.hay) * 1000) / 1000 : -Math.round(s.hay * 1000) / 1000;
      if (Math.abs(mueve) < 0.0005) continue;
      await client.query(
        `INSERT INTO inventory_movements (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id, notes)
         VALUES ($1, $2, $3, 'REVERSAL', $4, $5, $3, $6, $7, $8, $9)`,
        [s.product_id, s.warehouse_id, lotId, mueve, REF_CAMBIO_SERVICIO, s.ownership, quien.id ?? null, s.accionista_id,
         seraPropio ? "Pasó a compra: la cáscara vuelve al stock" : "Pasó a servicio: la cáscara es del cliente"]
      );
      cascara += mueve;
    }
  }

  // 2) El cobro de «Solo secado» ya no va: sin abonos se quita; con abonos queda en lo abonado (al pilar se descuenta).
  let anulado = 0, abonado = 0;
  const cobros = (await client.query(
    `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
      WHERE reference_type = 'secado_service' AND reference_id = $1 AND status <> 'CANCELLED' FOR UPDATE`, [lotId]
  )).rows as Array<{ id: string; amount: number; balance: number }>;
  const fecha = new Date().toLocaleString("es-EC", { timeZone: "America/Guayaquil", day: "2-digit", month: "2-digit", year: "numeric" });
  for (const c of cobros) {
    const pagado = r2(c.amount - c.balance);
    if (pagado < 0.005) {
      await client.query("DELETE FROM accounts_receivable WHERE id = $1", [c.id]);
      anulado += c.amount;
    } else if (op === "COMPRA") {
      throw new ApiError(409, `El cobro del secado de ese lote ya tiene $${pagado.toFixed(2)} abonados: anula primero ese cobro en Caja.`);
    } else {
      await client.query(
        "UPDATE accounts_receivable SET amount = $2, balance = 0, status = 'PAID', description = left(description || $3, 1000) WHERE id = $1",
        [c.id, pagado, ` · [Pasó a servicio completo el ${fecha} (${quien.nombre ?? "admin"}): queda en lo abonado, $${pagado.toFixed(2)}, que se descuenta del cobro de la pilada]`]
      );
      anulado += c.balance;
      abonado += pagado;
    }
  }

  const servicio = op !== "COMPRA";
  await client.query("UPDATE lots SET operation_type = $2, is_maquila = $3, ownership = $4 WHERE id = $1", [lotId, op, servicio, servicio ? "MAQUILA" : "OWNED"]);
  // Espejo en el ticket de báscula (fuente de la etiqueta y de los reprocesos).
  await client.query("UPDATE weighing_tickets SET operation_type = $2, is_maquila = $3 WHERE lot_id = $1", [lotId, op, servicio]);
  return { lot_code: lot.lot_code as string, antes, operation_type: op, cascara_qq: Math.round(cascara * 1000) / 1000, cobro_anulado: r2(anulado), abonado: r2(abonado) };
}
