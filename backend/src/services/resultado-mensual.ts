import type { PoolClient } from "pg";
import type { pool as Pool } from "../db/pool.js";
import { costoDelEgreso, estadoDelCosto, type EstadoCosto } from "./gasto-credito.js";

/**
 * RESULTADO MENSUAL DE CEYRO (la hoja "COSTO <MES>" del usuario):
 *  1) Base: QQ de cáscara COMPRADA en el mes por las 3 operaciones (CEYRO,
 *     ROVINSON, STALYN) = liquidaciones no anuladas.
 *  2) Costos: egresos de las cajas de la MATRIZ del mes, repartidos en rubros
 *     (Gas, Diesel, Cuadrilla…) por sus CLAVES. Costo real = gasto / QQ cáscara;
 *     alerta si supera el costo estimado del rubro. Un gasto A CRÉDITO cuenta
 *     completo el día que se registra (devengado); su pago no vuelve a sumar.
 *  3) Ingresos adicionales (NO ventas directas): báscula, tamo, servicios de
 *     pilada (terceros y a cada socio), secado y sacos a clientes, cobros de
 *     maquila a socios, interés de fomentos de las 3 operaciones + manuales.
 *     (La ganancia "Gana" por lote pilado la agrega el reporte con el mismo
 *     cálculo del módulo Gana.)
 *  4) Resultado neto = ingresos adicionales − costos − gastos financieros.
 * Solo LECTURA sobre los módulos existentes.
 */
type Db = PoolClient | typeof Pool;

/** Minúsculas, sin tildes y solo letras/números/_ separados por un espacio. */
export function normalizar(t: string | null | undefined): string {
  return String(t ?? "")
    .toLowerCase()
    .normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9_]+/g, " ")
    .trim();
}

/**
 * Rubro de un egreso por NIVELES de prioridad: primero lo que escribió el
 * usuario (subcategoría), luego la descripción/máquina/área, luego el origen
 * (p. ej. pago de sueldos) y al final la categoría de Caja. En cada nivel gana
 * la CLAVE más específica (más larga) que aparece como palabra/frase completa:
 * "gas" no confunde "gasolina" ni "gastos"; "cuadrilla guayaquil" gana sobre
 * "cuadrilla". Acepta un solo nivel (lista plana). null = sin clasificar.
 */
export function clasificarEgreso(
  niveles: Array<string | null | undefined> | Array<Array<string | null | undefined>>,
  rubros: Array<{ id: string; claves: string[] }>
): string | null {
  const lista = (Array.isArray(niveles[0]) ? niveles : [niveles]) as Array<Array<string | null | undefined>>;
  for (const textos of lista) {
    const blob = ` ${normalizar(textos.filter(Boolean).join(" "))} `;
    if (!blob.trim()) continue;
    let mejor: string | null = null;
    let largo = 0;
    for (const r of rubros) {
      for (const k of r.claves ?? []) {
        const kn = normalizar(k);
        if (kn && kn.length > largo && blob.includes(` ${kn} `)) { mejor = r.id; largo = kn.length; }
      }
    }
    if (mejor) return mejor;
  }
  return null;
}

/** Tipos de pago de nómina (todos salen de Caja con la categoría PAGO_MANO_OBRA). */
export const TIPOS_NOMINA = ["SUELDO_ADMIN", "CUADRILLA", "BAJADA_CARRO", "PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"] as const;
export type TipoNomina = (typeof TIPOS_NOMINA)[number];

/** Tipo de pago de nómina de un egreso (null si no es nómina o no se reconoce). */
export function tipoNomina(e: { category?: string | null; reference_type?: string | null; description?: string | null }): TipoNomina | null {
  if (String(e.category ?? "").toUpperCase() !== "PAGO_MANO_OBRA") return null;
  const ref = String(e.reference_type ?? "");
  if (ref === "admin_salary_payments") return "SUELDO_ADMIN";
  // Sueldo que se deja acumular y se cobra a poco (cuenta por pagar con rubro de sueldo, 2026-11-27): sueldo administrativo.
  if (ref === "accounts_payable") return "SUELDO_ADMIN";
  // Nómina → 🚚 Bajada de carro paga con la misma referencia que la cuadrilla,
  // pero su descripción empieza «Pago bajada de carro».
  if (ref === "cuadrilla_entries") return normalizar(e.description).startsWith("pago bajada de carro") ? "BAJADA_CARRO" : "CUADRILLA";
  const rol = normalizar(e.description).match(/\b(pilador|estibador|secador|polvillo)\b/);
  return rol ? (rol[1].toUpperCase() as TipoNomina) : null;
}

export type RubroRegla = { id: string; claves: string[]; categorias?: string[]; nomina?: string[] };
export type EgresoClasificable = {
  category: string; categoria_nombre?: string | null; subcategoria?: string | null; description?: string | null;
  reference_type?: string | null; maq_activo?: string | null; area?: string | null;
};

/**
 * Rubro de un egreso de Caja (regla del usuario: "el gasto entra al rubro de la
 * categoría que elegí en Caja"):
 *  · NÓMINA (PAGO_MANO_OBRA): por tipo de pago → el rubro que tenga ese tipo.
 *    Un sueldo administrativo cuyo cargo nombra otro rubro ("Sueldo Cocinera
 *    María") va a ese rubro.
 *  · Resto: el rubro enlazado a su CATEGORÍA de Caja.
 *  · Respaldo (egresos antiguos sin categoría propia): claves en subcategoría,
 *    descripción, origen y nombre de la categoría.
 */
export function clasificarMovimiento(e: EgresoClasificable, rubros: RubroRegla[]): string | null {
  const tipo = tipoNomina(e);
  if (String(e.category ?? "").toUpperCase() === "PAGO_MANO_OBRA") {
    // El sueldo acumulado que se abona en Por Pagar va directo a «Sueldos» (su texto dice «Sueldo administrativo»).
    if (tipo === "SUELDO_ADMIN" && e.reference_type !== "accounts_payable") {
      const porCargo = clasificarEgreso([[e.description]], rubros.filter((r) => !(r.nomina ?? []).includes("SUELDO_ADMIN")));
      if (porCargo) return porCargo;
    }
    if (tipo) {
      const r = rubros.find((x) => (x.nomina ?? []).includes(tipo))
        // Antes la bajada de carro contaba como cuadrilla: si ningún rubro la tiene, sigue ahí. Y al revés: la cuadrilla va
        // al rubro de la bajada si es el único. El de polvillo es de planta: va con pilador y estibador.
        ?? (tipo === "BAJADA_CARRO" ? rubros.find((x) => (x.nomina ?? []).includes("CUADRILLA")) : undefined)
        ?? (tipo === "CUADRILLA" ? rubros.find((x) => (x.nomina ?? []).includes("BAJADA_CARRO")) : undefined)
        ?? (tipo === "POLVILLO" ? rubros.find((x) => (x.nomina ?? []).includes("PILADOR")) : undefined);
      if (r) return r.id;
    }
    return clasificarEgreso([[e.subcategoria], [e.description]], rubros);
  }
  // Equipos con rubro PROPIO (montacarga): todo lo que se le gasta (combustible, reparación, repuestos,
  // mantenimiento con área MONTACARGA…) va a SU rubro aunque se registre con otra categoría de Caja.
  const porEquipo = rubroDeEquipoPropio(e, rubros);
  if (porEquipo) return porEquipo;
  const codigo = String(e.category ?? "").toUpperCase();
  const porCategoria = rubros.find((x) => (x.categorias ?? []).some((c) => c.toUpperCase() === codigo));
  if (porCategoria) return porCategoria.id;
  return clasificarEgreso(
    [[e.subcategoria], [e.description, e.maq_activo, e.area], [e.reference_type], [e.categoria_nombre, e.category]], rubros
  );
}

/** Equipos que tienen un rubro propio de costos (pedido del dueño 2026-10-14: el montacarga es un rubro aparte). */
export const EQUIPOS_CON_RUBRO_PROPIO = ["montacarga"] as const;

/** Rubro del equipo que nombra el egreso (área, máquina, subcategoría o descripción), si ese rubro existe
 *  (un rubro activo que tenga la clave del equipo, p. ej. «montacarga»). */
export function rubroDeEquipoPropio(e: EgresoClasificable, rubros: RubroRegla[]): string | null {
  const blob = ` ${normalizar([e.area, e.maq_activo, e.subcategoria, e.description].filter(Boolean).join(" "))} `;
  for (const eq of EQUIPOS_CON_RUBRO_PROPIO) {
    if (!blob.includes(` ${eq} `) && !blob.includes(` ${eq}s `)) continue;
    const r = rubros.find((x) => (x.claves ?? []).some((k) => normalizar(k) === eq));
    if (r) return r.id;
  }
  return null;
}

/** Categorías de Caja que NO son costo operativo (compra de cáscara, fomentos,
 *  pagos entre socios, activos fijos, servicios que se pagan a otros…). */
export const CATEGORIAS_NO_OPERATIVAS = [
  "PAGO_AGRICULTOR", "LIQUIDACION_AGRICULTOR", "ANTICIPO_AGRICULTOR",
  "FOMENTO_ENTREGA", "FOMENTOS", "PAGO_FOMENTO",
  "COMPRA_ACTIVO_FIJO", "PAGO_ENTRE_SOCIOS",
  // Cuota de préstamo bancario: el capital es deuda (no gasto); el interés va aparte como gasto financiero.
  "PAGO_PRESTAMO",
  // Pago de una deuda de OTRO socio (p. ej. sus cosechadores): no es gasto de quien pagó; queda como deuda entre socios.
  "PAGO_POR_SOCIO",
  // Gasto de una máquina de Transporte pagado con la caja de la Matriz: es de Transporte (queda por cobrarle).
  "GASTO_DE_TRANSPORTE",
  // Gasto de un SOCIO pagado con la caja de la Matriz: es del socio (sale en sus gastos con categoria_por_cuenta).
  "GASTO_POR_SOCIO",
  "PAGO_SERVICIO_PILADO", "PAGO_SERVICIO_MAQUILA", "PAGO_SELECCION", "REVERSA_COMPRA",
  // Préstamo a un tercero: es dinero por recuperar, no gasto.
  "PRESTAMO_TERCERO",
  // Anticipo a un trabajador: queda por cobrar (se devuelve o se descuenta del sueldo), no es gasto.
  "ANTICIPO_PERSONAL",
  // Devolución del dinero de una venta anulada (no es gasto: deshace un ingreso; la venta ya no cuenta).
  "DEVOLUCION_VENTA",
  // Pago de una deuda cargada como saldo inicial (es de antes del arranque).
  "PAGO_SALDO_INICIAL",
  // Paso de dinero entre efectivo y banco de la misma caja (no sale del negocio).
  "TRASPASO_INTERNO"
];

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export type Movimiento = {
  fecha: string; descripcion: string; monto: number; categoria: string; subcategoria: string | null;
  /** Para clasificar desde el reporte: código de la categoría de Caja y tipo de nómina. */
  categoria_codigo: string; tipo_nomina: TipoNomina | null;
  /** Gasto a crédito: si ya se pagó y cuánto falta hoy. Lo que salió de la caja está PAGADO. */
  a_credito: boolean; estado: EstadoCosto; por_pagar: number;
};

export async function calcularResultadoMensual(db: Db, opts: { year: number; month: number; matrizId: string; qqManual?: number | null }) {
  const periodo = `${opts.year}-${String(opts.month).padStart(2, "0")}`;
  const ini = `${periodo}-01`;
  const fin = opts.month === 12 ? `${opts.year + 1}-01-01` : `${opts.year}-${String(opts.month + 1).padStart(2, "0")}-01`;
  // Fechas en hora de Ecuador (el día contable del usuario).
  const enMes = (col: string) => `(${col} AT TIME ZONE 'America/Guayaquil')::date >= $1::date AND (${col} AT TIME ZONE 'America/Guayaquil')::date < $2::date`;

  // 1) Cáscara comprada por operación.
  const cascara = (await db.query(
    `SELECT a.name AS operacion, a.tipo, COALESCE(SUM(l.quintals), 0)::float AS qq, COUNT(l.id)::int AS liquidaciones
       FROM accionistas a
       LEFT JOIN liquidations l ON l.accionista_id = a.id AND l.status <> 'CANCELLED' AND ${enMes("l.created_at")}
      WHERE a.is_active = true
      GROUP BY a.id, a.name, a.tipo
      ORDER BY (a.tipo = 'MATRIZ') DESC, a.name`,
    [ini, fin]
  )).rows as Array<{ operacion: string; tipo: string; qq: number; liquidaciones: number }>;
  const qqAuto = r2(cascara.reduce((s, c) => s + Number(c.qq), 0));

  // 1b) Cáscara RECIBIDA en báscula en el mes, por tipo de operación: servicio
  //     completo (secado + pilado), solo secado, solo pilado y compra propia.
  //     Sale de los ingresos de materia prima (no anulados). Solo informativo:
  //     no cambia la base del costo real.
  const recepcionRows = (await db.query(
    `SELECT COALESCE(w.operation_type, CASE WHEN w.is_maquila THEN 'SECADO_PILADO' ELSE 'COMPRA' END) AS tipo,
            COUNT(*)::int AS tickets,
            COALESCE(SUM(w.quintals), 0)::float AS qq,
            COALESCE(SUM(w.net_weight), 0)::float AS kg
       FROM weighing_tickets w
      WHERE w.status::text <> 'CANCELLED' AND ${enMes("w.created_at")}
      GROUP BY 1`,
    [ini, fin]
  )).rows as Array<{ tipo: string; tickets: number; qq: number; kg: number }>;
  const TIPOS_RECEPCION: Array<{ tipo: string; nombre: string }> = [
    { tipo: "SECADO_PILADO", nombre: "Servicio completo (secado + pilado)" },
    { tipo: "SECADO", nombre: "Solo secado" },
    { tipo: "PILADO", nombre: "Solo pilado" },
    { tipo: "COMPRA", nombre: "Compra (cáscara propia)" }
  ];
  const recepcion = TIPOS_RECEPCION.map((t) => {
    const r = recepcionRows.find((x) => x.tipo === t.tipo);
    return { ...t, tickets: r?.tickets ?? 0, qq: r2(r?.qq ?? 0), kg: r2(r?.kg ?? 0) };
  });
  for (const r of recepcionRows) {
    if (!TIPOS_RECEPCION.some((t) => t.tipo === r.tipo)) recepcion.push({ tipo: r.tipo, nombre: r.tipo, tickets: r.tickets, qq: r2(r.qq), kg: r2(r.kg) });
  }
  const qq = opts.qqManual && opts.qqManual > 0 ? opts.qqManual : qqAuto;

  // 2) Egresos de la Matriz del mes.
  const rubros = (await db.query(
    "SELECT id, nombre, costo_estimado_qq::float AS estimado, claves, categorias, nomina, orden FROM costo_rubros WHERE activo ORDER BY orden, nombre"
  )).rows as Array<{ id: string; nombre: string; estimado: number; claves: string[]; categorias: string[]; nomina: string[]; orden: number }>;
  const egresos = (await db.query(
    `SELECT m.id, to_char(m.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha, ${costoDelEgreso("m")}::float AS monto, 0::float AS por_pagar, false AS a_credito,
            m.category, cc.nombre AS categoria_nombre, m.subcategoria, m.description, m.reference_type, m.maq_activo, m.area
       FROM cash_movements m
       JOIN cash_registers r ON r.id = m.cash_register_id
       LEFT JOIN cash_categories cc ON cc.codigo = m.category
      WHERE r.accionista_id = $3 AND m.movement = 'EXPENSE'
        AND m.reversal_of IS NULL AND m.reversed_at IS NULL
        AND ${enMes("m.created_at")}
        AND ${costoDelEgreso("m")} > 0.004
      ORDER BY m.created_at`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ id: string; fecha: string; monto: number; por_pagar: number; a_credito: boolean; category: string; categoria_nombre: string | null; subcategoria: string | null; description: string | null; reference_type: string | null; maq_activo: string | null; area: string | null }>;

  // 🧹 Lo de la selectora que quedó a la Matriz es costo del mes en que se piló, aunque se pague después: su pago
  // (PAGO_SELECCION) no cuenta como gasto, así no se duplica.
  egresos.push(...(await db.query(
    `SELECT ap.id, to_char(ap.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha, ap.amount::float AS monto, ap.balance::float AS por_pagar, true AS a_credito,
            'SERVICIO_SELECTORA' AS category, 'Selectora' AS categoria_nombre, NULL AS subcategoria, ap.description,
            ap.reference_type, NULL AS maq_activo, NULL AS area
       FROM accounts_payable ap
      WHERE ap.accionista_id = $3 AND ap.reference_type = 'selectora_servicio' AND ap.status <> 'CANCELLED' AND ${enMes("ap.created_at")}`,
    [ini, fin, opts.matrizId]
  )).rows as typeof egresos);
  // 🧾 Gasto a crédito (KIN GAS, repuestos, mantenimiento…): costo del mes de su fecha por el total, pagado o no.
  // Su pago ya viene descontado arriba (costoDelEgreso).
  egresos.push(...(await db.query(
    `SELECT ap.id, to_char(ap.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha, ap.amount::float AS monto,
            ap.balance::float AS por_pagar, true AS a_credito,
            COALESCE(ap.categoria, 'PAGO_PROVEEDOR') AS category, cc.nombre AS categoria_nombre, ap.subcategoria, ap.description,
            'accounts_payable' AS reference_type, em.maquina AS maq_activo, NULL AS area
       FROM accounts_payable ap
       LEFT JOIN cash_categories cc ON cc.codigo = ap.categoria
       LEFT JOIN LATERAL (SELECT string_agg(DISTINCT e.name, ' ') AS maquina FROM equipment_maintenance h
                            JOIN equipment e ON e.id = h.equipment_id WHERE h.payable_id = ap.id) em ON true
      WHERE ap.accionista_id = $3 AND ap.reference_type = 'gasto_credito' AND ap.status <> 'CANCELLED' AND ${enMes("ap.created_at")}`,
    [ini, fin, opts.matrizId]
  )).rows as typeof egresos);
  egresos.sort((a, b) => a.fecha.localeCompare(b.fecha));

  const porRubro = new Map<string, { monto: number; detalle: Movimiento[] }>();
  const sinClasificar: Movimiento[] = [];
  const excluidos = new Map<string, number>();
  for (const e of egresos) {
    const mov: Movimiento = {
      fecha: e.fecha, monto: r2(e.monto), categoria: e.categoria_nombre ?? e.category, subcategoria: e.subcategoria,
      descripcion: e.description || e.subcategoria || e.categoria_nombre || e.category,
      categoria_codigo: e.category, tipo_nomina: tipoNomina(e),
      a_credito: e.a_credito, estado: estadoDelCosto(e.monto, e.por_pagar), por_pagar: r2(e.por_pagar)
    };
    if (CATEGORIAS_NO_OPERATIVAS.includes(String(e.category).toUpperCase())) {
      const k = e.categoria_nombre ?? e.category;
      excluidos.set(k, r2((excluidos.get(k) ?? 0) + mov.monto));
      continue;
    }
    const rubroId = clasificarMovimiento(e, rubros);
    if (!rubroId) { sinClasificar.push(mov); continue; }
    const acc = porRubro.get(rubroId) ?? { monto: 0, detalle: [] };
    acc.monto = r2(acc.monto + mov.monto);
    acc.detalle.push(mov);
    porRubro.set(rubroId, acc);
  }
  const porPagarDe = (ms: Movimiento[]) => r2(ms.reduce((s, m) => s + m.por_pagar, 0));
  const filasRubros = rubros.map((r) => {
    const g = porRubro.get(r.id);
    const gasto = g?.monto ?? 0;
    const real = qq > 0 ? gasto / qq : 0;
    return {
      id: r.id, nombre: r.nombre, claves: r.claves, categorias: r.categorias, nomina: r.nomina, costo_estimado_qq: Number(r.estimado) || 0,
      gasto_total: gasto, costo_real_qq: Math.round(real * 10000) / 10000,
      alerta: Number(r.estimado) > 0 ? real > Number(r.estimado) + 1e-9 : gasto > 0,
      por_pagar: porPagarDe(g?.detalle ?? []),
      detalle: g?.detalle ?? []
    };
  });
  const montoSinClasificar = r2(sinClasificar.reduce((s, m) => s + m.monto, 0));
  const totalCostos = r2(filasRubros.reduce((s, r) => s + r.gasto_total, 0) + montoSinClasificar);
  const costosPorPagar = r2(filasRubros.reduce((s, r) => s + r.por_pagar, 0) + porPagarDe(sinClasificar));
  const costoEstimadoQq = r2(filasRubros.reduce((s, r) => s + r.costo_estimado_qq, 0) * 100) / 100;

  // 3) Ingresos adicionales automáticos.
  const ingresos: Array<{ concepto: string; monto: number; origen: "auto" | "manual"; id?: string; nota?: string | null }> = [];
  const add = (concepto: string, monto: number) => { if (Math.abs(monto) > 0.004) ingresos.push({ concepto, monto: r2(monto), origen: "auto" }); };

  const ingresosCaja = (await db.query(
    `SELECT m.amount::float AS monto, m.category, cc.nombre AS categoria_nombre, m.subcategoria, m.description
       FROM cash_movements m
       JOIN cash_registers r ON r.id = m.cash_register_id
       LEFT JOIN cash_categories cc ON cc.codigo = m.category
      WHERE r.accionista_id = $3 AND m.movement = 'INCOME'
        AND m.reversal_of IS NULL AND m.reversed_at IS NULL AND ${enMes("m.created_at")}`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ monto: number; category: string; categoria_nombre: string | null; subcategoria: string | null; description: string | null }>;
  const ingresoCajaPor = (claves: string[]) => ingresosCaja
    .filter((m) => clasificarEgreso([[m.subcategoria], [m.description], [m.categoria_nombre, m.category]], [{ id: "x", claves }]))
    .reduce((s, m) => s + Number(m.monto), 0);

  const bascula = Number((await db.query(
    `SELECT COALESCE(SUM(amount), 0)::float AS t FROM accounts_receivable
      WHERE accionista_id = $3 AND reference_type = 'retencion_matriz' AND status <> 'CANCELLED' AND ${enMes("created_at")}`,
    [ini, fin, opts.matrizId]
  )).rows[0].t);
  add("Báscula", bascula + ingresoCajaPor(["bascula"]));
  add("Tamo", ingresoCajaPor(["tamo"]));

  const pilada = (await db.query(
    `SELECT COALESCE(a.name, 'Terceros (público)') AS cliente, SUM(ps.total)::float AS total
       FROM pilado_services ps
       LEFT JOIN accionistas a ON a.id = ps.client_accionista_id
      WHERE ps.provider_accionista_id = $3 AND ps.service_date >= $1::date AND ps.service_date < $2::date
      GROUP BY a.name ORDER BY (a.name IS NULL) DESC, a.name`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ cliente: string; total: number }>;
  for (const p of pilada) add(`Servicio de pilada · ${p.cliente}`, Number(p.total));

  const maquila = (await db.query(
    `SELECT a.name AS cliente, SUM(msc.monto)::float AS total
       FROM matriz_service_charges msc JOIN accionistas a ON a.id = msc.client_accionista_id
      WHERE msc.provider_accionista_id = $3 AND ${enMes("msc.created_at")}
      GROUP BY a.name ORDER BY a.name`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ cliente: string; total: number }>;
  for (const m of maquila) add(`Servicios cobrados a socio · ${m.cliente}`, Number(m.total));

  const arServ = (await db.query(
    `SELECT reference_type, COALESCE(SUM(amount), 0)::float AS t FROM accounts_receivable
      WHERE accionista_id = $3 AND reference_type IN ('secado_service', 'sacos_servicio') AND status <> 'CANCELLED'
        AND ${enMes("created_at")}
      GROUP BY reference_type`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ reference_type: string; t: number }>;
  add("Servicio de secado a clientes", Number(arServ.find((x) => x.reference_type === "secado_service")?.t ?? 0));
  add("Sacos vendidos en servicios de pilada", Number(arServ.find((x) => x.reference_type === "sacos_servicio")?.t ?? 0));

  // Interés de fomentos (gasto administrativo cobrado) de los fomentos cerrados
  // en el mes, por operación (misma fórmula del módulo Fomentos).
  const fomentos = (await db.query(
    `SELECT a.name AS operacion,
            SUM(fomento_gasto_adm(f.id, f.liquidado_at::date))::float AS interes
       FROM fomentos f
       JOIN accionistas a ON a.id = f.accionista_id
      WHERE f.liquidado_at IS NOT NULL AND ${enMes("f.liquidado_at")}
      GROUP BY a.name ORDER BY a.name`,
    [ini, fin]
  )).rows as Array<{ operacion: string; interes: number }>;
  for (const f of fomentos) add(`Interés de fomentos · ${f.operacion}`, Number(f.interes));

  // Manuales del mes.
  const manuales = (await db.query(
    "SELECT id, seccion, concepto, monto::float AS monto, nota FROM resultado_mensual_manual WHERE periodo = $1 ORDER BY created_at",
    [periodo]
  )).rows as Array<{ id: string; seccion: string; concepto: string; monto: number; nota: string | null }>;
  for (const m of manuales.filter((x) => x.seccion === "INGRESO")) {
    ingresos.push({ concepto: m.concepto, monto: r2(m.monto), origen: "manual", id: m.id, nota: m.nota });
  }
  const financieros: Array<{ id: string; concepto: string; monto: number; nota: string | null; origen?: "auto" | "manual" }> =
    manuales.filter((x) => x.seccion === "FINANCIERO").map((m) => ({ id: m.id, concepto: m.concepto, monto: r2(m.monto), nota: m.nota, origen: "manual" as const }));
  // Préstamos del banco de la Matriz: interés + otros cargos de las cuotas PAGADAS en el mes (sale solo, no se borra).
  const intereses = (await db.query(
    `SELECT p.id, p.banco, p.numero, sum(COALESCE(q.pagado_interes, 0) + COALESCE(q.pagado_otros, 0))::float AS monto, count(*)::int AS cuotas
       FROM prestamo_cuotas q
       JOIN prestamos_bancarios p ON p.id = q.prestamo_id
       JOIN cash_movements m ON m.id = q.cash_movement_id
      WHERE p.accionista_id = $3 AND q.estado = 'PAGADA' AND m.reversed_at IS NULL AND ${enMes("m.created_at")}
      GROUP BY p.id, p.banco, p.numero`,
    [ini, fin, opts.matrizId]
  )).rows as Array<{ id: string; banco: string; numero: string | null; monto: number; cuotas: number }>;
  for (const x of intereses) {
    if (Math.abs(x.monto) > 0.004) {
      financieros.push({ id: `prestamo-${x.id}`, concepto: `Intereses préstamo ${x.banco}${x.numero ? ` N.º ${x.numero}` : ""}`, monto: r2(x.monto),
        nota: `${x.cuotas} cuota(s) pagada(s) en el mes`, origen: "auto" });
    }
  }

  const totalIngresos = r2(ingresos.reduce((s, i) => s + i.monto, 0));
  const totalFinancieros = r2(financieros.reduce((s, f) => s + f.monto, 0));

  return {
    periodo,
    cascara: { operaciones: cascara, total_auto: qqAuto, total: qq, manual: Boolean(opts.qqManual && opts.qqManual > 0) },
    recepcion: {
      tipos: recepcion,
      total_qq: r2(recepcion.reduce((s, r) => s + r.qq, 0)),
      total_servicios_qq: r2(recepcion.filter((r) => r.tipo !== "COMPRA").reduce((s, r) => s + r.qq, 0)),
      total_tickets: recepcion.reduce((s, r) => s + r.tickets, 0)
    },
    rubros: filasRubros,
    sin_clasificar: { monto: montoSinClasificar, por_pagar: porPagarDe(sinClasificar), detalle: sinClasificar },
    excluidos: [...excluidos.entries()].map(([categoria, monto]) => ({ categoria, monto })),
    total_costos: totalCostos,
    // De ese costo, cuánto ya se pagó y cuánto sigue en Por Pagar (al día de hoy).
    costos_pagados: r2(totalCostos - costosPorPagar), costos_por_pagar: costosPorPagar,
    costo_real_qq: qq > 0 ? Math.round((totalCostos / qq) * 10000) / 10000 : 0,
    costo_estimado_qq: costoEstimadoQq,
    ingresos, total_ingresos: totalIngresos,
    financieros, total_financieros: totalFinancieros,
    // Sin la ganancia "Gana" (la suma el reporte con el cálculo del módulo Gana).
    resultado_neto_sin_gana: r2(totalIngresos - totalCostos - totalFinancieros)
  };
}
