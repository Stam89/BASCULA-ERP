import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { inTransaction, simular } from "../../db/transaction.js";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { nextCode } from "../../utils/codes.js";
import { nextSequentialLotCode } from "../../utils/lot-code.js";
import { repartirPorPeso } from "../../utils/money.js";
import { groupDryingEntries, isLastActiveDryingTunnel, normalizeDryingOperationType } from "../../utils/drying-groups.js";
import { puedeAnular, requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import {
  createLotProcessReport,
  findStageReportId,
  linkLotProcessReports,
  type ProcessStage
} from "../../utils/process-reports.js";
import { cambiarServicioDeLote } from "../../services/servicio-lote.js";
import { recalcularTotalDeSecado } from "../../services/secado-total.js";
import { upsertCuadrillaSecadoraEntry, autoGenerarPagosCuadrillaDeSecado, getEffectiveCuadrillaActivityByName, moverCuadrillaLlenadoDeTunel } from "./cuadrilla.js";
import { getMatrizId } from "../../services/matriz.js";
import { getRates } from "./labor.js";
import { loteEsMaquila } from "../../utils/maquila.js";
import { diaSecadorSql, esDiaPagableSecador } from "../../utils/secador-workday.js";
import { pesosPorTiempoCompartido } from "../../utils/reparto-combustible.js";
import { fechaEc, hoyEc } from "../../utils/fechas.js";

export const processFlowRouter = Router();

const stageSchema = z.enum(["BASCULA", "SECADO", "TUNEL_1", "TUNEL_2", "TUNEL_3", "PILADO", "RENDIMIENTO", "VENTA"]);

// Los informes parciales pueden guardarse antes de encender el motor. Normaliza
// null/cadena vacía a campo omitido para que PostgreSQL reciba NULL, no "".
const optionalDateTime = z.preprocess(
  (value) => value == null || (typeof value === "string" && value.trim() === "") ? undefined : value,
  z.string().trim().optional()
);

const dryingBodySchema = z.object({
  // Ingresos de materia prima (pesajes de báscula) que forman el lote.
  entry_ids: z.array(z.string().uuid()).min(1),
  // Código del lote: se propone automático, pero se puede escribir otro.
  lot_code: z.string().optional(),
  tunnel_number: z.number().int().min(1).max(3).optional(),
  dry_method: z.enum(["TUNEL", "TENDAL"]).default("TUNEL"),
  // Destino del secado en tendal: A granel (por QQ) o Ensacado (por saco). Define
  // qué tarifa de cuadrilla se aplica.
  tendal_mode: z.enum(["GRANEL", "ENSACADO"]).default("GRANEL"),
  moisture_after: z.number().nonnegative().optional(),
  rice_type: z.enum(["0.11", "CORRIENTE"]).default("0.11"),
  moisture_before: z.number().nonnegative().optional(),
  filled_at: optionalDateTime,
  dry_start_at: optionalDateTime,
  dry_end_at: optionalDateTime,
  finalize: z.boolean().default(false),
  // Gas: se puede usar bombona (por medidor), cilindro (por unidades) o ambos.
  gas_bombona_inicio: z.number().nonnegative().default(0),
  gas_bombona_fin: z.number().nonnegative().default(0),
  gas_cilindro_cantidad: z.number().nonnegative().default(0),
  // Diesel: igual que la bombona, por medidor (fin - inicio).
  diesel_inicio: z.number().nonnegative().default(0),
  diesel_fin: z.number().nonnegative().default(0),
  dryer_name: z.string().optional(),
  // Nombre de la PERSONA que seca (el secador). Se usa en Nómina para pagarle
  // la guardianía + túneles de la semana. dryer_name es la MÁQUINA (Secadora N).
  operator_name: z.string().optional(),
  notes: z.string().optional(),
  // Recepción queda como compatibilidad histórica y para el flujo interno del
  // Tendal. En túneles mecánicos la UI solo captura la botada.
  recepcion_empaque: z.enum(["TULAS", "SACOS"]).default("TULAS"),
  recepcion_sacos: z.number().nonnegative().nullable().optional(),
  botada_empaque: z.enum(["TULAS", "SACOS"]).default("TULAS"),
  botada_sacos: z.number().nonnegative().nullable().optional(),
  // Pago automático de cuadrilla (opcional): quién y qué labor de secadora se
  // paga por este llenado. Si ambos vienen, se genera la entrada en Nómina.
  cuadrilla_worker: z.string().optional(),
  cuadrilla_labor_id: z.string().uuid().optional(),
  // 🤝 Secadora COMPARTIDA (pedido del dueño 2026-10-28): el arroz de otro dueño (o un servicio) se echó en una
  // secadora que ya está secando. Se suma como su propio registro en el mismo túnel (mismas horas y combustible
  // repartido por QQ); al pilar cada registro va por su lado.
  compartir_secadora: z.boolean().default(false),
  created_by: z.string().uuid().optional()
});

const dryingUpdateSchema = z.object({
  rice_type: z.enum(["0.11", "CORRIENTE"]).default("0.11"),
  moisture_before: z.number().nonnegative().optional(),
  filled_at: optionalDateTime,
  dry_start_at: optionalDateTime,
  dry_end_at: optionalDateTime,
  finalize: z.boolean().default(false),
  gas_bombona_inicio: z.number().nonnegative().default(0),
  gas_bombona_fin: z.number().nonnegative().default(0),
  gas_cilindro_cantidad: z.number().nonnegative().default(0),
  // Diesel: igual que la bombona, por medidor (fin - inicio).
  diesel_inicio: z.number().nonnegative().default(0),
  diesel_fin: z.number().nonnegative().default(0),
  dryer_name: z.string().optional(),
  operator_name: z.string().optional(),
  notes: z.string().optional(),
  // Empaque de la Recepción (llenado) y de la Botada (vaciado). Cada uno puede ser
  // Tulas o Sacos; en Sacos, *_sacos = Nº de sacos para el pago por saco. Omitir
  // un campo conserva el valor actual.
  recepcion_empaque: z.enum(["TULAS", "SACOS"]).optional(),
  recepcion_sacos: z.number().nonnegative().nullable().optional(),
  botada_empaque: z.enum(["TULAS", "SACOS"]).optional(),
  botada_sacos: z.number().nonnegative().nullable().optional(),
  // Pago automático de cuadrilla por el vaciado/salida del túnel (opcional).
  cuadrilla_worker: z.string().optional(),
  cuadrilla_labor_id: z.string().uuid().optional()
});

const round2 = (n: number) => Math.round(n * 100) / 100;

// Enrutamiento automático post-secado del cobro de servicio. Cuando un secado
// queda FINALIZADO (COMPLETED) y su lote es 'Solo Servicio de Secado' (SECADO),
// el arroz se seca y se entrega — NO pasa a Producción — así que el cobro del
// secado va DIRECTO a Cuentas por Cobrar de la Matriz. Idempotente: si el
// lote ya tiene su cobro de secado, no hace nada. Los 'Servicio Completo'
// (SECADO_PILADO) NO se cobran aquí: su secado se cobra al pilar; los 'Propios'
// (COMPRA) no generan cobro. Se llama en cada punto donde un secado pasa a
// COMPLETED; se auto-protege leyendo el estado real del reporte.
async function autoCobrarSecadoServicio(client: PoolClient, dryingReportId: string): Promise<void> {
  const r = await client.query(
    `SELECT d.status, d.lot_id, d.dry_method, d.botada_empaque, d.recepcion_empaque, d.recalentado,
            l.lot_code, l.operation_type, l.farmer_id, l.accionista_id,
            COALESCE((SELECT SUM(t.quintals) FROM weighing_tickets t WHERE t.lot_id = l.id), 0)::float AS qq
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     WHERE d.id = $1`,
    [dryingReportId]
  );
  if (!r.rowCount) return;
  const row = r.rows[0];
  // 🔥 Un recalentado no es el secado del lote: se cobra aparte con su tarifa (cobrarRecalentadoServicio).
  if (row.recalentado) { await cobrarRecalentadoServicio(client, dryingReportId); return; }
  if (String(row.status) !== "COMPLETED") return;
  if (String(row.operation_type ?? "").toUpperCase() !== "SECADO") return;

  // Idempotencia: un solo cobro de secado por lote.
  const dup = await client.query(
    "SELECT 1 FROM accounts_receivable WHERE reference_type = 'secado_service' AND reference_id = $1 LIMIT 1",
    [row.lot_id]
  );
  if (dup.rowCount) return;

  const qq = round2(Number(row.qq) || 0);
  if (qq <= 0) return;
  const rates = await getRates(client, row.accionista_id ?? null);
  // Tarifa según el EMPAQUE DE SALIDA del secado: túneles → "Empaque de botada
  // (vaciado)"; Tendal → su modo Granel/Ensacado (vive en recepcion_empaque).
  // SACOS → "Secado En Saco"; TULAS/granel/sin dato → "Secado A Granel".
  // Si la de saco está en 0 se usa la de granel (compatibilidad).
  const esTendal = String(row.dry_method ?? "").toUpperCase() === "TENDAL";
  const empaqueSalida = String((esTendal ? row.recepcion_empaque : row.botada_empaque) ?? "").toUpperCase();
  const enSaco = empaqueSalida === "SACOS";
  const rateGranel = Number(rates.secado_servicio_per_qq ?? 0);
  const rateSaco = Number(rates.secado_servicio_saco_per_qq ?? 0);
  const rate = enSaco && rateSaco > 0 ? rateSaco : rateGranel;
  // Nunca un pago (secador/cuadrilla) sin su cobro al cliente: un 'Solo Secado'
  // sin tarifa de servicio NO se finaliza. El error revierte TODA la transacción
  // del cierre (pagos incluidos), así no queda nada a medias.
  if (rate <= 0) {
    throw new ApiError(400, `No se puede finalizar el lote ${row.lot_code}: es "Solo Servicio de Secado" y la tarifa "${enSaco ? "Secado En Saco" : "Secado A Granel / Directo a Producción"} ($ x QQ)" está en $0. Configúrala en Configuración → Tarifas y Servicios de Planta.`);
  }
  const monto = round2(qq * rate);
  const farmerName = row.farmer_id
    ? ((await client.query("SELECT full_name FROM farmers WHERE id = $1", [row.farmer_id])).rows[0]?.full_name ?? "cliente de servicio")
    : "cliente de servicio";
  // Mismo reference_type 'secado_service' (lo usan la deduplicación del cobro manual
  // y el listado de lotes por cobrar); el ORIGEN Tendal se indica en la descripción.
  const origen = esTendal ? "Servicio de Secado en Tendal" : "Servicio de Secado";
  const modalidad = enSaco ? "en saco" : "a granel";
  const desc = `${origen} (${modalidad}) - Lote ${row.lot_code} (${qq} QQ × $${rate}) - ${farmerName}`;
  const matrizId = await getMatrizId(client);
  await client.query(
    `INSERT INTO accounts_receivable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, $2, 'secado_service', $3, $4, $5, $5, 'CONFIRMED')`,
    [matrizId, row.farmer_id ?? null, row.lot_id, desc, monto]
  );
}

// Formatea un instante a "DD/MM/YYYY HH:MM" (hora local del server) para el
// detalle del pago del secador. Devuelve "" si no hay fecha.
function fmtInicio(value: unknown): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// AUTOMATIZACIÓN NÓMINA · SECADOR. Genera/actualiza AUTOMÁTICAMENTE el pago del
// operador ('Secador', ej. MARGARO) en worker_payments (Nómina → Pagos
// pendientes), consolidando en UN SOLO registro por empleado y DÍA (guardianía +
// $/túnel × túneles que ya encendieron). El pago nace al guardar la hora de
// inicio; no espera al cierre, porque el trabajo del secador ya comenzó.
// REGLA #1 (pilotaje): la jornada se registra desde que el secado INICIA (se
// guarda la hora de inicio), no solo al finalizar. Al iniciar queda la guardianía
// del día y cada túnel iniciado suma su $/túnel al MISMO registro. Encender
// otra máquina el mismo día no duplica la guardianía.
// REUBICAR: si se corrige la fecha (o el secador) de una corrida ya iniciada, la
// fila PENDIENTE que quedó huérfana se MUEVE al nuevo día/secador (conserva sus
// descuentos) en vez de crear otra → nunca un jornal duplicado.
// ANCLA TEMPORAL: la fecha de llenado/INICIO — nunca la de fin. Si ya fue PAGADO
// no se toca. Corre DENTRO de la transacción del guardado/finalize.
export async function autoGenerarPagoSecador(client: PoolClient, dryingReportId: string): Promise<void> {
  const r = await client.query(
    `SELECT d.status, d.operator_name, d.filled_at, d.dry_start_at, d.created_at, l.accionista_id,
            ${diaSecadorSql("d.")} AS work_date
     FROM drying_tunnel_reports d
     LEFT JOIN lots l ON l.id = d.lot_id
     WHERE d.id = $1`,
    [dryingReportId]
  );
  if (!r.rowCount) return;
  const rep = r.rows[0];
  // Regla #1: basta con que el secado haya INICIADO (hora de inicio guardada).
  if (String(rep.status) !== "COMPLETED" && rep.dry_start_at == null) return;
  const worker = String(rep.operator_name ?? "").trim();
  if (!worker) return; // sin secador asignado: no hay a quién pagar.
  const workDate = toDateOnly(rep.work_date) ?? hoyEc();

  // El dueño cubre guardianía y secado los sábados y domingos. El reporte y el
  // proceso industrial se conservan intactos; únicamente se impide la nómina.
  // Si una corrección vuelve a ejecutar la automatización, limpia cualquier fila
  // automática PENDIENTE que una versión anterior hubiera creado ese fin de semana.
  if (!esDiaPagableSecador(workDate)) {
    await client.query(
      `DELETE FROM worker_payments
        WHERE worker_role = 'SECADOR'
          AND work_date = $1::date
          AND status = 'PENDING'
          AND reference_type = 'drying_report'`,
      [workDate]
    );
    return;
  }

  // Túneles físicos distintos que YA INICIARON ese día (por la hora de inicio)
  // con el mismo secador. Una carga mixta puede crear varios reportes para
  // un mismo túnel, por eso se usa DISTINCT y nunca se paga doble ese túnel.
  const t = await client.query(
    `SELECT COUNT(DISTINCT tunnel_number)::int AS tunnels
     FROM drying_tunnel_reports
     WHERE dry_start_at IS NOT NULL
       AND COALESCE(dry_method, 'TUNEL') = 'TUNEL'
       AND tunnel_number IS NOT NULL
       AND btrim(COALESCE(operator_name, '')) = $1
       AND ${diaSecadorSql()} = $2::date`,
    [worker, workDate]
  );
  const tunnels = Number(t.rows[0]?.tunnels ?? 0);

  const rates = await getRates(client, rep.accionista_id ?? null);
  const guardiania = Number(rates.secador_guardiania ?? 0);
  const perTunel = Number(rates.secador_per_tunel ?? 0);
  const base = round2(guardiania + perTunel * tunnels);

  const inicio = fmtInicio(rep.dry_start_at ?? rep.filled_at ?? rep.created_at);
  const notes = `Secado - Inicio: ${inicio || workDate} · Guardianía${tunnels ? ` + ${tunnels} túnel(es) iniciado(s)` : ""}`;

  // Filas HUÉRFANAS que pertenecen a este secador+día: PENDIENTES, cuyo propio
  // (secador, día) ya no tiene ningún túnel iniciado/finalizado, y cuyo reporte
  // de referencia AHORA vive en este secador+día. Aparecen al corregir la fecha
  // o el secador de una corrida ya iniciada. Nunca se toca una fila con respaldo.
  const orphans = await client.query(
    `SELECT wp.id, wp.discount::float AS discount
       FROM worker_payments wp
       JOIN drying_tunnel_reports ref ON ref.id = wp.reference_id
      WHERE wp.worker_role = 'SECADOR'
        AND wp.status = 'PENDING'
        AND wp.reference_type = 'drying_report'
        AND btrim(COALESCE(ref.operator_name, '')) = $1
        AND ${diaSecadorSql("ref.")} = $2::date
        AND NOT (btrim(wp.worker_name) = $1 AND wp.work_date = $2::date)
        AND NOT EXISTS (
          SELECT 1 FROM drying_tunnel_reports b
           WHERE btrim(COALESCE(b.operator_name, '')) = btrim(wp.worker_name)
             AND ${diaSecadorSql("b.")} = wp.work_date
             AND (b.status = 'COMPLETED' OR b.dry_start_at IS NOT NULL)
        )
      ORDER BY wp.created_at ASC`,
    [worker, workDate]
  );
  const orphanIds = orphans.rows.map((o: { id: string }) => o.id);
  const orphanDiscount = orphans.rows.reduce((s: number, o: { discount: number }) => s + Number(o.discount ?? 0), 0);

  // Upsert por (SECADOR, worker, work_date): un solo registro diario por empleado.
  const existing = await client.query(
    "SELECT id, status, discount::float AS discount FROM worker_payments WHERE worker_role = 'SECADOR' AND btrim(worker_name) = $1 AND work_date = $2::date ORDER BY created_at ASC LIMIT 1",
    [worker, workDate]
  );
  if (existing.rowCount) {
    if (String(existing.rows[0].status) === "PAID") return; // ya pagado: no se modifica.
    // Fusiona las huérfanas en la fila del día (sus descuentos se conservan).
    const discount = round2(Number(existing.rows[0].discount ?? 0) + orphanDiscount);
    if (orphanIds.length) await client.query("DELETE FROM worker_payments WHERE id = ANY($1::uuid[])", [orphanIds]);
    await client.query(
      `UPDATE worker_payments
         SET tunnels = $2, base_amount = $3, discount = $4, net_amount = $5, notes = $6, reference_type = 'drying_report', reference_id = $7
       WHERE id = $1`,
      [existing.rows[0].id, tunnels, base, discount, round2(base - discount), notes, dryingReportId]
    );
    return;
  }
  if (orphanIds.length) {
    // REUBICAR: la primera huérfana se mueve a este secador+día; el resto se
    // fusiona en ella. Así se conserva el registro (y sus descuentos) sin duplicar.
    const [keepId, ...restIds] = orphanIds;
    if (restIds.length) await client.query("DELETE FROM worker_payments WHERE id = ANY($1::uuid[])", [restIds]);
    const discount = round2(orphanDiscount);
    await client.query(
      `UPDATE worker_payments
         SET worker_name = $2, work_date = $3::date, tunnels = $4, base_amount = $5, discount = $6, net_amount = $7,
             notes = $8, reference_type = 'drying_report', reference_id = $9
       WHERE id = $1`,
      [keepId, worker, workDate, tunnels, base, discount, round2(base - discount), notes, dryingReportId]
    );
    return;
  }
  await client.query(
    `INSERT INTO worker_payments (worker_role, worker_name, work_date, tunnels, base_amount, net_amount, status, notes, reference_type, reference_id)
     VALUES ('SECADOR', $1, $2::date, $3, $4, $4, 'PENDING', $5, 'drying_report', $6)`,
    [worker, workDate, tunnels, base, notes, dryingReportId]
  );
}

// Vuelve a contar la jornada del secador de los (secador, día) dados con un secado que siga en ese día (iniciado o
// finalizado). Se usa cuando una corrida se cambia de fecha o de secador: el día que deja tenía contados sus túneles.
async function recontarJornadasSecador(client: PoolClient, dias: Array<{ worker: string; dia: unknown }>): Promise<void> {
  for (const d of dias) {
    if (!d.worker) continue;
    const ref = (await client.query(
      `SELECT id FROM drying_tunnel_reports
        WHERE btrim(COALESCE(operator_name, '')) = $1 AND ${diaSecadorSql()} = $2::date
          AND (status = 'COMPLETED' OR dry_start_at IS NOT NULL) AND COALESCE(dry_method, 'TUNEL') = 'TUNEL'
        ORDER BY created_at LIMIT 1`,
      [d.worker, toDateOnly(d.dia)]
    )).rows[0];
    if (ref) await autoGenerarPagoSecador(client, String(ref.id));
  }
}

// Devuelve YYYY-MM-DD de un valor que puede venir como Date (de la BD) o string
// (del body), o null si no hay fecha válida. Para fechar la nómina de cuadrilla.
function toDateOnly(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : fechaEc(value);
  const s = String(value).trim();
  // Una hora con zona («…T02:30:00Z») es de noche en Ecuador: el día es el de aquí, no el de Greenwich.
  if (/T.*(Z|[+-]\d{2}(:?\d{2})?)$/.test(s) && !Number.isNaN(new Date(s).getTime())) return fechaEc(new Date(s));
  return s ? s.slice(0, 10) : null;
}

// Motor 1 mueve las Secadoras 1 y 2; Motor 2 la Secadora 3. El combustible se
// registra por motor (el medidor es del motor, no de cada secadora).
function motorDeSecadora(dryerName: string | null | undefined): number {
  return String(dryerName ?? "").includes("3") ? 2 : 1;
}
/**
 * Lo consumido en un medidor: INICIO − FIN. El medidor marca el nivel que
 * queda, así que baja a medida que se consume (ej: 50 → 39.99 = 10.01 usado).
 */
const consumoMedidor = (inicio: number, fin: number) => Math.max(0, Number(inicio) - Number(fin));

/**
 * Calcula el combustible del secado (gas y diesel) con los precios fijos de
 * Configuración → Tarifas. El costo nunca se acepta del formulario: siempre se
 * recalcula aquí, así nadie puede alterarlo.
 */
async function calcularCombustible(
  client: PoolClient,
  input: {
    gas_bombona_inicio: number; gas_bombona_fin: number; gas_cilindro_cantidad: number;
    diesel_inicio: number; diesel_fin: number;
  }
) {
  const r = await client.query(
    `SELECT COALESCE(precio_gas_bombona,0) bombona, COALESCE(precio_gas_cilindro,0) cilindro,
            COALESCE(precio_diesel,0) diesel, COALESCE(gas_bombona_kg_por_punto, 10) kg_por_punto
     FROM labor_rates WHERE socio_id IS NULL LIMIT 1`
  );
  // Bombona: el medidor marca % del tanque; cada 1% son `kgPorPunto` kg (10) y el precio es por kg (0.334).
  const kgPorPunto = Number(r.rows[0]?.kg_por_punto ?? 10) || 10;
  const precioBombona = Number(r.rows[0]?.bombona ?? 0);
  const precioCilindro = Number(r.rows[0]?.cilindro ?? 0);
  const precioDiesel = Number(r.rows[0]?.diesel ?? 0);

  const bombonaTotal = consumoMedidor(input.gas_bombona_inicio, input.gas_bombona_fin);
  const bombonaCosto = round2(bombonaTotal * kgPorPunto * precioBombona);
  const cilindroCosto = round2(Number(input.gas_cilindro_cantidad) * precioCilindro);
  const dieselTotal = consumoMedidor(input.diesel_inicio, input.diesel_fin);
  const dieselCosto = round2(dieselTotal * precioDiesel);

  return {
    precioBombona, precioCilindro, precioDiesel, kgPorPunto,
    bombonaTotal, bombonaCosto, cilindroCosto,
    dieselTotal, dieselCosto,
    // El gas total del secado es la suma de lo que se haya usado.
    costoTotal: round2(bombonaCosto + cilindroCosto),
    gasUsado: bombonaTotal + Number(input.gas_cilindro_cantidad)
  };
}

// Ingresos de materia prima disponibles para formar un lote en la secadora:
// pesajes del accionista activo que todavía no pertenecen a ningún lote.
processFlowRouter.get("/drying/available-lots", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(
    `SELECT w.id, w.ticket_number, w.rice_type, w.is_maquila, w.operation_type, w.accionista_id,
            w.net_weight, w.qualification, w.quintals, w.created_at,
            f.full_name AS farmer_name,
            -- Número que ve el usuario: el del ticket de la app de báscula.
            m.raw_payload->>'numeroTicket' AS numero_bascula
     FROM weighing_tickets w
     LEFT JOIN farmers f ON f.id = w.farmer_id
     LEFT JOIN mobile_synced_tickets m ON m.weighing_ticket_id = w.id
     WHERE w.quintals IS NOT NULL AND w.quintals > 0
       AND w.lot_id IS NULL
       -- Los servicios (secado / secado+pilado) son siempre de la Matriz: salen también desde otro socio para
       -- poder echarlos en una secadora que ya está en uso (pedido del dueño 2026-11-14). El dueño del registro
       -- lo pone el propio ticket al guardar, no el socio activo.
       AND (w.accionista_id = $1 OR COALESCE(w.operation_type, CASE WHEN w.is_maquila THEN 'SECADO_PILADO' ELSE 'COMPRA' END) <> 'COMPRA')
       -- 'Solo Servicio de Pilada' ya viene seco: NO pasa por secadoras.
       AND COALESCE(w.operation_type, 'COMPRA') <> 'PILADO'
       AND NOT EXISTS (
         SELECT 1 FROM drying_tunnel_report_lots used
         WHERE used.weighing_ticket_id = w.id
       )
     ORDER BY w.created_at DESC
     LIMIT 500`,
    [accionistaId]
  );
  res.json(result.rows);
}));

// Túneles ocupados (secados en curso): el frontend los bloquea en el
// formulario de llenado. Si un túnel está en uso por CUALQUIER accionista
// (incluyendo el activo), se bloquea: un túnel solo puede tener un secado
// activo a la vez. Esto aplica para TODOS los accionistas.
processFlowRouter.get("/drying/tunnels-status", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT d.tunnel_number,
            COALESCE(a.name, 'servicio de pilado/maquila') AS accionista_name,
            d.id, l.accionista_id, d.total_quintals::float AS total_quintals, d.dry_start_at, d.dry_end_at,
            (COALESCE(l.operation_type, CASE WHEN l.is_maquila THEN 'SECADO_PILADO' ELSE 'COMPRA' END) <> 'COMPRA') AS es_servicio
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     LEFT JOIN accionistas a ON a.id = l.accionista_id
     WHERE d.status = 'IN_PROGRESS'
     ORDER BY d.tunnel_number, d.created_at DESC`
  );
  res.json(result.rows);
}));

// Secados del accionista activo: cada uno ve solo sus propios túneles.
processFlowRouter.get("/drying/reports", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(
    `SELECT d.*,
            EXISTS (
              SELECT 1 FROM processing_batches b WHERE (b.drying_report_id = d.id OR b.id IN (SELECT jl.processing_batch_id FROM processing_batch_drying_lots jl WHERE jl.drying_report_id = d.id)) AND b.finished_at IS NOT NULL
            ) AS is_processed,
            -- Ya tiene un "Proceso guardado (en curso)": borrador en milling_drafts
            -- o un batch abierto (sin finalizar). Se usa para SACARLO del selector de
            -- "Secadora desde Secadoras" y evitar duplicar producción. Al borrar el
            -- borrador (o anular el batch), vuelve a aparecer automáticamente.
            (EXISTS (
              SELECT 1 FROM milling_drafts md WHERE md.drying_report_id = d.id
            ) OR EXISTS (
              SELECT 1 FROM processing_batches b2 WHERE (b2.drying_report_id = d.id OR b2.id IN (SELECT jl.processing_batch_id FROM processing_batch_drying_lots jl WHERE jl.drying_report_id = d.id)) AND b2.finished_at IS NULL AND b2.status <> 'CANCELLED'
            )) AS has_draft,
            -- Tipo del LOTE PRINCIPAL del secado (el que se pila): fuente de la
            -- herencia "¿es Servicio de Pilada (maquila)?" en Producción.
            (SELECT lp.operation_type FROM lots lp WHERE lp.id = d.lot_id) AS lot_operation_type,
            l.lot_code AS lote_codigo, l.saldo_inicial AS lote_saldo_inicial,
            -- 🔥 El secado original tiene un recalentado sin terminar: su arroz está en el túnel/tendal, no se pila todavía.
            EXISTS (SELECT 1 FROM drying_tunnel_reports rr WHERE rr.recalentado AND rr.lot_id = d.lot_id AND rr.status = 'IN_PROGRESS') AS en_recalentado,
            (SELECT lp.is_maquila FROM lots lp WHERE lp.id = d.lot_id) AS lot_is_maquila,
            COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'lot_id', dl.lot_id, 'weighing_ticket_id', dl.weighing_ticket_id,
                  'lot_code', dl.lot_code,
                  'farmer_name', dl.farmer_name,
                  'net_weight_kg', dl.net_weight_kg,
                  'quintals', dl.quintals,
                  'is_maquila', COALESCE(ml.is_maquila, false),
                  'operation_type', COALESCE(ml.operation_type, 'COMPRA')
                )
                ORDER BY dl.created_at ASC
              ) FILTER (WHERE dl.lot_id IS NOT NULL),
              '[]'::jsonb
            ) AS lots
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     -- 🔥 Un recalentado muestra los pesos de su secado original (no tiene pesos propios).
     LEFT JOIN drying_tunnel_report_lots dl ON dl.drying_report_id = COALESCE(d.recalentado_de, d.id)
     LEFT JOIN lots ml ON ml.id = dl.lot_id
     WHERE l.accionista_id = $1
     GROUP BY d.id, l.id
     ORDER BY d.created_at DESC
     LIMIT 100`,
    [accionistaId]
  );
  // Herencia desde Báscula: Producción ya NO pregunta si es maquila; lo recibe.
  // es_maquila_mixto avisa si la secadora mezcla lotes propios y de servicio.
  res.json(result.rows.map((row) => {
    if (row.recalentado && Array.isArray(row.lots) && !row.lots.length) {
      // Recalentado de un lote sin secado (saldo inicial, solo pilada): se muestra el lote mismo.
      row.lots = [{ lot_id: row.lot_id, weighing_ticket_id: null, lot_code: row.lote_codigo, farmer_name: row.lote_saldo_inicial ? "Saldo inicial" : null,
        net_weight_kg: row.input_weight_kg, quintals: row.total_quintals, is_maquila: Boolean(row.lot_is_maquila), operation_type: row.lot_operation_type ?? "COMPRA" }];
    }
    const lots = Array.isArray(row.lots) ? (row.lots as Array<{ operation_type?: string; is_maquila?: boolean }>) : [];
    const tipos = new Set(lots.map((lot) => loteEsMaquila(lot)));
    return {
      ...row,
      es_maquila: loteEsMaquila({ operation_type: row.lot_operation_type, is_maquila: row.lot_is_maquila }),
      es_maquila_mixto: tipos.size > 1
    };
  }));
}));

// Secados activos (sin finalizar) de un motor, de TODOS los accionistas: el
// motor es compartido y puede estar secando lotes de socios distintos a la vez.
// Secados del motor que todavía esperan que se les cargue el combustible: los de
// la ÚLTIMA corrida (misma fecha de llenado) sin combustible asignado. Incluye
// los ya finalizados: el motor mueve las dos secadoras y puede que terminen en
// momentos distintos, pero el combustible se reparte entre ambas al cerrar.
const SECADOS_PENDIENTES_COMBUSTIBLE = `
  d.motor_number = $1 AND d.motor_fuel_id IS NULL`;

processFlowRouter.get("/drying/motor/:motor/active", asyncRoute(async (req, res) => {

  const motor = Number(req.params.motor);
  if (motor !== 1 && motor !== 2) throw new ApiError(400, "Motor inválido");
  const result = await pool.query(
    `SELECT d.id, d.tunnel_number, d.dryer_name, d.total_quintals, d.rice_type, d.status, d.operator_name,
            d.dry_start_at, d.dry_end_at, d.filled_at,
            l.lot_code, a.name AS accionista_name
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     LEFT JOIN accionistas a ON a.id = l.accionista_id
     WHERE ${SECADOS_PENDIENTES_COMBUSTIBLE}
     ORDER BY d.dryer_name, d.created_at`,
    [motor]
  );
  res.json(result.rows);
}));

// Aplica una MISMA fecha de llenado, hora de inicio y secador a TODOS los túneles
// activos de un motor (la corrida en curso), en un solo paso. Evita entrar túnel
// por túnel y desfasar las fechas. NO toca los tickets de báscula ni cantidades:
// solo unifica los metadatos operativos. Re-fecha la nómina de cuadrilla ligada.
processFlowRouter.post("/drying/motor/:motor/sync-run", asyncRoute(async (req, res) => {
  const motor = Number(req.params.motor);
  if (motor !== 1 && motor !== 2) throw new ApiError(400, "Motor inválido");
  const body = z.object({
    filled_at: z.string().optional(),
    dry_start_at: z.string().optional(),
    operator_name: z.string().optional()
  }).parse(req.body);

  const filledAt = (body.filled_at ?? "").slice(0, 10) || null;
  const dryStartAt = body.dry_start_at?.trim() || null;
  const operator = body.operator_name !== undefined ? (body.operator_name.trim() || null) : null;

  const result = await inTransaction(async (client) => {
    // Secador y día de la jornada ANTES del cambio: si la corrida se pasa a otro día, el día de antes se vuelve a
    // contar (p. ej. el 27 quedaba con 3 secadoras aunque la 3 ya era del 28).
    const diasAntes = (await client.query(
      `SELECT DISTINCT btrim(COALESCE(operator_name, '')) AS worker, ${diaSecadorSql()} AS dia
         FROM drying_tunnel_reports WHERE motor_number = $1 AND motor_fuel_id IS NULL
       UNION
       SELECT DISTINCT btrim(wp.worker_name), wp.work_date
         FROM worker_payments wp JOIN drying_tunnel_reports d ON d.id = wp.reference_id
        WHERE wp.worker_role = 'SECADOR' AND wp.status = 'PENDING' AND wp.reference_type = 'drying_report'
          AND d.motor_number = $1 AND d.motor_fuel_id IS NULL`,
      [motor]
    )).rows;
    // Los túneles de la corrida (mismo motor, combustible aún no cerrado).
    const updated = await client.query(
      `UPDATE drying_tunnel_reports d SET
         filled_at = COALESCE($2::date, d.filled_at),
         dry_start_at = COALESCE($3::timestamptz, d.dry_start_at),
         operator_name = COALESCE($4, d.operator_name),
         drying_hours = CASE
           WHEN d.dry_end_at IS NOT NULL AND COALESCE($3::timestamptz, d.dry_start_at) IS NOT NULL
           THEN GREATEST(0, EXTRACT(EPOCH FROM (d.dry_end_at - COALESCE($3::timestamptz, d.dry_start_at))) / 3600.0)
           ELSE d.drying_hours END
       WHERE d.motor_number = $1 AND d.motor_fuel_id IS NULL
       RETURNING d.id, d.filled_at`,
      [motor, filledAt, dryStartAt, operator]
    );
    if (!updated.rowCount) throw new ApiError(409, "El motor no tiene túneles activos para sincronizar.");

    // Alinea la nómina de cuadrilla autogenerada con la fecha oficial de la corrida.
    let refechados = 0;
    if (filledAt) {
      const ids = updated.rows.map((r) => r.id);
      const cuad = await client.query(
        `UPDATE cuadrilla_entries SET work_date = $2::date
         WHERE origen = 'SECADORA' AND referencia_id = ANY($1::uuid[])`,
        [ids, filledAt]
      );
      refechados = cuad.rowCount ?? 0;
    }
    // Regla #1: la jornada del Secador sigue a la corrida. Registra la jornada si
    // aquí se fijó la hora de inicio, y REUBICA la fila pendiente si se corrigió la
    // fecha o el secador (idempotente: un solo registro por secador y día).
    for (const row of updated.rows) await autoGenerarPagoSecador(client, row.id);
    await recontarJornadasSecador(client, diasAntes);
    return { sincronizados: updated.rowCount, cuadrilla_refechada: refechados };
  });

  res.json(result);
}));

// Corrige el TIPO DE SERVICIO de un lote (operation_type) desde la Secadora,
// cuando se ingresó mal en Báscula. Solo los 3 valores del negocio. Ajusta en
// espejo is_maquila/ownership del lote y del ticket de báscula, para que el
// ruteo al FINALIZAR (autoCobrarSecadoServicio + Producción) lea el valor nuevo:
//   · SECADO         → genera CxC de secado, NO va a Producción.
//   · SECADO_PILADO  → NO cobra secado (se cobra al pilar), habilita Producción.
//   · COMPRA         → propio: sin CxC de servicio, va a Producción.
// Se bloquea si el lote ya fue PROCESADO (pilado cerrado) para no descuadrar CxC.
processFlowRouter.patch("/lots/:lotId/service-type", asyncRoute(async (req, res) => {
  const body = z.object({
    operation_type: z.enum(["SECADO", "SECADO_PILADO", "COMPRA"])
  }).parse(req.body);
  const lotId = String(req.params.lotId);
  const user = (req as AuthenticatedRequest).user;
  const out = await inTransaction(async (client) => {
    // Con el secado ya terminado es una corrección: va por /cambiar-servicio, con la clave del administrador.
    const secados = (await client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE d.status <> 'COMPLETED')::int AS abiertos FROM drying_tunnel_reports d
        WHERE d.lot_id = $1 OR EXISTS (SELECT 1 FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id AND x.lot_id = $1)`, [lotId]
    )).rows[0];
    if (secados.n > 0 && secados.abiertos === 0) throw new ApiError(409, "Ese secado ya terminó: cámbialo con «🔁 Cambiar el servicio» (Secadoras).");
    const r = await cambiarServicioDeLote(client, lotId, body.operation_type, { id: user?.id, nombre: user?.name ?? user?.username });
    res.locals.auditResumen = `🔁 Lote ${r.lot_code}: ${r.antes} → ${r.operation_type}`;
    return { id: lotId, ...r, is_maquila: r.operation_type !== "COMPRA", ownership: r.operation_type === "COMPRA" ? "OWNED" : "MAQUILA" };
  });

  res.json(out);
}));

// 🔁 «Pasar a servicio completo» (pedido del dueño 2026-11-09): el cliente pidió SOLO SECADO, el secado ya se
// finalizó (y ya se le cobró) y después decide que también se le pile. Desde la secadora en proceso basta el selector
// de arriba; aquí va el caso ya secado:
//   · El cobro del secado se anula si no tiene abonos. Si ya abonó, el cobro queda en lo abonado (pagado) y ese valor
//     se le descuenta al cobrar la pilada (ver «creditoSecadoDelLote» en processing.ts): no se le cobra dos veces.
//   · El lote pasa a SECADO_PILADO (servicio completo) y aparece en Producción para pilarlo.
// Solo el administrador. Se bloquea si el lote ya se piló o no tiene un secado finalizado.
processFlowRouter.get("/solo-secado/convertibles", asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT l.id AS lot_id, l.lot_code, f.full_name AS farmer_name,
            d.id AS drying_report_id, d.tunnel_number, d.dryer_name, d.dry_method,
            d.total_quintals::float AS quintales, d.dry_end_at,
            COALESCE(ar.monto, 0)::float AS cobro_secado, COALESCE(ar.abonado, 0)::float AS abonado
       FROM lots l
       LEFT JOIN farmers f ON f.id = l.farmer_id
       JOIN LATERAL (
         SELECT d.* FROM drying_tunnel_reports d
          WHERE d.status = 'COMPLETED' AND COALESCE(d.apartado_arianos, false) = false
            AND (d.lot_id = l.id OR EXISTS (SELECT 1 FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id AND x.lot_id = l.id))
          ORDER BY d.created_at DESC LIMIT 1
       ) d ON true
       LEFT JOIN LATERAL (
         SELECT SUM(a.amount) AS monto, SUM(a.amount - a.balance) AS abonado FROM accounts_receivable a
          WHERE a.reference_type = 'secado_service' AND a.reference_id = l.id AND a.status <> 'CANCELLED'
       ) ar ON true
      WHERE upper(COALESCE(l.operation_type, '')) = 'SECADO'
        AND l.status NOT IN ('PROCESSED', 'LIQUIDATED', 'CLOSED', 'CANCELLED')
        AND NOT EXISTS (SELECT 1 FROM processing_batches b WHERE b.lot_id = l.id AND b.status <> 'CANCELLED')
      ORDER BY d.dry_end_at DESC NULLS LAST
      LIMIT 200`
  );
  res.json(r.rows);
}));

processFlowRouter.post("/lots/:lotId/servicio-completo", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const lotId = String(req.params.lotId);
  const user = (req as AuthenticatedRequest).user;
  const out = await inTransaction(async (client) => {
    const lot = (await client.query("SELECT id, lot_code, operation_type, status FROM lots WHERE id = $1 FOR UPDATE", [lotId])).rows[0];
    if (!lot) throw new ApiError(404, "Lote no encontrado");
    if (String(lot.operation_type ?? "").toUpperCase() !== "SECADO") {
      throw new ApiError(409, `El lote ${lot.lot_code} no es de «Solo secado»: no hay nada que cambiar.`);
    }
    const pilado = await client.query("SELECT 1 FROM processing_batches WHERE lot_id = $1 AND status <> 'CANCELLED' LIMIT 1", [lotId]);
    if (pilado.rowCount || ["PROCESSED", "LIQUIDATED", "CLOSED", "CANCELLED"].includes(String(lot.status))) {
      throw new ApiError(409, `El lote ${lot.lot_code} ya entró a Producción: no se puede cambiar el servicio.`);
    }
    const seco = await client.query(
      `SELECT 1 FROM drying_tunnel_reports d
        WHERE d.status = 'COMPLETED'
          AND (d.lot_id = $1 OR EXISTS (SELECT 1 FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id AND x.lot_id = $1))
        LIMIT 1`, [lotId]);
    if (!seco.rowCount) {
      throw new ApiError(409, `El lote ${lot.lot_code} todavía no termina de secarse: cámbialo con el tipo de servicio en la tarjeta de la secadora.`);
    }

    const fecha = new Date().toLocaleString("es-EC", { timeZone: "America/Guayaquil", day: "2-digit", month: "2-digit", year: "numeric" });
    const quien = user?.name ?? user?.username ?? "admin";
    const cobros = (await client.query(
      `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
        WHERE reference_type = 'secado_service' AND reference_id = $1 AND status <> 'CANCELLED' FOR UPDATE`, [lotId]
    )).rows as Array<{ id: string; amount: number; balance: number }>;
    let anulado = 0;
    let abonado = 0;
    for (const c of cobros) {
      const pagado = Math.round((c.amount - c.balance) * 100) / 100;
      if (pagado < 0.005) {
        // Sin abonos: el cobro del secado desaparece (al pilar se cobra el servicio completo, que ya incluye el secado).
        await client.query("DELETE FROM accounts_receivable WHERE id = $1", [c.id]);
        anulado += c.amount;
      } else {
        // Con abonos: queda en lo abonado (saldado) y ese valor se descuenta del cobro de la pilada.
        await client.query(
          `UPDATE accounts_receivable
              SET amount = $2, balance = 0, status = 'PAID',
                  description = left(description || $3, 1000)
            WHERE id = $1`,
          [c.id, pagado, ` · [Pasó a servicio completo el ${fecha} (${quien}): queda en lo abonado, $${pagado.toFixed(2)}, que se descuenta del cobro de la pilada]`]
        );
        anulado += c.balance;
        abonado += pagado;
      }
    }

    await client.query("UPDATE lots SET operation_type = 'SECADO_PILADO', is_maquila = true, ownership = 'MAQUILA' WHERE id = $1", [lotId]);
    await client.query("UPDATE weighing_tickets SET operation_type = 'SECADO_PILADO', is_maquila = true WHERE lot_id = $1", [lotId]);
    return { lot_code: lot.lot_code, operation_type: "SECADO_PILADO", cobro_anulado: Math.round(anulado * 100) / 100, abonado: Math.round(abonado * 100) / 100 };
  });
  res.json(out);
}));

// 🔁 CAMBIAR EL SERVICIO de un arroz ya seco (2026-12-17, JOSE PIZA #609 entró como compra y era servicio de pilada):
// compra ↔ servicio completo ↔ solo secado, mientras no se haya pilado ni liquidado.
processFlowRouter.get("/lotes-secos/servicio", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT l.id AS lot_id, l.lot_code, upper(COALESCE(l.operation_type, 'COMPRA')) AS operation_type, l.rice_type,
            (SELECT string_agg(DISTINCT f.full_name, ', ') FROM weighing_tickets t JOIN farmers f ON f.id = t.farmer_id WHERE t.lot_id = l.id) AS personas,
            (SELECT count(DISTINCT t.farmer_id)::int FROM weighing_tickets t WHERE t.lot_id = l.id) AS n_personas,
            d.tunnel_number, d.dryer_name, d.dry_method, d.total_quintals::float AS quintales, d.dry_end_at,
            COALESCE(ar.monto, 0)::float AS cobro_secado, COALESCE(ar.abonado, 0)::float AS abonado
       FROM lots l
       JOIN LATERAL (
         SELECT d.* FROM drying_tunnel_reports d
          WHERE d.status = 'COMPLETED' AND COALESCE(d.apartado_arianos, false) = false
            AND (d.lot_id = l.id OR EXISTS (SELECT 1 FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id AND x.lot_id = l.id))
          ORDER BY d.created_at DESC LIMIT 1
       ) d ON true
       LEFT JOIN LATERAL (
         SELECT SUM(a.amount) AS monto, SUM(a.amount - a.balance) AS abonado FROM accounts_receivable a
          WHERE a.reference_type = 'secado_service' AND a.reference_id = l.id AND a.status <> 'CANCELLED'
       ) ar ON true
      WHERE l.accionista_id = $1 AND NOT COALESCE(l.saldo_inicial, false)
        AND l.status NOT IN ('PROCESSED', 'LIQUIDATED', 'CLOSED', 'CANCELLED')
        AND NOT EXISTS (SELECT 1 FROM liquidations q WHERE q.status <> 'CANCELLED'
                          AND (q.lot_id = l.id OR q.weighing_ticket_id IN (SELECT t.id FROM weighing_tickets t WHERE t.lot_id = l.id)))
        AND NOT EXISTS (SELECT 1 FROM processing_batches b WHERE b.status <> 'CANCELLED'
                          AND (b.lot_id = l.id OR b.id IN (SELECT x.processing_batch_id FROM processing_batch_drying_lots x WHERE x.lot_id = l.id)))
      ORDER BY d.dry_end_at DESC NULLS LAST
      LIMIT 200`, [(req as AuthenticatedRequest).accionistaId]
  );
  res.json(r.rows);
}));

processFlowRouter.post("/lots/:lotId/cambiar-servicio", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ operation_type: z.enum(["SECADO", "SECADO_PILADO", "COMPRA"]) }).parse(req.body);
  const lotId = String(req.params.lotId);
  const user = (req as AuthenticatedRequest).user;
  const out = await inTransaction(async (client) => {
    const deEl = (await client.query("SELECT accionista_id FROM lots WHERE id = $1", [lotId])).rows[0];
    if (!deEl) throw new ApiError(404, "Lote no encontrado");
    if (deEl.accionista_id !== (req as AuthenticatedRequest).accionistaId) throw new ApiError(409, "Ese arroz es de otro socio: elige su operación arriba.");
    const r = await cambiarServicioDeLote(client, lotId, body.operation_type, { id: user?.id, nombre: user?.name ?? user?.username });
    // «Solo secado» con el secado ya terminado: se le cobra el secado ahora mismo.
    if (body.operation_type === "SECADO") {
      const secos = (await client.query(
        `SELECT d.id FROM drying_tunnel_reports d WHERE d.status = 'COMPLETED' AND NOT COALESCE(d.recalentado, false)
            AND (d.lot_id = $1 OR EXISTS (SELECT 1 FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id AND x.lot_id = $1)) ORDER BY d.created_at`, [lotId]
      )).rows;
      for (const s of secos) await autoCobrarSecadoServicio(client, s.id);
    }
    return r;
  });
  res.locals.auditResumen = `🔁 Lote ${out.lot_code}: ${out.antes} → ${out.operation_type}${out.cascara_qq ? ` · cáscara ${out.cascara_qq} QQ` : ""}`;
  res.json(out);
}));

// Registra el combustible del MOTOR (los medidores son del motor) y reparte el
// costo entre sus secados activos según los quintales de cada uno. Así cada
// lote —y cada accionista— paga exactamente su parte.
// Con finalize: true (botón "Registrar combustible" de la edición) además da
// por TERMINADOS los secados de la corrida: el combustible se registra al
// final, cuando el secado ya acabó.
processFlowRouter.post("/drying/motor-fuel", asyncRoute(async (req, res) => {
  const body = z.object({
    motor_number: z.number().int().min(1).max(2),
    gas_bombona_inicio: z.number().nonnegative().default(0),
    gas_bombona_fin: z.number().nonnegative().default(0),
    gas_cilindro_cantidad: z.number().nonnegative().default(0),
    diesel_inicio: z.number().nonnegative().default(0),
    diesel_fin: z.number().nonnegative().default(0),
    finalize: z.boolean().default(false),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    // Evita que dos dispositivos registren combustible simultaneamente para la
    // misma corrida del motor.
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, body.motor_number]);
    const reports = await client.query(
      `SELECT d.id, d.tunnel_number, d.total_quintals, d.dry_start_at, d.dry_end_at, d.drying_hours
       FROM drying_tunnel_reports d
       WHERE ${SECADOS_PENDIENTES_COMBUSTIBLE}
       ORDER BY d.created_at
       FOR UPDATE`,
      [body.motor_number]
    );
    if (!reports.rowCount) {
      throw new ApiError(409, "El motor no tiene secados pendientes de combustible: llena y registra primero las secadoras.");
    }
    if (body.finalize) assertDryingHoursForCompletion(reports.rows);
    return repartirCombustibleMotor(client, body, reports.rows, null);
  });

  res.status(201).json(result);
}));

type LecturaCombustible = {
  motor_number: number; gas_bombona_inicio: number; gas_bombona_fin: number; gas_cilindro_cantidad: number;
  diesel_inicio: number; diesel_fin: number; finalize: boolean; created_by?: string;
};
type SecadoParaCombustible = { id: string; tunnel_number: number | null; total_quintals: unknown; dry_start_at: unknown; dry_end_at: unknown; drying_hours: unknown };

// Quita a cada túnel lo que se le había repartido de una corrida (queda sin combustible; el registro lo maneja quien llama).
async function deshacerRepartoCombustible(client: PoolClient, rec: { id: string; gas_costo: unknown; diesel_costo: unknown }): Promise<string[]> {
  const parts = (await client.query(
    "SELECT id, total_quintals::float AS qq FROM drying_tunnel_reports WHERE motor_fuel_id = $1 ORDER BY created_at FOR UPDATE",
    [rec.id]
  )).rows;
  // Lo que se le asignó a cada túnel queda guardado (motor_fuel_partes); los registros viejos, sin
  // ese detalle, se deshacen como se repartieron entonces: por QQ.
  const guardadas = new Map<string, { gas: number; diesel: number }>((await client.query(
    "SELECT drying_report_id, gas::float AS gas, diesel::float AS diesel FROM motor_fuel_partes WHERE motor_fuel_id = $1",
    [rec.id]
  )).rows.map((x: { drying_report_id: string; gas: number; diesel: number }) => [x.drying_report_id, { gas: x.gas, diesel: x.diesel }]));
  const pesos = parts.map((x) => Number(x.qq));
  const gasQq = repartirPorPeso(Number(rec.gas_costo ?? 0), pesos);
  const dieselQq = repartirPorPeso(Number(rec.diesel_costo ?? 0), pesos);
  const gas = parts.map((x, i) => guardadas.get(x.id)?.gas ?? gasQq[i]);
  const diesel = parts.map((x, i) => guardadas.get(x.id)?.diesel ?? dieselQq[i]);
  for (let i = 0; i < parts.length; i++) {
    await client.query(
      `UPDATE drying_tunnel_reports
          SET gas_costo_total = GREATEST(0, COALESCE(gas_costo_total, 0) - $2),
              diesel_costo = GREATEST(0, COALESCE(diesel_costo, 0) - $3),
              motor_fuel_id = NULL
        WHERE id = $1`,
      [parts[i].id, gas[i], diesel[i]]
    );
  }
  await client.query("DELETE FROM motor_fuel_partes WHERE motor_fuel_id = $1", [rec.id]);
  return parts.map((x) => String(x.id));
}

// Calcula el combustible del motor y lo reparte entre `rows` (sus secados). Con `pendienteId` completa el registro
// que quedó pendiente al finalizar sin combustible; si no, crea uno nuevo.
async function repartirCombustibleMotor(client: PoolClient, body: LecturaCombustible, rows: SecadoParaCombustible[], pendienteId: string | null) {
    const reports = { rows };
    const totalQq = reports.rows.reduce((s, r) => s + Number(r.total_quintals), 0);
    if (totalQq <= 0) throw new ApiError(409, "Los secados del motor no tienen quintales registrados.");

    const c = await calcularCombustible(client, body);
    const costoTotal = round2(c.costoTotal + c.dieselCosto);
    if (costoTotal <= 0) {
      throw new ApiError(400, "No hay consumo que registrar: revisa los medidores y los precios en Configuración → Tarifas.");
    }

    const valores = [
      body.motor_number, body.gas_bombona_inicio, body.gas_bombona_fin, body.gas_cilindro_cantidad,
      body.diesel_inicio, body.diesel_fin, c.precioBombona, c.precioCilindro, c.precioDiesel,
      c.costoTotal, c.dieselCosto, costoTotal, totalQq, body.created_by ?? null, c.kgPorPunto,
      pesosPorTiempoCompartido(reports.rows.map((r) => ({ qq: Number(r.total_quintals), inicio: r.dry_start_at as string | null, fin: r.dry_end_at as string | null }))).metodo
    ];
    const record = pendienteId
      ? await client.query(
        `UPDATE motor_fuel_records
            SET motor_number = $1, gas_bombona_inicio = $2, gas_bombona_fin = $3, gas_cilindro_cantidad = $4,
                diesel_inicio = $5, diesel_fin = $6, gas_bombona_precio = $7, gas_cilindro_precio = $8, diesel_precio = $9,
                gas_costo = $10, diesel_costo = $11, costo_total = $12, total_quintals = $13,
                created_by = COALESCE($14, created_by), gas_bombona_kg_por_punto = $15, reparto_metodo = $16, pendiente = false
          WHERE id = $17 RETURNING *`,
        [...valores, pendienteId])
      : await client.query(
        `INSERT INTO motor_fuel_records
         (motor_number, gas_bombona_inicio, gas_bombona_fin, gas_cilindro_cantidad,
          diesel_inicio, diesel_fin, gas_bombona_precio, gas_cilindro_precio, diesel_precio,
          gas_costo, diesel_costo, costo_total, total_quintals, created_by, gas_bombona_kg_por_punto, reparto_metodo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING *`,
        valores);

    // Reparto por TIEMPO COMPARTIDO del quemador (utils/reparto-combustible.ts, con pruebas): mientras
    // los túneles secan juntos, esas horas se dividen por QQ; las horas en que un túnel sigue solo, las
    // paga él. Sin horas en algún túnel → solo por QQ. El último se lleva el residuo del redondeo.
    const { pesos } = pesosPorTiempoCompartido(reports.rows.map((r) => ({ qq: Number(r.total_quintals), inicio: r.dry_start_at as string | null, fin: r.dry_end_at as string | null })));
    const gasPartes = repartirPorPeso(c.costoTotal, pesos);
    const dieselPartes = repartirPorPeso(c.dieselCosto, pesos);
    const partes = reports.rows.map((r, i) => ({
      id: r.id, tunel: r.tunnel_number as number | null, qq: Number(r.total_quintals), peso: pesos[i],
      horas: r.drying_hours != null ? Number(r.drying_hours) : null, gas: gasPartes[i], diesel: dieselPartes[i]
    }));
    for (const parte of partes) {
      await client.query(
        `INSERT INTO motor_fuel_partes (motor_fuel_id, drying_report_id, quintales, horas, peso, gas, diesel)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [record.rows[0].id, parte.id, parte.qq, parte.horas, parte.peso, parte.gas, parte.diesel]
      );
    }

    for (const parte of partes) {
      // Se ACUMULA (no se pisa): un mismo secado puede recibir varios llenados
      // de combustible mientras dura.
      await client.query(
        `UPDATE drying_tunnel_reports
         SET gas_costo_total = COALESCE(gas_costo_total, 0) + $2,
             diesel_costo = COALESCE(diesel_costo, 0) + $3,
             gas_bombona_precio = $4,
             gas_cilindro_precio = $5,
             diesel_precio = $6,
             motor_fuel_id = $7
         WHERE id = $1`,
        [parte.id, parte.gas, parte.diesel, c.precioBombona, c.precioCilindro, c.precioDiesel, record.rows[0].id]
      );
    }

    // finalize: el combustible se registra al terminar la corrida, así que los
    // secados del reparto se dan por TERMINADOS (los que ya estaban finalizados
    // conservan su hora de fin original).
    if (body.finalize) {
      await client.query(
        `UPDATE drying_tunnel_reports
         SET status = 'COMPLETED'
         WHERE id = ANY($1::uuid[])`,
        [partes.map((p) => p.id)]
      );
      await client.query(
        `UPDATE lot_process_reports p
         SET report_data = p.report_data || jsonb_build_object('status', 'COMPLETED')
         FROM drying_tunnel_report_lots dl
         WHERE dl.process_report_id = p.id
           AND dl.drying_report_id = ANY($1::uuid[])`,
        [partes.map((p) => p.id)]
      );
      // Al finalizar, genera el pago de la BOTADA (vaciado) de cada túnel y
      // enruta el cobro de 'Solo Servicio de Secado' a Cuentas por Cobrar.
      for (const p of partes) {
        await autoGenerarPagosCuadrillaDeSecado(client, p.id, body.created_by ?? null);
        await autoCobrarSecadoServicio(client, p.id);
        await autoGenerarPagoSecador(client, p.id);
      }
    }

    return {
      registro: record.rows[0],
      reparto_metodo: record.rows[0].reparto_metodo,
      reparto: partes.map((p) => ({
        drying_report_id: p.id,
        tunel: p.tunel,
        quintales: p.qq,
        horas: p.horas,
        gas: p.gas,
        diesel: p.diesel,
        total: round2(p.gas + p.diesel),
        costo_por_qq: p.qq > 0 ? round2((p.gas + p.diesel) / p.qq) : 0
      })),
      // Costo GLOBAL por QQ (la fórmula de la planta: total ÷ QQ de los túneles); cada túnel trae el suyo.
      costo_por_qq: round2(costoTotal / totalQq),
      finalized: body.finalize ? partes.length : 0
    };
}

// ⏳ FINALIZAR SIN COMBUSTIBLE: cierra la corrida del motor (todos sus túneles ya con hora final) aunque el informe
// del combustible no haya llegado. Los túneles quedan libres para llenarse otra vez; la corrida queda en un registro
// del motor «pendiente» (costo 0) que se completa después con POST /drying/motor-fuel/:id/completar.
processFlowRouter.post("/drying/motor/:motor/finalizar-sin-combustible", asyncRoute(async (req, res) => {
  const motor = Number(req.params.motor);
  if (motor !== 1 && motor !== 2) throw new ApiError(400, "Motor inválido");
  const body = z.object({ created_by: z.string().uuid().optional() }).parse(req.body ?? {});
  const result = await inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, motor]);
    const reports = (await client.query(
      `SELECT d.id, d.tunnel_number, d.total_quintals, d.dry_start_at, d.dry_end_at, d.status
         FROM drying_tunnel_reports d
        WHERE ${SECADOS_PENDIENTES_COMBUSTIBLE}
        ORDER BY d.created_at
        FOR UPDATE`,
      [motor]
    )).rows;
    if (!reports.length) throw new ApiError(409, "El motor no tiene secados para finalizar.");
    assertDryingHoursForCompletion(reports);
    const ids = reports.map((r) => String(r.id));
    const totalQq = round2(reports.reduce((s, r) => s + Number(r.total_quintals), 0));
    const rec = (await client.query(
      `INSERT INTO motor_fuel_records (motor_number, total_quintals, created_by, pendiente)
       VALUES ($1, $2, $3, true) RETURNING id`,
      [motor, totalQq, body.created_by ?? null]
    )).rows[0];
    await client.query(
      "UPDATE drying_tunnel_reports SET status = 'COMPLETED', motor_fuel_id = $2 WHERE id = ANY($1::uuid[])",
      [ids, rec.id]
    );
    await client.query(
      `UPDATE lot_process_reports p
       SET report_data = p.report_data || jsonb_build_object('status', 'COMPLETED')
       FROM drying_tunnel_report_lots dl
       WHERE dl.process_report_id = p.id
         AND dl.drying_report_id = ANY($1::uuid[])`,
      [ids]
    );
    // Lo mismo que al finalizar con combustible: botada, cobro del servicio y jornal del secador.
    for (const r of reports.filter((x) => x.status !== "COMPLETED")) {
      await autoGenerarPagosCuadrillaDeSecado(client, r.id, body.created_by ?? null);
      await autoCobrarSecadoServicio(client, r.id);
      await autoGenerarPagoSecador(client, r.id);
    }
    return {
      motor_fuel_id: rec.id, motor_number: motor, finalized: ids.length, total_quintals: totalQq,
      tuneles: [...new Set(reports.map((r) => Number(r.tunnel_number)))].sort()
    };
  });
  res.status(201).json(result);
}));

// 🕒 SECADO YA HECHO (pedido del dueño 2026-11-05, solo administrador): un secado que quedó sin registrar y ya terminó,
// aunque el túnel hoy esté ocupado con otro. Conserva sus fechas (no hereda las de la corrida en curso), genera la
// cuadrilla y el jornal del secador con sus días, y omite el combustible: queda en su propio registro en $0, sin aviso de
// pendiente. No toca la corrida que está en marcha. Con Reabrir se deshace.
processFlowRouter.post("/drying/secado-pasado", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    entry_ids: z.array(z.string().uuid()).min(1),
    tunnel_number: z.number().int().min(1).max(3),
    rice_type: z.enum(["0.11", "CORRIENTE"]).default("0.11"),
    filled_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dry_start_at: z.string().datetime(),
    dry_end_at: z.string().datetime(),
    operator_name: z.string().trim().min(2),
    notes: z.string().optional()
  }).parse(req.body);
  const inicio = new Date(body.dry_start_at), fin = new Date(body.dry_end_at);
  if (fin <= inicio) throw new ApiError(400, "La hora final debe ser después de la hora de inicio.");
  if (fin > new Date()) throw new ApiError(400, "Este botón es para secados ya terminados: la hora final no puede ser futura.");
  const createdBy = (req as AuthenticatedRequest).user?.id;
  const result = await inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71_001, body.tunnel_number]);
    // Un túnel no seca dos cosas a la vez: las horas no pueden cruzarse con otro secado de ese túnel.
    const cruce = await client.query(
      `SELECT l.lot_code FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id
        WHERE d.tunnel_number = $1 AND d.dry_start_at IS NOT NULL AND d.dry_start_at < $3::timestamptz
          AND COALESCE(d.dry_end_at, 'infinity'::timestamptz) > $2::timestamptz LIMIT 1`,
      [body.tunnel_number, body.dry_start_at, body.dry_end_at]
    );
    if (cruce.rowCount) throw new ApiError(409, `Esas horas se cruzan con el lote ${cruce.rows[0].lot_code} en el túnel ${body.tunnel_number}.`);
    const reporte = await createDryingReport(client, dryingBodySchema.parse({
      ...body, finalize: true, dry_method: "TUNEL", dryer_name: `Secadora ${body.tunnel_number}`, created_by: createdBy
    }), { skipTunnelOccupancyCheck: true, skipCorrida: true });
    const id = String((reporte as { id: unknown }).id);
    const d = (await client.query("SELECT motor_number, total_quintals FROM drying_tunnel_reports WHERE id = $1", [id])).rows[0];
    const rec = (await client.query(
      "INSERT INTO motor_fuel_records (motor_number, total_quintals, created_by, pendiente) VALUES ($1, $2, $3, false) RETURNING id",
      [d.motor_number, d.total_quintals, createdBy ?? null]
    )).rows[0];
    await client.query("UPDATE drying_tunnel_reports SET motor_fuel_id = $2 WHERE id = $1", [id, rec.id]);
    return { ...(reporte as object), motor_fuel_id: rec.id };
  });
  res.status(201).json(result);
}));

// 🚫 OMITIR el combustible de una corrida (solo administrador): deja de salir como pendiente y se queda en $0.
processFlowRouter.post("/drying/motor-fuel/:id/omitir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = await pool.query("UPDATE motor_fuel_records SET pendiente = false WHERE id = $1 AND pendiente RETURNING id", [req.params.id]);
  if (!r.rowCount) throw new ApiError(409, "Ese combustible ya no está pendiente.");
  res.json({ ok: true });
}));

// ⛽ Corridas ya terminadas de los últimos 45 días, con lo que se les repartió: para poner el combustible que se omitió o
// que se repartió mal (pedido del dueño 2026-12-17: «si por error no compartí el costo de combustible, ahora se pueda»).
processFlowRouter.get("/drying/combustible-corridas", requirePermiso("ANULAR"), asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT m.id, m.motor_number, m.pendiente, m.costo_total::float AS costo_total, m.gas_costo::float AS gas_costo, m.diesel_costo::float AS diesel_costo,
            m.gas_bombona_inicio::float AS gas_bombona_inicio, m.gas_bombona_fin::float AS gas_bombona_fin, m.gas_cilindro_cantidad::float AS gas_cilindro_cantidad,
            m.diesel_inicio::float AS diesel_inicio, m.diesel_fin::float AS diesel_fin,
            min(d.dry_start_at) AS inicio, max(d.dry_end_at) AS fin,
            json_agg(json_build_object('id', d.id, 'tunel', d.tunnel_number, 'qq', d.total_quintals::float, 'inicio', d.dry_start_at, 'fin', d.dry_end_at,
              'socio', a.name, 'costo', (COALESCE(d.gas_costo_total, 0) + COALESCE(d.diesel_costo, 0))::float,
              'personas', (SELECT string_agg(DISTINCT x.farmer_name, ', ') FROM drying_tunnel_report_lots x WHERE x.drying_report_id = d.id)) ORDER BY d.tunnel_number, d.created_at) AS secados
       FROM motor_fuel_records m JOIN drying_tunnel_reports d ON d.motor_fuel_id = m.id
       LEFT JOIN lots l ON l.id = d.lot_id LEFT JOIN accionistas a ON a.id = l.accionista_id
      GROUP BY m.id HAVING max(d.dry_end_at) > now() - interval '45 days'
      ORDER BY max(d.dry_end_at) DESC`
  );
  res.json(r.rows);
}));

// ✏️ Poner o corregir el combustible de una corrida terminada y con quién se comparte. Con `probar` solo calcula.
processFlowRouter.post("/drying/motor-fuel/:id/corregir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    gas_bombona_inicio: z.number().nonnegative().default(0),
    gas_bombona_fin: z.number().nonnegative().default(0),
    gas_cilindro_cantidad: z.number().nonnegative().default(0),
    diesel_inicio: z.number().nonnegative().default(0),
    diesel_fin: z.number().nonnegative().default(0),
    secados: z.array(z.string().uuid()).min(1, "Elige al menos una secadora.").max(40),
    probar: z.boolean().default(false)
  }).parse(req.body);
  const usuario = (req as AuthenticatedRequest).user?.id;
  const trabajo = async (client: PoolClient) => {
    const rec = (await client.query("SELECT * FROM motor_fuel_records WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!rec) throw new ApiError(404, "Registro de combustible no encontrado.");
    const motor = Number(rec.motor_number);
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, motor]);
    const propios = (await client.query("SELECT id, dry_start_at, dry_end_at FROM drying_tunnel_reports WHERE motor_fuel_id = $1", [rec.id])).rows;
    const elegidos = [...new Set(body.secados)];
    const secados = (await client.query(
      `SELECT d.id, d.tunnel_number, d.total_quintals, d.dry_start_at, d.dry_end_at, d.drying_hours, d.status, d.motor_number, d.motor_fuel_id, f.costo_total::float AS costo_otro
         FROM drying_tunnel_reports d LEFT JOIN motor_fuel_records f ON f.id = d.motor_fuel_id
        WHERE d.id = ANY($1::uuid[]) ORDER BY d.created_at FOR UPDATE OF d`, [elegidos]
    )).rows;
    if (secados.length !== elegidos.length) throw new ApiError(404, "Una de las secadoras ya no existe.");
    if (!secados.some((s) => s.motor_fuel_id === rec.id)) throw new ApiError(400, "Deja marcada al menos una secadora de esta corrida.");
    const ini = Math.min(...propios.map((p) => new Date(p.dry_start_at).getTime())), fin = Math.max(...propios.map((p) => new Date(p.dry_end_at).getTime()));
    for (const s of secados) {
      const t = `La secadora ${s.tunnel_number}`;
      if (s.status !== "COMPLETED" || !s.motor_fuel_id) throw new ApiError(409, `${t} todavía no termina: su combustible se pone al finalizar.`);
      if (Number(s.motor_number) !== motor) throw new ApiError(409, `${t} es de otro motor.`);
      if (s.motor_fuel_id === rec.id) continue;
      if (Number(s.costo_otro ?? 0) > 0.004) throw new ApiError(409, `${t} ya tiene su combustible en otra corrida.`);
      if (new Date(s.dry_start_at).getTime() >= fin || new Date(s.dry_end_at).getTime() <= ini) throw new ApiError(409, `${t} no secó a la misma hora que esta corrida: no comparten el combustible.`);
    }
    const cerrado = (await client.query(
      `SELECT 1 FROM cierres_mes c WHERE c.anulado_at IS NULL AND make_date(c.anio, c.mes, 1) = date_trunc('month', ($1::timestamptz AT TIME ZONE 'America/Guayaquil'))::date LIMIT 1`, [new Date(fin).toISOString()]
    )).rowCount;
    if (cerrado) throw new ApiError(409, "Ese mes ya está cerrado: anula primero el cierre para cambiar su combustible.");

    const antes = round2(Number(rec.costo_total ?? 0));
    await deshacerRepartoCombustible(client, rec);
    // La que se quitó queda sola, sin combustible; la que se sumó sale de su corrida en $0.
    for (const p of propios.filter((x) => !elegidos.includes(String(x.id)))) {
      await client.query(
        `WITH nuevo AS (INSERT INTO motor_fuel_records (motor_number, total_quintals, created_by, pendiente)
                        SELECT motor_number, total_quintals, $2, false FROM drying_tunnel_reports WHERE id = $1 RETURNING id)
         UPDATE drying_tunnel_reports SET motor_fuel_id = (SELECT id FROM nuevo) WHERE id = $1`, [p.id, usuario ?? null]
      );
    }
    const viejos = [...new Set(secados.map((s) => String(s.motor_fuel_id)).filter((x) => x !== String(rec.id)))];
    await client.query("UPDATE drying_tunnel_reports SET motor_fuel_id = $2 WHERE id = ANY($1::uuid[])", [elegidos, rec.id]);
    for (const v of viejos) {
      const quedan = (await client.query("SELECT count(*)::int AS n, COALESCE(sum(total_quintals), 0) AS qq FROM drying_tunnel_reports WHERE motor_fuel_id = $1", [v])).rows[0];
      if (quedan.n === 0) await client.query("DELETE FROM motor_fuel_records WHERE id = $1", [v]);
      else await client.query("UPDATE motor_fuel_records SET total_quintals = $2 WHERE id = $1", [v, quedan.qq]);
    }
    const r = await repartirCombustibleMotor(client, { ...body, motor_number: motor, finalize: false, created_by: usuario }, secados, String(rec.id));
    return { ...r, antes };
  };
  const out = body.probar ? await simular(trabajo) : await inTransaction(trabajo);
  if (!body.probar) res.locals.auditCorreccion = `⛽ Combustible del Motor ${out.registro.motor_number}: $${out.antes.toFixed(2)} → $${Number(out.registro.costo_total).toFixed(2)} (${out.reparto.map((p) => `secadora ${p.tunel} $${p.total.toFixed(2)}`).join(", ")})`;
  res.json(out);
}));

// Corridas finalizadas que esperan su combustible (para avisar y completarlo).
processFlowRouter.get("/drying/combustible-pendiente", asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT m.id, m.motor_number, m.created_at, m.total_quintals::float AS total_quintals,
            array_agg(DISTINCT d.tunnel_number ORDER BY d.tunnel_number) AS tuneles,
            min(d.dry_start_at) AS inicio, max(d.dry_end_at) AS fin,
            string_agg(DISTINCT l.lot_code, ', ') AS lotes
       FROM motor_fuel_records m
       JOIN drying_tunnel_reports d ON d.motor_fuel_id = m.id
       LEFT JOIN lots l ON l.id = d.lot_id
      WHERE m.pendiente
      GROUP BY m.id
      ORDER BY m.created_at`
  );
  res.json(r.rows);
}));

// Completa el combustible de una corrida que se finalizó sin él: reparte el costo SOLO entre sus túneles.
processFlowRouter.post("/drying/motor-fuel/:id/completar", asyncRoute(async (req, res) => {
  const body = z.object({
    gas_bombona_inicio: z.number().nonnegative().default(0),
    gas_bombona_fin: z.number().nonnegative().default(0),
    gas_cilindro_cantidad: z.number().nonnegative().default(0),
    diesel_inicio: z.number().nonnegative().default(0),
    diesel_fin: z.number().nonnegative().default(0),
    created_by: z.string().uuid().optional()
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const rec = (await client.query("SELECT id, motor_number, pendiente FROM motor_fuel_records WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!rec) throw new ApiError(404, "Registro de combustible no encontrado.");
    if (!rec.pendiente) throw new ApiError(409, "Ese combustible ya fue registrado.");
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, Number(rec.motor_number)]);
    const reports = (await client.query(
      `SELECT d.id, d.tunnel_number, d.total_quintals, d.dry_start_at, d.dry_end_at, d.drying_hours
         FROM drying_tunnel_reports d WHERE d.motor_fuel_id = $1 ORDER BY d.created_at FOR UPDATE`,
      [rec.id]
    )).rows;
    if (!reports.length) throw new ApiError(409, "Ese registro no tiene secados.");
    return repartirCombustibleMotor(client, { ...body, motor_number: Number(rec.motor_number), finalize: false }, reports, String(rec.id));
  });
  res.status(201).json(result);
}));

// ── ↩ REABRIR un túnel finalizado (solo ADMINISTRADOR) ────────────────────────
// Para corregir un error de carga (p. ej. se finalizó el túnel equivocado): el
// túnel vuelve a «en proceso» y se deshace lo que generó su cierre, para volver a
// finalizarlo con los datos correctos. Se reabre el TÚNEL FÍSICO completo (todas
// sus partidas, como al finalizar). Frenos: no si su arroz ya entró a Producción,
// si la botada o el jornal del secador ya se PAGARON, o si el cobro del servicio
// ya tiene abonos (hay que anular eso primero). Si el combustible del motor ya se
// había cerrado, se deshace ese cierre completo (se vuelve a pedir al finalizar).
// Queda en Observación del secado y en la auditoría (quién, cuándo y por qué).
// 🧺 «La cuadrilla ya se pagó por fuera» (solo administrador, pedido del dueño 2026-10-28): un secado registrado
// después cuya cuadrilla se pagó en el Excel. Quita sus pagos de cuadrilla pendientes (llenado y botada) y el pago
// automático no los vuelve a crear. Desmarcarlo los vuelve a generar. Lo ya pagado en el sistema no se toca (409).
processFlowRouter.post("/drying/:dryingId/cuadrilla-fuera", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ fuera: z.boolean() }).parse(req.body);
  const dryingId = String(req.params.dryingId);
  const result = await inTransaction(async (client) => {
    const rep = (await client.query("SELECT id, tunnel_number FROM drying_tunnel_reports WHERE id = $1 FOR UPDATE", [dryingId])).rows[0];
    if (!rep) throw new ApiError(404, "Secado no encontrado");
    if (body.fuera) {
      const pagados = await client.query(
        "SELECT 1 FROM cuadrilla_entries WHERE origen = 'SECADORA' AND referencia_id = $1 AND paid_at IS NOT NULL LIMIT 1", [dryingId]
      );
      if (pagados.rowCount) throw new ApiError(409, "La cuadrilla de este secado ya se pagó en el sistema: no se puede marcar como pagada por fuera.");
      const borrados = await client.query(
        "DELETE FROM cuadrilla_entries WHERE origen = 'SECADORA' AND referencia_id = $1 AND paid_at IS NULL", [dryingId]
      );
      await client.query("DELETE FROM drying_tunnel_cuadrilla WHERE drying_report_id = $1", [dryingId]);
      await client.query("UPDATE drying_tunnel_reports SET cuadrilla_pagada_fuera = true WHERE id = $1", [dryingId]);
      return { fuera: true, quitados: borrados.rowCount ?? 0 };
    }
    await client.query("UPDATE drying_tunnel_reports SET cuadrilla_pagada_fuera = false WHERE id = $1", [dryingId]);
    await autoGenerarPagosCuadrillaDeSecado(client, dryingId, (req as AuthenticatedRequest).user?.id ?? null);
    return { fuera: false, quitados: 0 };
  });
  res.json(result);
}));

processFlowRouter.post("/drying/:dryingId/reabrir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(5, "Escribe el motivo (mínimo 5 letras).").max(400) }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;
  const result = await inTransaction(async (client) => {
    const rep = (await client.query(
      `SELECT d.id, d.status, d.motor_number, d.tunnel_number, d.dry_method, d.dry_end_at, d.motor_fuel_id
         FROM drying_tunnel_reports d WHERE d.id = $1`,
      [req.params.dryingId]
    )).rows[0];
    if (!rep) throw new ApiError(404, "Informe de secado no encontrado.");
    if (String(rep.status) !== "COMPLETED") throw new ApiError(409, "Este secado no está finalizado: no hay nada que reabrir.");
    const motor = Number(rep.motor_number);
    if (String(rep.dry_method ?? "TUNEL").toUpperCase() === "TENDAL" || ![1, 2].includes(motor)) {
      throw new ApiError(409, "Solo se reabren túneles mecánicos. El Tendal se corrige desde su propio formulario.");
    }
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, motor]);

    // Partidas del MISMO túnel físico y la misma corrida (cerraron juntas).
    const partidas = (await client.query(
      `SELECT d.id, d.lot_id, d.operator_name, l.lot_code, d.recalentado,
              ${diaSecadorSql("d.")} AS work_date
         FROM drying_tunnel_reports d
         LEFT JOIN lots l ON l.id = d.lot_id
        WHERE d.motor_number = $1 AND d.tunnel_number = $2 AND d.status = 'COMPLETED'
          AND d.dry_end_at IS NOT DISTINCT FROM $3
          AND d.motor_fuel_id IS NOT DISTINCT FROM $4
        ORDER BY d.created_at
        FOR UPDATE OF d`,
      [motor, rep.tunnel_number, rep.dry_end_at, rep.motor_fuel_id]
    )).rows;
    const ids: string[] = partidas.map((p) => String(p.id));
    // 🔥 Un recalentado no reabre el cobro del secado del lote: su cobro propio va por el id del recalentado.
    const lotIds: string[] = partidas.filter((p) => !p.recalentado).map((p) => p.lot_id).filter(Boolean).map(String);
    const recIds: string[] = partidas.filter((p) => p.recalentado).map((p) => String(p.id));
    const lotes = [...new Set(partidas.map((p) => p.lot_code).filter(Boolean))].join(", ") || "—";

    // 1) Frenos
    const prod = (await client.query(
      `SELECT 1 FROM processing_batch_drying_lots WHERE drying_report_id = ANY($1::uuid[])
       UNION ALL SELECT 1 FROM processing_batches WHERE drying_report_id = ANY($1::uuid[]) AND status <> 'CANCELLED' LIMIT 1`,
      [ids]
    )).rowCount;
    if (prod) throw new ApiError(409, `El arroz de este túnel (lote ${lotes}) ya entró a Producción: anula primero ese proceso.`);
    const botadaPagada = (await client.query(
      `SELECT 1 FROM cuadrilla_entries WHERE origen = 'SECADORA' AND momento = 'VACIADO'
          AND referencia_id = ANY($1::uuid[]) AND paid_at IS NOT NULL LIMIT 1`,
      [ids]
    )).rowCount;
    if (botadaPagada) throw new ApiError(409, "La botada de este túnel ya se pagó a la cuadrilla: anula primero ese pago en Nómina.");
    for (const p of partidas) {
      const nombre = String(p.operator_name ?? "").trim();
      if (!nombre) continue;
      const pagado = (await client.query(
        `SELECT 1 FROM worker_payments WHERE worker_role = 'SECADOR' AND btrim(worker_name) = $1
            AND work_date = $2::date AND status = 'PAID' LIMIT 1`,
        [nombre, p.work_date]
      )).rowCount;
      if (pagado) throw new ApiError(409, `El jornal del secador ${nombre} de ese día ya se pagó: anula primero ese pago en Caja/Nómina.`);
    }
    const cobros = lotIds.length ? (await client.query(
      `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
        WHERE reference_type = 'secado_service' AND reference_id = ANY($1::uuid[])`,
      [lotIds]
    )).rows : [];
    if (recIds.length) {
      cobros.push(...(await client.query(
        `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
          WHERE reference_type = 'recalentado_service' AND reference_id = ANY($1::uuid[]) AND status <> 'CANCELLED'`,
        [recIds]
      )).rows);
    }
    if (cobros.some((c) => c.balance < c.amount - 0.005)) {
      throw new ApiError(409, "El cobro del servicio de secado de este lote ya tiene abonos: anúlalos primero en Por Cobrar.");
    }

    // 2) Combustible ya cerrado: deshacer ese cierre completo (mismo reparto por QQ).
    let combustible: { costo_total: number; tuneles: number } | null = null;
    if (rep.motor_fuel_id) {
      const rec = (await client.query("SELECT * FROM motor_fuel_records WHERE id = $1 FOR UPDATE", [rep.motor_fuel_id])).rows[0];
      if (rec) {
        const parts = await deshacerRepartoCombustible(client, rec);
        await client.query("DELETE FROM motor_fuel_records WHERE id = $1", [rec.id]);
        combustible = { costo_total: round2(Number(rec.costo_total ?? 0)), tuneles: parts.length };
      }
    }

    // 3) Deshacer lo que generó el cierre: botada (no pagada) y cobro del servicio (sin abonos).
    await client.query(
      `DELETE FROM cuadrilla_entries WHERE origen = 'SECADORA' AND momento = 'VACIADO'
          AND referencia_id = ANY($1::uuid[]) AND paid_at IS NULL`,
      [ids]
    );
    await client.query("DELETE FROM drying_tunnel_cuadrilla WHERE drying_report_id = ANY($1::uuid[]) AND momento = 'VACIADO'", [ids]);
    if (cobros.length) await client.query("DELETE FROM accounts_receivable WHERE id = ANY($1::uuid[])", [cobros.map((c) => c.id)]);

    // 4) Volver a «en proceso» y dejar constancia.
    const fecha = new Date().toLocaleString("es-EC", { timeZone: "America/Guayaquil", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const marca = `[Reabierto por ${user?.name ?? user?.username ?? "admin"} el ${fecha}: ${body.motivo}]`;
    await client.query(
      `UPDATE drying_tunnel_reports
          SET status = 'IN_PROGRESS', dry_end_at = NULL, drying_hours = NULL,
              notes = left(btrim(COALESCE(notes, '') || ' ' || $2), 1000)
        WHERE id = ANY($1::uuid[])`,
      [ids, marca]
    );
    await client.query(
      `UPDATE lot_process_reports p
          SET report_data = (p.report_data - 'dry_end_at') || jsonb_build_object('status', 'IN_PROGRESS')
         FROM drying_tunnel_report_lots dl
        WHERE dl.process_report_id = p.id AND dl.drying_report_id = ANY($1::uuid[])`,
      [ids]
    );
    // El jornal del secador se recalcula solo (cuenta los túneles finalizados del día).
    for (const id of ids) await autoGenerarPagoSecador(client, id);

    return {
      id: String(rep.id),
      motor_number: motor,
      tunnel_number: Number(rep.tunnel_number),
      partidas: ids.length,
      lotes,
      combustible_revertido: combustible,
      cobro_anulado: cobros.length > 0
    };
  });
  res.json(result);
}));

// Finaliza un TUNEL FISICO, no un sublote aislado. Una carga mixta puede tener
// varios reportes con el mismo motor/tunel; todos comparten las mismas horas y
// deben cerrar juntos. Si es el ultimo tunel activo, queda preparado y el
// frontend solicita el combustible antes de apagar el motor.
processFlowRouter.post("/drying/tunnel-finalize", asyncRoute(async (req, res) => {
  const body = z.object({
    drying_report_id: z.string().uuid(),
    dry_start_at: z.string().trim().min(1),
    dry_end_at: z.string().trim().min(1),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const startAt = new Date(body.dry_start_at);
  const endAt = new Date(body.dry_end_at);
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
    throw new ApiError(400, "Las horas de inicio y fin no son validas.");
  }
  if (endAt.getTime() < startAt.getTime()) {
    throw new ApiError(400, "La hora final no puede ser anterior a la hora de inicio.");
  }

  const result = await inTransaction(async (client) => {
    const target = await client.query(
      `SELECT id, motor_number, tunnel_number
       FROM drying_tunnel_reports
       WHERE id = $1`,
      [body.drying_report_id]
    );
    if (!target.rowCount) throw new ApiError(404, "Informe de secado no encontrado.");

    const motorNumber = Number(target.rows[0].motor_number);
    const tunnelNumber = Number(target.rows[0].tunnel_number);
    if (![1, 2].includes(motorNumber) || ![1, 2, 3].includes(tunnelNumber)) {
      throw new ApiError(409, "El informe no corresponde a un tunel mecanico activo.");
    }

    // Serializa cierres simultaneos del mismo motor para que solo uno pueda ser
    // considerado el ultimo y solicitar combustible.
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71002, motorNumber]);

    const active = await client.query(
      `SELECT id, tunnel_number
       FROM drying_tunnel_reports
       WHERE motor_number = $1
         AND motor_fuel_id IS NULL
         AND status = 'IN_PROGRESS'
       ORDER BY tunnel_number, created_at
       FOR UPDATE`,
      [motorNumber]
    );
    const siblingIds = active.rows
      .filter((report) => Number(report.tunnel_number) === tunnelNumber)
      .map((report) => String(report.id));
    if (siblingIds.length === 0) {
      throw new ApiError(409, "Este tunel ya fue finalizado o no esta activo.");
    }

    await client.query(
      `UPDATE drying_tunnel_reports
       SET dry_start_at = $2::timestamptz,
           dry_end_at = $3::timestamptz,
           drying_hours = GREATEST(0, EXTRACT(EPOCH FROM ($3::timestamptz - $2::timestamptz)) / 3600.0)
       WHERE id = ANY($1::uuid[])`,
      [siblingIds, body.dry_start_at, body.dry_end_at]
    );
    await client.query(
      `UPDATE lot_process_reports p
       SET report_data = p.report_data || jsonb_build_object(
         'dry_start_at', $2::timestamptz,
         'dry_end_at', $3::timestamptz
       )
       FROM drying_tunnel_report_lots dl
       WHERE dl.process_report_id = p.id
         AND dl.drying_report_id = ANY($1::uuid[])`,
      [siblingIds, body.dry_start_at, body.dry_end_at]
    );

    const requiresFuel = isLastActiveDryingTunnel(
      active.rows.map((report) => Number(report.tunnel_number)),
      tunnelNumber
    );
    if (requiresFuel) {
      return {
        requires_fuel: true,
        finalized: 0,
        prepared: siblingIds.length,
        remaining_tunnels: 0,
        motor_number: motorNumber,
        tunnel_number: tunnelNumber
      };
    }

    await client.query(
      `UPDATE drying_tunnel_reports SET status = 'COMPLETED'
       WHERE id = ANY($1::uuid[])`,
      [siblingIds]
    );
    await client.query(
      `UPDATE lot_process_reports p
       SET report_data = p.report_data || jsonb_build_object('status', 'COMPLETED')
       FROM drying_tunnel_report_lots dl
       WHERE dl.process_report_id = p.id
         AND dl.drying_report_id = ANY($1::uuid[])`,
      [siblingIds]
    );
    for (const reportId of siblingIds) {
      await autoGenerarPagosCuadrillaDeSecado(client, reportId, body.created_by ?? null);
      await autoCobrarSecadoServicio(client, reportId);
      await autoGenerarPagoSecador(client, reportId);
    }

    const remainingTunnels = new Set(
      active.rows
        .map((report) => Number(report.tunnel_number))
        .filter((number) => number !== tunnelNumber)
    ).size;
    return {
      requires_fuel: false,
      finalized: siblingIds.length,
      prepared: 0,
      remaining_tunnels: remainingTunnels,
      motor_number: motorNumber,
      tunnel_number: tunnelNumber
    };
  });

  res.json(result);
}));

processFlowRouter.post("/drying/motor-finalize", asyncRoute(async (req, res) => {
  const body = z.object({
    motor_number: z.number().int().min(1).max(2)
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    const reports = await client.query(
      `SELECT id, tunnel_number, dry_start_at, dry_end_at
       FROM drying_tunnel_reports
       WHERE motor_number = $1
         AND status = 'IN_PROGRESS'
       ORDER BY created_at`,
      [body.motor_number]
    );
    if (!reports.rowCount) {
      throw new ApiError(409, "El motor no tiene secados activos para finalizar.");
    }
    assertDryingHoursForCompletion(reports.rows);

    await client.query(
      `UPDATE drying_tunnel_reports
       SET status = 'COMPLETED'
       WHERE id = ANY($1::uuid[])`,
      [reports.rows.map((r) => r.id)]
    );

    // Al finalizar el motor, genera el pago de la BOTADA de cada túnel (auto) y
    // enruta el cobro de 'Solo Servicio de Secado' a Cuentas por Cobrar.
    for (const rep of reports.rows) {
      await autoGenerarPagosCuadrillaDeSecado(client, rep.id, null);
      await autoCobrarSecadoServicio(client, rep.id);
      await autoGenerarPagoSecador(client, rep.id);
    }

    return { finalized: reports.rowCount };
  });

  res.json(result);
}));

// Guarda una carga física de secadora. Si contiene arroz propio y servicios,
// crea sublotes independientes en una sola transacción para que cada QQ conserve
// su destino contable, aunque compartan túnel, tiempos y combustible.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// 🔥 RECALENTAR ARROZ YA SECO (dueño 2026-12-04). Un lote seco (secado terminado, cáscara seca del saldo inicial o
// «solo pilada») vuelve a un TENDAL o a un TÚNEL. Es OTRO registro de secado del MISMO lote (recalentado = true):
//   · no crea lote ni toca inventario; conserva el peso que tenía (no se vuelve a pesar);
//   · túnel: entra al reparto del gas/diésel de su motor, el secador cobra su jornada y la cuadrilla cobra llenado y
//     botada (como cualquier túnel); tendal: la cuadrilla cobra «RECALENTADO TENDAL» con el día que se tendió;
//   · cliente de servicio: se le cobra con la tarifa «Recalentado ($ x QQ)» al terminar (en 0 no se cobra);
//   · mientras se recalienta, el lote no sale para pilar; al terminar vuelve a estar donde estaba.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
type Recalentable = {
  lot_id: string; lot_code: string; drying_report_id: string | null; qq: number; rice_type: string | null;
  dry_method: string | null; tunnel_number: number | null; guardado: boolean; operation_type: string | null;
  is_maquila: boolean; saldo_inicial: boolean; agricultores: string | null; secado_el: string | null;
};
async function listarRecalentables(db: Pick<PoolClient, "query">, accionistaId: string, lotId: string | null = null): Promise<Recalentable[]> {
  return (await db.query(
    `WITH base AS (
       SELECT l.id AS lot_id, l.lot_code, d.id AS drying_report_id, d.total_quintals::float AS qq, d.rice_type, d.dry_method,
              d.tunnel_number, d.apartado_arianos AS guardado, l.operation_type, l.is_maquila, l.saldo_inicial,
              (SELECT string_agg(DISTINCT dl.farmer_name, ', ') FROM drying_tunnel_report_lots dl WHERE dl.drying_report_id = d.id) AS agricultores,
              COALESCE(d.dry_end_at, d.created_at) AS secado_el
         FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id
        WHERE l.accionista_id = $1 AND l.status = 'WEIGHED' AND d.status = 'COMPLETED' AND NOT d.recalentado
       UNION ALL
       SELECT l.id, l.lot_code, NULL::uuid,
              (CASE WHEN l.saldo_inicial
                    THEN COALESCE((SELECT SUM(m.quantity) FROM inventory_movements m WHERE m.lot_id = l.id AND m.reference_type = 'saldo_inicial'), 0)
                    ELSE COALESCE((SELECT SUM(t.quintals) FROM weighing_tickets t WHERE t.lot_id = l.id), 0) END)::float,
              l.rice_type, NULL, NULL, l.apartado_arianos, l.operation_type, l.is_maquila, l.saldo_inicial,
              CASE WHEN l.saldo_inicial THEN 'Saldo inicial'
                   ELSE (SELECT string_agg(DISTINCT f2.full_name, ', ') FROM weighing_tickets t JOIN farmers f2 ON f2.id = t.farmer_id WHERE t.lot_id = l.id) END,
              l.created_at
         FROM lots l
        WHERE l.accionista_id = $1 AND l.status = 'WEIGHED' AND (l.saldo_inicial OR l.operation_type = 'PILADO')
          AND NOT EXISTS (SELECT 1 FROM drying_tunnel_reports d WHERE d.lot_id = l.id AND NOT d.recalentado)
     )
     SELECT base.* FROM base
      WHERE base.qq > 0 AND ($2::uuid IS NULL OR base.lot_id = $2::uuid)
        -- ni pilado ni en una pilada abierta
        AND NOT EXISTS (SELECT 1 FROM processing_batches b WHERE b.status <> 'CANCELLED'
                          AND (b.lot_id = base.lot_id OR b.drying_report_id = base.drying_report_id
                               OR b.id IN (SELECT x.processing_batch_id FROM processing_batch_drying_lots x
                                            WHERE x.lot_id = base.lot_id OR x.drying_report_id = base.drying_report_id)))
        -- ni en un «Proceso guardado» (ese arroz ya entró a la piladora)
        AND NOT EXISTS (SELECT 1 FROM milling_drafts md
                         WHERE md.lot_id = base.lot_id OR md.drying_report_id = base.drying_report_id
                            OR (jsonb_typeof(md.report->'juntos') = 'array' AND base.drying_report_id IS NOT NULL AND md.report->'juntos' ? base.drying_report_id::text)
                            OR (jsonb_typeof(md.report->'juntos_lotes') = 'array' AND md.report->'juntos_lotes' ? base.lot_id::text))
        -- ni secándose / recalentándose ahora
        AND NOT EXISTS (SELECT 1 FROM drying_tunnel_reports d2 WHERE d2.lot_id = base.lot_id AND d2.status = 'IN_PROGRESS')
      ORDER BY base.secado_el DESC
      LIMIT 300`,
    [accionistaId, lotId]
  )).rows as Recalentable[];
}

processFlowRouter.get("/drying/recalentables", asyncRoute(async (req, res) => {
  res.json(await listarRecalentables(pool, String((req as AuthenticatedRequest).accionistaId ?? "")));
}));

processFlowRouter.post("/drying/recalentar", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const body = z.object({
    lot_id: z.string().uuid(),
    drying_report_id: z.string().uuid().nullable().optional(),
    dry_method: z.enum(["TUNEL", "TENDAL"]),
    tunnel_number: z.number().int().min(1).max(3).optional(),
    // 📅 Día que se llenó / se tendió (paga a la cuadrilla con este día).
    filled_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dry_start_at: optionalDateTime,
    operator_name: z.string().trim().max(140).optional(),
    tendal_mode: z.enum(["GRANEL", "ENSACADO"]).default("GRANEL"),
    recepcion_sacos: z.number().nonnegative().nullable().optional(),
    moisture_before: z.number().nonnegative().optional(),
    notes: z.string().trim().max(300).optional()
  }).parse(req.body);
  const esTendal = body.dry_method === "TENDAL";
  if (!esTendal && !body.tunnel_number) throw new ApiError(400, "Elija en qué túnel se va a recalentar.");
  const result = await inTransaction(async (client) => {
    const lote = (await client.query("SELECT * FROM lots WHERE id = $1 FOR UPDATE", [body.lot_id])).rows[0];
    if (!lote) throw new ApiError(404, "Lote no encontrado.");
    if (lote.accionista_id !== r.accionistaId) throw new ApiError(403, "Ese lote es de otro socio: cámbiese a ese socio para recalentarlo.");
    const opciones = await listarRecalentables(client, String(r.accionistaId ?? ""), body.lot_id);
    const origen = opciones.find((o) => (body.drying_report_id ? o.drying_report_id === body.drying_report_id : true));
    if (!origen) throw new ApiError(409, `El lote ${lote.lot_code} no se puede recalentar: o ya se piló, o está en un proceso guardado, o ya se está secando/recalentando.`);
    const orig = origen.drying_report_id
      ? (await client.query("SELECT * FROM drying_tunnel_reports WHERE id = $1", [origen.drying_report_id])).rows[0]
      : null;
    const qq = round2(Number(origen.qq) || 0);
    const kg = orig ? Number(orig.input_weight_kg) || round2(qq * 45.36) : round2(qq * 45.36);
    const riceType = (orig?.rice_type ?? lote.rice_type) === "CORRIENTE" ? "CORRIENTE" : "0.11";

    let filledAt = body.filled_at ?? hoyEc();
    let dryStartAt = body.dry_start_at ?? null;
    const dryerName = esTendal ? "TENDAL" : `Secadora ${body.tunnel_number}`;
    if (!esTendal) {
      // Entra al túnel junto con lo que se está llenando en esa corrida (se guarda en el mismo formulario del túnel);
      // solo se rechaza un túnel que ya terminó de secar.
      await assertTunnelCompartible(client, body.tunnel_number!);
      // Misma corrida del motor: hereda la fecha de llenado y la hora de encendido (igual que un llenado normal).
      const corrida = (await client.query(
        `SELECT filled_at, dry_start_at FROM drying_tunnel_reports
          WHERE motor_number = $1 AND motor_fuel_id IS NULL AND (filled_at IS NOT NULL OR dry_start_at IS NOT NULL)
          ORDER BY created_at ASC LIMIT 1`, [motorDeSecadora(dryerName)]
      )).rows[0];
      if (corrida) {
        filledAt = toDateOnly(corrida.filled_at) ?? filledAt;
        if (corrida.dry_start_at) dryStartAt = corrida.dry_start_at instanceof Date ? corrida.dry_start_at.toISOString() : String(corrida.dry_start_at);
      }
    }
    const donde = esTendal ? "tendal" : `túnel ${body.tunnel_number}`;
    const nota = [`🔥 Recalentado en ${donde} (arroz que ya estaba seco; conserva su peso)`, body.notes].filter(Boolean).join(" · ");
    const informe = await createLotProcessReport(client, {
      lotId: body.lot_id,
      stage: (esTendal ? "SECADO" : `TUNEL_${body.tunnel_number}`) as ProcessStage,
      title: `🔥 Recalentado en ${donde}`,
      referenceType: "drying_tunnel_reports",
      data: { recalentado: true, recalentado_de: origen.drying_report_id, total_quintals: qq, total_weight_kg: kg, filled_at: filledAt, dryer_name: dryerName, status: "IN_PROGRESS" },
      notes: nota,
      createdBy: r.user?.id ?? undefined
    });
    const enSacos = esTendal && body.tendal_mode === "ENSACADO";
    const nuevo = (await client.query(
      `INSERT INTO drying_tunnel_reports
         (lot_id, process_report_id, tunnel_number, rice_type, input_weight_kg, total_quintals, output_weight_kg, moisture_before,
          filled_at, dry_start_at, dryer_name, operator_name, status, notes, created_by, motor_number,
          recepcion_empaque, recepcion_sacos, botada_empaque, dry_method, recalentado, recalentado_de)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, $10, $11, 'IN_PROGRESS', $12, $13, $14, $15, $16, 'TULAS', $17, true, $18)
       RETURNING id`,
      [body.lot_id, informe.id, esTendal ? null : body.tunnel_number, riceType, kg, qq, body.moisture_before ?? null,
       filledAt, dryStartAt, dryerName, esTendal ? null : (body.operator_name?.trim() || null), nota, r.user?.id ?? null,
       esTendal ? null : motorDeSecadora(dryerName), enSacos ? "SACOS" : "TULAS", enSacos ? (body.recepcion_sacos ?? null) : null,
       body.dry_method, origen.drying_report_id]
    )).rows[0].id as string;
    await client.query(
      "UPDATE lot_process_reports SET reference_id = $1, report_data = report_data || $2::jsonb WHERE id = $3",
      [nuevo, JSON.stringify({ drying_report_id: nuevo }), informe.id]
    );
    // Túnel: el LLENADO de la cuadrilla se genera ya (la botada al finalizar); el secador, cuando arranca el motor.
    await autoGenerarPagosCuadrillaDeSecado(client, nuevo, r.user?.id ?? null);
    await autoGenerarPagoSecador(client, nuevo);
    return getDryingReportById(client, nuevo);
  });
  res.status(201).json(result);
}));

// 🔥 Se equivocaron: deshacer un recalentado (con la clave). Solo si no se le cargó el combustible y no se pagó nada.
processFlowRouter.post("/drying/:dryingId/anular-recalentado", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const dryingId = String(req.params.dryingId);
  const result = await inTransaction(async (client) => {
    const rep = (await client.query(
      `SELECT d.*, l.lot_code, l.accionista_id, ${diaSecadorSql("d.")} AS dia_secador
         FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id WHERE d.id = $1 FOR UPDATE OF d`, [dryingId]
    )).rows[0];
    if (!rep) throw new ApiError(404, "Secado no encontrado.");
    if (!rep.recalentado) throw new ApiError(400, "Ese secado no es un recalentado.");
    if (rep.motor_fuel_id) throw new ApiError(409, "A este recalentado ya se le repartió el combustible del motor: reabra primero esa corrida.");
    if ((await client.query("SELECT 1 FROM cuadrilla_entries WHERE referencia_id = $1 AND paid_at IS NOT NULL LIMIT 1", [dryingId])).rowCount) {
      throw new ApiError(409, "La cuadrilla de este recalentado ya se pagó: anule primero ese pago en Caja.");
    }
    const cobro = (await client.query(
      "SELECT id, amount::float AS amount, balance::float AS balance, status FROM accounts_receivable WHERE reference_type = 'recalentado_service' AND reference_id = $1 AND status <> 'CANCELLED'",
      [dryingId]
    )).rows[0];
    if (cobro && Math.abs(cobro.amount - cobro.balance) > 0.005) throw new ApiError(409, "El cliente ya abonó el cobro de este recalentado: anule primero ese cobro.");
    const worker = String(rep.operator_name ?? "").trim();
    if (worker && (await client.query(
      "SELECT 1 FROM worker_payments WHERE worker_role = 'SECADOR' AND btrim(worker_name) = $1 AND work_date = $2::date AND status = 'PAID' LIMIT 1",
      [worker, toDateOnly(rep.dia_secador)]
    )).rowCount && rep.dry_start_at) {
      throw new ApiError(409, `La jornada del secador ${worker} de ese día ya se pagó: no se puede deshacer el recalentado.`);
    }
    if (cobro) await client.query("UPDATE accounts_receivable SET status = 'CANCELLED', balance = 0 WHERE id = $1", [cobro.id]);
    await client.query("DELETE FROM cuadrilla_entries WHERE referencia_id = $1 AND paid_at IS NULL", [dryingId]);
    await client.query(
      "UPDATE worker_payments SET reference_id = NULL WHERE reference_type = 'drying_report' AND reference_id = $1 AND status = 'PENDING'", [dryingId]
    );
    await client.query("DELETE FROM drying_tunnel_reports WHERE id = $1", [dryingId]);
    if (rep.process_report_id) await client.query("DELETE FROM lot_process_reports WHERE id = $1", [rep.process_report_id]);
    // La jornada del secador de ese día se vuelve a contar sin este túnel.
    if (worker) {
      await recontarJornadasSecador(client, [{ worker, dia: rep.dia_secador }]);
      const sigue = (await client.query(
        `SELECT 1 FROM drying_tunnel_reports WHERE btrim(COALESCE(operator_name, '')) = $1 AND ${diaSecadorSql()} = $2::date
            AND (status = 'COMPLETED' OR dry_start_at IS NOT NULL) AND COALESCE(dry_method, 'TUNEL') = 'TUNEL' LIMIT 1`,
        [worker, toDateOnly(rep.dia_secador)]
      )).rowCount;
      if (!sigue) {
        const rates = await getRates(client, rep.accionista_id ?? null);
        const base = round2(Number(rates.secador_guardiania ?? 0));
        await client.query(
          `UPDATE worker_payments SET tunnels = 0, base_amount = $3, net_amount = $3 - COALESCE(discount, 0), notes = 'Guardianía'
            WHERE worker_role = 'SECADOR' AND btrim(worker_name) = $1 AND work_date = $2::date AND status = 'PENDING'`,
          [worker, toDateOnly(rep.dia_secador), base]
        );
      }
    }
    return { ok: true, lote: rep.lot_code };
  });
  res.json(result);
}));

processFlowRouter.post("/drying/batch", asyncRoute(async (req, res) => {
  const body = dryingBodySchema.parse(req.body);
  const result = await inTransaction((client) => createDryingBatch(client, body));
  res.status(201).json(result);
}));

processFlowRouter.post("/drying", asyncRoute(async (req, res) => {
  const body = dryingBodySchema.parse(req.body);
  const result = await inTransaction((client) => createDryingReport(client, body));
  res.status(201).json(result);
}));

// ☀️ Secado en Tendal (patio al sol): reusa el pipeline de secado (dry_method
// 'TENDAL'), sin túnel ni combustible. El responsable es siempre la CUADRILLA:
// al finalizar, el lote queda disponible en Producción y se genera el pago de
// cuadrilla por QQ (tarifa labor_rates.tendal_per_qq).
processFlowRouter.post("/drying-tendal", asyncRoute(async (req, res) => {
  const body = z.object({
    entry_ids: z.array(z.string().uuid()).min(1),
    lot_code: z.string().optional(),
    rice_type: z.enum(["0.11", "CORRIENTE"]).default("0.11"),
    moisture_before: z.number().nonnegative().optional(),
    moisture_after: z.number().nonnegative().optional(),
    // 📅 Día que se tendió el arroz (YYYY-MM-DD): con ese día se paga a la cuadrilla (pedido del dueño 2026-12-03).
    filled_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    dry_start_at: z.string().optional(),
    dry_end_at: z.string().optional(),
    recepcion_empaque: z.enum(["TULAS", "SACOS"]).default("TULAS"),
    recepcion_sacos: z.number().nonnegative().nullable().optional(),
    tendal_mode: z.enum(["GRANEL", "ENSACADO"]).default("GRANEL"),
    notes: z.string().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);
  const notas = [body.notes, body.moisture_after != null ? `Humedad final: ${body.moisture_after}%` : null].filter(Boolean).join(" · ");
  const input = dryingBodySchema.parse({
    entry_ids: body.entry_ids,
    lot_code: body.lot_code,
    rice_type: body.rice_type,
    moisture_before: body.moisture_before,
    filled_at: body.filled_at,
    dry_start_at: body.dry_start_at,
    // Tendal multi-día: SIN dry_end_at queda "En proceso". Solo cuando el front
    // envía dry_end_at (botón "Finalizar") se cierra el secado. Antes se forzaba
    // dry_end_at = ahora → se auto-finalizaba siempre.
    dry_end_at: body.dry_end_at,
    finalize: Boolean(body.dry_end_at),
    recepcion_empaque: body.recepcion_empaque,
    recepcion_sacos: body.recepcion_sacos ?? null,
    tendal_mode: body.tendal_mode,
    notes: notas || undefined,
    created_by: body.created_by,
    dry_method: "TENDAL",
    dryer_name: "TENDAL"
  });
  const result = await inTransaction((client) => createDryingReport(client, input));
  res.status(201).json(result);
}));

processFlowRouter.put("/drying/:dryingId", asyncRoute(async (req, res) => {
  const dryingId = String(req.params.dryingId);
  const body = dryingUpdateSchema.parse(req.body);
  // 🔒 Corregir un túnel YA TERMINADO: con la clave del administrador (pedido del dueño 2026-12-01). En proceso se edita libre.
  const estado = (await pool.query("SELECT status FROM drying_tunnel_reports WHERE id = $1", [dryingId])).rows[0]?.status;
  if (estado === "COMPLETED" && !(await puedeAnular(req))) {
    throw new ApiError(403, "Este túnel ya terminó: para corregirlo escriba la clave del administrador arriba de la pantalla (🔒 Clave para corregir).");
  }
  const result = await inTransaction((client) => updateDryingReport(client, dryingId, body));
  res.json(result);
}));

// Cuadrilla(s) que llenaron un túnel (división por QQ). Lo consume la vista de
// Secadoras: por defecto una sola cuadrilla = 100% del QQ; se puede dividir.
processFlowRouter.get("/drying/:dryingId/cuadrilla", asyncRoute(async (req, res) => {
  const dryingId = String(req.params.dryingId);
  const report = await pool.query(
    "SELECT id, tunnel_number, total_quintals::float AS total_quintals FROM drying_tunnel_reports WHERE id = $1",
    [dryingId]
  );
  if (!report.rowCount) throw new ApiError(404, "Secado no encontrado");
  const splits = await pool.query(
    `SELECT a.id, a.worker_name, a.activity_id, act.name AS activity_name,
            act.unit_rate::float AS unit_rate, a.quintals::float AS quintals,
            EXISTS(
              SELECT 1 FROM cuadrilla_entries e
              WHERE e.origen='SECADORA' AND e.momento='LLENADO'
                AND e.referencia_id = a.drying_report_id
                AND lower(btrim(e.worker_name)) = lower(btrim(a.worker_name))
            ) AS already_generated
     FROM drying_tunnel_cuadrilla a
     JOIN cuadrilla_activities act ON act.id = a.activity_id
     WHERE a.drying_report_id = $1 AND a.momento = 'LLENADO'
     ORDER BY a.worker_name`,
    [dryingId]
  );
  res.json({ report: report.rows[0], splits: splits.rows });
}));

// Asigna/actualiza la(s) cuadrilla(s) del llenado. Acepta quintals explícitos o
// percent (del QQ del túnel). Un array vacío borra las asignaciones. Valida que
// la suma no supere el QQ del túnel. NO toca los tickets ni el inventario.
processFlowRouter.post("/drying/:dryingId/cuadrilla", asyncRoute(async (req, res) => {
  const dryingId = String(req.params.dryingId);
  const body = z.object({
    splits: z.array(z.object({
      worker_name: z.string().min(2),
      activity_id: z.string().uuid(),
      quintals: z.number().nonnegative().optional(),
      percent: z.number().min(0).max(100).optional()
    })).max(6)
  }).parse(req.body);
  const userId = (req as AuthenticatedRequest).user?.id ?? null;

  const result = await inTransaction(async (client) => {
    const report = await client.query(
      "SELECT total_quintals::float AS total_quintals FROM drying_tunnel_reports WHERE id = $1 FOR UPDATE",
      [dryingId]
    );
    if (!report.rowCount) throw new ApiError(404, "Secado no encontrado");
    const totalQQ = Number(report.rows[0].total_quintals) || 0;

    // Resuelve el QQ de cada cuadrilla: explícito, o por porcentaje, o —si es una
    // sola sin dato— el 100% del túnel.
    const single = body.splits.length === 1;
    const resolved = body.splits.map((s) => {
      let qq = s.quintals;
      if (qq == null && s.percent != null) qq = round2((s.percent / 100) * totalQQ);
      if (qq == null && single) qq = totalQQ;
      return { worker_name: s.worker_name.trim(), activity_id: s.activity_id, quintals: round2(qq ?? 0) };
    });
    // Sin trabajadores repetidos (case-insensitive).
    const nombres = new Set(resolved.map((r) => r.worker_name.toLowerCase()));
    if (nombres.size !== resolved.length) throw new ApiError(400, "Hay cuadrillas repetidas en la división.");
    const suma = round2(resolved.reduce((s, r) => s + r.quintals, 0));
    if (suma - totalQQ > 0.01) {
      throw new ApiError(400, `La suma de la división (${suma} QQ) supera el total del túnel (${totalQQ} QQ).`);
    }

    // Reemplaza las asignaciones. Además borra los pagos ya generados de las
    // cuadrillas que se quitan, para no dejar cobros huérfanos.
    const nuevosNombres = resolved.map((r) => r.worker_name);
    await client.query(
      `DELETE FROM cuadrilla_entries
       WHERE origen='SECADORA' AND momento='LLENADO' AND referencia_id = $1
         AND ($2::text[] = '{}' OR lower(btrim(worker_name)) <> ALL(SELECT lower(btrim(x)) FROM unnest($2::text[]) x))`,
      [req.params.dryingId, nuevosNombres]
    );
    await client.query("DELETE FROM drying_tunnel_cuadrilla WHERE drying_report_id = $1 AND momento = 'LLENADO'", [dryingId]);
    for (const r of resolved) {
      await client.query(
        `INSERT INTO drying_tunnel_cuadrilla (drying_report_id, worker_name, activity_id, quintals, momento, created_by)
         VALUES ($1, $2, $3, $4, 'LLENADO', $5)`,
        [req.params.dryingId, r.worker_name, r.activity_id, r.quintals, userId]
      );
    }
    return { splits: resolved.length, total_asignado: suma, total_tunel: totalQQ };
  });
  res.json(result);
}));

// Asignar cuadrilla y LIQUIDAR el túnel en un solo paso (la cuadrilla es una sola
// entidad: cobra el 100% del QQ del túnel; ellos se reparten internamente). Asigna
// el grupo y genera el pago en la MISMA transacción. Devuelve el pago generado
// para que el frontend lo baje a la tabla sin recargar.
processFlowRouter.patch("/drying/:dryingId/cuadrilla", asyncRoute(async (req, res) => {
  const dryingId = String(req.params.dryingId);
  const body = z.object({
    worker_name: z.string().min(2),
    momento: z.enum(["LLENADO", "VACIADO"]).default("LLENADO")
  }).parse(req.body);
  const worker = body.worker_name.trim();
  const momento = body.momento;
  const userId = (req as AuthenticatedRequest).user?.id ?? null;

  const result = await inTransaction(async (client) => {
    const rep = await client.query(
      `SELECT d.tunnel_number, d.total_quintals::float AS total_quintals,
              COALESCE(d.filled_at, d.dry_start_at::date, d.created_at::date) AS work_date,
              l.accionista_id
       FROM drying_tunnel_reports d
       LEFT JOIN lots l ON l.id = d.lot_id
       WHERE d.id = $1 FOR UPDATE`,
      [dryingId]
    );
    if (!rep.rowCount) throw new ApiError(404, "Secado no encontrado");
    const tunnel = Number(rep.rows[0].tunnel_number);
    const totalQQ = Number(rep.rows[0].total_quintals) || 0;

    // La labor depende del momento: LLENADO → "RECEPCION A TUNEL N";
    // VACIADO → "BOTADA DE TUNEL". Ambas con su tarifa por QQ del catálogo.
    const laborName = momento === "VACIADO" ? "BOTADA DE TUNEL" : `RECEPCION A TUNEL ${tunnel}`;
    const act = await getEffectiveCuadrillaActivityByName(client, laborName, rep.rows[0].accionista_id ?? null);
    if (!act) {
      throw new ApiError(400, `Configura la tarifa de la labor "${laborName}" en Cuadrilla → Actividades antes de procesar.`);
    }
    const activityId = act.id;
    const rate = Number(act.unit_rate);
    const workDate = toDateOnly(rep.rows[0].work_date);

    // Asignación única al grupo (100% del QQ) para ESE momento — reemplaza la previa.
    await client.query("DELETE FROM drying_tunnel_cuadrilla WHERE drying_report_id = $1 AND momento = $2", [dryingId, momento]);
    await client.query(
      `INSERT INTO drying_tunnel_cuadrilla (drying_report_id, worker_name, activity_id, quintals, momento, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [dryingId, worker, activityId, totalQQ, momento, userId]
    );
    // Quita pagos previos de otras cuadrillas en este túnel/momento (sin huérfanos).
    await client.query(
      `DELETE FROM cuadrilla_entries
       WHERE origen='SECADORA' AND momento = $3 AND referencia_id = $1
         AND lower(btrim(worker_name)) <> lower(btrim($2))`,
      [dryingId, worker, momento]
    );
    // Genera el pago global (100%).
    const entry = await upsertCuadrillaSecadoraEntry(client, {
      referencia_id: dryingId,
      tunnel_number: tunnel,
      momento,
      activity_id: activityId,
      worker_name: worker,
      quantity: totalQQ,
      work_date: workDate,
      created_by: userId,
      accionista_id: rep.rows[0].accionista_id ?? null
    });
    if (!entry) throw new ApiError(400, "No se pudo generar el pago (revisa la cuadrilla y la tarifa).");

    return {
      drying_report_id: dryingId,
      tunnel_number: tunnel,
      momento,
      work_date: workDate,
      worker_name: worker,
      activity_id: activityId,
      activity_name: act.name,
      unit_rate: rate,
      quintals: round2(totalQQ),
      subtotal: round2(totalQQ * rate),
      already_generated: true
    };
  });
  res.json(result);
}));

processFlowRouter.get("/lots/:lotId", asyncRoute(async (req, res) => {
  const lotId = String(req.params.lotId);
  const lot = await pool.query(
    `SELECT l.*, f.full_name AS farmer_name
     FROM lots l
     LEFT JOIN farmers f ON f.id = l.farmer_id
     WHERE l.id = $1`,
    [lotId]
  );
  if (!lot.rowCount) throw new ApiError(404, "Lote no encontrado");

  const [reports, links, tunnels] = await Promise.all([
    pool.query(
      `SELECT *
       FROM lot_process_reports
      WHERE lot_id = $1
      ORDER BY sequence ASC, created_at ASC`,
      [lotId]
    ),
    pool.query(
      `SELECT l.*
       FROM lot_process_report_links l
       JOIN lot_process_reports r ON r.id = l.from_report_id
       WHERE r.lot_id = $1
       ORDER BY l.created_at ASC`,
      [lotId]
    ),
    pool.query(
      `SELECT d.*,
              EXISTS (
                SELECT 1 FROM processing_batches b WHERE (b.drying_report_id = d.id OR b.id IN (SELECT jl.processing_batch_id FROM processing_batch_drying_lots jl WHERE jl.drying_report_id = d.id)) AND b.finished_at IS NOT NULL
              ) AS is_processed,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'lot_id', dl.lot_id, 'weighing_ticket_id', dl.weighing_ticket_id,
                    'lot_code', dl.lot_code,
                    'farmer_name', dl.farmer_name,
                    'net_weight_kg', dl.net_weight_kg,
                    'quintals', dl.quintals
                  )
                  ORDER BY dl.created_at ASC
                ) FILTER (WHERE dl.lot_id IS NOT NULL),
                '[]'::jsonb
              ) AS lots
       FROM drying_tunnel_reports d
       LEFT JOIN drying_tunnel_report_lots dl ON dl.drying_report_id = d.id
       WHERE d.lot_id = $1
          OR EXISTS (
            SELECT 1
            FROM drying_tunnel_report_lots lot_link
            WHERE lot_link.drying_report_id = d.id
              AND lot_link.lot_id = $1
          )
       GROUP BY d.id
       ORDER BY d.tunnel_number ASC, d.created_at ASC`,
      [lotId]
    )
  ]);

  res.json({
    lot: lot.rows[0],
    reports: reports.rows,
    links: links.rows,
    tunnels: tunnels.rows
  });
}));

processFlowRouter.post("/lots/:lotId/reports", asyncRoute(async (req, res) => {
  const lotId = String(req.params.lotId);
  const body = z.object({
    stage: stageSchema,
    title: z.string().min(2),
    reference_type: z.string().optional(),
    reference_id: z.string().uuid().optional(),
    report_data: z.record(z.unknown()).default({}),
    notes: z.string().optional(),
    parent_report_id: z.string().uuid().nullable().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    await assertLotExists(client, lotId);
    return createLotProcessReport(client, {
      lotId,
      stage: body.stage as ProcessStage,
      title: body.title,
      referenceType: body.reference_type,
      referenceId: body.reference_id,
      data: body.report_data,
      notes: body.notes,
      createdBy: body.created_by,
      parentReportId: body.parent_report_id
    });
  });

  res.status(201).json(result);
}));

// (Se eliminó POST /lots/:lotId/drying: en el modelo actual el lote no existe
// antes del secado, se forma justamente al agrupar los ingresos en el túnel.)

processFlowRouter.post("/lots/:lotId/link", asyncRoute(async (req, res) => {
  const lotId = String(req.params.lotId);
  const body = z.object({
    from_report_id: z.string().uuid(),
    to_report_id: z.string().uuid(),
    link_type: z.string().default("NEXT")
  }).parse(req.body);

  await inTransaction(async (client) => {
    await assertLotExists(client, lotId);
    await linkLotProcessReports(client, body.from_report_id, body.to_report_id, body.link_type);
  });

  res.status(201).json({ ok: true });
}));

// Aquí NACE el lote: se agrupan varios ingresos de materia prima (pesajes de
// báscula) en un túnel, y ese grupo es el lote. De aquí en adelante el proceso
// (pilado, inventario, liquidación) trabaja con el lote.
// Actividad + TARIFA del pago de cuadrilla por 'secado en tendal', según el
// DESTINO elegido por el operador:
//   · GRANEL   → tarifa "SECADO EN TENDAL" (se paga por QQ).
//   · ENSACADO → tarifa "TENDAL POR SACO"  (se paga por saco).
// Búsqueda por string EXACTO y, si no aparece, por LIKE. Como último recurso se
// crea/usa el placeholder "SECADO EN TENDAL" para no dejar el secado sin labor.
export async function resolveTendalActivity(
  client: PoolClient,
  mode: "GRANEL" | "ENSACADO",
  accionistaId?: string | null
): Promise<{ id: string; name: string; unit_rate: number }> {
  const target = mode === "ENSACADO" ? "TENDAL POR SACO" : "SECADO EN TENDAL";
  const effective = await getEffectiveCuadrillaActivityByName(client, target, accionistaId ?? null);
  if (effective) return { id: effective.id, name: effective.name, unit_rate: Number(effective.unit_rate) };
  const exact = await client.query(
    "SELECT id, name, unit_rate::float AS unit_rate FROM cuadrilla_activities WHERE upper(btrim(name)) = $1 AND is_active = true LIMIT 1",
    [target]
  );
  if (exact.rowCount) return { id: exact.rows[0].id, name: exact.rows[0].name, unit_rate: Number(exact.rows[0].unit_rate) };
  const like = await client.query(
    "SELECT id, name, unit_rate::float AS unit_rate FROM cuadrilla_activities WHERE upper(btrim(name)) LIKE $1 AND is_active = true ORDER BY name LIMIT 1",
    [`%${target}%`]
  );
  if (like.rowCount) return { id: like.rows[0].id, name: like.rows[0].name, unit_rate: Number(like.rows[0].unit_rate) };
  const found = await client.query("SELECT id, name, unit_rate::float AS unit_rate FROM cuadrilla_activities WHERE upper(btrim(name)) = 'SECADO EN TENDAL' LIMIT 1");
  if (found.rowCount) return { id: found.rows[0].id, name: found.rows[0].name, unit_rate: Number(found.rows[0].unit_rate) };
  const created = await client.query("INSERT INTO cuadrilla_activities (name, unit_rate, is_active) VALUES ('SECADO EN TENDAL', 0, true) RETURNING id, name, unit_rate::float AS unit_rate");
  return { id: created.rows[0].id, name: created.rows[0].name, unit_rate: Number(created.rows[0].unit_rate) };
}

// ── Reglas de NÓMINA y COBRO del TENDAL (fuente única: cierre + auditoría) ──
// Solo aplican al Tendal; los túneles NO pasan por aquí.
//   · Nómina (cuadrilla): A GRANEL → actividad "SECADO EN TENDAL" × QQ;
//     ENSACADO → actividad "TENDAL POR SACO" × QQ. SIEMPRE por PESO (quintales),
//     NUNCA por número de sacos/bultos (los sacos solo se anotan como dato).
//     La tarifa sale SIEMPRE de la tabla de actividades de Cuadrilla (efectiva
//     por socio). El viejo campo labor_rates.tendal_per_qq ya no se usa.
//   · Cobro (CxC): A GRANEL → "Secado A Granel / Directo a Producción";
//     EN SACO → "Secado En Saco" (si está en 0, la de granel). Ambas de
//     Configuración → Tarifas de Servicios. Las dos reglas son independientes.
export async function calcularPagoCuadrillaTendal(
  client: PoolClient,
  opts: { recepcionEmpaque: string | null; recepcionSacos: number | null; totalQuintals: number; accionistaId?: string | null; recalentado?: boolean }
) {
  const esEnsacado = String(opts.recepcionEmpaque ?? "").toUpperCase() === "SACOS";
  const activity = opts.recalentado
    ? await resolveRecalentadoTendalActivity(client, opts.accionistaId ?? null)
    : await resolveTendalActivity(client, esEnsacado ? "ENSACADO" : "GRANEL", opts.accionistaId ?? null);
  const sacos = Number(opts.recepcionSacos) || 0;
  // Regla de negocio: el pago es por PESO. Antes, ensacado multiplicaba por el
  // número de sacos entregados (ej. 15 sacos × $2) → bug corregido.
  const cantidad = round2(Number(opts.totalQuintals) || 0);
  const unitRate = Number(activity.unit_rate);
  return {
    esEnsacado,
    activity,
    cantidad,
    unitRate,
    subtotal: round2(cantidad * unitRate),
    unidad: esEnsacado && sacos > 0 ? `Quintales (${sacos} sacos)` : "Quintales",
    modoLabel: opts.recalentado ? "Recalentado" : esEnsacado ? "Ensacado" : "A granel"
  };
}

// 🔥 Recalentar en tendal: la cuadrilla cobra con la actividad «RECALENTADO TENDAL» (por QQ, del peso que ya tenía).
async function resolveRecalentadoTendalActivity(client: PoolClient, accionistaId: string | null) {
  const a = await getEffectiveCuadrillaActivityByName(client, "RECALENTADO TENDAL", accionistaId);
  if (!a) throw new ApiError(400, "Falta la actividad «RECALENTADO TENDAL» en Cuadrilla → Actividades (o está inactiva).");
  return { id: a.id, name: a.name, unit_rate: Number(a.unit_rate) };
}

// 🔥 Cobro al CLIENTE DE SERVICIO por recalentar su arroz ya seco (dueño 2026-12-04: «sí se cobra»). Tarifa de planta
// «Recalentado ($ x QQ)»; en 0 no se cobra (el dueño todavía no la sabe). Una vez por recalentado, a la Matriz.
async function cobrarRecalentadoServicio(client: PoolClient, dryingReportId: string): Promise<void> {
  const row = (await client.query(
    `SELECT d.status, d.dry_method, d.botada_empaque, d.recepcion_empaque, d.total_quintals::float AS qq,
            l.lot_code, l.operation_type, l.is_maquila, l.farmer_id, l.accionista_id
       FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id WHERE d.id = $1 AND d.recalentado`, [dryingReportId]
  )).rows[0];
  if (!row || String(row.status) !== "COMPLETED") return;
  // Dueño 2026-12-04: a los SOCIOS no se les cobra (su arroz propio); al cliente EXTERNO, lo mismo que una secada.
  if (normalizeDryingOperationType(row.operation_type, Boolean(row.is_maquila)) === "COMPRA") return;
  const dup = await client.query("SELECT 1 FROM accounts_receivable WHERE reference_type = 'recalentado_service' AND reference_id = $1 LIMIT 1", [dryingReportId]);
  if (dup.rowCount) return;
  const rates = await getRates(client, row.accionista_id ?? null);
  const esTendalR = String(row.dry_method ?? "").toUpperCase() === "TENDAL";
  const enSaco = String((esTendalR ? row.recepcion_empaque : row.botada_empaque) ?? "").toUpperCase() === "SACOS";
  const rateGranel = Number(rates.secado_servicio_per_qq ?? 0);
  const rateSaco = Number(rates.secado_servicio_saco_per_qq ?? 0);
  const rate = enSaco && rateSaco > 0 ? rateSaco : rateGranel;
  const qq = round2(Number(row.qq) || 0);
  if (rate <= 0 || qq <= 0) return;
  const monto = round2(qq * rate);
  const farmerName = row.farmer_id
    ? ((await client.query("SELECT full_name FROM farmers WHERE id = $1", [row.farmer_id])).rows[0]?.full_name ?? "cliente de servicio")
    : "cliente de servicio";
  const donde = String(row.dry_method ?? "").toUpperCase() === "TENDAL" ? "en tendal" : "en túnel";
  await client.query(
    `INSERT INTO accounts_receivable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, $2, 'recalentado_service', $3, $4, $5, $5, 'CONFIRMED')`,
    [await getMatrizId(client), row.farmer_id ?? null, dryingReportId,
     `Recalentado ${donde} - Lote ${row.lot_code} (${qq} QQ × $${rate}) - ${farmerName}`, monto]
  );
}

// Espejo EXACTO de la rama Tendal de autoCobrarSecadoServicio, para AUDITAR
// cobros ya emitidos (esa función la comparten los túneles y no se toca).
// Devuelve null si el tendal no genera cobro (no es Solo Secado o sin QQ).
export async function calcularCobroTendal(client: PoolClient, dryingReportId: string) {
  const r = await client.query(
    `SELECT d.lot_id, d.recepcion_empaque, l.lot_code, l.operation_type, l.farmer_id, l.accionista_id,
            COALESCE((SELECT SUM(t.quintals) FROM weighing_tickets t WHERE t.lot_id = l.id), 0)::float AS qq
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     WHERE d.id = $1 AND upper(COALESCE(d.dry_method, '')) = 'TENDAL' AND NOT d.recalentado`,
    [dryingReportId]
  );
  if (!r.rowCount) return null;
  const row = r.rows[0];
  if (String(row.operation_type ?? "").toUpperCase() !== "SECADO") return null;
  const qq = round2(Number(row.qq) || 0);
  if (qq <= 0) return null;
  const rates = await getRates(client, row.accionista_id ?? null);
  const enSaco = String(row.recepcion_empaque ?? "").toUpperCase() === "SACOS";
  const rateGranel = Number(rates.secado_servicio_per_qq ?? 0);
  const rateSaco = Number(rates.secado_servicio_saco_per_qq ?? 0);
  const rate = enSaco && rateSaco > 0 ? rateSaco : rateGranel;
  const farmerName = row.farmer_id
    ? ((await client.query("SELECT full_name FROM farmers WHERE id = $1", [row.farmer_id])).rows[0]?.full_name ?? "cliente de servicio")
    : "cliente de servicio";
  return {
    lotId: String(row.lot_id),
    lotCode: String(row.lot_code),
    farmerId: row.farmer_id as string | null,
    qq,
    enSaco,
    rate,
    monto: round2(qq * rate),
    description: `Servicio de Secado en Tendal (${enSaco ? "en saco" : "a granel"}) - Lote ${row.lot_code} (${qq} QQ × $${rate}) - ${farmerName}`
  };
}

// Pago a la CUADRILLA por un secado en TENDAL. Se ejecuta SOLO al FINALIZAR el
// tendal (no al guardarlo en proceso), para soportar el secado multi-día. Es
// IDEMPOTENTE: si el tendal ya tiene su cobro registrado, no duplica. Lanza un
// error claro si la tarifa no existe (para no finalizar sin pagar). El modo
// (GRANEL/ENSACADO) se deriva del empaque de recepción del reporte.
async function registrarPagoCuadrillaTendal(
  client: PoolClient,
  opts: { dryingReportId: string; lotCode: string; totalQuintals: number; recepcionEmpaque: string | null; recepcionSacos: number | null; workDate: string | null; createdBy?: string | null; accionistaId?: string | null; recalentado?: boolean }
): Promise<void> {
  const yaCobrado = await client.query(
    "SELECT 1 FROM cuadrilla_entries WHERE origen = 'TENDAL' AND referencia_id = $1 LIMIT 1",
    [opts.dryingReportId]
  );
  if (yaCobrado.rowCount) return; // idempotente
  const esEnsacado = String(opts.recepcionEmpaque ?? "").toUpperCase() === "SACOS";
  try {
    const { activity: tendalAct, cantidad, unitRate, subtotal, unidad, modoLabel } = await calcularPagoCuadrillaTendal(client, opts);
    await client.query(
      `INSERT INTO drying_tunnel_cuadrilla (drying_report_id, worker_name, activity_id, quintals, momento, created_by)
       VALUES ($1, 'CUADRILLA', $2, $3, 'VACIADO', $4)`,
      [opts.dryingReportId, tendalAct.id, cantidad, opts.createdBy ?? null]
    );
    await client.query(
      `INSERT INTO cuadrilla_entries
         (work_date, activity_id, activity_name, worker_name, quantity, unit_rate, subtotal, notes, origen, referencia_id, momento, created_by)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, 'CUADRILLA', $4, $5, $6, $7, 'TENDAL', $8, 'VACIADO', $9)`,
      [opts.workDate, tendalAct.id, tendalAct.name, cantidad, unitRate, subtotal,
       opts.recalentado ? `🔥 Recalentado en tendal - Lote ${opts.lotCode} - ${cantidad} ${unidad}` : `Secado en tendal (${modoLabel}) - Lote ${opts.lotCode} - ${cantidad} ${unidad}`,
       opts.dryingReportId, opts.createdBy ?? null]
    );
  } catch (err) {
    const detalle = err instanceof Error ? err.message : String(err);
    console.error("[tendal] No se pudo registrar el pago de la cuadrilla del secado en tendal", {
      drying_report_id: opts.dryingReportId, lot_code: opts.lotCode, error: detalle
    });
    if (err instanceof ApiError && err.statusCode === 400) throw err;
    const tarifaEsperada = opts.recalentado ? "RECALENTADO TENDAL" : esEnsacado ? "TENDAL POR SACO" : "SECADO EN TENDAL";
    throw new ApiError(500, `No se pudo registrar el pago de la cuadrilla del secado en tendal. Verifica que la tarifa "${tarifaEsperada}" exista y esté activa en Cuadrilla → Actividades. Detalle: ${detalle}`);
  }
}

export async function createDryingBatch(client: PoolClient, body: z.infer<typeof dryingBodySchema>) {
  const compartir = body.dry_method !== "TENDAL" && Boolean(body.tunnel_number) && body.compartir_secadora;
  // Una hora final sin hora de inicio no es un secado terminado (pedido del dueño 2026-11-14: el celular puso la hora del
  // momento al elegir la fecha y el túnel quedó «ya terminó de secar», sin poder sumarle arroz).
  if (body.dry_method !== "TENDAL" && body.dry_end_at && !body.dry_start_at) {
    throw new ApiError(400, "Pusiste la hora final del secado sin la hora de inicio del motor: borra la hora final (se pone al terminar de secar) o escribe primero la hora de inicio.");
  }
  if (body.dry_method !== "TENDAL" && body.tunnel_number) {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71_001, body.tunnel_number]);
    if (!compartir) await assertTunnelAvailable(client, body.tunnel_number);
  }

  const uniqueIds = [...new Set(body.entry_ids)];
  const entries = await client.query<{
    id: string;
    accionista_id: string | null;
    operation_type: string | null;
    is_maquila: boolean;
  }>(
    `SELECT id, accionista_id, operation_type, is_maquila
     FROM weighing_tickets
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds]
  );
  if (entries.rowCount !== uniqueIds.length) {
    throw new ApiError(404, "Uno o más ingresos de materia prima no existen");
  }

  const groups = groupDryingEntries(entries.rows);
  if (compartir) await assertTunnelCompartible(client, body.tunnel_number!);
  const porId = new Map(entries.rows.map((e) => [e.id, e]));
  const reports = [];
  let sumados = 0;
  const separated = groups.length > 1;
  for (const entryIds of groups) {
    // ➕ Faltó un peso: si el túnel ya tiene el secado de este mismo dueño y tipo, los tickets se SUMAN a ese secado.
    if (compartir) {
      const mismo = await secadoMismoDuenoEnTunel(client, body.tunnel_number!, porId.get(entryIds[0])!);
      if (mismo) {
        reports.push(await sumarTicketsASecado(client, mismo, entryIds, body.created_by ?? null));
        sumados++;
        continue;
      }
    }
    reports.push(await createDryingReport(
      client,
      { ...body, entry_ids: entryIds, lot_code: separated ? undefined : body.lot_code },
      { skipTunnelOccupancyCheck: body.dry_method !== "TENDAL" }
    ));
  }
  return { reports, separated, sumados };
}

// El secado EN PROCESO de un túnel que es del mismo dueño y tipo que el ticket (para sumarle el peso que faltó).
async function secadoMismoDuenoEnTunel(
  client: PoolClient,
  tunnelNumber: number,
  e: { accionista_id: string | null; operation_type: string | null; is_maquila: boolean }
): Promise<string | null> {
  const r = await client.query(
    `SELECT d.id, l.accionista_id, l.operation_type, l.is_maquila
       FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id
      WHERE d.tunnel_number = $1 AND d.status = 'IN_PROGRESS' AND NOT d.recalentado`,
    [tunnelNumber]
  );
  const clave = (acc: string | null, op: unknown, maq: boolean) => `${acc ?? "SIN_SOCIO"}|${normalizeDryingOperationType(op, Boolean(maq))}`;
  const buscada = clave(e.accionista_id, e.operation_type, e.is_maquila);
  const fila = r.rows.find((x) => clave(x.accionista_id, x.operation_type, x.is_maquila) === buscada);
  return fila ? String(fila.id) : null;
}

// 🗓️ RECALCULAR la jornada del secador de un rango de días con la regla vigente (el día es el de la HORA DE INICIO).
// Para los días que ya se habían contado por la fecha de llenado. Solo toca jornadas PENDIENTES de secados; lo pagado
// no se modifica. Un día que se quedó sin túneles iniciados vuelve a ser solo guardianía.
processFlowRouter.post("/drying/secador/recalcular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const dias = (await client.query(
      `SELECT DISTINCT btrim(COALESCE(operator_name, '')) AS worker, ${diaSecadorSql()} AS dia
         FROM drying_tunnel_reports
        WHERE ${diaSecadorSql()} BETWEEN $1::date AND $2::date AND (status = 'COMPLETED' OR dry_start_at IS NOT NULL)
       UNION
       SELECT DISTINCT btrim(worker_name), work_date FROM worker_payments
        WHERE worker_role = 'SECADOR' AND status = 'PENDING' AND reference_type = 'drying_report'
          AND work_date BETWEEN $1::date AND $2::date`,
      [body.from, body.to]
    )).rows;
    await recontarJornadasSecador(client, dias);
    // Jornadas pendientes cuyo día ya no tiene ningún túnel iniciado: quedan solo con la guardianía.
    const sinTuneles = (await client.query(
      `SELECT wp.id FROM worker_payments wp
        WHERE wp.worker_role = 'SECADOR' AND wp.status = 'PENDING' AND wp.reference_type = 'drying_report'
          AND wp.tunnels > 0 AND wp.work_date BETWEEN $1::date AND $2::date
          AND NOT EXISTS (SELECT 1 FROM drying_tunnel_reports d
                           WHERE btrim(COALESCE(d.operator_name, '')) = btrim(wp.worker_name)
                             AND ${diaSecadorSql("d.")} = wp.work_date AND d.dry_start_at IS NOT NULL)`,
      [body.from, body.to]
    )).rows;
    if (sinTuneles.length) {
      const rates = await getRates(client, await getMatrizId(client));
      const g = round2(Number(rates.secador_guardiania ?? 0));
      await client.query(
        `UPDATE worker_payments SET tunnels = 0, base_amount = $2, net_amount = $2 - COALESCE(discount, 0),
                notes = 'Guardianía de turno · sin túneles iniciados ese día'
          WHERE id = ANY($1::uuid[])`,
        [sinTuneles.map((x) => x.id), g]
      );
    }
    const jornadas = (await client.query(
      `SELECT worker_name, work_date::text AS dia, tunnels, base_amount::float AS base, status
         FROM worker_payments WHERE worker_role = 'SECADOR' AND work_date BETWEEN $1::date AND $2::date ORDER BY work_date, worker_name`,
      [body.from, body.to]
    )).rows;
    return { dias_revisados: dias.length, solo_guardiania: sinTuneles.length, jornadas };
  });
  res.json(result);
}));

// ➖ Quitar un peso mal puesto de una secadora en proceso (pedido del dueño 2026-11-23).
processFlowRouter.post("/drying/:dryingId/quitar-ticket", asyncRoute(async (req, res) => {
  const body = z.object({ weighing_ticket_id: z.string().uuid() }).parse(req.body);
  res.json(await inTransaction((client) => quitarTicketDeSecado(client, String(req.params.dryingId), body.weighing_ticket_id, (req as AuthenticatedRequest).user?.id ?? null)));
}));

// 🔀 CAMBIAR DE SECADORA (pedido del dueño 2026-10-29: «lo de la secadora 1 va en la 2 y lo de la 2 en la 1»).
// Se mueve TODO lo que hay en el túnel de ese secado (es el túnel físico) al túnel elegido; si el elegido también está
// lleno, se INTERCAMBIAN. Solo mientras el motor NO arranca: ningún secado con hora de inicio, hora final, combustible
// o el llenado de la cuadrilla ya pagado. Cambia túnel, nombre de secadora, motor, el informe del túnel, la nota del
// lote y la labor/pago del llenado de la cuadrilla (la tarifa es por túnel).
processFlowRouter.post("/drying/:dryingId/cambiar-secadora", asyncRoute(async (req, res) => {
  const body = z.object({ tunnel_number: z.coerce.number().int().min(1).max(3) }).parse(req.body);
  const dryingId = String(req.params.dryingId);
  const result = await inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71_001, 0]);
    const rep = (await client.query("SELECT id, tunnel_number, status, dry_method FROM drying_tunnel_reports WHERE id = $1", [dryingId])).rows[0];
    if (!rep) throw new ApiError(404, "Secado no encontrado");
    if (rep.status !== "IN_PROGRESS" || String(rep.dry_method ?? "TUNEL").toUpperCase() === "TENDAL" || !rep.tunnel_number) {
      throw new ApiError(409, "Solo se cambia de secadora un secado de túnel que sigue en proceso.");
    }
    const origen = Number(rep.tunnel_number), destino = body.tunnel_number;
    if (origen === destino) throw new ApiError(400, `Ya está en la secadora ${destino}.`);
    const involucrados = (await client.query(
      `SELECT d.id, d.tunnel_number, d.dry_start_at, d.dry_end_at, d.motor_fuel_id, d.process_report_id, d.lot_id,
              EXISTS (SELECT 1 FROM cuadrilla_entries e WHERE e.origen = 'SECADORA' AND e.referencia_id = d.id
                        AND e.momento = 'LLENADO' AND e.paid_at IS NOT NULL) AS llenado_pagado
         FROM drying_tunnel_reports d
        WHERE d.status = 'IN_PROGRESS' AND d.tunnel_number = ANY($1::int[]) AND COALESCE(d.dry_method, 'TUNEL') <> 'TENDAL'
        FOR UPDATE`,
      [[origen, destino]]
    )).rows;
    for (const d of involucrados) {
      const t = d.tunnel_number;
      if (d.dry_start_at) throw new ApiError(409, `La secadora ${t} ya tiene hora de inicio (el motor arrancó): ya no se cambia de secadora. Si de verdad no ha arrancado, borra primero la hora de inicio.`);
      if (d.dry_end_at || d.motor_fuel_id) throw new ApiError(409, `La secadora ${t} ya terminó de secar: no se cambia.`);
      if (d.llenado_pagado) throw new ApiError(409, `La cuadrilla del llenado de la secadora ${t} ya se pagó: no se cambia de secadora.`);
    }
    // El motor de destino no puede estar ya encendido con otra secadora.
    const motorDestino = motorDeSecadora(`Secadora ${destino}`);
    const encendido = await client.query(
      `SELECT 1 FROM drying_tunnel_reports WHERE motor_number = $1 AND motor_fuel_id IS NULL AND dry_start_at IS NOT NULL
          AND status = 'IN_PROGRESS' AND NOT (id = ANY($2::uuid[])) LIMIT 1`,
      [motorDestino, involucrados.map((d) => d.id)]
    );
    if (encendido.rowCount) throw new ApiError(409, `El motor de la secadora ${destino} ya está encendido: no se le puede pasar este arroz.`);

    const movidos: Array<{ id: string; de: number; a: number }> = [];
    for (const d of involucrados) {
      const nuevo = Number(d.tunnel_number) === origen ? destino : origen;
      const secadora = `Secadora ${nuevo}`;
      await client.query(
        "UPDATE drying_tunnel_reports SET tunnel_number = $2, dryer_name = $3, motor_number = $4 WHERE id = $1",
        [d.id, nuevo, secadora, motorDeSecadora(secadora)]
      );
      if (d.process_report_id) {
        await client.query(
          `UPDATE lot_process_reports SET stage = $2, report_title = $3,
                  report_data = report_data || jsonb_build_object('tunnel_number', $4::int, 'dryer_name', $5::text)
            WHERE id = $1`,
          [d.process_report_id, `TUNEL_${nuevo}`, `Informe Tunel ${nuevo}`, nuevo, secadora]
        );
      }
      await client.query(
        "UPDATE lots SET notes = regexp_replace(COALESCE(notes, ''), 'túnel [0-9]+', $2) WHERE id = $1",
        [d.lot_id, `túnel ${nuevo}`]
      );
      await moverCuadrillaLlenadoDeTunel(client, String(d.id), nuevo);
      movidos.push({ id: String(d.id), de: Number(d.tunnel_number), a: nuevo });
    }
    return { movidos, intercambio: movidos.some((m) => m.de === destino) };
  });
  res.json(result);
}));

// ➖ QUITAR un ticket de un secado EN PROCESO: lo contrario de sumarTicketsASecado. Sirve también con el motor encendido
// (es corregir un error, no mover arroz). El ticket queda libre para otra secadora; bajan los QQ/kg del secado, su informe
// y el pago de la cuadrilla. El combustible y el servicio se calculan al finalizar, ya con los QQ nuevos.
export async function quitarTicketDeSecado(client: PoolClient, dryingId: string, ticketId: string, userId: string | null) {
  const rep = (await client.query(
    `SELECT d.*, l.accionista_id, l.lot_code FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id WHERE d.id = $1 FOR UPDATE OF d`,
    [dryingId]
  )).rows[0];
  if (!rep) throw new ApiError(404, "Secado no encontrado");
  const t = rep.tunnel_number;
  if (String(rep.dry_method ?? "TUNEL").toUpperCase() === "TENDAL") throw new ApiError(400, "De un secado en tendal no se quitan tickets así.");
  if (rep.recalentado) throw new ApiError(400, "Es un recalentado: no tiene pesos propios. Si se equivocaron, anule el recalentado.");
  if (rep.status !== "IN_PROGRESS" || rep.motor_fuel_id) throw new ApiError(409, `El secado del túnel ${t} ya se finalizó: reábrelo primero para quitar un peso.`);
  const miembros = (await client.query(
    "SELECT id, weighing_ticket_id, lot_code FROM drying_tunnel_report_lots WHERE drying_report_id = $1 FOR UPDATE", [dryingId]
  )).rows;
  const m = miembros.find((x) => x.weighing_ticket_id === ticketId);
  if (!m) throw new ApiError(404, "Ese peso ya no está en esta secadora. Refresca la pantalla.");
  if (miembros.length < 2) throw new ApiError(409, "Es el único peso de este secado: no se puede dejar la secadora vacía.");
  const pagado = await client.query(
    "SELECT 1 FROM cuadrilla_entries WHERE origen = 'SECADORA' AND referencia_id = $1 AND paid_at IS NOT NULL LIMIT 1", [dryingId]
  );
  if (pagado.rowCount) throw new ApiError(409, `La cuadrilla del túnel ${t} ya se pagó con este peso: anula primero ese pago en Caja.`);
  const enProduccion = await client.query(
    `SELECT 1 FROM processing_batch_drying_lots WHERE drying_report_id = $1 OR weighing_ticket_id = $2
     UNION ALL SELECT 1 FROM processing_batches WHERE drying_report_id = $1 AND status <> 'CANCELLED' LIMIT 1`, [dryingId, ticketId]
  );
  if (enProduccion.rowCount) throw new ApiError(409, "El arroz de este secado ya entró a Producción: anula primero ese proceso.");
  const lotId = String(rep.lot_id);
  const liqDelLote = await client.query(
    "SELECT 1 FROM liquidations WHERE lot_id = $1 AND weighing_ticket_id IS NULL AND status <> 'CANCELLED' LIMIT 1", [lotId]
  );
  if (liqDelLote.rowCount) throw new ApiError(409, "Este lote ya tiene una liquidación completa: anúlala primero.");

  await client.query("DELETE FROM drying_tunnel_report_lots WHERE id = $1", [m.id]);
  await client.query("UPDATE weighing_tickets SET lot_id = NULL WHERE id = $1", [ticketId]);
  await client.query(
    "UPDATE inventory_movements SET lot_id = NULL WHERE reference_type = 'weighing_tickets' AND reference_id = $1 AND lot_id = $2", [ticketId, lotId]
  );
  // Si ese peso ya se liquidó por ticket, su liquidación sigue igual pero ya no apunta a este lote.
  await client.query("UPDATE liquidations SET lot_id = NULL WHERE weighing_ticket_id = $1 AND lot_id = $2", [ticketId, lotId]);
  await client.query(
    `UPDATE lots l SET farmer_id = CASE WHEN (SELECT count(DISTINCT w.farmer_id) FROM weighing_tickets w WHERE w.lot_id = l.id) = 1
                                        THEN (SELECT min(w.farmer_id::text)::uuid FROM weighing_tickets w WHERE w.lot_id = l.id) ELSE NULL END
      WHERE l.id = $1`, [lotId]
  );
  const { nuevo, sacosAMano } = await recalcularTotalDeSecado(client, dryingId, userId, ticketId);
  return { ticket: m.lot_code as string, total_quintals: nuevo.qq, input_weight_kg: nuevo.kg, sacos_a_mano: sacosAMano };
}

// ➕ SUMAR TICKETS a un secado ya registrado (pedido del dueño 2026-10-29: «faltó agregar un peso y el motor aún no
// se enciende»; desde 2026-11-24 también con el motor encendido o reabierto). Solo EN PROCESO y sin combustible cerrado. Los tickets pasan
// al lote del secado, suben los QQ/kg del túnel y del informe, y el pago del llenado de la cuadrilla se ajusta a los
// QQ nuevos (si ya se pagó, no se deja).
export async function sumarTicketsASecado(client: PoolClient, dryingId: string, entryIdsIn: string[], createdBy: string | null) {
  const rep = (await client.query(
    `SELECT d.*, l.accionista_id, l.operation_type, l.is_maquila, l.lot_code
       FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id
      WHERE d.id = $1 FOR UPDATE OF d`,
    [dryingId]
  )).rows[0];
  if (!rep) throw new ApiError(404, "Secado no encontrado");
  const t = rep.tunnel_number;
  if (rep.status !== "IN_PROGRESS" || rep.dry_end_at || rep.motor_fuel_id) {
    throw new ApiError(409, `El secado del túnel ${t} ya terminó: no se le puede sumar arroz.`);
  }
  if (String(rep.dry_method ?? "TUNEL").toUpperCase() === "TENDAL") throw new ApiError(400, "A un secado en tendal no se le suman tickets así.");
  if (rep.recalentado) throw new ApiError(400, "Es un recalentado (arroz que ya estaba seco): no se le suman pesos nuevos.");
  const pagado = await client.query(
    "SELECT 1 FROM cuadrilla_entries WHERE origen = 'SECADORA' AND referencia_id = $1 AND paid_at IS NOT NULL LIMIT 1",
    [dryingId]
  );
  if (pagado.rowCount) throw new ApiError(409, `La cuadrilla del túnel ${t} ya se pagó: no se le puede sumar peso.`);
  const enProduccion = await client.query(
    `SELECT 1 FROM processing_batch_drying_lots WHERE drying_report_id = $1
     UNION ALL SELECT 1 FROM processing_batches WHERE drying_report_id = $1 AND status <> 'CANCELLED' LIMIT 1`, [dryingId]
  );
  if (enProduccion.rowCount) throw new ApiError(409, "El arroz de este secado ya entró a Producción: anula primero ese proceso.");

  const entryIds = [...new Set(entryIdsIn)];
  const entries = (await client.query(
    `SELECT w.id, w.ticket_number, w.farmer_id, w.is_maquila, w.operation_type, w.accionista_id, w.lot_id,
            COALESCE(w.net_weight, 0)::float AS net_weight_kg, COALESCE(w.quintals, 0)::float AS quintals,
            f.full_name AS farmer_name, m.raw_payload->>'numeroTicket' AS numero_bascula, used.id AS used_id
       FROM weighing_tickets w
       LEFT JOIN farmers f ON f.id = w.farmer_id
       LEFT JOIN mobile_synced_tickets m ON m.weighing_ticket_id = w.id
       LEFT JOIN drying_tunnel_report_lots used ON used.weighing_ticket_id = w.id
      WHERE w.id = ANY($1::uuid[])
      ORDER BY w.created_at`,
    [entryIds]
  )).rows;
  if (entries.length !== entryIds.length) throw new ApiError(404, "Uno o más ingresos de materia prima no existen");
  const yaUsados = entries.filter((e) => e.used_id || e.lot_id);
  if (yaUsados.length) throw new ApiError(409, `Estos ingresos ya están en un lote: ${yaUsados.map((e) => e.ticket_number).join(", ")}`);
  const claveLote = `${rep.accionista_id ?? "-"}|${normalizeDryingOperationType(rep.operation_type, Boolean(rep.is_maquila))}`;
  if (entries.some((e) => `${e.accionista_id ?? "-"}|${normalizeDryingOperationType(e.operation_type, Boolean(e.is_maquila))}` !== claveLote)) {
    throw new ApiError(400, "Solo se suman tickets del mismo dueño y del mismo tipo (propio o servicio) que ese secado.");
  }

  const lotId = String(rep.lot_id);
  await client.query("UPDATE weighing_tickets SET lot_id = $1 WHERE id = ANY($2::uuid[])", [lotId, entryIds]);
  await client.query(
    `UPDATE inventory_movements SET lot_id = $1
      WHERE reference_type = 'weighing_tickets' AND reference_id = ANY($2::uuid[]) AND lot_id IS NULL`,
    [lotId, entryIds]
  );
  const etiqueta = (e: { numero_bascula: string | null; ticket_number: string }) => e.numero_bascula ? `Ticket #${e.numero_bascula}` : e.ticket_number;
  for (const e of entries) {
    await client.query(
      `INSERT INTO drying_tunnel_report_lots
       (drying_report_id, weighing_ticket_id, lot_id, process_report_id, lot_code, farmer_name, net_weight_kg, quintals)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [dryingId, e.id, lotId, rep.process_report_id, etiqueta(e), e.farmer_name, e.net_weight_kg, e.quintals]
    );
  }
  const masKg = entries.reduce((s, e) => s + Number(e.net_weight_kg), 0);
  const masQq = entries.reduce((s, e) => s + Number(e.quintals), 0);
  const antesQq = Number(rep.total_quintals) || 0;
  const nuevo = (await client.query(
    `UPDATE drying_tunnel_reports SET input_weight_kg = input_weight_kg + $2, total_quintals = total_quintals + $3
      WHERE id = $1 RETURNING total_quintals::float AS qq, input_weight_kg::float AS kg`,
    [dryingId, masKg, masQq]
  )).rows[0];
  // Varios agricultores = el lote ya no tiene un dueño único.
  await client.query(
    `UPDATE lots l SET farmer_id = CASE WHEN (SELECT count(DISTINCT w.farmer_id) FROM weighing_tickets w WHERE w.lot_id = l.id) = 1
                                        THEN (SELECT min(w.farmer_id::text)::uuid FROM weighing_tickets w WHERE w.lot_id = l.id) ELSE NULL END
      WHERE l.id = $1`,
    [lotId]
  );
  const snapshot = entries.map((e) => ({
    weighing_ticket_id: e.id, ticket_number: etiqueta(e), numero_bascula: e.numero_bascula,
    farmer_name: e.farmer_name, net_weight_kg: Number(e.net_weight_kg), quintals: Number(e.quintals)
  }));
  if (rep.process_report_id) {
    await client.query(
      `UPDATE lot_process_reports
          SET report_data = report_data || jsonb_build_object('total_quintals', $2::numeric, 'total_weight_kg', $3::numeric,
                'lots', COALESCE(report_data->'lots', '[]'::jsonb) || $4::jsonb)
        WHERE id = $1`,
      [rep.process_report_id, nuevo.qq, nuevo.kg, JSON.stringify(snapshot)]
    );
  }

  // Cuadrilla del llenado: las asignaciones por QQ suben en la misma proporción (en sacos se corrigen a mano).
  if (!rep.cuadrilla_pagada_fuera) {
    const asig = (await client.query(
      "SELECT id, worker_name, activity_id, quintals::float AS quintals FROM drying_tunnel_cuadrilla WHERE drying_report_id = $1 AND momento = 'LLENADO'",
      [dryingId]
    )).rows;
    if (!asig.length) {
      await autoGenerarPagosCuadrillaDeSecado(client, dryingId, createdBy);
    } else if (rep.recepcion_empaque !== "SACOS" && antesQq > 0) {
      const factor = nuevo.qq / antesQq;
      const workDate = toDateOnly(rep.filled_at) ?? null;
      for (const a of asig) {
        const qq = Math.round(Number(a.quintals) * factor * 1000) / 1000;
        await client.query("UPDATE drying_tunnel_cuadrilla SET quintals = $2 WHERE id = $1", [a.id, qq]);
        await upsertCuadrillaSecadoraEntry(client, {
          referencia_id: dryingId, tunnel_number: Number(t), momento: "LLENADO", activity_id: a.activity_id,
          worker_name: a.worker_name, quantity: qq, work_date: workDate, created_by: createdBy, accionista_id: rep.accionista_id
        });
      }
    }
  }
  return getDryingReportById(client, dryingId);
}

async function createDryingReport(
  client: PoolClient,
  input: z.infer<typeof dryingBodySchema>,
  options: { skipTunnelOccupancyCheck?: boolean; skipCorrida?: boolean } = {}
) {
  if (input.finalize && (!input.dry_start_at || !input.dry_end_at)) {
    throw new ApiError(400, "Para finalizar el secado debes indicar la hora de inicio y la hora final.");
  }
  const entryIds = [...new Set(input.entry_ids)];
  const esTendal = input.dry_method === "TENDAL";
  if (!esTendal && !input.tunnel_number) throw new ApiError(400, "Falta el número de túnel");
  const entries = await client.query(
    `SELECT w.id, w.ticket_number, w.farmer_id, w.is_maquila, w.operation_type, w.accionista_id, w.lot_id, w.rice_type,
            COALESCE(w.net_weight, 0) AS net_weight_kg,
            COALESCE(w.quintals, 0) AS quintals,
            f.full_name AS farmer_name,
            m.raw_payload->>'numeroTicket' AS numero_bascula,
            used.id AS used_id
     FROM weighing_tickets w
     LEFT JOIN farmers f ON f.id = w.farmer_id
     LEFT JOIN mobile_synced_tickets m ON m.weighing_ticket_id = w.id
     LEFT JOIN drying_tunnel_report_lots used ON used.weighing_ticket_id = w.id
     WHERE w.id = ANY($1::uuid[])
     ORDER BY w.created_at ASC`,
    [entryIds]
  );

  if (entries.rowCount !== entryIds.length) {
    throw new ApiError(404, "Uno o más ingresos de materia prima no existen");
  }
  const yaUsados = entries.rows.filter((e) => e.used_id || e.lot_id);
  if (yaUsados.length > 0) {
    throw new ApiError(409, `Estos ingresos ya están en un lote: ${yaUsados.map((e) => e.ticket_number).join(", ")}`);
  }

  // Un lote no puede mezclar accionistas ni compra con servicio de pilado.
  if (new Set(entries.rows.map((e) => e.accionista_id)).size > 1) {
    throw new ApiError(400, "No se puede formar un lote con ingresos de accionistas distintos.");
  }
  if (new Set(entries.rows.map((e) => e.is_maquila)).size > 1) {
    throw new ApiError(400, "No se puede mezclar compra propia y servicio de pilado en el mismo lote.");
  }

  // 🌾 Si todos los tickets son del mismo tipo de arroz, el lote es de ese tipo (no del selector de la pantalla).
  const tiposTickets = new Set(entries.rows.map((e) => (e.rice_type === "CORRIENTE" ? "CORRIENTE" : e.rice_type ? "0.11" : null)).filter(Boolean));
  if (tiposTickets.size === 1) input = { ...input, rice_type: [...tiposTickets][0] as "0.11" | "CORRIENTE" };

  const isMaquila = Boolean(entries.rows[0].is_maquila);
  const lotAccionista = entries.rows[0].accionista_id as string | null;

  // Validación: una secadora no puede tener dos secados activos a la vez. Si un
  // túnel está en uso por CUALQUIER accionista (incluido el mismo), se bloquea.
  if (!esTendal && !options.skipTunnelOccupancyCheck) {
    await assertTunnelAvailable(client, input.tunnel_number!);
  }

  // Sincronización de la CORRIDA por motor: si ya hay un túnel activo de este
  // mismo motor (misma corrida, aún sin combustible cerrado), esta secadora
  // HEREDA obligatoriamente su fecha de llenado y hora de inicio. Así toda la
  // tanda camina con la misma fecha aunque al digitar se ponga otra por error
  // (evita el túnel con 1-sep y el otro con 2-sep). Los tickets no se tocan.
  if (!esTendal && !options.skipCorrida) {
  const motorNumber = motorDeSecadora(input.dryer_name);
  const corrida = await client.query(
    `SELECT filled_at, dry_start_at FROM drying_tunnel_reports
     WHERE motor_number = $1 AND motor_fuel_id IS NULL
       AND (filled_at IS NOT NULL OR dry_start_at IS NOT NULL)
     ORDER BY created_at ASC LIMIT 1`,
    [motorNumber]
  );
  if (corrida.rowCount) {
    const anchorFilled = toDateOnly(corrida.rows[0].filled_at);
    const anchorStart = corrida.rows[0].dry_start_at instanceof Date
      ? corrida.rows[0].dry_start_at.toISOString()
      : (corrida.rows[0].dry_start_at ? String(corrida.rows[0].dry_start_at) : null);
    if (anchorFilled) input.filled_at = anchorFilled;
    if (anchorStart) input.dry_start_at = anchorStart;
  }
  }

  const farmerIds = new Set(entries.rows.map((e) => e.farmer_id));
  // Si el lote junta arroz de varios agricultores, no tiene un dueño único.
  const lotFarmerId = farmerIds.size === 1 ? entries.rows[0].farmer_id : null;

  const totalNetKg = entries.rows.reduce((sum, e) => sum + Number(e.net_weight_kg), 0);
  const totalQuintals = entries.rows.reduce((sum, e) => sum + Number(e.quintals), 0);
  const dryingHours = calculateDryingHours(input.dry_start_at, input.dry_end_at);
  // El Tendal puede tomar varios días: queda "En proceso" hasta que se FINALICE
  // explícitamente (llega con dry_end_at). Antes se forzaba COMPLETED siempre.
  const status = input.finalize ? "COMPLETED" : "IN_PROGRESS";

  // Tipo de operación del lote = el de sus ingresos (comparten destino). Un lote
  // que se está SECANDO nunca es PILADO (ese salta secadoras); si por dato viejo
  // no hay tipo, se infiere de is_maquila.
  const lotOperationType = normalizeDryingOperationType(entries.rows[0].operation_type, isMaquila);

  // El código del lote se propone automático (con sufijo -S/-P según el servicio),
  // pero se puede escribir otro.
  const opDate = toDateOnly(input.filled_at) ?? toDateOnly(input.dry_end_at) ?? toDateOnly(input.dry_start_at) ?? hoyEc();
  const lotCode = (input.lot_code ?? "").trim() || await nextSequentialLotCode(client, opDate, lotOperationType);
  const dup = await client.query("SELECT 1 FROM lots WHERE lot_code = $1", [lotCode]);
  if (dup.rowCount) throw new ApiError(409, `Ya existe un lote con el código "${lotCode}".`);

  const lot = await client.query(
    `INSERT INTO lots (lot_code, print_batch_code, farmer_id, rice_type, ownership, is_maquila, operation_type, status, notes, accionista_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'WEIGHED', $8, $9)
     RETURNING *`,
    [
      lotCode, nextCode("IMP"), lotFarmerId, input.rice_type,
      isMaquila ? "MAQUILA" : "OWNED", isMaquila, lotOperationType,
      `Lote formado en túnel ${input.tunnel_number} con ${entries.rowCount} ingreso(s) de materia prima`,
      lotAccionista
    ]
  );
  const lotId = lot.rows[0].id as string;

  // Los ingresos (y el inventario que generaron) pasan a pertenecer al lote.
  await client.query("UPDATE weighing_tickets SET lot_id = $1 WHERE id = ANY($2::uuid[])", [lotId, entryIds]);
  await client.query(
    `UPDATE inventory_movements SET lot_id = $1
     WHERE reference_type = 'weighing_tickets' AND reference_id = ANY($2::uuid[]) AND lot_id IS NULL`,
    [lotId, entryIds]
  );

  // En los informes se muestra el número del ticket de la báscula (el que
  // conoce el usuario), no el código interno del ingreso.
  const etiqueta = (e: { numero_bascula: string | null; ticket_number: string }) =>
    e.numero_bascula ? `Ticket #${e.numero_bascula}` : e.ticket_number;

  const lotSnapshot = entries.rows.map((e) => ({
    weighing_ticket_id: e.id,
    ticket_number: etiqueta(e),
    numero_bascula: e.numero_bascula,
    farmer_name: e.farmer_name,
    net_weight_kg: Number(e.net_weight_kg),
    quintals: Number(e.quintals)
  }));

  const dryingReport = await createLotProcessReport(client, {
    lotId,
    stage: "SECADO",
    title: "Informe general de secado",
    data: { tunnel_count: 3, flow: "Materia prima -> Secado -> Tuneles" },
    createdBy: input.created_by
  });

  const tunnelStage = (esTendal ? "SECADO" : `TUNEL_${input.tunnel_number}`) as ProcessStage;
  const tunnelReport = await createLotProcessReport(client, {
    lotId,
    stage: tunnelStage,
    title: (esTendal ? "Informe Secado en Tendal" : `Informe Tunel ${input.tunnel_number}`),
    referenceType: "drying_tunnel_reports",
    data: dryingReportData(input, totalNetKg, totalQuintals, dryingHours, status, lotSnapshot),
    notes: input.notes,
    createdBy: input.created_by,
    parentReportId: dryingReport.id,
    linkType: "DRYING_BRANCH"
  });

  const c = esTendal ? { precioBombona: 0, precioCilindro: 0, precioDiesel: 0, bombonaTotal: 0, bombonaCosto: 0, cilindroCosto: 0, dieselTotal: 0, dieselCosto: 0, costoTotal: 0, gasUsado: 0 } : await calcularCombustible(client, input);

  const tunnel = await client.query(
    `INSERT INTO drying_tunnel_reports
     (lot_id, process_report_id, tunnel_number, rice_type, input_weight_kg, total_quintals, output_weight_kg,
      moisture_before, drying_hours, filled_at, dry_start_at, dry_end_at, gas_used, diesel_used,
      gas_bombona_inicio, gas_bombona_fin, gas_bombona_precio, gas_bombona_costo,
      gas_cilindro_cantidad, gas_cilindro_precio, gas_cilindro_costo, gas_costo_total,
      diesel_inicio, diesel_fin, diesel_precio, diesel_costo,
      dryer_name, operator_name, status, notes, created_by, motor_number,
       recepcion_empaque, recepcion_sacos, botada_empaque, botada_sacos, dry_method)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36)
     RETURNING *`,
    [
      lotId,
      tunnelReport.id,
      esTendal ? null : input.tunnel_number,
      input.rice_type,
      totalNetKg,
      totalQuintals,
      input.moisture_before ?? null,
      dryingHours,
      input.filled_at ?? null,
      input.dry_start_at ?? null,
      input.dry_end_at ?? null,
      c.gasUsado,
      c.dieselTotal,
      input.gas_bombona_inicio,
      input.gas_bombona_fin,
      c.precioBombona,
      c.bombonaCosto,
      input.gas_cilindro_cantidad,
      c.precioCilindro,
      c.cilindroCosto,
      c.costoTotal,
      input.diesel_inicio,
      input.diesel_fin,
      c.precioDiesel,
      c.dieselCosto,
      input.dryer_name ?? null,
      input.operator_name?.trim() || null,
      status,
      input.notes ?? null,
      input.created_by ?? null,
      esTendal ? null : motorDeSecadora(input.dryer_name),
      input.recepcion_empaque,
      input.recepcion_empaque === "SACOS" ? (input.recepcion_sacos ?? null) : null,
      input.botada_empaque,
      input.botada_empaque === "SACOS" ? (input.botada_sacos ?? null) : null,
      input.dry_method
    ]
  );

  // Los miembros del grupo son los ingresos de materia prima.
  for (const e of entries.rows) {
    await client.query(
      `INSERT INTO drying_tunnel_report_lots
       (drying_report_id, weighing_ticket_id, lot_id, process_report_id, lot_code, farmer_name, net_weight_kg, quintals)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [tunnel.rows[0].id, e.id, lotId, tunnelReport.id, etiqueta(e), e.farmer_name, e.net_weight_kg, e.quintals]
    );
  }

  await client.query(
    `UPDATE lot_process_reports
     SET reference_id = $1,
         report_data = report_data || $2::jsonb
     WHERE id = $3`,
    [tunnel.rows[0].id, JSON.stringify({ drying_report_id: tunnel.rows[0].id }), tunnelReport.id]
  );

  // Recepción a Túnel (LLENADO): si se indicó cuadrilla + labor, se registra la
  // ASIGNACIÓN (100% del QQ del túnel por defecto). NO se paga aquí: Nómina la
  // detecta y genera el pago ("Detectar labores de túnel"). Así se puede además
  // dividir el llenado entre dos cuadrillas antes de enviarlo a Nómina.
  // TENDAL: marca de vaciado a bodega (para que el lote aparezca disponible en
  // Producción) + pago automático a la CUADRILLA por QQ (tarifa de config).
  if (esTendal && status === "COMPLETED") {
    // Solo al FINALIZAR el tendal se paga a la cuadrilla y se marca el vaciado a
    // bodega. Mientras está "En proceso" (multi-día) NO se paga. El empaque de
    // recepción define el modo (SACOS → Ensacado; si no, A granel).
    // 📅 La cuadrilla cobra con el DÍA QUE SE TENDIÓ (pedido del dueño 2026-12-03), no con el día que se finalizó.
    const wd = toDateOnly(input.filled_at) ?? toDateOnly(input.dry_end_at) ?? toDateOnly(input.dry_start_at) ?? hoyEc();
    await registrarPagoCuadrillaTendal(client, {
      dryingReportId: tunnel.rows[0].id,
      lotCode,
      totalQuintals,
      recepcionEmpaque: input.tendal_mode === "ENSACADO" ? "SACOS" : (input.recepcion_empaque ?? null),
      recepcionSacos: input.recepcion_sacos ?? null,
      workDate: wd,
      createdBy: input.created_by ?? null,
      accionistaId: lotAccionista
    });
  }
  const llenadoWorker = (input.cuadrilla_worker ?? "").trim();
  if (input.cuadrilla_labor_id && llenadoWorker.length >= 2) {
    await client.query(
      `INSERT INTO drying_tunnel_cuadrilla (drying_report_id, worker_name, activity_id, quintals, momento, created_by)
       VALUES ($1, $2, $3, $4, 'LLENADO', $5)
       ON CONFLICT (drying_report_id, momento, (lower(btrim(worker_name))))
       DO UPDATE SET activity_id = EXCLUDED.activity_id, quintals = EXCLUDED.quintals`,
      [tunnel.rows[0].id, llenadoWorker, input.cuadrilla_labor_id, totalQuintals, input.created_by ?? null]
    );
  }

  // AUTOMATIZACIÓN: genera de una vez el pago de cuadrilla del túnel (Recepción y,
  // si ya quedó finalizado, Botada). Sin el paso manual de "Detectar" en Nómina.
  // El tendal ya generó su pago arriba; el helper se auto-omite para dry_method
  // TENDAL. Es idempotente, así que no duplica al finalizar más tarde.
  await autoGenerarPagosCuadrillaDeSecado(client, tunnel.rows[0].id, input.created_by ?? null);
  // Enrutamiento post-secado: si nació FINALIZADO (tendal / con fin de secado) y es
  // 'Solo Servicio de Secado', el cobro va directo a CxC (se auto-omite si no).
  await autoCobrarSecadoServicio(client, tunnel.rows[0].id);
  await autoGenerarPagoSecador(client, tunnel.rows[0].id);

  return getDryingReportById(client, tunnel.rows[0].id);
}

export async function syncDryingMotorStart(client: PoolClient, motorNumber: number, dryStartAt: string | Date): Promise<number> {
  await client.query("SELECT pg_advisory_xact_lock($1, $2)", [71003, motorNumber]);
  const synced = await client.query(
    `UPDATE drying_tunnel_reports d
     SET dry_start_at = $2::timestamptz,
         drying_hours = CASE
           WHEN d.dry_end_at IS NOT NULL
           THEN GREATEST(0, EXTRACT(EPOCH FROM (d.dry_end_at - $2::timestamptz)) / 3600.0)
           ELSE d.drying_hours
         END
     WHERE d.motor_number = $1
       AND d.motor_fuel_id IS NULL
     RETURNING d.id`,
    [motorNumber, dryStartAt]
  );

  const syncedIds = synced.rows.map((row) => row.id);
  if (syncedIds.length > 0) {
    await client.query(
      `UPDATE lot_process_reports p
       SET report_data = p.report_data || jsonb_build_object(
         'dry_start_at', d.dry_start_at,
         'drying_hours', d.drying_hours
       )
       FROM drying_tunnel_report_lots dl
       JOIN drying_tunnel_reports d ON d.id = dl.drying_report_id
       WHERE dl.process_report_id = p.id
         AND d.id = ANY($1::uuid[])`,
      [syncedIds]
    );
  }
  return synced.rowCount ?? 0;
}

export async function updateDryingReport(
  client: PoolClient,
  dryingId: string,
  input: z.infer<typeof dryingUpdateSchema>
) {
  const current = await client.query(
    "SELECT * FROM drying_tunnel_reports WHERE id = $1",
    [dryingId]
  );
  if (!current.rowCount) throw new ApiError(404, "Informe de secado no encontrado");

  const dryStartAt = input.dry_start_at ?? current.rows[0].dry_start_at;
  const dryEndAt = input.dry_end_at ?? current.rows[0].dry_end_at;
  if (input.finalize && (!dryStartAt || !dryEndAt)) {
    throw new ApiError(400, "Para finalizar el secado debes indicar la hora de inicio y la hora final.");
  }
  if (input.finalize && new Date(dryEndAt).getTime() < new Date(dryStartAt).getTime()) {
    throw new ApiError(400, "La hora final no puede ser anterior a la hora de inicio. Corrígela antes de finalizar.");
  }
  const dryingHours = calculateDryingHours(dryStartAt, dryEndAt);
  const status = input.finalize ? "COMPLETED" : current.rows[0].status;
  const targetMotor = Number(current.rows[0].motor_number ?? motorDeSecadora(input.dryer_name ?? current.rows[0].dryer_name));
  const syncMotorStart = input.dry_start_at !== undefined
    && String(current.rows[0].dry_method ?? "TUNEL").toUpperCase() !== "TENDAL"
    && [1, 2].includes(targetMotor);

  // La hora de encendido pertenece al motor. Sincroniza antes de guardar el
  // reporte actual; su hora final sigue siendo independiente.
  const motorStartSynced = syncMotorStart
    ? await syncDryingMotorStart(client, targetMotor, dryStartAt!)
    : 0;

  const c = await calcularCombustible(client, input);

  const updated = await client.query(
    `UPDATE drying_tunnel_reports
     SET moisture_before = $2,
         rice_type = $3,
         drying_hours = $4,
         filled_at = $5,
         dry_start_at = $6,
         dry_end_at = $7,
         gas_used = $8,
         diesel_used = $9,
         gas_bombona_inicio = $10,
         gas_bombona_fin = $11,
         gas_bombona_precio = $12,
         gas_bombona_costo = $13,
         gas_cilindro_cantidad = $14,
         gas_cilindro_precio = $15,
         gas_cilindro_costo = $16,
         gas_costo_total = $17,
         diesel_inicio = $18,
         diesel_fin = $19,
         diesel_precio = $20,
         diesel_costo = $21,
         dryer_name = $22,
         status = $23,
         notes = $24,
         motor_number = $25,
         operator_name = $26,
         recepcion_empaque = COALESCE($27, recepcion_empaque),
         recepcion_sacos = COALESCE($28, recepcion_sacos),
         botada_empaque = COALESCE($29, botada_empaque),
         botada_sacos = COALESCE($30, botada_sacos)
     WHERE id = $1
     RETURNING *`,
    [
      dryingId,
      input.moisture_before ?? current.rows[0].moisture_before,
      input.rice_type,
      dryingHours,
      input.filled_at ?? current.rows[0].filled_at,
      dryStartAt,
      dryEndAt,
      c.gasUsado,
      c.dieselTotal,
      input.gas_bombona_inicio,
      input.gas_bombona_fin,
      c.precioBombona,
      c.bombonaCosto,
      input.gas_cilindro_cantidad,
      c.precioCilindro,
      c.cilindroCosto,
      c.costoTotal,
      input.diesel_inicio,
      input.diesel_fin,
      c.precioDiesel,
      c.dieselCosto,
      input.dryer_name ?? current.rows[0].dryer_name,
      status,
      input.notes ?? current.rows[0].notes,
      motorDeSecadora(input.dryer_name ?? current.rows[0].dryer_name),
      input.operator_name !== undefined ? (input.operator_name.trim() || null) : current.rows[0].operator_name,
      input.recepcion_empaque ?? null,
      input.recepcion_sacos ?? null,
      input.botada_empaque ?? null,
      input.botada_sacos ?? null
    ]
  );

  const reportIds = await client.query(
    `SELECT process_report_id
     FROM drying_tunnel_report_lots
     WHERE drying_report_id = $1
       AND process_report_id IS NOT NULL`,
    [dryingId]
  );
  const ids = reportIds.rows.map((row) => row.process_report_id);
  if (ids.length > 0) {
    await client.query(
      `UPDATE lot_process_reports
       SET report_data = report_data || $2::jsonb,
           notes = $3
       WHERE id = ANY($1::uuid[])`,
      [
        ids,
        JSON.stringify({
          moisture_before: updated.rows[0].moisture_before,
          rice_type: updated.rows[0].rice_type,
          drying_hours: updated.rows[0].drying_hours,
          dry_start_at: updated.rows[0].dry_start_at,
          dry_end_at: updated.rows[0].dry_end_at,
          gas_used: updated.rows[0].gas_used,
          diesel_used: updated.rows[0].diesel_used,
          dryer_name: updated.rows[0].dryer_name,
          status: updated.rows[0].status
        }),
        updated.rows[0].notes
      ]
    );
  }

  // Botada/Sacado del túnel (VACIADO): si se indicó cuadrilla + labor en la ficha,
  // se registra la ASIGNACIÓN (100% del QQ). NO se paga aquí: Nómina la detecta y
  // genera ("Botada / Sacado de Túnel"), igual que el llenado. Si no se indicó,
  // el vaciado queda pendiente en la alerta amarilla al finalizar el túnel.
  const vaciadoWorker = (input.cuadrilla_worker ?? "").trim();
  if (input.cuadrilla_labor_id && vaciadoWorker.length >= 2) {
    await client.query(
      `INSERT INTO drying_tunnel_cuadrilla (drying_report_id, worker_name, activity_id, quintals, momento, created_by)
       VALUES ($1, $2, $3, $4, 'VACIADO', $5)
       ON CONFLICT (drying_report_id, momento, (lower(btrim(worker_name))))
       DO UPDATE SET activity_id = EXCLUDED.activity_id, quintals = EXCLUDED.quintals`,
      [dryingId, vaciadoWorker, input.cuadrilla_labor_id, Number(updated.rows[0].total_quintals) || 0, null]
    );
  }

  // AUTOMATIZACIÓN: genera el pago de cuadrilla (Recepción y, si el túnel ya
  // quedó finalizado en esta edición, Botada) sin el paso manual de "Detectar".
  await autoGenerarPagosCuadrillaDeSecado(client, dryingId, null);
  // Enrutamiento post-secado: al FINALIZAR el secado ("Finalizar secado" → este
  // update), un 'Solo Servicio de Secado' manda su cobro directo a CxC.
  await autoCobrarSecadoServicio(client, dryingId);
  await autoGenerarPagoSecador(client, dryingId);

  // TENDAL finalizado en esta edición: pagar a la cuadrilla (idempotente). El
  // tendal multi-día se guarda "En proceso" y solo aquí, al quedar COMPLETED, se
  // registra el cobro y el vaciado a bodega.
  if (String(updated.rows[0].dry_method ?? "").toUpperCase() === "TENDAL" && status === "COMPLETED") {
    const lc = await client.query("SELECT lot_code, accionista_id FROM lots WHERE id = $1", [updated.rows[0].lot_id]);
    // 📅 Día que se tendió (filled_at) primero: con ese día se le paga a la cuadrilla (pedido del dueño 2026-12-03).
    const wd = toDateOnly(updated.rows[0].filled_at) ?? toDateOnly(dryEndAt) ?? toDateOnly(updated.rows[0].dry_start_at) ?? hoyEc();
    await registrarPagoCuadrillaTendal(client, {
      dryingReportId: dryingId,
      lotCode: lc.rows[0]?.lot_code ?? "",
      totalQuintals: Number(updated.rows[0].total_quintals) || 0,
      recepcionEmpaque: updated.rows[0].recepcion_empaque ?? null,
      recepcionSacos: updated.rows[0].recepcion_sacos != null ? Number(updated.rows[0].recepcion_sacos) : null,
      workDate: wd,
      createdBy: null,
      accionistaId: lc.rows[0]?.accionista_id ?? null,
      recalentado: Boolean(updated.rows[0].recalentado)
    });
  }

  const report = await getDryingReportById(client, dryingId);
  return { ...report, motor_start_synced: motorStartSynced };
}

async function getDryingReportById(client: PoolClient, dryingId: string) {
  const result = await client.query(
    `SELECT d.*,
            EXISTS (
              SELECT 1 FROM processing_batches b WHERE (b.drying_report_id = d.id OR b.id IN (SELECT jl.processing_batch_id FROM processing_batch_drying_lots jl WHERE jl.drying_report_id = d.id)) AND b.finished_at IS NOT NULL
            ) AS is_processed,
            COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'lot_id', dl.lot_id, 'weighing_ticket_id', dl.weighing_ticket_id,
                  'lot_code', dl.lot_code,
                  'farmer_name', dl.farmer_name,
                  'net_weight_kg', dl.net_weight_kg,
                  'quintals', dl.quintals
                )
                ORDER BY dl.created_at ASC
              ) FILTER (WHERE dl.lot_id IS NOT NULL),
              '[]'::jsonb
            ) AS lots
     FROM drying_tunnel_reports d
     LEFT JOIN drying_tunnel_report_lots dl ON dl.drying_report_id = COALESCE(d.recalentado_de, d.id)
     WHERE d.id = $1
     GROUP BY d.id`,
    [dryingId]
  );
  return result.rows[0];
}

function dryingReportData(
  input: z.infer<typeof dryingBodySchema>,
  totalNetKg: number,
  totalQuintals: number,
  dryingHours: number | null,
  status: string,
  lots: Array<Record<string, unknown>>
) {
  return {
    tunnel_number: input.tunnel_number,
    rice_type: input.rice_type,
    total_weight_kg: totalNetKg,
    total_quintals: totalQuintals,
    moisture_before: input.moisture_before,
    drying_hours: dryingHours,
    filled_at: input.filled_at,
    dry_start_at: input.dry_start_at,
    dry_end_at: input.dry_end_at,
    gas_bombona_inicio: input.gas_bombona_inicio,
    gas_bombona_fin: input.gas_bombona_fin,
    gas_cilindro_cantidad: input.gas_cilindro_cantidad,
    diesel_inicio: input.diesel_inicio,
    diesel_fin: input.diesel_fin,
    dryer_name: input.dryer_name,
    status,
    lots
  };
}

function calculateDryingHours(start?: string | Date | null, end?: string | Date | null) {
  if (!start || !end) return null;
  const startTime = new Date(start).getTime();
  const endTime = new Date(end).getTime();
  if (Number.isNaN(startTime) || Number.isNaN(endTime) || endTime < startTime) return null;
  return Number(((endTime - startTime) / 3_600_000).toFixed(2));
}

// 🤝 Secadora compartida: solo se suma a un túnel que SIGUE secando (sin hora final). Si el arroz es del mismo dueño
// y tipo que un secado del túnel, se SUMA a ese secado (sumarTicketsASecado, mientras siga en proceso).
async function assertTunnelCompartible(client: PoolClient, tunnelNumber: number) {
  const activos = await client.query(
    `SELECT d.dry_end_at FROM drying_tunnel_reports d WHERE d.tunnel_number = $1 AND d.status = 'IN_PROGRESS'`,
    [tunnelNumber]
  );
  if (activos.rows.some((r) => r.dry_end_at)) {
    throw new ApiError(409, `El túnel ${tunnelNumber} ya terminó de secar (tiene hora final): no se le puede sumar arroz. Usa otro túnel.`);
  }
}

async function assertTunnelAvailable(client: PoolClient, tunnelNumber: number) {
  const occupied = await client.query(
    `SELECT d.id, a.name AS accionista_name
     FROM drying_tunnel_reports d
     JOIN lots l ON l.id = d.lot_id
     LEFT JOIN accionistas a ON a.id = l.accionista_id
     WHERE d.tunnel_number = $1
       AND d.status = 'IN_PROGRESS'
     LIMIT 1`,
    [tunnelNumber]
  );
  if (!occupied.rowCount) return;
  const name = occupied.rows[0].accionista_name ?? "servicio de pilado/maquila";
  throw new ApiError(409, `El túnel ${tunnelNumber} ya está en uso por ${name}. Finaliza ese secado antes de usarlo.`);
}

function assertDryingHoursForCompletion(
  reports: Array<{ tunnel_number?: number | null; dry_start_at?: unknown; dry_end_at?: unknown }>
) {
  const incomplete = reports.filter((report) => !report.dry_start_at || !report.dry_end_at);
  if (!incomplete.length) return;

  const tunnels = incomplete
    .map((report) => report.tunnel_number)
    .filter((value): value is number => typeof value === "number")
    .join(", ");
  throw new ApiError(
    400,
    `Completa la hora de inicio y la hora final antes de finalizar${tunnels ? ` el/los túnel(es) ${tunnels}` : " el secado"}.`
  );
}

async function assertLotExists(client: PoolClient, lotId: string) {
  const lot = await client.query("SELECT id FROM lots WHERE id = $1", [lotId]);
  if (!lot.rowCount) throw new ApiError(404, "Lote no encontrado");
}
