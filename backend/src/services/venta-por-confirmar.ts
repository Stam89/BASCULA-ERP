// ⏳ VENTAS POR CONFIRMAR (pedido del dueño 2026-12-08): «quiero que todas las ventas vayan directo a CxC del socio; si esa
// plata fue cancelada, el encargado que maneja las cuentas por pagar y por cobrar le da de baja si ya pagó y a dónde entró».
//   · Al vender (venta detalle, «Decidir después» al asignarla, despacho de pedidos) NO entra plata a ninguna caja: la venta
//     queda a crédito en Por Cobrar del DUEÑO DEL ARROZ y su cuenta «por confirmar» con lo que dijo el cajero
//     (pagó $X en 💵 y/o $Y en 🏦, en la caja ___, el día ___).
//   · El encargado confirma «✅ Pagó»: elige cuánto entró en efectivo y por banco, a la caja de qué socio y qué día (por
//     defecto lo que dijo el cajero). Es un cobro de Por Cobrar de siempre (cobrarCuentasEnGrupo): si entró a la caja de
//     OTRO socio, ese socio queda debiéndoselo al dueño (cobro_por_socio). Lo que no pagó sigue Por Cobrar al cliente.
//   · «📝 No pagó»: deja de estar por confirmar y queda como cualquier deuda del cliente (POST /receivable/:id/no-llego).
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import type { AuthenticatedRequest } from "../auth/require-auth.js";
import { fechaValidaDeCaja, fecharMovimientosDeCaja } from "./caja.js";
import { dinero } from "./notificaciones.js";

export type TipoPorConfirmar = "EFECTIVO" | "TRANSFER" | "CHECK" | "MIXTO";

/** Lo que dijo el cajero, repartido en efectivo y banco. `banco` nunca pasa de lo pagado. Lógica pura. */
export function reclamoDelCajero(o: { pagado: number; banco?: number | null; medio?: string | null }): { efectivo: number; banco: number } {
  const pagado = Math.max(0, round2(o.pagado));
  const banco = o.banco != null && o.banco > 0 ? Math.min(pagado, round2(o.banco)) : o.medio === "BANCO" ? pagado : 0;
  return { efectivo: round2(pagado - banco), banco };
}

/** El tipo que se guarda en accounts_receivable.por_confirmar. Lógica pura. */
export function tipoPorConfirmar(efectivo: number, banco: number, cheque = false): TipoPorConfirmar {
  if (efectivo > 0.005 && banco > 0.005) return "MIXTO";
  if (banco > 0.005) return cheque ? "CHECK" : "TRANSFER";
  return "EFECTIVO";
}

/** Por qué no se puede confirmar ese pago (null = sí se puede). Lógica pura. */
export function porQueNoConfirma(o: { saldo: number; efectivo: number; banco: number }): string | null {
  if (o.efectivo < 0 || o.banco < 0) return "Los montos no pueden ser negativos.";
  const total = round2(o.efectivo + o.banco);
  if (total < 0.005) return "Escribe cuánto pagó (en efectivo, por banco o las dos). Si no pagó nada, usa «📝 No pagó».";
  if (total > o.saldo + 0.005) return `Lo que pagó (${dinero(total)}) no puede ser más de lo que debe (${dinero(o.saldo)}).`;
  return null;
}

/** Deja la cuenta de una venta «por confirmar» con lo que dijo el cajero. */
export async function dejarPorConfirmar(client: PoolClient, o: {
  arId: string; efectivo: number; banco: number; cajaId: string | null; dia: string; cheque?: boolean; nota?: string;
}): Promise<void> {
  const efectivo = round2(o.efectivo);
  const banco = round2(o.banco);
  if (efectivo + banco < 0.005) return;
  await client.query(
    `UPDATE accounts_receivable SET por_confirmar = $2, por_confirmar_desde = now(), pc_efectivo = $3, pc_banco = $4, pc_caja_id = $5, pc_dia = $6::date,
            description = CASE WHEN $7::text IS NULL THEN description
              ELSE left(COALESCE(description, (SELECT 'Venta ' || sale_number FROM sales WHERE id = accounts_receivable.sale_id), 'Venta') || $7, 500) END
      WHERE id = $1`,
    [o.arId, tipoPorConfirmar(efectivo, banco, o.cheque), efectivo, banco, o.cajaId, o.dia, o.nota ?? null]
  );
}

/** Texto corto de lo que dijo el cajero: «pagó $10.00 💵 + $5.00 🏦». */
export function textoReclamo(efectivo: number, banco: number): string {
  const partes = [efectivo > 0.005 ? `${dinero(efectivo)} 💵` : "", banco > 0.005 ? `${dinero(banco)} 🏦` : ""].filter(Boolean);
  return partes.length ? `pagó ${partes.join(" + ")}` : "no pagó nada";
}

type Cobrar = (client: PoolClient, auth: AuthenticatedRequest, body: {
  receivable_ids: string[]; amount: number; cash_register_id?: string; recibido_por?: string; medio_pago?: "EFECTIVO" | "BANCO"; concepto?: string;
}) => Promise<unknown>;

/**
 * ✅ El encargado confirma que pagó: entra a la caja de `recibidoPor` (por defecto, la del socio de la caja donde se anotó
 * la venta) el día `fecha` (por defecto, el de la venta, si esa caja ya estaba abierta y el mes no está cerrado).
 * `cobrar` es cobrarCuentasEnGrupo (se pasa para no crear un ciclo de imports con la ruta de Por Cobrar).
 */
export async function confirmarPagoDeVenta(client: PoolClient, auth: AuthenticatedRequest, cobrar: Cobrar, o: {
  arId: string; efectivo: number; banco: number; recibidoPor?: string | null; fecha?: string | null; hoy: string;
}) {
  const duenoId = auth.accionistaId;
  const ar = (await client.query(
    `SELECT ar.id, ar.balance::float AS balance, ar.por_confirmar, ar.pc_caja_id, ar.pc_dia::text AS pc_dia, ar.accionista_id,
            COALESCE(c.full_name, f.full_name, 'cliente') AS cliente, s.sale_number, o.order_number,
            (SELECT accionista_id FROM cash_registers WHERE id = ar.pc_caja_id) AS caja_de
       FROM accounts_receivable ar
       LEFT JOIN customers c ON c.id = ar.customer_id LEFT JOIN farmers f ON f.id = ar.farmer_id
       LEFT JOIN sales s ON s.id = ar.sale_id LEFT JOIN sales_orders o ON o.receivable_id = ar.id OR o.sale_id = ar.sale_id
      WHERE ar.id = $1 AND ar.accionista_id = $2 AND ar.status IN ('CONFIRMED', 'PARTIAL')
      LIMIT 1`,
    [o.arId, duenoId ?? null]
  )).rows[0];
  if (!ar) throw new ApiError(404, "Esa cuenta no existe, ya se pagó o es de otro socio. Refresca la pantalla.");
  await client.query("SELECT id FROM accounts_receivable WHERE id = $1 FOR UPDATE", [ar.id]);
  if (!ar.por_confirmar) throw new ApiError(409, "Esa venta ya no está por confirmar: cóbrala en Por Cobrar como cualquier deuda.");
  const efectivo = round2(o.efectivo);
  const banco = round2(o.banco);
  const motivo = porQueNoConfirma({ saldo: ar.balance, efectivo, banco });
  if (motivo) throw new ApiError(400, motivo);

  const receptorId: string = o.recibidoPor || ar.caja_de || duenoId;
  const receptor = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [receptorId])).rows[0];
  if (!receptor) throw new ApiError(404, "El socio que recibió la plata no existe o está inactivo.");
  const esDelDueno = receptor.id === duenoId;
  // La caja del cobro: la del dueño (la de la venta si sigue abierta) o la abierta del socio que la recibió.
  const caja = (await client.query(
    `SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN'
      ORDER BY (id = $2) DESC, opened_at DESC LIMIT 1`,
    [receptor.id, ar.pc_caja_id ?? null]
  )).rows[0] as { id: string } | undefined;
  if (!caja) throw new ApiError(409, `${receptor.name} no tiene la caja abierta: ábrela para confirmar la plata que entró.`);

  // El día en que entró: el que se pidió, o el de la venta. Si esa caja todavía no estaba abierta ese día (o el mes ya
  // se cerró), entra hoy y se avisa.
  const pedido = o.fecha || ar.pc_dia || o.hoy;
  let dia = o.hoy;
  let aviso: string | null = null;
  if (pedido !== o.hoy) {
    try { dia = (await fechaValidaDeCaja(client, caja.id, pedido)) ?? o.hoy; }
    catch (e) {
      if (!o.fecha && e instanceof ApiError) aviso = `Entró con fecha de hoy: ${e.message}`;
      else throw e;
    }
  }

  const venta = ar.sale_number ? `venta ${ar.sale_number}` : ar.order_number ? `pedido ${ar.order_number}` : "venta";
  for (const [medio, monto] of [["EFECTIVO", efectivo], ["BANCO", banco]] as const) {
    if (monto < 0.005) continue;
    await client.query("SELECT set_config('app.medio_pago', $1, true)", [medio]);
    await cobrar(client, auth, {
      receivable_ids: [ar.id], amount: monto, medio_pago: medio,
      ...(esDelDueno ? { cash_register_id: caja.id } : { recibido_por: receptor.id }),
      concepto: `Pago confirmado de la ${venta}`
    });
  }
  if (dia !== o.hoy) await fecharMovimientosDeCaja(client, caja.id, dia);

  const total = round2(efectivo + banco);
  const queda = round2(Math.max(0, ar.balance - total));
  await client.query(
    `UPDATE accounts_receivable SET por_confirmar = NULL,
            description = left(COALESCE(description, '') || $2, 500)
      WHERE id = $1`,
    [ar.id, ` · ✅ confirmado: ${textoReclamo(efectivo, banco)}, entró a la caja de ${receptor.name}${queda > 0.005 ? ` · debe ${dinero(queda)}` : ""}`]
  );
  return {
    cliente: ar.cliente as string, venta, efectivo, banco, receptor: receptor.name as string, es_del_dueno: esDelDueno,
    dia, queda, aviso
  };
}
