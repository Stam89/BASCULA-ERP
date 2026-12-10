import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { dinero, notificar } from "./notificaciones.js";

// 💵 «LA PLATA LA COBRÓ OTRA CAJA» (dueño 2026-12-10): se anotó una venta detalle en la caja de STALYN (el arroz sí es
// suyo) pero el billete lo recibió CEYRO. Sin anular: el ingreso pasa a la caja que de verdad tiene la plata y queda la
// deuda entre los dos, igual que cuando una caja cobra la venta detalle de arroz de otro socio:
//   · la venta y la salida de inventario siguen siendo del dueño del arroz (ya no tienen caja suya);
//   · el ingreso queda en la otra caja como COBRO_POR_SOCIO «(se lo debes)»;
//   · Por Cobrar del dueño y Por Pagar de la otra caja (reference_type cobro_por_socio, ligadas al ingreso).
// Solo una venta de contado cobrada de una sola vez, con las dos cajas abiertas. Con la clave para corregir.
export async function moverCobroAOtraCaja(client: PoolClient, o: {
  movId: string; accionistaId: string | null | undefined; destinoAccionistaId: string; userId: string | null;
}) {
  const m = (await client.query(
    `SELECT cm.*, r.accionista_id AS caja_acc, r.status AS caja_status
       FROM cash_movements cm JOIN cash_registers r ON r.id = cm.cash_register_id WHERE cm.id = $1 FOR UPDATE OF cm`, [o.movId]
  )).rows[0];
  if (!m) throw new ApiError(404, "Ese movimiento no existe.");
  if (o.accionistaId && m.caja_acc !== o.accionistaId) throw new ApiError(403, "Ese ingreso es de la caja de otro socio: corrígelo desde esa caja.");
  if (m.movement !== "INCOME" || !["VENTA", "COBRO_POR_SOCIO"].includes(m.category) || m.reference_type !== "sales") {
    throw new ApiError(400, "Esto solo se hace con el cobro de una venta de contado.");
  }
  if (m.reversal_of || m.reversed_at) throw new ApiError(409, "Ese ingreso está anulado.");
  if (m.caja_status !== "OPEN") throw new ApiError(409, "La caja de este ingreso ya se cerró.");
  // Al revés: esta caja cobró arroz de OTRO socio, pero la plata la recibió ese socio (el dueño).
  if (m.category === "COBRO_POR_SOCIO") return devolverCobroAlDueno(client, m, o.destinoAccionistaId);

  const venta = (await client.query(
    "SELECT id, sale_number, accionista_id, total_amount::float AS total, payment_status FROM sales WHERE id = $1 FOR UPDATE", [m.reference_id]
  )).rows[0];
  if (!venta) throw new ApiError(404, "No se encontró la venta.");
  if (venta.accionista_id !== m.caja_acc) throw new ApiError(400, "Esa venta ya es de otro socio.");
  const otros = Number((await client.query(
    `SELECT count(*)::int AS n FROM cash_movements WHERE reference_type = 'sales' AND reference_id = $1 AND id <> $2
        AND reversal_of IS NULL AND reversed_at IS NULL`, [venta.id, m.id]
  )).rows[0].n);
  if (otros > 0 || Math.abs(round2(Number(m.amount)) - round2(venta.total)) > 0.005) {
    throw new ApiError(409, "Esta venta se cobró en partes (efectivo y transferencia o abonos): anúlala y hazla de nuevo en la caja correcta.");
  }
  if (o.destinoAccionistaId === m.caja_acc) throw new ApiError(400, "Elige la OTRA caja, la que recibió la plata.");

  const destino = (await client.query(
    `SELECT r.id, r.tipo, a.name FROM cash_registers r JOIN accionistas a ON a.id = r.accionista_id
      WHERE r.accionista_id = $1 AND r.status = 'OPEN' ORDER BY r.opened_at DESC LIMIT 1`, [o.destinoAccionistaId]
  )).rows[0];
  if (!destino) throw new ApiError(409, "Esa caja no está abierta: ábrela primero.");
  const dueno = (await client.query("SELECT name FROM accionistas WHERE id = $1", [m.caja_acc])).rows[0]?.name ?? "el dueño";
  const total = round2(Number(m.amount));
  const medio = destino.tipo === "BANCO" ? "BANCO" : destino.tipo === "MIXTO" ? (m.medio ?? "EFECTIVO") : "EFECTIVO";
  const detalle = String(m.description ?? "").replace(/^Venta detalle\s*/i, "");

  await client.query(
    `UPDATE cash_movements SET cash_register_id = $2, category = 'COBRO_POR_SOCIO', medio = $3, description = $4 WHERE id = $1`,
    [m.id, destino.id, medio, `Venta detalle de ${dueno}: ${detalle} (se lo debes)`.slice(0, 450)]
  );
  // La venta queda del dueño, sin caja suya (el dinero no entró a su caja): como la que cobra otra caja al vender.
  await client.query("UPDATE sales SET cash_register_id = NULL WHERE id = $1", [venta.id]);
  await client.query(
    `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
    [m.caja_acc, m.id, `${destino.name} cobró tu venta detalle: ${detalle}`.slice(0, 450), total]
  );
  await client.query(
    `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
    [o.destinoAccionistaId, m.id, `Cobraste una venta detalle de ${dueno}: ${detalle}`.slice(0, 450), total]
  );
  await notificar(client, {
    accionistaId: m.caja_acc, tipo: "PAGO",
    titulo: `${destino.name} tiene la plata de tu venta`,
    mensaje: `La venta ${venta.sale_number ?? ""} (${detalle}) por ${dinero(total)} la cobró ${destino.name}: salió de tu caja y ${destino.name} te lo debe (Por Cobrar).`,
    monto: total, referenciaTipo: "sales", referenciaId: venta.id
  });
  return { venta: venta.sale_number as string | null, monto: total, de: dueno as string, a: destino.name as string, descripcion: detalle };
}

// 💵 Al revés (dueño 2026-12-10, casos AYALA / JHANET / KATTYA): esta caja anotó el cobro de arroz de otro socio
// («se lo debes»), pero la plata la recibió el DUEÑO del arroz. El ingreso pasa a la caja abierta del dueño como venta
// suya, la deuda entre los dos se cancela y la venta se sigue viendo, sin plata, en la hoja de esta caja.
// Igual que haber elegido «💵 La recibió el dueño» al vender.
async function devolverCobroAlDueno(client: PoolClient, m: Record<string, any>, destinoAccionistaId: string) {
  const venta = (await client.query(
    "SELECT id, sale_number, accionista_id, total_amount::float AS total FROM sales WHERE id = $1 FOR UPDATE", [m.reference_id]
  )).rows[0];
  if (!venta) throw new ApiError(404, "No se encontró la venta.");
  if (venta.accionista_id !== destinoAccionistaId) {
    throw new ApiError(400, "Este cobro es de arroz de otro socio: solo puede pasar a la caja del dueño del arroz.");
  }
  const otros = Number((await client.query(
    `SELECT count(*)::int AS n FROM cash_movements WHERE reference_type = 'sales' AND reference_id = $1 AND id <> $2
        AND reversal_of IS NULL AND reversed_at IS NULL`, [venta.id, m.id]
  )).rows[0].n);
  if (otros > 0) throw new ApiError(409, "Esta venta se cobró en partes: anúlala y hazla de nuevo en la caja correcta.");
  const total = round2(Number(m.amount));
  const cuentas = [
    ...(await client.query("SELECT 'ar' AS t, id, amount::float AS amount, balance::float AS balance, status FROM accounts_receivable WHERE reference_type = 'cobro_por_socio' AND reference_id = $1 FOR UPDATE", [m.id])).rows,
    ...(await client.query("SELECT 'ap' AS t, id, amount::float AS amount, balance::float AS balance, status FROM accounts_payable WHERE reference_type = 'cobro_por_socio' AND reference_id = $1 FOR UPDATE", [m.id])).rows
  ];
  if (cuentas.some((c) => c.status === "CANCELLED" || Math.abs(c.balance - c.amount) > 0.005)) {
    throw new ApiError(409, "Lo que se debían por este cobro ya se pagó, abonó o cruzó: anula eso primero, o anula el cobro y hazlo de nuevo.");
  }
  const destino = (await client.query(
    `SELECT r.id, r.tipo, a.name FROM cash_registers r JOIN accionistas a ON a.id = r.accionista_id
      WHERE r.accionista_id = $1 AND r.status = 'OPEN' ORDER BY r.opened_at DESC LIMIT 1`, [destinoAccionistaId]
  )).rows[0];
  if (!destino) throw new ApiError(409, "La caja del dueño del arroz no está abierta: ábrela primero.");
  const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [m.caja_acc])).rows[0]?.name ?? "la Matriz";
  const medio = destino.tipo === "BANCO" ? "BANCO" : destino.tipo === "MIXTO" ? (m.medio ?? "EFECTIVO") : "EFECTIVO";
  const detalle = String(m.description ?? "").replace(/^Venta detalle de [^:]+:\s*/i, "").replace(/\s*\(se lo debes\)\s*$/i, "");

  await client.query("UPDATE accounts_receivable SET balance = 0, status = 'CANCELLED' WHERE reference_type = 'cobro_por_socio' AND reference_id = $1", [m.id]);
  await client.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE reference_type = 'cobro_por_socio' AND reference_id = $1", [m.id]);
  await client.query(
    "UPDATE cash_movements SET cash_register_id = $2, category = 'VENTA', medio = $3, description = $4 WHERE id = $1",
    [m.id, destino.id, medio, `Venta detalle ${detalle} (la plata la recibió ${destino.name}; la anotó ${cajero})`.slice(0, 450)]
  );
  // La venta entra a la caja del dueño y se sigue viendo, sin plata, en la hoja de la caja que la anotó.
  await client.query(
    "UPDATE sales SET cash_register_id = $2, caja_origen_id = $3, venta_a_cuenta = 'DUENO', pagado_al_vender = NULL WHERE id = $1",
    [venta.id, destino.id, m.cash_register_id]
  );
  await notificar(client, {
    accionistaId: destinoAccionistaId, tipo: "PAGO",
    titulo: `Tu venta pasó a tu caja`,
    mensaje: `${cajero} había anotado que cobró tu venta ${venta.sale_number ?? ""} (${detalle}) por ${dinero(total)}. Se corrigió: la plata la recibiste tú y entró a tu caja; ya no te lo debe.`,
    monto: total, referenciaTipo: "sales", referenciaId: venta.id
  });
  return { venta: venta.sale_number as string | null, monto: total, de: cajero as string, a: destino.name as string, descripcion: detalle, al_dueno: true };
}
