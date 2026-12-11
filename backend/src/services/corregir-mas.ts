import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { hoyEc } from "../utils/fechas.js";

// ✏️ MÁS CORRECCIONES SIN ANULAR (dueño 2026-12-10: «agrega todas las necesarias a una corrección»). Salen de lo que se
// tuvo que anular en el último mes. Todo con la «🔒 Clave para corregir».
//   · 💵/🏦 de cualquier movimiento suelto o pago/cobro de una sola pata («era en banco, lo coloqué en efectivo»).
//   · Tipo de egreso (carpeta) de un gasto suelto (Gastos generales → Gasolina, Materiales, Obra civil…).
//   · Valor de una venta detalle «Decidir después» que todavía no se asigna («precio mal colocado»).

type Mov = Record<string, any>;

async function leerMovimiento(client: PoolClient, id: string, accionistaId: string | null | undefined): Promise<Mov> {
  const m = (await client.query(
    `SELECT cm.*, cm.amount::float AS monto, r.accionista_id AS caja_acc, r.status AS caja_status, r.tipo AS caja_tipo
       FROM cash_movements cm JOIN cash_registers r ON r.id = cm.cash_register_id WHERE cm.id = $1 FOR UPDATE OF cm`, [id]
  )).rows[0];
  if (!m) throw new ApiError(404, "Ese movimiento no existe.");
  if (accionistaId && m.caja_acc !== accionistaId) throw new ApiError(403, "Ese movimiento es de la caja de otro socio: corrígelo desde esa caja.");
  if (m.reversal_of) throw new ApiError(409, "Esa fila es una anulación: no se corrige.");
  if (m.reversed_at) throw new ApiError(409, "Ese movimiento ya está anulado.");
  return m;
}

// ── 💵 / 🏦 ────────────────────────────────────────────────────────────────────
const NO_CAMBIA_MEDIO = new Set(["TRASPASO_INTERNO", "RETIRO_BANCO", "DEPOSITO_BANCO"]);

/** Por qué no se puede cambiar 💵/🏦 de este movimiento (null = sí se puede). Lógica pura. */
export function porQueNoCambiaMedio(m: { caja_status: string; caja_tipo: string; category: string; reference_type: string | null; es_fondo?: boolean | null }, enlazados: number): string | null {
  if (m.caja_status !== "OPEN") return "La caja de ese movimiento ya se cerró.";
  if (m.caja_tipo !== "MIXTO") return "Esta caja no lleva banco: no hay efectivo o transferencia que elegir.";
  if (m.reference_type === "sales") return "Es el cobro de una venta: cámbialo en «¿Cómo pagó?».";
  if (NO_CAMBIA_MEDIO.has(m.category) || ["traspaso_interno", "pagado_con_banco"].includes(String(m.reference_type))) {
    return "Es un paso entre la gaveta y el banco: si está mal, anúlalo.";
  }
  if (m.es_fondo) return "Es un fondo por rendir: anúlalo y hazlo de nuevo.";
  if (enlazados > 0) return "Este movimiento tiene otros movimientos enlazados (un paso al banco o una anulación): anúlalo y hazlo de nuevo.";
  return null;
}

export async function cambiarMedioDeMovimiento(client: PoolClient, o: { id: string; accionistaId: string | null | undefined; medio: "EFECTIVO" | "BANCO" }) {
  const m = await leerMovimiento(client, o.id, o.accionistaId);
  const antes = m.medio === "BANCO" ? "BANCO" : "EFECTIVO";
  if (antes === o.medio) throw new ApiError(400, `Ya está en ${o.medio === "BANCO" ? "banco" : "efectivo"}.`);
  const enlazados = Number((await client.query(
    "SELECT count(*)::int AS n FROM cash_movements WHERE (reference_id = $1 OR reversal_of = $1) AND id <> $1", [m.id]
  )).rows[0].n);
  const no = porQueNoCambiaMedio(m as never, enlazados);
  if (no) throw new ApiError(409, no);
  // Un renglón de la 📒 Hoja del día recuerda si movió la gaveta o fue por banco.
  if (m.renglon_id) {
    const r = (await client.query("SELECT sin_gaveta FROM caja_renglones WHERE id = $1 FOR UPDATE", [m.renglon_id])).rows[0];
    if (r && !["", "banco"].includes(r.sin_gaveta)) throw new ApiError(409, "Ese renglón de la hoja no movió plata de la gaveta ni del banco: no tiene efectivo o transferencia.");
    if (r) await client.query("UPDATE caja_renglones SET sin_gaveta = $2 WHERE id = $1", [m.renglon_id, o.medio === "BANCO" ? "banco" : ""]);
  }
  await client.query("UPDATE cash_movements SET medio = $2 WHERE id = $1", [m.id, o.medio]);
  return { antes, ahora: o.medio, monto: round2(m.monto), descripcion: m.description as string | null };
}

// ── Tipo de egreso ─────────────────────────────────────────────────────────────
/** Gastos que se pueden pasar de una carpeta a otra sin tocar nada más (no crean deudas ni inventario). */
export const TIPOS_EGRESO_CORREGIBLES = [
  "GASTO_OPERATIVO", "GASTOS_VARIOS", "GASTO_NO_DEDUCIBLE", "UTILES_OFICINA", "COMPRAS_NAVIDENAS", "GASTO_OFICINA", "GASTOS_ADMINISTRATIVOS", "OBRA_CIVIL",
  "ALIMENTACION", "COCINERA", "GUARDIANIA", "SERVICIOS_BASICOS", "GASOLINA", "GASOLINA_MONTACARGA", "DIESEL", "GAS",
  "VEHICULO_GERENCIA", "GASTOS_FIAT", "CUADRILLA_GUAYAQUIL"
] as const;
const CORREGIBLES = new Set<string>(TIPOS_EGRESO_CORREGIBLES);

export async function cambiarTipoDeEgreso(client: PoolClient, o: {
  id: string; accionistaId: string | null | undefined; categoria: string; subcategoria?: string | null;
}) {
  const m = await leerMovimiento(client, o.id, o.accionistaId);
  if (m.movement !== "EXPENSE") throw new ApiError(400, "El tipo se cambia solo en un egreso.");
  if (m.reference_type || m.es_fondo || m.por_cuenta_de) {
    throw new ApiError(409, "Este egreso viene de otro registro (un pago, un fondo, un gasto de otro socio…): si el tipo está mal, anúlalo y hazlo de nuevo.");
  }
  if (!CORREGIBLES.has(m.category)) throw new ApiError(409, "Este tipo de egreso no se cambia aquí: anúlalo y hazlo de nuevo.");
  if (!CORREGIBLES.has(o.categoria)) throw new ApiError(400, "Ese tipo no se puede elegir aquí (pagos, anticipos y compras tienen su propio registro).");
  // Lo de un mes ya cortado no se mueve de carpeta (cambiaría reportes cerrados).
  const mesMov = new Date(m.created_at).toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }).slice(0, 7);
  if (mesMov !== hoyEc().slice(0, 7)) throw new ApiError(409, "Ese egreso es de un mes que ya se cortó: el tipo ya no se cambia.");
  const sub = o.subcategoria?.trim() ? o.subcategoria.trim().slice(0, 120) : null;
  await client.query("UPDATE cash_movements SET category = $2, subcategoria = $3 WHERE id = $1", [m.id, o.categoria, sub]);
  return { antes: m.category as string, ahora: o.categoria, sub_antes: m.subcategoria as string | null, sub_ahora: sub, monto: round2(m.monto) };
}

// ── Valor de una venta «Decidir después» ──────────────────────────────────────
export async function corregirValorPorAsignar(client: PoolClient, o: { id: string; accionistaId: string | null | undefined; monto: number }) {
  const m = await leerMovimiento(client, o.id, o.accionistaId);
  if (m.movement !== "INCOME" || m.reference_type !== "venta_detalle_por_asignar") throw new ApiError(400, "Esto no es el cobro de una venta «Decidir después».");
  if (m.caja_status !== "OPEN") throw new ApiError(409, "La caja de ese cobro ya se cerró.");
  const v = (await client.query(
    `SELECT id, total::float AS total, pagado::float AS pagado, quantity_qq::float AS qq, asignado_at, anulado_at, pc_banco::float AS pc_banco, fomento_entrega_id
       FROM ventas_detalle_por_asignar WHERE id = $1 FOR UPDATE`, [m.reference_id]
  )).rows[0];
  if (!v) throw new ApiError(404, "No se encontró la venta por asignar.");
  if (v.asignado_at) throw new ApiError(409, "Esa venta ya se asignó: corrígela en Ventas del dueño o anúlala.");
  if (v.anulado_at) throw new ApiError(409, "Esa venta está anulada.");
  if (v.fomento_entrega_id) throw new ApiError(409, "Esa venta se cargó a un fomento: anúlala y hazla de nuevo.");
  if ((v.pc_banco ?? 0) > 0.005) throw new ApiError(409, "Esa venta se pagó en parte por transferencia: anúlala y hazla de nuevo.");
  if (v.pagado != null && Math.abs(v.pagado - v.total) > 0.005) throw new ApiError(409, "Esa venta quedó fiada en parte: anúlala y hazla de nuevo.");
  if (Math.abs(round2(m.monto) - round2(v.total)) > 0.005) throw new ApiError(409, "El cobro no es igual al valor de la venta: anúlala y hazla de nuevo.");
  const nuevo = round2(o.monto);
  if (!(nuevo > 0)) throw new ApiError(400, "El valor tiene que ser mayor que cero.");
  await client.query(
    `UPDATE ventas_detalle_por_asignar SET total = $2::numeric, pagado = CASE WHEN pagado IS NULL THEN NULL ELSE $2::numeric END,
            unit_price_qq = CASE WHEN quantity_qq > 0 THEN ROUND($2::numeric / quantity_qq, 4) ELSE unit_price_qq END WHERE id = $1`,
    [v.id, nuevo]
  );
  await client.query("UPDATE cash_movements SET amount = $2 WHERE id = $1", [m.id, nuevo]);
  return { antes: round2(v.total), ahora: nuevo };
}
