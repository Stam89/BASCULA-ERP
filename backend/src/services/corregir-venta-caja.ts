// ✏️ Corregir el VALOR y el MEDIO (💵 efectivo / 🏦 transferencia) del cobro de una venta detalle de contado, desde la caja
// (pedido del dueño 2026-12-08: «ese botón de corregir solo me permite cambiar de cliente, no de valor ni si fue pagado en
// efectivo o transferencia»). Con la clave para corregir. El valor cambia la venta (precio por QQ = valor ÷ QQ), el cobro
// en la caja y, si se cobró arroz de otro socio, lo que se le debe (Por Cobrar ↔ Por Pagar). No toca el inventario.
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { dinero } from "./notificaciones.js";

export type CobroVenta = {
  movement: string; reference_type: string | null; reversed_at: unknown; reversal_of: string | null;
  caja_status: string; caja_tipo: string; lineas: number; tiene_pedido: boolean; debe_cliente: boolean; con_transferencia: boolean;
};

/** Por qué no se puede corregir este cobro de venta (null = sí se puede). Lógica pura. */
export function porQueNoCorrigeCobro(m: CobroVenta, cambia: { valor: boolean; medio: boolean }): string | null {
  if (m.movement !== "INCOME" || m.reference_type !== "sales") return "Esto no es el cobro de una venta.";
  if (m.reversal_of) return "Esa fila es una anulación: no se corrige.";
  if (m.reversed_at) return "Ese cobro ya está anulado.";
  if (m.caja_status !== "OPEN") return "La caja de ese cobro ya se cerró: anúlalo y regístralo bien en la caja de hoy.";
  if (m.tiene_pedido) return "Esta venta salió de un pedido: se corrige en Ventas o anulando el despacho.";
  if (m.con_transferencia) return "Este cobro tuvo una parte por transferencia: anúlalo y hazlo de nuevo.";
  if (cambia.medio && m.caja_tipo !== "MIXTO") return "Esta caja no lleva banco: no se puede pasar a transferencia.";
  if (cambia.valor && m.lineas !== 1) return "Esta venta tiene varios productos: para cambiar el valor anúlala y hazla de nuevo.";
  if (cambia.valor && m.debe_cliente) return "El cliente quedó debiendo parte de esta venta: el valor se corrige en Ventas › «✏️ Corregir cantidad o precio».";
  return null;
}

const ESTADO = `(CASE WHEN $3 < 0.01 THEN 'PAID' WHEN $3 >= $2 - 0.005 THEN 'CONFIRMED' ELSE 'PARTIAL' END)::document_status`;

export async function corregirCobroDeVenta(
  client: PoolClient,
  o: { id: string; accionistaId: string | undefined; userId?: string | null; monto?: number; medio?: "EFECTIVO" | "BANCO" | "FIADO" }
) {
  const m = (await client.query(
    `SELECT cm.id, cm.movement, cm.reference_type, cm.reference_id, cm.reversed_at, cm.reversal_of, cm.amount::float AS amount,
            COALESCE(cm.medio, 'EFECTIVO') AS medio, cm.description, cm.category, cm.cash_register_id, cm.created_at,
            cr.status AS caja_status, cr.tipo AS caja_tipo
       FROM cash_movements cm JOIN cash_registers cr ON cr.id = cm.cash_register_id
      WHERE cm.id = $1 AND cr.accionista_id = $2 FOR UPDATE OF cm`,
    [o.id, o.accionistaId ?? null]
  )).rows[0];
  if (!m) throw new ApiError(404, "Ese movimiento no es de esta caja. Refresca la hoja.");
  const saleId = m.reference_id as string;
  const extra = (await client.query(
    `SELECT (SELECT count(*)::int FROM sale_items WHERE sale_id = $1) AS lineas,
            EXISTS (SELECT 1 FROM sales_orders WHERE sale_id = $1) AS tiene_pedido,
            EXISTS (SELECT 1 FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED') AS debe_cliente,
            EXISTS (SELECT 1 FROM cash_movements t WHERE t.cash_register_id = $2 AND t.reference_type = 'traspaso_interno'
                       AND t.created_at = $3 AND t.reversed_at IS NULL) AS con_transferencia`,
    [saleId, m.cash_register_id, m.created_at]
  )).rows[0];
  const valor = o.monto === undefined ? m.amount : round2(o.monto);
  const medio = o.medio ?? m.medio;
  const fiado = medio === "FIADO";
  const cambia = { valor: Math.abs(valor - m.amount) >= 0.005, medio: !fiado && medio !== m.medio };
  if (!cambia.valor && !cambia.medio && !fiado) throw new ApiError(400, "No cambiaste nada.");
  const motivo = porQueNoCorrigeCobro({ ...m, ...extra }, cambia);
  if (motivo) throw new ApiError(409, motivo);

  const partes: string[] = [];
  if (cambia.valor) {
    const delta = round2(valor - m.amount);
    const it = (await client.query("SELECT id, quantity::float AS qq FROM sale_items WHERE sale_id = $1 FOR UPDATE", [saleId])).rows[0];
    const precio = Math.round((valor / it.qq) * 10000) / 10000;
    await client.query("UPDATE sale_items SET unit_price = $2, total = $3 WHERE id = $1", [it.id, precio, valor]);
    await client.query("UPDATE sales SET total_amount = $2 WHERE id = $1", [saleId, valor]);
    // Arroz de otro socio: lo que esta caja le debe (y él tiene por cobrar) sube o baja igual.
    if (m.category === "COBRO_POR_SOCIO") {
      for (const tabla of ["accounts_receivable", "accounts_payable"]) {
        const c = (await client.query(
          `SELECT id, amount::float AS amount, balance::float AS balance FROM ${tabla}
            WHERE reference_type = 'cobro_por_socio' AND reference_id = $1 AND status <> 'CANCELLED' FOR UPDATE`, [m.id]
        )).rows[0];
        if (!c) continue;
        const saldo = round2(c.balance + delta);
        if (saldo < -0.005) throw new ApiError(409, `Ya se le pagaron ${dinero(round2(c.amount - c.balance))} al socio por esta venta: el valor nuevo no puede ser menos. Anula primero ese pago.`);
        await client.query(`UPDATE ${tabla} SET amount = $2, balance = $3, status = ${ESTADO} WHERE id = $1`, [c.id, round2(c.amount + delta), Math.max(0, saldo)]);
      }
    }
    partes.push(`valor ${dinero(m.amount)} → ${dinero(valor)}`);
  }
  if (cambia.medio) partes.push(medio === "BANCO" ? "💵 efectivo → 🏦 transferencia" : "🏦 transferencia → 💵 efectivo");
  if (fiado) {
    await pasarAFiado(client, { mov: m, saleId, valor, userId: o.userId ?? null });
    partes.push(`no pagó: pasó a 📝 fiado (${dinero(valor)} por cobrar)`);
    return { antes: { monto: m.amount, medio: m.medio }, ahora: { monto: valor, medio: "FIADO" }, resumen: partes.join(" · "), descripcion: m.description as string };
  }
  const nota = ` · ✏️ corregido: ${partes.join(", ")}`;
  await client.query("UPDATE cash_movements SET amount = $2, medio = $3, description = left(description || $4, 500) WHERE id = $1",
    [m.id, valor, medio, nota]);
  return { antes: { monto: m.amount, medio: m.medio }, ahora: { monto: valor, medio }, resumen: partes.join(" · "), descripcion: m.description as string };
}

/**
 * 📝 «En realidad quedó fiado» (dueño 2026-12-08, la venta de CUCA): la plata no entró. El cobro se anula en la caja (contra-
 * asiento, como «Anular»), lo que esta caja le debía al socio por ese cobro se cancela, y el cliente queda debiendo la venta
 * al dueño del arroz (Por Cobrar de la venta). El inventario no se toca: el arroz sí salió.
 */
async function pasarAFiado(
  client: PoolClient,
  o: { mov: { id: string; cash_register_id: string; category: string; medio: string; description: string | null }; saleId: string; valor: number; userId: string | null }
) {
  const v = (await client.query(
    `SELECT s.accionista_id, s.customer_id, c.full_name AS cliente FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = $1 FOR UPDATE OF s`,
    [o.saleId]
  )).rows[0];
  if (!v?.customer_id || /consumidor\s*final/i.test(String(v.cliente ?? ""))) {
    throw new ApiError(409, "Para dejarla fiada escribe arriba el nombre de quien quedó debiendo (no «Consumidor final»).");
  }
  if (o.mov.category === "COBRO_POR_SOCIO") {
    for (const tabla of ["accounts_receivable", "accounts_payable"]) {
      const c = (await client.query(
        `SELECT id, amount::float AS amount, balance::float AS balance FROM ${tabla}
          WHERE reference_type = 'cobro_por_socio' AND reference_id = $1 AND status <> 'CANCELLED' FOR UPDATE`, [o.mov.id]
      )).rows[0];
      if (!c) continue;
      if (c.balance < c.amount - 0.005) throw new ApiError(409, `Ya se le pagaron ${dinero(round2(c.amount - c.balance))} al socio por este cobro: anula primero ese pago.`);
      await client.query(`UPDATE ${tabla} SET balance = 0, status = 'CANCELLED', description = left(COALESCE(description, '') || ' · pasó a fiado', 500) WHERE id = $1`, [c.id]);
    }
  }
  const motivo = `No pagó: quedó fiado (${v.cliente})`;
  await client.query(
    `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by, medio)
     VALUES ($1, 'EXPENSE', $2, $3, $4, 'reversal', $5, $5, $6, $7)`,
    [o.mov.cash_register_id, o.mov.category, o.valor, `Anulación: ${motivo} (mov. ${o.mov.id.slice(0, 8)})`, o.mov.id, o.userId, o.mov.medio]
  );
  await client.query("UPDATE cash_movements SET amount = $2, reversed_at = now(), reversed_by = $3, reversed_reason = $4 WHERE id = $1",
    [o.mov.id, o.valor, o.userId, motivo]);
  await client.query(
    `INSERT INTO accounts_receivable (customer_id, sale_id, amount, balance, accionista_id, status, description)
     VALUES ($1, $2, $3, $3, $4, 'CONFIRMED', $5)`,
    [v.customer_id, o.saleId, o.valor, v.accionista_id, `Venta detalle fiada · ${v.cliente} (corregida: no pagó)`]
  );
  await client.query("UPDATE sales SET payment_status = 'CONFIRMED', caja_origen_id = $2, venta_a_cuenta = 'FIADO', pagado_al_vender = 0 WHERE id = $1",
    [o.saleId, o.mov.cash_register_id]);
}
