import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { CATEGORIAS_NO_OPERATIVAS } from "./resultado-mensual.js";
import { costoDelEgreso } from "./gasto-credito.js";

/**
 * MOTOR FINANCIERO
 *
 * Una sola fuente de verdad: el balance, el estado de resultados, el flujo de
 * caja y los indicadores se CALCULAN desde lo que la operación ya registró
 * (liquidaciones, ventas, cuentas, caja, inventario, producción, equipos).
 * No hay tablas de saldos que mantener ni doble digitación: si se registra una
 * compra o una venta, los estados financieros ya la reflejan.
 *
 * Todo se calcula por accionista, igual que el resto del sistema.
 */

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Salidas de inventario que son una VENTA: pedidos/ventas y la venta al detalle de Caja (ajuste con esa nota). */
const SALIDA_POR_VENTA = `(m.reference_type IN ('sales', 'sales_order')
       OR (m.reference_type = 'manual_adjustment' AND m.notes ILIKE 'Venta al detalle%'))`;
const div = (a: number, b: number) => (b !== 0 ? round2(a / b) : 0);

export type Cuenta = { concepto: string; valor: number; detalle?: string };

// ── Parámetros contables del accionista ─────────────────────────────────────
async function getSettings(client: PoolClient | typeof pool, accionistaId: string) {
  const r = await client.query(
    `SELECT capital_social, resultados_acumulados,
            -- Como texto «AAAA-MM-DD»: el driver devuelve un Date y String(Date) daba «Thu Oct 01 …» (error 500).
            to_char(fecha_inicio_contable, 'YYYY-MM-DD') AS fecha_inicio_contable, precio_referencia_qq
     FROM financial_settings WHERE accionista_id = $1`,
    [accionistaId]
  );
  return {
    capital_social: Number(r.rows[0]?.capital_social ?? 0),
    resultados_acumulados: Number(r.rows[0]?.resultados_acumulados ?? 0),
    fecha_inicio_contable: r.rows[0]?.fecha_inicio_contable ?? null,
    precio_referencia_qq: Number(r.rows[0]?.precio_referencia_qq ?? 0)
  };
}

/**
 * Costo por quintal para valorizar el inventario (NIC 2: costo promedio
 * ponderado). Se toma el precio realmente liquidado a los agricultores; si
 * todavía no hay liquidaciones, el precio de referencia de Configuración.
 */
async function costoQqMateriaPrima(client: PoolClient | typeof pool, accionistaId: string): Promise<number> {
  // Cascada de respaldo: si el socio no tiene liquidaciones propias (recién
  // empieza, o sus lotes se traspasaron), su cáscara física NO puede quedar
  // valorizada en cero: se usa el precio al que la empresa compra realmente.
  const r = await client.query(
    `SELECT
       COALESCE(SUM(gross_amount) FILTER (WHERE accionista_id = $1)
                / NULLIF(SUM(quintals) FILTER (WHERE accionista_id = $1), 0), 0) AS propio,
       COALESCE(SUM(gross_amount) / NULLIF(SUM(quintals), 0), 0) AS global
     FROM liquidations
     WHERE status <> 'CANCELLED'`,
    [accionistaId]
  );
  const propio = Number(r.rows[0]?.propio ?? 0);
  if (propio > 0) return round2(propio);
  const global = Number(r.rows[0]?.global ?? 0);
  if (global > 0) return round2(global);
  const s = await getSettings(client, accionistaId);
  return round2(s.precio_referencia_qq);
}

/**
 * Costo por quintal del producto terminado: lo que costó la materia prima que
 * entró al molino más los costos de conversión (combustible y mano de obra),
 * dividido entre los quintales realmente obtenidos. Si aún no hay producción
 * cerrada, se usa el costo de la materia prima (criterio conservador).
 */
async function costoQqTerminado(
  client: PoolClient | typeof pool,
  accionistaId: string,
  costoMp: number
): Promise<number> {
  const r = await client.query(
    `SELECT
       COALESCE(SUM(y.input_paddy_kg) / 100.0, 0) AS qq_entrada,
       COALESCE(SUM(y.white_rice_qty + y.broken_rice_qty + y.fine_broken_rice_qty + y.bran_qty), 0) AS qq_salida,
       COALESCE(SUM(d.gas_costo_total + d.diesel_costo), 0) AS conversion
     FROM production_yields y
     JOIN processing_batches b ON b.id = y.processing_batch_id
     LEFT JOIN drying_tunnel_reports d ON d.id = b.drying_report_id
     WHERE b.accionista_id = $1 AND b.finished_at IS NOT NULL`,
    [accionistaId]
  );
  const qqEntrada = Number(r.rows[0]?.qq_entrada ?? 0);
  const qqSalida = Number(r.rows[0]?.qq_salida ?? 0);
  const conversion = Number(r.rows[0]?.conversion ?? 0);
  if (qqSalida <= 0) return costoMp;
  return round2((qqEntrada * costoMp + conversion) / qqSalida);
}

/** Inventario valorizado a costo, separado por tipo de producto. */
export async function getInventarioValorizado(client: PoolClient | typeof pool, accionistaId: string, hasta: string | null = null) {
  const costoMp = await costoQqMateriaPrima(client, accionistaId);
  const costoPt = await costoQqTerminado(client, accionistaId, costoMp);

  // Cantidades A LA FECHA del corte (para el cierre de mes): solo movimientos hasta ese día.
  const r = await client.query(
    `SELECT p.product_type, COALESCE(SUM(m.quantity), 0) AS qq
     FROM inventory_movements m
     JOIN products p ON p.id = m.product_id
     WHERE m.accionista_id = $1 AND ($2::date IS NULL OR m.created_at::date <= $2::date)
     GROUP BY p.product_type`,
    [accionistaId, hasta]
  );

  let materiaPrima = 0;
  let terminado = 0;
  let subproductos = 0;
  // QQ en bodega que valen $0 porque aún no hay costo (sin liquidaciones ni precio de referencia): el Balance lo avisa.
  let qqSinCosto = 0;
  for (const row of r.rows) {
    const qq = Number(row.qq);
    if (qq <= 0) continue;
    if ((row.product_type === "RAW_MATERIAL" ? costoMp : costoPt) <= 0) qqSinCosto += qq;
    if (row.product_type === "RAW_MATERIAL") materiaPrima = round2(qq * costoMp);
    else if (row.product_type === "BYPRODUCT") subproductos = round2(qq * costoPt * 0.4);
    else terminado = round2(qq * costoPt);
  }

  return {
    materia_prima: materiaPrima,
    producto_terminado: terminado,
    subproductos,
    total: round2(materiaPrima + terminado + subproductos),
    costo_qq_materia_prima: costoMp,
    costo_qq_terminado: costoPt,
    qq_sin_costo: round2(qqSinCosto)
  };
}

/**
 * Caja y bancos A LA FECHA del corte, separado por tipo. Cuentan las cajas que seguían ABIERTAS al terminar
 * ese día (una que se cerró y se reemplazó el mismo día no se suma dos veces), con sus movimientos hasta esa fecha.
 * Si ese día no había ninguna caja abierta (se cerró y aún no se abría la siguiente), cuenta con lo que
 * quedó en la última que se cerró: antes el dinero «desaparecía» del balance mientras la caja estaba cerrada.
 */
async function getCajaBancos(client: PoolClient | typeof pool, accionistaId: string, hasta: string | null = null) {
  const r = await client.query(
    `WITH candidatas AS (
       SELECT c.*
         FROM cash_registers c
        WHERE c.accionista_id = $1
          AND ($2::date IS NULL OR c.opened_at::date <= $2::date)
     ), vigentes AS (
       SELECT * FROM candidatas
        WHERE ($2::date IS NULL AND status = 'OPEN')
           OR ($2::date IS NOT NULL AND (closed_at IS NULL OR closed_at::date > $2::date))
     ), elegidas AS (
       SELECT * FROM vigentes
       UNION ALL
       SELECT * FROM (SELECT * FROM candidatas ORDER BY opened_at DESC LIMIT 1) ultima
        WHERE NOT EXISTS (SELECT 1 FROM vigentes)
     )
     SELECT c.tipo,
            COALESCE(c.opening_balance_cash, CASE WHEN c.tipo = 'BANCO' THEN 0 ELSE c.opening_balance END, 0) AS opening_cash,
            COALESCE(c.opening_balance_bank, CASE WHEN c.tipo = 'BANCO' THEN c.opening_balance ELSE 0 END, 0) AS opening_bank,
            -- Cada movimiento dice si fue efectivo o banco (migración 20261085).
            COALESCE((SELECT SUM(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END)
                      FROM cash_movements m
                     WHERE m.cash_register_id = c.id AND COALESCE(m.medio, 'EFECTIVO') = 'EFECTIVO'
                       AND ($2::date IS NULL OR m.created_at::date <= $2::date)), 0) AS mov_efectivo,
            COALESCE((SELECT SUM(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END)
                      FROM cash_movements m
                     WHERE m.cash_register_id = c.id AND m.medio = 'BANCO'
                       AND ($2::date IS NULL OR m.created_at::date <= $2::date)), 0) AS mov_banco
     FROM elegidas c
     ORDER BY c.opened_at ASC`,
    [accionistaId, hasta]
  );
  let efectivo = 0;
  let bancos = 0;
  for (const row of r.rows) {
    efectivo = round2(efectivo + Number(row.opening_cash ?? 0) + Number(row.mov_efectivo ?? 0));
    bancos = round2(bancos + Number(row.opening_bank ?? 0) + Number(row.mov_banco ?? 0));
  }
  return { efectivo, bancos, total: round2(efectivo + bancos) };
}

/** Depreciación en línea recta de los equipos del accionista. */
export async function getActivosFijos(
  client: PoolClient | typeof pool,
  accionistaId: string,
  hasta: string,
  // Para la pantalla de carga hacen falta también los equipos sin costo; el
  // balance en cambio solo suma los que ya tienen costo registrado.
  incluirSinCosto = false
) {
  const r = await client.query(
    `SELECT id, name, type, acquisition_cost, acquisition_date, useful_life_years,
            salvage_value, is_depreciable
     FROM equipment
     WHERE (accionista_id = $1 OR accionista_id IS NULL)
       AND ($2::boolean OR acquisition_cost > 0)
     ORDER BY name`,
    [accionistaId, incluirSinCosto]
  );

  const corte = new Date(hasta);
  const items = r.rows.map((e) => {
    const costo = Number(e.acquisition_cost);
    const residual = Number(e.salvage_value);
    const vida = Math.max(1, Number(e.useful_life_years));
    const depreciableBase = Math.max(0, costo - residual);
    const anual = e.is_depreciable ? round2(depreciableBase / vida) : 0;

    let acumulada = 0;
    if (e.is_depreciable && e.acquisition_date) {
      const anios = (corte.getTime() - new Date(e.acquisition_date).getTime()) / (365.25 * 24 * 3600 * 1000);
      acumulada = Math.min(depreciableBase, round2(anual * Math.max(0, anios)));
    }
    return {
      id: e.id,
      nombre: e.name,
      tipo: e.type,
      costo,
      fecha_compra: e.acquisition_date,
      vida_util: vida,
      depreciacion_anual: anual,
      depreciacion_acumulada: acumulada,
      valor_libros: round2(costo - acumulada)
    };
  });

  return {
    items,
    costo_total: round2(items.reduce((s, i) => s + i.costo, 0)),
    depreciacion_acumulada: round2(items.reduce((s, i) => s + i.depreciacion_acumulada, 0)),
    valor_libros: round2(items.reduce((s, i) => s + i.valor_libros, 0)),
    depreciacion_anual: round2(items.reduce((s, i) => s + i.depreciacion_anual, 0))
  };
}

// Categorías de ingreso que no son ganancia del negocio: mueven dinero que ya era suyo (banco, aportes, préstamos),
// cobran lo ya facturado o se cuentan aparte como venta.
const INGRESOS_NO_OPERATIVOS = [
  "VENTA", "RETIRO_BANCO", "APORTE_SOCIO", "PRESTAMO_RECIBIDO", "COBRO_MAQUILA", "DEVOLUCION_FOMENTO",
  "PAGO_FOMENTO", "COBRO_POR_SOCIO", "VENTA_DETALLE_POR_ASIGNAR", "TRASPASO_INTERNO"
];
const NO_ES_MATRIZ = "NOT EXISTS (SELECT 1 FROM accionistas ax WHERE ax.id = $1 AND ax.tipo = 'MATRIZ')";

// ── ESTADO DE RESULTADOS ────────────────────────────────────────────────────
export async function getEstadoResultados(
  client: PoolClient | typeof pool,
  accionistaId: string,
  desde: string,
  hasta: string
) {
  const rango = [accionistaId, desde, hasta];

  const ventas = await client.query(
    `SELECT COALESCE(SUM(total_amount), 0) AS v, COUNT(*) AS n
     FROM sales WHERE accionista_id = $1 AND sale_status <> 'CANCELLED' AND created_at::date BETWEEN $2 AND $3`,
    rango
  );
  // Venta al detalle (Caja → por libra/QQ): no crea una «venta», solo el ingreso VENTA en caja sin referencia.
  const ventasDetalle = await client.query(
    `SELECT COALESCE(SUM(m.amount), 0) AS v
       FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id
      WHERE c.accionista_id = $1 AND m.movement = 'INCOME' AND m.category = 'VENTA'
        AND COALESCE(m.reference_type, '') <> 'sales'
        AND m.reversed_at IS NULL AND m.reversal_of IS NULL
        AND m.created_at::date BETWEEN $2 AND $3`,
    rango
  );
  // Servicios que este accionista facturó en el período (devengado): cada servicio nace como una cuenta
  // por cobrar (pilado, solo secado, sacos del servicio, empaque y cobros de la Matriz a socios). Sin anulados.
  const servicios = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS v
       FROM accounts_receivable
      WHERE accionista_id = $1 AND status <> 'CANCELLED'
        AND reference_type IN ('pilado_service', 'secado_service', 'sacos_servicio', 'packaging_charge', 'service_charge')
        AND created_at::date BETWEEN $2 AND $3`,
    rango
  );

  // Otros ingresos del negocio: lo que entra a Caja con una categoría de ingreso propia (tamo, báscula, ingresos
  // varios…) y el sobrante de arqueo, más la retención de báscula que la Matriz cobra en las liquidaciones.
  // No son ingreso: traer dinero del banco, aportes, cobrar lo ya facturado ni las ventas por asignar (aún sin dueño).
  const otrosCaja = await client.query(
    `SELECT COALESCE(SUM(m.amount), 0) AS v
       FROM cash_movements m
       JOIN cash_registers c ON c.id = m.cash_register_id
       JOIN cash_categories cc ON cc.codigo = m.category AND cc.tipo = 'INGRESO'
      WHERE c.accionista_id = $1 AND m.movement = 'INCOME'
        AND m.reversed_at IS NULL AND m.reversal_of IS NULL
        AND m.created_at::date BETWEEN $2 AND $3
        AND (m.category = 'SOBRANTE_CAJA' OR (m.reference_type IS NULL AND m.category <> ALL($4::text[])))`,
    [...rango, INGRESOS_NO_OPERATIVOS]
  );
  const retencionBascula = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM accounts_receivable
      WHERE accionista_id = $1 AND reference_type = 'retencion_matriz' AND status <> 'CANCELLED'
        AND created_at::date BETWEEN $2 AND $3`,
    rango
  );
  // Interés de los fomentos a los que se les hizo la cuenta en el período (misma fórmula que el módulo Fomentos):
  // mientras el fomento sigue activo ese interés todavía no se ha ganado.
  const interesFomentos = await client.query(
    `SELECT COALESCE(SUM(fomento_gasto_adm(f.id, f.liquidado_at::date)), 0) AS v
       FROM fomentos f
      WHERE f.accionista_id = $1 AND f.liquidado_at IS NOT NULL AND f.liquidado_at::date BETWEEN $2 AND $3`,
    rango
  );

  // Costo de la mercadería vendida: los quintales que salieron POR VENTA (pedidos, ventas y venta al
  // detalle), valorizados al costo del producto terminado. Antes contaba TODA salida (incluida la
  // cáscara que entra al molino), así que el costo de ventas salía inflado.
  const costoMp = await costoQqMateriaPrima(client, accionistaId);
  const costoPt = await costoQqTerminado(client, accionistaId, costoMp);
  const salidas = await client.query(
    `SELECT COALESCE(SUM(-m.quantity), 0) AS qq
     FROM inventory_movements m
     WHERE m.accionista_id = $1 AND m.quantity < 0
       AND ${SALIDA_POR_VENTA}
       AND m.created_at::date BETWEEN $2 AND $3`,
    rango
  );
  const costoVentas = round2(Number(salidas.rows[0].qq) * costoPt);

  // La Matriz compra el gas y el diésel: ya están en sus gastos de Caja, no se cuentan otra vez como costo de secado.
  const combustible = await client.query(
    `SELECT COALESCE(SUM(d.gas_costo_total + d.diesel_costo), 0) AS v
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     WHERE l.accionista_id = $1 AND d.created_at::date BETWEEN $2 AND $3 AND ${NO_ES_MATRIZ}`,
    rango
  );
  // Servicios que este accionista RECIBIÓ en el período (devengado, al nacer su deuda): pilado/maquila de la
  // Matriz, empaque, selección/envejecido y fletes de Transporte de sus ventas o envejecido. Su pago luego
  // sale de caja como pago entre socios/servicio (no operativo), así que no se cuenta dos veces.
  // Los fletes/cosecha de una liquidación no: se le descuentan al agricultor.
  const serviciosRecibidos = await client.query(
    `SELECT COALESCE(SUM(p.amount), 0) AS v
       FROM accounts_payable p
       LEFT JOIN campo_servicios cs ON p.reference_type = 'campo_servicio' AND cs.id = p.reference_id
      WHERE p.accionista_id = $1 AND p.status <> 'CANCELLED' AND p.created_at::date BETWEEN $2 AND $3
        AND (p.reference_type IN ('pilado_service', 'service_charge', 'packaging_charge', 'selection_batch', 'selectora_servicio', 'flete_envejecido_tercero')
             OR (p.reference_type = 'campo_servicio' AND cs.origen_tipo IN ('venta_flete', 'envejecido_flete', 'envejecido_regreso')))`,
    rango
  );
  // Gastos y mano de obra: lo que de verdad salió de las cajas de este accionista en el período
  // (sin anulados). Antes se leían tablas que ya no se usan (expenses, labor_payments) y salían en 0.
  // No son gasto: compra de cáscara, fomentos, pagos entre socios, activos fijos… (CATEGORIAS_NO_OPERATIVAS).
  const egresos = await client.query(
    // + los gastos de este socio que pagó la caja de la Matriz (GASTO_POR_SOCIO con su categoría real).
    // El pago de un gasto a crédito no suma: ese gasto ya contó el día que se registró (ver abajo).
    `SELECT COALESCE(SUM(${costoDelEgreso("m")}) FILTER (WHERE COALESCE(m.categoria_por_cuenta, m.category) = 'PAGO_MANO_OBRA'), 0) AS mano_obra,
            COALESCE(SUM(${costoDelEgreso("m")}) FILTER (WHERE COALESCE(m.categoria_por_cuenta, m.category) <> 'PAGO_MANO_OBRA'), 0) AS gastos
       FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id
      WHERE m.movement = 'EXPENSE'
        AND m.reversed_at IS NULL AND m.reversal_of IS NULL
        AND ((c.accionista_id = $1 AND NOT (COALESCE(m.category, '') = ANY($4::text[])))
             OR (m.category = 'GASTO_POR_SOCIO' AND m.por_cuenta_de = $1 AND NOT (COALESCE(m.categoria_por_cuenta, '') = ANY($4::text[]))))
        AND m.created_at::date BETWEEN $2 AND $3`,
    [accionistaId, desde, hasta, CATEGORIAS_NO_OPERATIVAS]
  );
  // Gastos a crédito (devengado): cuentan completos en su fecha, pagados o no.
  const aCredito = (await client.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE categoria = 'PAGO_MANO_OBRA'), 0)::float AS mano_obra,
            COALESCE(SUM(amount) FILTER (WHERE categoria IS DISTINCT FROM 'PAGO_MANO_OBRA'), 0)::float AS gastos,
            COALESCE(SUM(balance), 0)::float AS por_pagar
       FROM accounts_payable
      WHERE accionista_id = $1 AND reference_type = 'gasto_credito' AND status <> 'CANCELLED'
        AND NOT (COALESCE(categoria, '') = ANY($4::text[]))
        AND created_at::date BETWEEN $2 AND $3`,
    [accionistaId, desde, hasta, CATEGORIAS_NO_OPERATIVAS]
  )).rows[0];
  const gastos = { rows: [{ v: Number(egresos.rows[0].gastos) + aCredito.gastos }] };
  const manoObra = { rows: [{ v: Number(egresos.rows[0].mano_obra) + aCredito.mano_obra }] };
  // Gastos financieros: interés y otros cargos (seguro…) de las cuotas de préstamos del banco pagadas en el período.
  // La cuota sale de Caja como PAGO_PRESTAMO (no operativo): el capital solo baja la deuda.
  const financiero = (await client.query(
    `SELECT COALESCE(sum(q.pagado_interes), 0)::float AS intereses, COALESCE(sum(q.pagado_otros), 0)::float AS otros
       FROM prestamo_cuotas q
       JOIN prestamos_bancarios p ON p.id = q.prestamo_id
       JOIN cash_movements m ON m.id = q.cash_movement_id
      WHERE p.accionista_id = $1 AND q.estado = 'PAGADA' AND m.reversed_at IS NULL
        AND m.created_at::date BETWEEN $2 AND $3`,
    [accionistaId, desde, hasta]
  )).rows[0];
  const interesesPrestamos = round2(Number(financiero.intereses));
  const otrosCargosPrestamos = round2(Number(financiero.otros));
  const gastosFinancieros = round2(interesesPrestamos + otrosCargosPrestamos);

  const activos = await getActivosFijos(client, accionistaId, hasta);
  const dias = Math.max(1, (new Date(hasta).getTime() - new Date(desde).getTime()) / (24 * 3600 * 1000));
  const depreciacionPeriodo = round2((activos.depreciacion_anual / 365.25) * dias);

  const ingresoServicios = round2(Number(servicios.rows[0].v));
  const totalVentas = round2(Number(ventas.rows[0].v) + Number(ventasDetalle.rows[0].v));
  const otrosIngresos = round2(Number(otrosCaja.rows[0].v) + Number(retencionBascula.rows[0].v));
  const interesesFomentos = round2(Number(interesFomentos.rows[0].v));
  const ingresos = round2(totalVentas + ingresoServicios + otrosIngresos + interesesFomentos);
  const costoTotal = round2(costoVentas + Number(combustible.rows[0].v) + Number(serviciosRecibidos.rows[0].v));
  const utilidadBruta = round2(ingresos - costoTotal);
  const gastosOperativos = round2(Number(gastos.rows[0].v) + Number(manoObra.rows[0].v) + depreciacionPeriodo);
  const utilidadNeta = round2(utilidadBruta - gastosOperativos - gastosFinancieros);

  return {
    periodo: { desde, hasta },
    ingresos: {
      ventas: totalVentas,
      ventas_detalle: round2(Number(ventasDetalle.rows[0].v)),
      servicio_pilado: ingresoServicios,
      otros_ingresos: otrosIngresos,
      intereses_fomentos: interesesFomentos,
      total: ingresos
    },
    costo_ventas: {
      mercaderia_vendida: costoVentas,
      combustible_secado: round2(Number(combustible.rows[0].v)),
      servicios_recibidos: round2(Number(serviciosRecibidos.rows[0].v)),
      total: costoTotal
    },
    utilidad_bruta: utilidadBruta,
    margen_bruto_pct: ingresos > 0 ? round2((utilidadBruta / ingresos) * 100) : 0,
    gastos_operativos: {
      gastos_generales: round2(Number(gastos.rows[0].v)),
      mano_obra: round2(Number(manoObra.rows[0].v)),
      depreciacion: depreciacionPeriodo,
      // Parte registrada a crédito en el período y cuánto de ella sigue en Por Pagar hoy (informativo, ya está en el total).
      a_credito: round2(aCredito.gastos + aCredito.mano_obra),
      a_credito_por_pagar: round2(aCredito.por_pagar),
      total: gastosOperativos
    },
    gastos_financieros: {
      intereses_prestamos: interesesPrestamos,
      otros_cargos_prestamos: otrosCargosPrestamos,
      total: gastosFinancieros
    },
    utilidad_neta: utilidadNeta,
    margen_neto_pct: ingresos > 0 ? round2((utilidadNeta / ingresos) * 100) : 0
  };
}

// Desglose de las dos partidas del costo de ventas, para el "drill-down" en el
// Estado de Resultados: qué movimientos/registros componen cada cifra.
export async function getCostoVentasDetalle(
  client: PoolClient | typeof pool,
  accionistaId: string,
  desde: string,
  hasta: string
) {
  const rango = [accionistaId, desde, hasta];
  const costoMp = await costoQqMateriaPrima(client, accionistaId);
  const costoPt = await costoQqTerminado(client, accionistaId, costoMp);

  // Mercadería vendida: cada salida de inventario valorizada al costo del PT.
  const salidas = await client.query(
    `SELECT m.created_at, COALESCE(p.name, 'Producto') AS producto,
            m.reference_type, (-m.quantity) AS qq
     FROM inventory_movements m
     LEFT JOIN products p ON p.id = m.product_id
     WHERE m.accionista_id = $1 AND m.quantity < 0
       AND ${SALIDA_POR_VENTA}
       AND m.created_at::date BETWEEN $2 AND $3
     ORDER BY m.created_at DESC`,
    rango
  );
  const mercaderia = salidas.rows.map((r) => {
    const qq = round2(Number(r.qq));
    return {
      fecha: r.created_at,
      concepto: r.producto,
      referencia: r.reference_type || "—",
      cantidad: qq,
      costo_unitario: round2(costoPt),
      monto: round2(qq * costoPt)
    };
  });

  // Combustible de secado: cada corrida de secadora con su gas + diésel.
  const secados = await client.query(
    `SELECT d.created_at, d.filled_at, d.tunnel_number, d.dryer_name,
            l.lot_code, d.gas_costo_total, d.diesel_costo
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     WHERE l.accionista_id = $1 AND d.created_at::date BETWEEN $2 AND $3 AND ${NO_ES_MATRIZ}
     ORDER BY d.created_at DESC`,
    rango
  );
  const combustible = secados.rows.map((r) => {
    const gas = round2(Number(r.gas_costo_total));
    const diesel = round2(Number(r.diesel_costo));
    return {
      fecha: r.filled_at || r.created_at,
      concepto: `${r.dryer_name || `Secadora ${r.tunnel_number ?? ""}`.trim()} · Lote ${r.lot_code || "—"}`,
      referencia: "Gas + Diésel",
      gas,
      diesel,
      monto: round2(gas + diesel)
    };
  });

  return {
    periodo: { desde, hasta },
    costo_qq_terminado: round2(costoPt),
    mercaderia: {
      items: mercaderia,
      total: round2(mercaderia.reduce((s, i) => s + i.monto, 0))
    },
    combustible: {
      items: combustible,
      total: round2(combustible.reduce((s, i) => s + i.monto, 0))
    }
  };
}

// ── BALANCE GENERAL ─────────────────────────────────────────────────────────
export async function getBalanceGeneral(
  client: PoolClient | typeof pool,
  accionistaId: string,
  hasta: string
) {
  const settings = await getSettings(client, accionistaId);
  const caja = await getCajaBancos(client, accionistaId, hasta);
  const inventario = await getInventarioValorizado(client, accionistaId, hasta);
  const activosFijos = await getActivosFijos(client, accionistaId, hasta);

  const porCobrar = await client.query(
    `SELECT COALESCE(SUM(balance), 0) AS v FROM accounts_receivable
     WHERE accionista_id = $1 AND status IN ('CONFIRMED','PARTIAL') AND balance > 0`,
    [accionistaId]
  );
  const anticipos = await client.query(
    `SELECT COALESCE(SUM(balance), 0) AS v FROM farmer_advances
     WHERE accionista_id = $1 AND status IN ('CONFIRMED','PARTIAL') AND balance > 0`,
    [accionistaId]
  );
  const porPagar = await client.query(
    `SELECT COALESCE(SUM(balance), 0) AS v FROM accounts_payable
     WHERE accionista_id = $1 AND status IN ('CONFIRMED','PARTIAL') AND balance > 0`,
    [accionistaId]
  );
  // Fomentos: el capital prestado que falta recuperar de la cartera activa, a la fecha del corte. El interés no entra
  // hasta que se le hace la cuenta al agricultor (ahí se gana); lo que queda en contra pasa a Cuentas por cobrar.
  const fomentos = await client.query(
    `SELECT COALESCE(SUM(GREATEST(COALESCE(e.capital, 0) - COALESCE(p.pagado, 0), 0)), 0) AS v
       FROM fomentos f
       LEFT JOIN LATERAL (SELECT SUM(fe.valor) AS capital FROM fomento_entregas fe
                           WHERE fe.fomento_id = f.id AND fe.fecha <= $2::date) e ON true
       LEFT JOIN LATERAL (SELECT SUM(fp.valor) AS pagado FROM fomento_pagos fp
                           WHERE fp.fomento_id = f.id AND fp.fecha <= $2::date) p ON true
      WHERE f.accionista_id = $1 AND f.status = 'ACTIVOS' AND f.liquidado_at IS NULL`,
    [accionistaId, hasta]
  );

  // Préstamos del banco: el capital que falta pagar (cuotas pendientes). Corriente = lo que vence en los próximos
  // 12 meses desde la fecha del balance; el resto, no corriente. Como las cuentas, con el estado de HOY.
  const prestamos = (await client.query(
    `SELECT COALESCE(sum(q.capital) FILTER (WHERE q.fecha_vencimiento <= ($2::date + INTERVAL '12 months')), 0)::float AS corriente,
            COALESCE(sum(q.capital) FILTER (WHERE q.fecha_vencimiento > ($2::date + INTERVAL '12 months')), 0)::float AS largo
       FROM prestamo_cuotas q JOIN prestamos_bancarios p ON p.id = q.prestamo_id
      WHERE p.accionista_id = $1 AND p.estado = 'VIGENTE' AND q.estado = 'PENDIENTE'`,
    [accionistaId, hasta]
  )).rows[0];

  const cxc = round2(Number(porCobrar.rows[0].v));
  const antic = round2(Number(anticipos.rows[0].v));
  const fomentosPorCobrar = round2(Number(fomentos.rows[0].v));
  const cxp = round2(Number(porPagar.rows[0].v));
  const prestamosCorto = round2(Number(prestamos.corriente));
  const prestamosLargo = round2(Number(prestamos.largo));

  const activoCorriente = round2(caja.total + cxc + antic + fomentosPorCobrar + inventario.total);
  const activoNoCorriente = activosFijos.valor_libros;
  const totalActivo = round2(activoCorriente + activoNoCorriente);
  const pasivoCorriente = round2(cxp + prestamosCorto);
  const totalPasivo = round2(pasivoCorriente + prestamosLargo);

  // El resultado del ejercicio: desde la fecha de corte contable (o desde el
  // inicio del año) hasta la fecha del balance.
  const inicioEjercicio = settings.fecha_inicio_contable
    ? String(settings.fecha_inicio_contable).slice(0, 10)
    : `${new Date(hasta).getFullYear()}-01-01`;
  const resultados = await getEstadoResultados(client, accionistaId, inicioEjercicio, hasta);

  const patrimonioDeclarado = round2(
    settings.capital_social + settings.resultados_acumulados + resultados.utilidad_neta
  );
  // La ecuación contable manda: lo que el activo no explica con el pasivo ni
  // con el patrimonio declarado corresponde a aportes/resultados anteriores a
  // la puesta en marcha del sistema. Se muestra aparte, sin maquillar.
  const ajusteApertura = round2(totalActivo - totalPasivo - patrimonioDeclarado);
  const totalPatrimonio = round2(patrimonioDeclarado + ajusteApertura);

  return {
    fecha: hasta,
    activo: {
      corriente: {
        efectivo: caja.efectivo,
        bancos: caja.bancos,
        cuentas_por_cobrar: cxc,
        anticipos_agricultores: antic,
        fomentos_por_cobrar: fomentosPorCobrar,
        inventario: inventario.total,
        inventario_detalle: inventario,
        total: activoCorriente
      },
      no_corriente: {
        activos_fijos: activosFijos.costo_total,
        depreciacion_acumulada: -activosFijos.depreciacion_acumulada,
        total: activoNoCorriente
      },
      total: totalActivo
    },
    pasivo: {
      corriente: { cuentas_por_pagar: cxp, prestamos_bancarios: prestamosCorto, total: pasivoCorriente },
      no_corriente: { prestamos_bancarios: prestamosLargo, total: prestamosLargo },
      total: totalPasivo
    },
    patrimonio: {
      capital_social: settings.capital_social,
      resultados_acumulados: settings.resultados_acumulados,
      resultado_ejercicio: resultados.utilidad_neta,
      ajuste_apertura: ajusteApertura,
      total: totalPatrimonio
    },
    // Prueba de cuadre: activo = pasivo + patrimonio. Debe dar 0.
    cuadre: round2(totalActivo - (totalPasivo + totalPatrimonio)),
    // Caja e inventario salen A LA FECHA del corte; las cuentas por cobrar/pagar y los anticipos, con el
    // saldo de HOY. Para un cierre de mes exacto, imprime/exporta el balance el último día del mes.
    cuentas_al_dia_de_hoy: hasta < new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }),
    resultados
  };
}

// ── FLUJO DE CAJA ───────────────────────────────────────────────────────────
export async function getFlujoCaja(
  client: PoolClient | typeof pool,
  accionistaId: string,
  desde: string,
  hasta: string
) {
  const r = await client.query(
    `SELECT m.movement, COALESCE(m.category, 'OTROS') AS categoria,
            COALESCE(SUM(m.amount), 0) AS v, COUNT(*) AS n
     FROM cash_movements m
     JOIN cash_registers c ON c.id = m.cash_register_id
     WHERE c.accionista_id = $1 AND m.created_at::date BETWEEN $2 AND $3
     GROUP BY m.movement, COALESCE(m.category, 'OTROS')
     ORDER BY 3 DESC`,
    [accionistaId, desde, hasta]
  );
  const entradas = r.rows.filter((x) => x.movement === "INCOME")
    .map((x) => ({ concepto: x.categoria, valor: round2(Number(x.v)), movimientos: Number(x.n) }));
  const salidas = r.rows.filter((x) => x.movement === "EXPENSE")
    .map((x) => ({ concepto: x.categoria, valor: round2(Number(x.v)), movimientos: Number(x.n) }));

  const totalEntradas = round2(entradas.reduce((s, x) => s + x.valor, 0));
  const totalSalidas = round2(salidas.reduce((s, x) => s + x.valor, 0));
  const caja = await getCajaBancos(client, accionistaId, hasta);

  return {
    periodo: { desde, hasta },
    entradas,
    salidas,
    total_entradas: totalEntradas,
    total_salidas: totalSalidas,
    flujo_neto: round2(totalEntradas - totalSalidas),
    saldo_actual: caja.total,
    efectivo: caja.efectivo,
    bancos: caja.bancos
  };
}

// ── INDICADORES FINANCIEROS ─────────────────────────────────────────────────
export async function getIndicadores(
  client: PoolClient | typeof pool,
  accionistaId: string,
  desde: string,
  hasta: string
) {
  const balance = await getBalanceGeneral(client, accionistaId, hasta);
  const er = await getEstadoResultados(client, accionistaId, desde, hasta);

  const ac = balance.activo.corriente.total;
  const pc = balance.pasivo.corriente.total;
  const inv = balance.activo.corriente.inventario;
  // Sin pasivo corriente no hay deuda que cubrir: los ratios de liquidez no
  // aplican (dividir por 0). Se marca como "sin deuda" y OK (verde), en vez de
  // mostrar 0.00 con alerta ⚠.
  const sinDeuda = pc <= 0;

  return {
    liquidez_corriente: { valor: sinDeuda ? 0 : div(ac, pc), meta: "> 1.5", ok: sinDeuda ? true : div(ac, pc) >= 1.5, sin_deuda: sinDeuda },
    prueba_acida: { valor: sinDeuda ? 0 : div(ac - inv, pc), meta: "> 1.0", ok: sinDeuda ? true : div(ac - inv, pc) >= 1, sin_deuda: sinDeuda },
    capital_trabajo: { valor: round2(ac - pc), meta: "> 0", ok: ac - pc > 0 },
    endeudamiento_pct: {
      valor: balance.activo.total > 0 ? round2((balance.pasivo.total / balance.activo.total) * 100) : 0,
      meta: "< 60%",
      ok: balance.activo.total > 0 ? (balance.pasivo.total / balance.activo.total) * 100 < 60 : true
    },
    margen_bruto_pct: { valor: er.margen_bruto_pct, meta: "> 15%", ok: er.margen_bruto_pct > 15 },
    margen_neto_pct: { valor: er.margen_neto_pct, meta: "> 5%", ok: er.margen_neto_pct > 5 },
    roa_pct: {
      valor: balance.activo.total > 0 ? round2((er.utilidad_neta / balance.activo.total) * 100) : 0,
      meta: "> 5%",
      ok: balance.activo.total > 0 ? (er.utilidad_neta / balance.activo.total) * 100 > 5 : false
    },
    roe_pct: {
      valor: balance.patrimonio.total > 0 ? round2((er.utilidad_neta / balance.patrimonio.total) * 100) : 0,
      meta: "> 10%",
      ok: balance.patrimonio.total > 0 ? (er.utilidad_neta / balance.patrimonio.total) * 100 > 10 : false
    }
  };
}

// ── DASHBOARD EJECUTIVO (todo junto, una sola llamada) ──────────────────────
export async function getDashboardFinanciero(accionistaId: string, desde: string, hasta: string) {
  const [balance, resultados, flujo, indicadores] = await Promise.all([
    getBalanceGeneral(pool, accionistaId, hasta),
    getEstadoResultados(pool, accionistaId, desde, hasta),
    getFlujoCaja(pool, accionistaId, desde, hasta),
    getIndicadores(pool, accionistaId, desde, hasta)
  ]);

  const compras = await pool.query(
    `SELECT COALESCE(SUM(gross_amount), 0) AS v
     FROM liquidations
     WHERE accionista_id = $1 AND status <> 'CANCELLED' AND created_at::date BETWEEN $2 AND $3`,
    [accionistaId, desde, hasta]
  );

  return {
    periodo: { desde, hasta },
    kpis: {
      total_activos: balance.activo.total,
      total_pasivos: balance.pasivo.total,
      patrimonio: balance.patrimonio.total,
      liquidez: indicadores.liquidez_corriente.valor,
      ventas: resultados.ingresos.total,
      compras: round2(Number(compras.rows[0].v)),
      utilidad: resultados.utilidad_neta,
      bancos: flujo.bancos,
      efectivo: flujo.efectivo,
      inventario: balance.activo.corriente.inventario,
      por_cobrar: balance.activo.corriente.cuentas_por_cobrar,
      por_pagar: balance.pasivo.corriente.cuentas_por_pagar,
      flujo_neto: flujo.flujo_neto
    },
    balance,
    resultados,
    flujo,
    indicadores
  };
}
