import type { PoolClient } from "pg";
import type { AuthenticatedRequest } from "../../auth/require-auth.js";
import { simular } from "../../db/transaction.js";
import { ApiError } from "../../http/error-handler.js";
import { cajaDeLaHoja, MOTIVO_CORREGIDO } from "../../services/caja-dia.js";
import { porQueNoCambiaValor } from "../../services/editar-caja-dia.js";
import { pagadosPor } from "../../services/nomina-reabrir.js";
import { REF_PAGADO_CON_BANCO } from "../../services/pagado-con-banco.js";
import { hoyEc } from "../../utils/fechas.js";
import { sueldosPorPagar } from "./admin-payroll.js";
import { anularFila, leerFila, parteAlBanco, type Fila, type MovFila } from "./caja-dia-anular.js";
import { leerContexto } from "./caja-dia-contexto.js";
import { claveSemana, ROL_BAJADA } from "./nomina-semanal.js";

// ✏️ Abrir una fila de la hoja para corregirla con TODO lo que se le puede cambiar (pedido del dueño 2026-12-17: «quiero que
// tenga todo lo que se pueda corregir en todas las cajas»). Dice qué es y qué eligió quien la escribió, y lee las cuentas,
// la nómina y los fomentos como estarían SIN esta fila (se prueba a deshacerla y se vuelve atrás: no guarda nada).

export type VentaCorregir = {
  /** Dueño del arroz, o POR_ASIGNAR («decidir después»). */
  dueno: string; cliente: string; customer_id: string | null; farmer_id: string | null;
  items: Array<{ product_id: string; warehouse_id: string; product_name: string; qq: number; total: number }>;
  cobro: "EFECTIVO" | "BANCO" | "FIADO" | "DUENO" | "AGRICULTOR" | "FOMENTO";
  /** Fiada: lo que pagó al llevarla. */
  pagado: number;
  /** Parte que pagó por transferencia (el resto, en efectivo). */
  banco: number;
  fomento_socio_id: string | null; embarco: "CUADRILLA" | "ESTIBADOR" | "NADIE"; estibador: string | null;
  /** La venta y su cobro, cuando son uno solo (cambiar solo el cliente o quién recibió la plata no la rehace). */
  sale_id: string | null; mov_id: string | null; puede_otra_caja: boolean;
};
export type Seleccion = {
  /** Qué es (los mismos nombres de la captura). null = algo que la hoja no sabe escribir de nuevo: ver `tal_como`. */
  flujo: string | null; tal_como: string;
  pago: string; medio: "EFECTIVO" | "BANCO";
  cuentas: string[]; fomento?: string; farmer?: string; socio?: string; staff?: string; periodo?: string; clave?: string; maquina?: string; clase?: string;
  activo?: string | null; cat_transporte?: string; operador?: string; categoria?: string; categoria_nombre?: string | null; fecha_trabajo?: string; persona?: string; nomina_hasta?: string; ajuste?: boolean;
  venta?: VentaCorregir;
};

const uno = async (c: PoolClient, sql: string, p: unknown[]) => (await c.query(sql, p)).rows[0];

/** El movimiento que manda en la fila: no los que solo lo acompañan (💳 pagado con banco, lo pagó un socio, descuentos). */
function principal(f: Fila): MovFila | null {
  const signo = f.bloque === "INGRESO" ? "INCOME" : "EXPENSE";
  const propios = f.movs.filter((m) => m.reference_type !== REF_PAGADO_CON_BANCO);
  return propios.find((m) => m.caja === f.caja.id && m.movement === signo) ?? propios.find((m) => m.movement === signo) ?? propios[0] ?? null;
}

async function cuentasDe(c: PoolClient, m: MovFila, tabla: string): Promise<string[]> {
  const ids = (await c.query("SELECT cuenta_id FROM cash_movement_cuentas WHERE cash_movement_id = $1 AND tabla = $2", [m.id, tabla])).rows.map((x) => x.cuenta_id as string);
  return ids.length ? ids : m.reference_type === tabla && m.reference_id ? [m.reference_id] : [];
}

async function ventaDe(c: PoolClient, f: Fila): Promise<VentaCorregir | string> {
  const ventas = (await c.query(
    `SELECT s.id, s.accionista_id, s.customer_id, s.venta_a_cuenta, COALESCE(s.pagado_al_vender, 0)::float AS pagado, s.sale_number, s.created_at::text AS hora, cu.full_name AS cliente,
            EXISTS (SELECT 1 FROM sales_orders o WHERE o.sale_id = s.id) AS de_pedido
       FROM sales s LEFT JOIN customers cu ON cu.id = s.customer_id WHERE s.id = ANY($1::uuid[]) ORDER BY s.created_at, s.sale_number`, [f.ventas]
  )).rows;
  const sueltas = (await c.query(
    `SELECT id, product_id, warehouse_id, product_name, quantity_qq::float AS qq, total::float AS total, customer_id, customer_name AS cliente, pagado::float AS pagado, fomento_id
       FROM ventas_detalle_por_asignar WHERE id = ANY($1::uuid[]) ORDER BY created_at, product_name`, [f.porAsignar]
  )).rows;
  if (ventas.some((v) => v.de_pedido)) return "Esta venta salió de un pedido: lo demás se corrige en Ventas › Pedidos.";
  if (ventas.some((v) => v.venta_a_cuenta === "SOCIO")) return "Es una venta a otro socio: para cambiar lo demás anúlala y hazla de nuevo en Caja › Venta detalle › 🤝 A otro socio.";
  if (ventas.length && sueltas.length) return "Una parte de esta venta ya se asignó a su dueño y otra no: termina de asignarla en «Ventas por asignar» y luego corrígela.";
  if (new Set(ventas.map((v) => v.accionista_id)).size > 1) return "Esta venta se repartió entre varios dueños del arroz: para cambiar lo demás anúlala y escríbela de nuevo.";
  const v = ventas[0] ?? sueltas[0];
  if (!v) return "No se encontró la venta de esta fila.";
  const items = ventas.length
    ? (await c.query(
      `SELECT si.product_id, si.warehouse_id, p.name AS product_name, si.quantity::float AS qq, si.total::float AS total
         FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = ANY($1::uuid[]) ORDER BY si.id`, [f.ventas]
    )).rows
    : sueltas.map((x) => ({ product_id: x.product_id, warehouse_id: x.warehouse_id, product_name: x.product_name, qq: x.qq, total: x.total }));
  const m = principal(f);
  const parte = await parteAlBanco(c, f.caja.id, f.hora);
  const embarco = ventas.length ? await uno(c, "SELECT worker_name FROM cuadrilla_entries WHERE origen = 'VENTA' AND referencia_id = $1 LIMIT 1", [v.id]) : null;
  const esCuadrilla = embarco && /cuadrilla/i.test(embarco.worker_name);
  const aCuenta = ventas.length ? (v.venta_a_cuenta as string | null) : sueltas[0].fomento_id ? "FOMENTO" : sueltas.some((x) => x.pagado != null && x.pagado < x.total - 0.005) ? "FIADO" : null;
  const entrega = aCuenta === "FOMENTO" ? await uno(c,
    `SELECT fo.accionista_id, fo.farmer_id FROM fomentos fo WHERE fo.id = COALESCE($1::uuid, (SELECT e.fomento_id FROM fomento_entregas e WHERE e.concepto LIKE $2 LIMIT 1))`,
    [ventas.length ? null : sueltas[0].fomento_id, `%(venta ${v.sale_number ?? "-"})%`]) : null;
  const agricultor = aCuenta === "AGRICULTOR" ? await uno(c, "SELECT farmer_id FROM farmer_advances WHERE concept LIKE $1 LIMIT 1", [`%(venta ${v.sale_number})%`]) : null;
  const cobro = aCuenta === "FIADO" || aCuenta === "DUENO" || aCuenta === "AGRICULTOR" || aCuenta === "FOMENTO" ? aCuenta : m?.medio === "BANCO" ? "BANCO" : "EFECTIVO";
  return {
    dueno: ventas.length ? v.accionista_id : "POR_ASIGNAR", cliente: (v.cliente ?? "").trim() || "CONSUMIDOR FINAL", customer_id: v.customer_id ?? null, farmer_id: entrega?.farmer_id ?? agricultor?.farmer_id ?? null,
    items, cobro, pagado: aCuenta === "FIADO" ? (ventas.length ? v.pagado : sueltas.reduce((s, x) => s + (x.pagado ?? 0), 0)) : 0, banco: parte?.monto ?? 0,
    fomento_socio_id: entrega?.accionista_id ?? null, embarco: !embarco ? "NADIE" : esCuadrilla ? "CUADRILLA" : "ESTIBADOR", estibador: embarco && !esCuadrilla ? embarco.worker_name : null,
    sale_id: ventas.length === 1 ? v.id : null, mov_id: f.movs.length === 1 && m ? m.id : null,
    puede_otra_caja: ventas.length === 1 && !parte && f.movs.length === 1 && m?.reference_type === "sales" && ["VENTA", "COBRO_POR_SOCIO"].includes(m.category)
  };
}

/** Categorías que Caja ya no deja escribir sueltas (van por su módulo): esas filas se quedan como están. */
const CON_MODULO_PROPIO = ["FOMENTOS", "PAGO_AGRICULTOR", "PAGO_MANO_OBRA", "PAGO_SERVICIO_PILADO"];

/** Qué eligió quien escribió la fila, leído de lo que dejó en la base. Va ANTES de deshacerla. */
export async function seleccionDe(c: PoolClient, f: Fila): Promise<{ sel: Seleccion; porque: string | null }> {
  const m = principal(f);
  const datos = (f.renglon?.datos ?? {}) as Record<string, unknown>;
  const nombre = m?.categoria_nombre ?? (f.flujo === "venta" ? "Venta al detalle" : "Registro");
  const sel: Seleccion = { flujo: null, tal_como: nombre, pago: "", medio: m?.medio ?? "EFECTIVO", cuentas: [] };
  if (m && (await uno(c, "SELECT 1 AS x FROM cash_movements WHERE reference_type = $1 AND reference_id = $2 AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1", [REF_PAGADO_CON_BANCO, m.id]))) sel.medio = "BANCO";
  if (typeof datos.fecha_trabajo === "string") sel.fecha_trabajo = datos.fecha_trabajo;
  const listo = (x: Partial<Seleccion>) => ({ sel: { ...sel, ...x }, porque: null });
  const fijo = (tal_como: string, porque: string | null = null) => ({ sel: { ...sel, tal_como }, porque });

  // Venta detalle (cobrada, fiada, a su cuenta, por asignar…).
  if (f.ventas.length || f.porAsignar.length) {
    const v = await ventaDe(c, f);
    return typeof v === "string" ? fijo("Venta", v) : listo({ flujo: "venta", tal_como: "Venta al detalle", venta: v });
  }
  if (!m) {
    // A crédito, o la pagó una persona de su plata: solo dejó la cuenta por pagar.
    const ap = f.creditos.length ? await uno(c, "SELECT categoria, description FROM accounts_payable WHERE id = $1", [f.creditos[0]]) : null;
    if (ap) return listo({ flujo: "otro", categoria: ap.categoria ?? undefined, pago: /lo pagó de su plata/i.test(`${ap.description} ${f.detalle}`) ? "PERSONA" : "CREDITO" });
    return fijo("Renglón sin caja");
  }
  const ref = m.reference_type ?? "";
  // 🤝 Lo pagado al momento de una venta a otro socio (2026-12-18): movió las dos cajas y la venta lo recuerda.
  if ((m.category === "COBRO_ENTRE_SOCIOS" || m.category === "PAGO_ENTRE_SOCIOS") && /^🤝 (Venta|Compra) a /u.test(m.description ?? "")) {
    return fijo("Pago de una venta a otro socio", "Es lo que se pagó al momento de una venta a otro socio: movió las dos cajas a la vez. Para cambiar lo demás, anula la venta en Caja › Venta detalle › 🤝 A otro socio y hazla de nuevo.");
  }
  if (ref === "traspaso_interno") return /^Parte por transferencia/.test(m.description ?? "") ? fijo("Parte por transferencia de una venta", "Es la parte por transferencia de una venta: corrige la venta.") : listo({ flujo: "banco", tal_como: "Traslado gaveta ↔ banco" });
  if (ref === "fomento_entregas" || ref === "fomento_pagos") {
    const x = await uno(c, `SELECT fomento_id FROM ${ref} WHERE id = $1`, [m.reference_id]);
    if (x) return listo({ flujo: ref === "fomento_entregas" ? "fomento" : "fomento_dev", fomento: x.fomento_id });
  }
  if (ref === "farmer_advances" || f.renglon?.flujo === "agricultor") {
    const x = ref === "farmer_advances"
      ? await uno(c, "SELECT farmer_id, accionista_id FROM farmer_advances WHERE id = $1", [m.reference_id])
      : await uno(c, "SELECT farmer_id, accionista_id FROM accounts_payable WHERE id = ANY($1::uuid[]) AND farmer_id IS NOT NULL LIMIT 1", [await cuentasDe(c, m, "accounts_payable")]);
    if (x) return listo({ flujo: "agricultor", farmer: x.farmer_id, socio: x.accionista_id });
  }
  if (ref === "accounts_receivable" && m.movement === "INCOME") {
    if (/^Descuento de nómina/.test(m.description ?? "")) return fijo("Descuento de nómina", "Es el descuento de un pago de nómina: corrige el pago de esa persona.");
    return listo({ flujo: "cobro", cuentas: await cuentasDe(c, m, "accounts_receivable") });
  }
  if (ref === "accounts_payable" && m.movement === "EXPENSE") {
    if (/\(por Transporte\)/.test(m.description ?? "")) return fijo("Pago directo a un acreedor de Transporte");
    return listo({ flujo: "pago", cuentas: await cuentasDe(c, m, "accounts_payable") });
  }
  if (ref === "admin_salary_payments") {
    const x = await uno(c, "SELECT staff_id, periodo, incentivo::float AS incentivo, descuentos::float AS descuentos FROM admin_salary_payments WHERE id = $1", [m.reference_id]);
    if (x && !/^Semana/.test(x.periodo ?? "")) return listo({ flujo: "sueldo", tal_como: "Sueldo / quincena", ajuste: x.incentivo > 0.005 || x.descuentos > 0.005, staff: x.staff_id, periodo: x.periodo ?? undefined });
    if (x) { const s = await uno(c, "SELECT COALESCE(cargo, 'SUELDO') AS cargo, worker_name FROM admin_staff WHERE id = $1", [x.staff_id]); if (s) return listo({ flujo: "nomina", clave: claveSemana("sueldo", s.cargo || "SUELDO", s.worker_name) }); }
  }
  if ((ref === "worker_payments" || ref === "cuadrilla_entries") && m.category === "PAGO_MANO_OBRA") {
    const filas = await pagadosPor(c, m.id, ref);
    const nombres = [...new Set(filas.map((x) => x.nombre))];
    if (filas.some((x) => x.origen === "CAJA")) return fijo("Trabajo de cuadrilla pagado en Caja");
    if (nombres.length === 1 && !m.reference_id) {
      const x = filas[0];
      // Pagado con una fecha anterior al último trabajo que pagó: la nómina se lee hasta ese trabajo, para que salga completo.
      const ultimo = (await uno(c, `SELECT max(work_date)::text AS d FROM ${ref} WHERE id = ANY($1::uuid[])`, [filas.map((y) => y.id)]))?.d as string | null;
      return listo({ nomina_hasta: ultimo && ultimo > f.fecha ? ultimo : undefined, flujo: "nomina", tal_como: "Nómina", clave: ref === "worker_payments" ? claveSemana("planta", x.rol, x.nombre) : x.origen === "BASCULA" ? claveSemana("bajada", ROL_BAJADA, x.nombre) : claveSemana("cuadrilla", "CUADRILLA", x.nombre) });
    }
    return fijo(nombres.length > 1 ? "Pago de nómina a varias personas" : "Pago de nómina");
  }
  if (ref === "equipment_maintenance" || ref === "repuesto_compra") {
    const xs = (await c.query(
      `SELECT em.area, em.section, em.maintenance_type, COALESCE(em.parts_cost, 0)::float AS partes, COALESCE(em.labor_cost, 0)::float AS obra, em.fecha_trabajo::text AS fecha_trabajo,
              (SELECT mc.id FROM maintenance_categories mc WHERE mc.kind = 'SECTION' AND mc.area = em.area AND mc.nombre = em.section LIMIT 1) AS maquina
         FROM equipment_maintenance em WHERE (em.id = $1 OR em.cash_movement_id = $2) AND em.parent_id IS NULL AND COALESCE(em.status, '') <> 'ANULADO'`, [ref === "equipment_maintenance" ? m.reference_id : null, m.id]
    )).rows;
    // Repuestos y mano de obra juntos, o cargado a otra categoría: la hoja no lo escribe igual.
    if (xs.length === 1 && xs[0].maquina && !m.es_fondo && !(xs[0].partes > 0.005 && xs[0].obra > 0.005) && m.category !== "MATERIALES_CONSUMIBLES") {
      const x = xs[0];
      return listo({ flujo: "maquina", maquina: x.maquina, clase: ref === "repuesto_compra" ? "REPUESTO" : x.partes > 0.005 && x.obra <= 0.005 ? "MATERIAL" : "REPARACION", fecha_trabajo: sel.fecha_trabajo ?? x.fecha_trabajo ?? undefined });
    }
    return fijo(ref === "repuesto_compra" ? "Compra de repuestos a bodega" : nombre);
  }
  if (ref === "campo_cxp") {
    const x = await uno(c, "SELECT x.activo_id, x.origen, x.concepto, k.nombre AS categoria FROM campo_cxp x LEFT JOIN campo_categorias_gasto k ON k.id = x.categoria_id WHERE x.id = $1", [m.reference_id]);
    const mt = (await c.query("SELECT fecha::text AS fecha FROM campo_mantenimientos WHERE cxp_id = $1 AND anulado_at IS NULL", [m.reference_id])).rows;
    const operador = x?.origen === "ANTICIPO_MATRIZ" ? /Anticipo a ([^:(]+?)(?::|$)/.exec(x.concepto ?? "")?.[1]?.trim() : undefined;
    if (operador) return listo({ flujo: "operador", operador });
    if (x && mt.length <= 1) return listo({ flujo: "transporte", activo: x.activo_id ?? null, cat_transporte: x.categoria ?? "OTROS", fecha_trabajo: sel.fecha_trabajo ?? mt[0]?.fecha });
    return fijo(mt.length > 1 ? "Nota del taller con varios trabajos" : nombre);
  }
  if (ref === "anticipo_personal" || ref === "prestamo_persona") {
    const x = await uno(c, "SELECT cu.full_name, ar.accionista_id FROM accounts_receivable ar JOIN customers cu ON cu.id = ar.customer_id WHERE ar.id = $1", [m.reference_id]);
    if (x && x.accionista_id === f.caja.accionista_id) return listo({ flujo: ref === "anticipo_personal" ? "anticipo" : "prestamo", persona: x.full_name });
    return fijo(ref === "anticipo_personal" ? "Anticipo al personal" : "Préstamo");
  }
  if (m.es_fondo) return m.fondo_estado === "POR_LIQUIDAR" ? listo({ flujo: "fondo", persona: m.responsable ?? undefined, categoria: m.category, categoria_nombre: m.categoria_nombre }) : fijo("Fondo ya liquidado", "Ese fondo ya se liquidó: corrige su gasto real en la Hoja de siempre.");
  if (ref === "prestamo_cuota") return fijo("Cuota de un préstamo del banco");
  if (m.por_cuenta_de) return listo({ flujo: "socio", socio: m.por_cuenta_de, categoria: m.categoria_por_cuenta ?? undefined, categoria_nombre: m.categoria_nombre });
  if (ref === "pagado_por_socio") {
    const otro = await uno(c, "SELECT a.id FROM accionistas a WHERE $1 ILIKE '%lo pagó ' || a.name || '%' ORDER BY length(a.name) DESC LIMIT 1", [m.description ?? ""]);
    if (otro && m.movement === "EXPENSE") return listo({ flujo: "otro", categoria: m.category, categoria_nombre: m.categoria_nombre, pago: `SOCIO:${otro.id}` });
  }
  if (!ref && m.category !== "FALTANTE_CAJA" && m.category !== "SOBRANTE_CAJA" && (await uno(c, "SELECT 1 AS x FROM cash_categories WHERE codigo = $1 AND activo AND codigo <> ALL($2::text[])", [m.category, CON_MODULO_PROPIO]))) return listo({ flujo: "otro", categoria: m.category, categoria_nombre: m.categoria_nombre });
  return fijo(nombre);
}

/** Cuentas entre la Matriz y un socio (abonos de pilada…): la otra caja lleva su parte en un solo cobro, así que rehacer
 *  una fila dejaría las dos cajas distintas. */
async function esEntreSocios(c: PoolClient, sel: Seleccion, lista: Array<{ cuentas: Array<{ id: string }> }>): Promise<boolean> {
  const visto = new Set(lista.flatMap((p) => p.cuentas.map((x) => x.id)));
  return sel.cuentas.length > 0 && !sel.cuentas.some((x) => visto.has(x))
    && !!(await uno(c, `SELECT 1 AS x FROM ${sel.flujo === "cobro" ? "accounts_receivable" : "accounts_payable"} WHERE id = ANY($1::uuid[]) AND balance > 0.005 AND status <> 'CANCELLED' LIMIT 1`, [sel.cuentas]));
}

export async function abrirCorreccion(req: AuthenticatedRequest, o: { cajaId: string; clave: string; accionistaId: string | null; visibles: string[] }) {
  return simular(async (client) => {
    const fila = await leerFila(client, o.clave, o.accionistaId);
    const caja = await cajaDeLaHoja(client, o.cajaId, o.accionistaId);
    if (fila.caja.id !== caja.id) throw new ApiError(409, "Esa fila es de otra caja. Refresca la hoja.");
    const { sel, porque } = await seleccionDe(client, fila);
    const ligados = (await client.query(
      `SELECT m.id, m.reference_type, m.es_fondo, m.por_cuenta_de, EXISTS (SELECT 1 FROM cash_movement_cuentas x WHERE x.cash_movement_id = m.id) AS ligado
         FROM cash_movements m WHERE m.id = ANY($1::uuid[]) OR (m.reference_type = 'traspaso_interno' AND m.reference_id = ANY($1::uuid[]) AND m.reversed_at IS NULL)
            OR m.id IN (SELECT reference_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND reference_type = 'traspaso_interno')`, [fila.movs.map((m) => m.id)]
    )).rows;
    // ¿Se puede rehacer? Se prueba de verdad: si algo ya se usó después (un abono, una liquidación…) sale el porqué.
    let solo = porque;
    await client.query("SAVEPOINT prueba");
    try {
      await anularFila(client, fila, { user: req.user, motivo: MOTIVO_CORREGIDO });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      solo ??= e.message;
      await client.query("ROLLBACK TO SAVEPOINT prueba");
    }
    const ctx = await leerContexto({ caja, fecha: sel.nomina_hasta ?? fila.fecha, visibles: o.visibles, client });
    if (!solo && (sel.flujo === "cobro" || sel.flujo === "pago") && await esEntreSocios(client, sel, sel.flujo === "cobro" ? ctx.cobros : ctx.pagos)) {
      solo = "Es plata entre la Matriz y un socio: movió las dos cajas a la vez. Para cambiar lo demás, anúlala en las dos y hazla de nuevo en Cuentas entre socios.";
    }
    const sueldos = caja.es_matriz || caja.accionista_id ? await sueldosPorPagar(client, caja.accionista_id, fila.fecha) : [];
    return {
      fila: { clave: fila.clave, bloque: fila.bloque, quien: fila.quien, detalle: fila.detalle, monto: fila.monto, fecha: fila.fecha, flujo: fila.flujo },
      caja: { id: caja.id, tipo: caja.tipo, es_matriz: caja.es_matriz, abierta: caja.abierta }, hoy: hoyEc(),
      sel, solo, directo_valor: porQueNoCambiaValor(ligados, caja.status === "OPEN") === null, ctx: { ...ctx, sueldos }
    };
  });
}
