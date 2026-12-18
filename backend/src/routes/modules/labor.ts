import { Router } from "express";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { avisarSobregiro, exigirCajaAbiertaDelAccionista } from "../../services/caja.js";
import { requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { estibadorBaseFromTulas } from "../../utils/money.js";
import { diaSecadorSql, esDiaPagableSecador, fechasLaborablesDesdeLunes } from "../../utils/secador-workday.js";
import { fechaEc } from "../../utils/fechas.js";
import { moverPolvilloCuadrillaAProceso, quitarPolvilloCuadrilla, sincronizarPolvilloCuadrilla } from "./cuadrilla.js";

export const laborRouter = Router();

type Queryable = { query: typeof pool.query };

function fechasLaborablesDeSemana(weekStart: string): string[] {
  const days = fechasLaborablesDesdeLunes(weekStart);
  if (!days) throw new ApiError(400, "La semana debe comenzar un lunes");
  return days;
}

// ── Tablas (migración automática) ──────────────────────────────────────────
let ready: Promise<void> | null = null;
export function ensureLaborTables(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS labor_rates (
        id INT NOT NULL DEFAULT 1,
        socio_id UUID REFERENCES accionistas(id),
        pilador_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0.15,
        pilador_per_saca NUMERIC(10,4) NOT NULL DEFAULT 0.15,
        estibador_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0.10,
        estibador_per_saca NUMERIC(10,4) NOT NULL DEFAULT 0.25,
        estibador_per_arrocillo NUMERIC(10,4) NOT NULL DEFAULT 0.10,
        polvillo_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0.25,
        secador_guardiania NUMERIC(10,4) NOT NULL DEFAULT 10,
        secador_per_tunel NUMERIC(10,4) NOT NULL DEFAULT 5,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS worker_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        worker_role VARCHAR(20) NOT NULL,
        worker_name VARCHAR(140) NOT NULL,
        work_date DATE NOT NULL DEFAULT CURRENT_DATE,
        reference_type VARCHAR(40),
        reference_id UUID,
        qq NUMERIC(14,3) NOT NULL DEFAULT 0,
        sacas NUMERIC(14,3) NOT NULL DEFAULT 0,
        arrocillo NUMERIC(14,3) NOT NULL DEFAULT 0,
        tunnels INT NOT NULL DEFAULT 0,
        base_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
        discount NUMERIC(14,2) NOT NULL DEFAULT 0,
        net_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
        status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
        paid_at TIMESTAMPTZ,
        cash_register_id UUID,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_worker_payments_date ON worker_payments (work_date DESC)`);
      // Anticipos/adelantos a trabajadores (se descuentan del pago semanal).
      await pool.query(`CREATE TABLE IF NOT EXISTS worker_advances (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        worker_role VARCHAR(20) NOT NULL,
        worker_name VARCHAR(140) NOT NULL,
        amount NUMERIC(14,2) NOT NULL,
        description TEXT,
        advance_date DATE NOT NULL DEFAULT CURRENT_DATE,
        status VARCHAR(12) NOT NULL DEFAULT 'PENDING',
        applied_at TIMESTAMPTZ,
        cash_register_id UUID,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_worker_advances_date ON worker_advances (advance_date DESC)`);
      // El estibador cobra por TULAS: $ por cada 3 tulas (proporcional). Las
      // tulas se pesan y de ahí sale el QQ que va a producto terminado.
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS estibador_por_3tulas NUMERIC(10,4) NOT NULL DEFAULT 5`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS polvillo_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0.25`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS precio_gas_bombona NUMERIC(12,4) NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS precio_gas_cilindro NUMERIC(12,4) NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS precio_diesel NUMERIC(12,4) NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS tendal_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0`);
      // Tarifa global de SECADO como servicio al cliente (maquila): $ por QQ.
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS secado_servicio_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0`);
      // Secado como servicio EN SACO ($ por QQ). Migración 20261032 la rellena con la de granel.
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS secado_servicio_saco_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0`);
      // 🔥 Recalentar arroz ya seco de un cliente de servicio ($ por QQ). Migración 20261164.
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS recalentado_servicio_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS socio_id UUID REFERENCES accionistas(id)`);
      await pool.query(`ALTER TABLE labor_rates DROP CONSTRAINT IF EXISTS labor_rates_pkey`);
      await pool.query(`ALTER TABLE labor_rates DROP CONSTRAINT IF EXISTS labor_rates_id_check`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_labor_rates_master ON labor_rates ((1)) WHERE socio_id IS NULL`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_labor_rates_socio ON labor_rates (socio_id) WHERE socio_id IS NOT NULL`);
      await pool.query(`ALTER TABLE worker_payments ADD COLUMN IF NOT EXISTS tulas NUMERIC(14,3) NOT NULL DEFAULT 0`);
      // Detalle legible del pago (ej. secador: "Secado - Inicio: DD/MM/YYYY HH:MM · Guardianía + N túnel(es)").
      await pool.query(`ALTER TABLE worker_payments ADD COLUMN IF NOT EXISTS notes TEXT`);
      await pool.query(`CREATE TABLE IF NOT EXISTS secador_guardias (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        accionista_id UUID NOT NULL REFERENCES accionistas(id) ON DELETE CASCADE,
        work_date DATE NOT NULL,
        worker_name VARCHAR(140) NOT NULL,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT chk_secador_guardia_laborable CHECK (EXTRACT(ISODOW FROM work_date) BETWEEN 1 AND 5),
        CONSTRAINT uq_secador_guardia_dia UNIQUE (accionista_id, work_date)
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_secador_guardias_semana ON secador_guardias (accionista_id, work_date DESC)`);
      // Fila maestra de tarifas por defecto.
      await pool.query(`
        INSERT INTO labor_rates (id, socio_id)
        SELECT 1, NULL
        WHERE NOT EXISTS (SELECT 1 FROM labor_rates WHERE socio_id IS NULL)
      `);
    })();
  }
  return ready;
}

export type LaborRates = {
  pilador_per_qq: number;
  pilador_per_saca: number;
  estibador_per_qq: number;
  estibador_per_saca: number;
  estibador_per_arrocillo: number;
  estibador_por_3tulas: number;
  polvillo_per_qq: number;
  secador_guardiania: number;
  secador_per_tunel: number;
  precio_gas_bombona: number;
  /** Kg de gas por cada 1% del medidor de la bombona (bombona: (inicio − fin) × kg × $ por kg). */
  gas_bombona_kg_por_punto: number;
  precio_gas_cilindro: number;
  precio_diesel: number;
  tendal_per_qq: number;
  /** Tarifa de SECADO como servicio al cliente, A GRANEL / Directo a Producción: $ por QQ. */
  secado_servicio_per_qq: number;
  /** Tarifa de SECADO como servicio al cliente, EN SACO: $ por QQ. */
  secado_servicio_saco_per_qq: number;
  /** 🔥 RECALENTAR arroz ya seco de un cliente de servicio: $ por QQ (0 = no se cobra). */
  recalentado_servicio_per_qq: number;
};

async function ensureMasterRates(db: Queryable = pool): Promise<void> {
  await ensureLaborTables();
  await db.query(
    `INSERT INTO labor_rates (id, socio_id)
     SELECT 1, NULL
     WHERE NOT EXISTS (SELECT 1 FROM labor_rates WHERE socio_id IS NULL)`
  );
}

async function resolveRatesSocioId(db: Queryable, accionistaId?: string | null): Promise<string | null> {
  if (!accionistaId) return null;
  const result = await db.query("SELECT tipo FROM accionistas WHERE id = $1", [accionistaId]);
  if (!result.rowCount || result.rows[0]?.tipo === "MATRIZ") return null;
  return accionistaId;
}

async function ensureRatesForSocio(db: Queryable, socioId: string | null): Promise<void> {
  await ensureMasterRates(db);
  if (!socioId) return;
  await db.query(
    `INSERT INTO labor_rates
       (id, socio_id, pilador_per_qq, pilador_per_saca, estibador_per_qq,
        estibador_per_saca, estibador_per_arrocillo, polvillo_per_qq,
        secador_guardiania, secador_per_tunel, precio_gas_bombona,
        precio_gas_cilindro, precio_diesel, estibador_por_3tulas,
        tendal_per_qq, secado_servicio_per_qq, secado_servicio_saco_per_qq, updated_at)
     SELECT 1, $1, pilador_per_qq, pilador_per_saca, estibador_per_qq,
            estibador_per_saca, estibador_per_arrocillo, polvillo_per_qq,
            secador_guardiania, secador_per_tunel, precio_gas_bombona,
            precio_gas_cilindro, precio_diesel, estibador_por_3tulas,
            tendal_per_qq, secado_servicio_per_qq, secado_servicio_saco_per_qq, now()
     FROM labor_rates
     WHERE socio_id IS NULL
     ON CONFLICT DO NOTHING`,
    [socioId]
  );
}

/**
 * Tarifas que son de la PLANTA (una sola para todos): combustible de los motores y los servicios que la matriz
 * cobra (secado a clientes). Se editan solo en la configuración de la matriz y el servidor siempre calcula con
 * ellas; las filas de cada socio guardaban copias viejas que la pantalla mostraba (p. ej. cilindro $2.20 en vez
 * de $2.45). Para un socio, estos valores salen siempre de la fila general.
 */
export const TARIFAS_DE_PLANTA = [
  "precio_gas_bombona", "gas_bombona_kg_por_punto", "precio_gas_cilindro", "precio_diesel",
  "secado_servicio_per_qq", "secado_servicio_saco_per_qq", "recalentado_servicio_per_qq"
] as const;

export async function getRates(db: Queryable = pool, accionistaId?: string | null): Promise<LaborRates> {
  const socioId = await resolveRatesSocioId(db, accionistaId);
  await ensureRatesForSocio(db, socioId);
  const r = await db.query(
    `SELECT *
     FROM labor_rates
     WHERE ($1::uuid IS NOT NULL AND socio_id = $1::uuid) OR socio_id IS NULL
     ORDER BY CASE WHEN socio_id = $1::uuid THEN 0 ELSE 1 END
     LIMIT 1`,
    [socioId]
  );
  let row = r.rows[0];
  if (row?.socio_id) {
    const general = (await db.query("SELECT * FROM labor_rates WHERE socio_id IS NULL LIMIT 1")).rows[0];
    if (general) {
      row = { ...row };
      for (const k of TARIFAS_DE_PLANTA) row[k] = general[k];
    }
  }
  return {
    pilador_per_qq: Number(row.pilador_per_qq),
    pilador_per_saca: Number(row.pilador_per_saca),
    estibador_per_qq: Number(row.estibador_per_qq),
    estibador_per_saca: Number(row.estibador_per_saca),
    estibador_per_arrocillo: Number(row.estibador_per_arrocillo),
    estibador_por_3tulas: Number(row.estibador_por_3tulas ?? 5),
    polvillo_per_qq: Number(row.polvillo_per_qq ?? 0.25),
    secador_guardiania: Number(row.secador_guardiania),
    secador_per_tunel: Number(row.secador_per_tunel),
    precio_gas_bombona: Number(row.precio_gas_bombona ?? 0),
    precio_gas_cilindro: Number(row.precio_gas_cilindro ?? 0),
    precio_diesel: Number(row.precio_diesel ?? 0),
    gas_bombona_kg_por_punto: Number(row.gas_bombona_kg_por_punto ?? 10),
    tendal_per_qq: Number(row.tendal_per_qq ?? 0),
    secado_servicio_per_qq: Number(row.secado_servicio_per_qq ?? 0),
    secado_servicio_saco_per_qq: Number(row.secado_servicio_saco_per_qq ?? 0),
    recalentado_servicio_per_qq: Number(row.recalentado_servicio_per_qq ?? 0)
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Cantidades de una pilada que se pagan en nómina.
type DatosPilada = {
  qq: number;
  // Base del ESTIBADOR por la porción en sacos (QQ). En un lote mixto es solo
  // la parte que salió en sacos; la parte en tulas se paga por `tulas`. Si no
  // se indica, se asume el modelo antiguo (todo el QQ si no hay tulas).
  qqSaco?: number;
  // 🧺 Parte de qqSaco que salió en ARROBAS (sacos de 25 y 10 LB): el estibador la cobra con la tarifa «$ por saca (@)»
  // (dueño 2026-12-04, igual que su Excel: QQ×0.10 + @×0.25 + arrocillo×0.10).
  qqArroba?: number;
  sacas: number;
  arrocillo: number;
  polvillo?: number;
  tulas?: number;
};
type NombresPilada = { piladorName?: string | null; estibadorName?: string | null; polvilloName?: string | null };
type FilaPago = { role: string; name: string; base: number; qq: number; sacas: number; arrocillo: number; tulas: number; detail: string };
type YaPagado = { qq: number; sacas: number; arrocillo: number; tulas: number };
// El POLVILLO ya no es un pago aparte: el llenado va a la hoja de la CUADRILLA (sincronizarPolvilloCuadrilla, dueño 2026-12-04).
const ROLES_PILADA = ["PILADOR", "ESTIBADOR"] as const;
export const REF_NOMINA_BORRADOR = "milling_draft";

// Filas de pago de una pilada según las tarifas vigentes.
function filasPagoPilada(rates: Awaited<ReturnType<typeof getRates>>, nombres: NombresPilada, opts: DatosPilada): FilaPago[] {
  const qq = Number(opts.qq) || 0;
  const sacas = Number(opts.sacas) || 0;
  const arrocillo = Number(opts.arrocillo) || 0;
  const tulas = Number(opts.tulas) || 0;
  const tulasBonus = estibadorBaseFromTulas(tulas, rates.estibador_por_3tulas);

  // El pilador es INMUTABLE: siempre qq×tarifa_qq + sacas×tarifa_saca sobre TODO
  // el arroz pilado (tula + saco). El estibador cobra por el MIX del lote:
  //  · porción en TULAS → volumen: (cantidad_tulas / 3) × tarifa_3_tulas.
  //  · porción en SACOS → destajo: qq_saco×tarifa + sacas×tarifa + arrocillo×tarifa.
  // En un lote 100% tulas cobra solo el volumen; 100% sacos, solo el destajo; y
  // en un lote MIXTO cobra ambas partes (las tulas suelen agotarse a mitad del
  // proceso). qqSaco = QQ que salió en sacos; si no viene, se asume el modelo
  // anterior (todo el QQ si no hay tulas, 0 si hay tulas).
  const qqSaco = opts.qqSaco != null ? (Number(opts.qqSaco) || 0) : (tulas > 0 ? 0 : qq);
  const rows: Array<{ role: string; name: string; base: number; qq: number; tulas: number; tulasBonus: number; sacasCobradas: number; arrocilloPaga: number }> = [];
  if (nombres.piladorName && nombres.piladorName.trim()) {
    rows.push({
      role: "PILADOR",
      name: nombres.piladorName.trim(),
      base: round2(qq * rates.pilador_per_qq + sacas * rates.pilador_per_saca),
      qq, tulas: 0, tulasBonus: 0, sacasCobradas: sacas, arrocilloPaga: 0
    });
  }
  if (nombres.estibadorName && nombres.estibadorName.trim()) {
    // AISLAMIENTO DE MAGNITUDES: la estibada por sacos se cobra ESTRICTAMENTE por
    // los QUINTALES de arroz blanco (qqSaco × tarifa_qq) + los QQ de arrocillo
    // (arrocillo × tarifa_arrocillo). NO se suma la cantidad física de sacas/bultos
    // (eso duplicaba magnitudes heterogéneas e inflaba el pago). Las tulas se pagan
    // aparte por volumen (tulasBonus). Subtotal = Blanco + Arrocillo (+ Tulas).
    const qqArroba = Math.min(qqSaco, Math.max(0, Number(opts.qqArroba) || 0));
    const destajoSaco = round2(
      (qqSaco - qqArroba) * rates.estibador_per_qq +
      qqArroba * rates.estibador_per_saca +
      arrocillo * rates.estibador_per_arrocillo
    );
    rows.push({
      role: "ESTIBADOR",
      name: nombres.estibadorName.trim(),
      base: round2(tulasBonus + destajoSaco),
      qq: qqSaco, tulas, tulasBonus, sacasCobradas: sacas, arrocilloPaga: arrocillo
    });
  }

  if (nombres.polvilloName && nombres.polvilloName.trim() && (opts.polvillo ?? 0) > 0) {
    const polvilloQq = Number(opts.polvillo) || 0;
    rows.push({
      role: "POLVILLO",
      name: nombres.polvilloName.trim(),
      base: round2(polvilloQq * rates.polvillo_per_qq),
      // Los QQ de polvillo van en la columna `qq` para que el Rol de Pago
      // muestre la CANTIDAD (antes quedaba en 0 y salía "0.00 QQ").
      qq: polvilloQq, tulas: 0, tulasBonus: 0, sacasCobradas: 0, arrocilloPaga: 0
    });
  }

  const arrobaEst = Math.min(qqSaco, Math.max(0, Number(opts.qqArroba) || 0));
  return rows.map((r) => {
    const qqRate = r.role === "PILADOR" ? rates.pilador_per_qq : rates.estibador_per_qq;
    const sacaRate = r.role === "PILADOR" ? rates.pilador_per_saca : rates.estibador_per_saca;
    return {
      role: r.role, name: r.name, base: r.base, qq: r.qq, sacas: r.sacasCobradas, arrocillo: r.arrocilloPaga, tulas: r.tulas,
      detail: JSON.stringify({
        // Para POLVILLO los QQ se pagan con su propia tarifa (polvillo_*), no
        // con la de pilada/estibaje: se dejan los campos qq del desglose en 0.
        qq: r.role === "POLVILLO" ? 0 : r.qq, qq_rate: r.role === "POLVILLO" ? 0 : qqRate,
        qq_amount: r.role === "POLVILLO" ? 0 : r.role === "ESTIBADOR" ? round2((r.qq - arrobaEst) * qqRate) : round2(r.qq * qqRate),
        ...(r.role === "ESTIBADOR" && arrobaEst > 0 ? { qq_arroba: arrobaEst, arroba_rate: rates.estibador_per_saca, arroba_amount: round2(arrobaEst * rates.estibador_per_saca) } : {}),
        // La estibada NO cobra por saca física (solo el pilador): saca_amount=0 para ESTIBADOR.
        sacas: r.sacasCobradas, saca_rate: r.role === "ESTIBADOR" ? 0 : sacaRate, saca_amount: r.role === "ESTIBADOR" ? 0 : round2(r.sacasCobradas * sacaRate),
        arrocillo: r.arrocilloPaga, arrocillo_rate: r.arrocilloPaga > 0 ? rates.estibador_per_arrocillo : 0, arrocillo_amount: round2(r.arrocilloPaga * rates.estibador_per_arrocillo),
        tulas: r.tulas, tulas_rate: r.role === "PILADOR" ? 0 : rates.estibador_por_3tulas, tulas_amount: r.tulasBonus,
        polvillo: r.role === "POLVILLO" ? (opts.polvillo ?? 0) : 0, polvillo_rate: r.role === "POLVILLO" ? rates.polvillo_per_qq : 0, polvillo_amount: r.role === "POLVILLO" ? r.base : 0
      })
    };
  });
}

// Lo que falta pagarle a un rol: el total de la pilada menos lo que ya se le pagó (a quien sea que haya hecho ese rol).
function filaPorPagar(rates: Awaited<ReturnType<typeof getRates>>, nombres: NombresPilada, datos: DatosPilada, role: string, pagado?: YaPagado): FilaPago | null {
  const resta = (a: number | undefined, b: number | undefined) => Math.max(0, Math.round(((Number(a) || 0) - (Number(b) || 0)) * 1000) / 1000);
  const tulas = Number(datos.tulas) || 0;
  const qqSaco = datos.qqSaco != null ? Number(datos.qqSaco) || 0 : (tulas > 0 ? 0 : Number(datos.qq) || 0);
  const arroba = Math.min(qqSaco, Math.max(0, Number(datos.qqArroba) || 0));
  const falta: DatosPilada = {
    qq: resta(datos.qq, pagado?.qq),
    qqSaco: resta(qqSaco, pagado?.qq),
    qqArroba: resta(arroba, Math.max(0, (Number(pagado?.qq) || 0) - (qqSaco - arroba))),
    sacas: resta(datos.sacas, pagado?.sacas),
    arrocillo: resta(datos.arrocillo, pagado?.arrocillo),
    tulas: resta(tulas, pagado?.tulas),
    polvillo: resta(datos.polvillo, pagado?.qq)
  };
  const fila = filasPagoPilada(rates, nombres, falta).find((f) => f.role === role);
  return fila && fila.base > 0.005 ? fila : null;
}

async function pagadoPorRol(client: PoolClient, tipo: string, ids: string[]): Promise<Map<string, YaPagado>> {
  const r = await client.query(
    `SELECT worker_role, SUM(qq)::float AS qq, SUM(sacas)::float AS sacas, SUM(arrocillo)::float AS arrocillo, SUM(tulas)::float AS tulas
       FROM worker_payments
      WHERE reference_type = $1 AND reference_id = ANY($2::uuid[]) AND status = 'PAID'
      GROUP BY worker_role`,
    [tipo, ids]
  );
  return new Map(r.rows.map((x) => [String(x.worker_role), { qq: x.qq, sacas: x.sacas, arrocillo: x.arrocillo, tulas: x.tulas }]));
}

async function insertarFilaPago(client: PoolClient, f: FilaPago, tipo: string, referencia: string, createdBy?: string | null, descuento = 0) {
  await client.query(
    `INSERT INTO worker_payments
       (worker_role, worker_name, reference_type, reference_id, qq, sacas, arrocillo, tulas, base_amount, discount, net_amount, created_by, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, GREATEST(0, $9::numeric - $10::numeric), $11, $12)`,
    // Nombre en MAYÚSCULAS y sin espacios de más (dueño 2026-12-04: «Cuca» y «CUCA» salían como dos personas en Nómina).
    [f.role, String(f.name ?? "").replace(/\s+/g, " ").trim().toUpperCase(), tipo, referencia, f.qq, f.sacas, f.arrocillo, f.tulas, f.base, descuento, createdBy ?? null, f.detail]
  );
}

/** Referencia en nómina de lo selectado aquí en la piladora (Selección › 🔁 Selectar aquí). */
export const REF_SELECTADO_AQUI = "selection_batch";

/**
 * 🔁 Selectar el rechazo (u otro producto) aquí en la piladora, con el pilador y el estibador de la planta (dueño
 * 2026-12-18: «el cobro sigue siendo igual que en producción»): las mismas tarifas de una pilada. Pilador = QQ que
 * entraron × su tarifa; estibador = QQ que entraron × su tarifa + QQ de arrocillo que salió × la del arrocillo.
 */
export async function crearPagosSelectadoAqui(client: PoolClient, o: {
  batchId: string; accionistaId: string; fecha: string; piladorName?: string | null; estibadorName?: string | null;
  qq: number; arrocillo: number; createdBy?: string | null;
}): Promise<Array<{ rol: string; nombre: string; monto: number }>> {
  await ensureLaborTables();
  const rates = await getRates(client, o.accionistaId);
  const filas = filasPagoPilada(rates, { piladorName: o.piladorName, estibadorName: o.estibadorName },
    { qq: o.qq, qqSaco: o.qq, sacas: 0, arrocillo: o.arrocillo }).filter((f) => f.base > 0.005);
  for (const f of filas) await insertarFilaPago(client, f, REF_SELECTADO_AQUI, o.batchId, o.createdBy);
  await client.query("UPDATE worker_payments SET work_date = $2::date WHERE reference_type = $1 AND reference_id = $3",
    [REF_SELECTADO_AQUI, o.fecha, o.batchId]);
  return filas.map((f) => ({ rol: f.role, nombre: f.name.toUpperCase(), monto: f.base }));
}

// 💼 Proceso guardado en nómina (pedido del dueño 2026-11-03): lo pilado y guardado ya aparece en Pagos. Lo que dejó un
// borrador se deduce de lo guardado (mismas reglas que al finalizar). Lógica pura.
export function datosNominaBorrador(
  entradas: Array<{ presentation?: string; quantityQq: number; destino?: string; tulas?: number }>,
  reporte: Record<string, unknown>
): DatosPilada & { qqSaco: number; qqArroba: number } {
  const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const antiguo = entradas.length === 0; // borrador viejo: el arroz venía en report.qqTulas
  const qq = antiguo ? num(reporte.qqTulas) : r3(entradas.reduce((s, e) => s + num(e.quantityQq), 0));
  const enTula = entradas.filter((e) => e.destino === "TULA");
  const tulaQq = antiguo ? qq : r3(enTula.reduce((s, e) => s + num(e.quantityQq), 0));
  const tulas = antiguo ? num(reporte.tulas) : enTula.reduce((s, e) => s + num(e.tulas), 0);
  let sacas = 0, qqArroba = 0;
  for (const e of entradas) {
    if (e.destino === "TULA") continue;
    const lb = Number(String(e.presentation ?? "").replace(/[^\d.]/g, ""));
    if (lb > 0) sacas += Math.round((num(e.quantityQq) * 100) / lb);
    if (lb > 0 && lb <= 25) qqArroba += num(e.quantityQq);
  }
  return {
    qq, qqSaco: r3(Math.max(0, qq - tulaQq)), qqArroba: r3(qqArroba), sacas, tulas,
    arrocillo: r3(num(reporte.broken34) + num(reporte.fineBroken)),
    polvillo: num(reporte.polvillo)
  };
}

/**
 * Deja los pagos del proceso guardado iguales a lo guardado: cada guardado ACTUALIZA el pago pendiente (nunca suma otro)
 * y a lo ya pagado se le paga solo la diferencia. `guardado` null = descartado: se quita lo pendiente; si algo ya se
 * pagó, no se deja descartar.
 */
export async function sincronizarNominaBorrador(
  client: PoolClient,
  dryingReportId: string,
  guardado: { entradas: Parameters<typeof datosNominaBorrador>[0]; reporte: Record<string, unknown> } | null,
  createdBy?: string | null
): Promise<void> {
  const pagado = await pagadoPorRol(client, REF_NOMINA_BORRADOR, [dryingReportId]);
  if (!guardado) {
    if (pagado.size) {
      throw new ApiError(409, "No se puede descartar: la nómina de este proceso guardado ya se pagó. Anula primero ese pago en Caja, o sigue el proceso y finalízalo.");
    }
    await quitarPolvilloCuadrilla(client, dryingReportId);
    await client.query("DELETE FROM worker_payments WHERE reference_type = $1 AND reference_id = $2 AND status = 'PENDING'", [REF_NOMINA_BORRADOR, dryingReportId]);
    return;
  }
  const dueno = await client.query(
    `SELECT l.accionista_id FROM drying_tunnel_reports t JOIN lots l ON l.id = t.lot_id WHERE t.id = $1
     UNION ALL SELECT accionista_id FROM lots WHERE id = $1`, [dryingReportId]
  );
  const rates = await getRates(client, dueno.rows[0]?.accionista_id ?? null);
  const datos = datosNominaBorrador(guardado.entradas, guardado.reporte);
  // Polvillo → hoja de la cuadrilla (un pago viejo de POLVILLO pendiente se quita; lo ya pagado se descuenta).
  await client.query("DELETE FROM worker_payments WHERE reference_type = $1 AND reference_id = $2 AND worker_role = 'POLVILLO' AND status = 'PENDING'", [REF_NOMINA_BORRADOR, dryingReportId]);
  await sincronizarPolvilloCuadrilla(client, {
    referencia_id: dryingReportId, qq: datos.polvillo ?? 0, yaPagadoQq: pagado.get("POLVILLO")?.qq,
    accionista_id: dueno.rows[0]?.accionista_id ?? null, nota: "Llenado de polvillo · proceso guardado (se ajusta al finalizar)", created_by: createdBy
  });
  const texto = (v: unknown) => (typeof v === "string" ? v : "");
  const nombres: NombresPilada = {
    piladorName: texto(guardado.reporte.pilador_name),
    estibadorName: texto(guardado.reporte.estibador_name),
    polvilloName: texto(guardado.reporte.polvillo_worker_name)
  };
  const pendientes = (await client.query(
    `SELECT id, worker_role, worker_name, qq::float AS qq, sacas::float AS sacas, arrocillo::float AS arrocillo, tulas::float AS tulas, base_amount::float AS base
       FROM worker_payments WHERE reference_type = $1 AND reference_id = $2 AND status = 'PENDING' ORDER BY created_at`,
    [REF_NOMINA_BORRADOR, dryingReportId]
  )).rows;
  for (const role of ROLES_PILADA) {
    const fila = filaPorPagar(rates, nombres, datos, role, pagado.get(role));
    const [actual, ...sobran] = pendientes.filter((p) => p.worker_role === role);
    for (const x of sobran) await client.query("DELETE FROM worker_payments WHERE id = $1", [x.id]);
    if (!fila) {
      if (actual) await client.query("DELETE FROM worker_payments WHERE id = $1", [actual.id]);
    } else if (!actual) {
      await insertarFilaPago(client, fila, REF_NOMINA_BORRADOR, dryingReportId, createdBy);
    } else if (actual.worker_name !== fila.name || Math.abs(actual.base - fila.base) > 0.005 || actual.qq !== fila.qq
      || actual.sacas !== fila.sacas || actual.arrocillo !== fila.arrocillo || actual.tulas !== fila.tulas) {
      await client.query(
        `UPDATE worker_payments SET worker_name = $2, qq = $3, sacas = $4, arrocillo = $5, tulas = $6, base_amount = $7,
                net_amount = GREATEST(0, $7::numeric - discount), detail = $8, work_date = CURRENT_DATE
          WHERE id = $1 AND status = 'PENDING'`,
        [actual.id, fila.name, fila.qq, fila.sacas, fila.arrocillo, fila.tulas, fila.base, fila.detail]
      );
    }
  }
}

// Crea los pagos de pilador y estibador de una pilada, usando las tarifas
// vigentes y las cantidades producidas. Se llama dentro de la transacción de
// finish-production. Nunca lanza: si falla, no debe tumbar la producción.
// Si venía de un proceso guardado: lo pendiente del borrador se reemplaza por el pago real, lo ya pagado pasa a este
// proceso (así no se puede anular sin anular el pago) y solo se crea lo que falte. Nunca se paga dos veces.
export async function createProductionWorkerPayments(
  client: PoolClient,
  opts: NombresPilada & DatosPilada & {
    batchId: string;
    qqDeTulas?: number;
    createdBy?: string | null;
  }
): Promise<void> {
  try {
    await ensureLaborTables();
    const batchOwner = await client.query(
      `SELECT l.accionista_id, b.batch_number
       FROM processing_batches b
       JOIN lots l ON l.id = b.lot_id
       WHERE b.id = $1
       LIMIT 1`,
      [opts.batchId]
    );
    const rates = await getRates(client, batchOwner.rows[0]?.accionista_id ?? null);

    const tuneles = (await client.query(
      `SELECT drying_report_id AS id FROM processing_batches WHERE id = $1 AND drying_report_id IS NOT NULL
       UNION SELECT drying_report_id FROM processing_batch_drying_lots WHERE processing_batch_id = $1 AND drying_report_id IS NOT NULL
       UNION SELECT lot_id FROM processing_batches WHERE id = $1 AND lot_id IS NOT NULL
       UNION SELECT lot_id FROM processing_batch_drying_lots WHERE processing_batch_id = $1 AND drying_report_id IS NULL AND lot_id IS NOT NULL`,
      [opts.batchId]
    )).rows.map((x) => String(x.id));
    const delBorrador = (await client.query(
      `DELETE FROM worker_payments WHERE reference_type = $1 AND reference_id = ANY($2::uuid[]) AND status = 'PENDING'
       RETURNING worker_role, worker_name, discount::float AS discount`,
      [REF_NOMINA_BORRADOR, tuneles]
    )).rows;
    await client.query(
      `UPDATE worker_payments SET reference_type = 'processing_batch', reference_id = $1
        WHERE reference_type = $2 AND reference_id = ANY($3::uuid[]) AND status = 'PAID'`,
      [opts.batchId, REF_NOMINA_BORRADOR, tuneles]
    );
    await moverPolvilloCuadrillaAProceso(client, tuneles, opts.batchId);
    const pagado = await pagadoPorRol(client, "processing_batch", [opts.batchId]);
    // Si al finalizar el nombre quedó vacío, vale el del proceso guardado (el pago no se pierde).
    const nombreBorrador = (role: string) => delBorrador.find((x) => x.worker_role === role)?.worker_name ?? null;
    const nombres: NombresPilada = {
      piladorName: opts.piladorName?.trim() || nombreBorrador("PILADOR"),
      estibadorName: opts.estibadorName?.trim() || nombreBorrador("ESTIBADOR"),
      polvilloName: opts.polvilloName?.trim() || nombreBorrador("POLVILLO")
    };
    for (const role of ROLES_PILADA) {
      const fila = filaPorPagar(rates, nombres, opts, role, pagado.get(role));
      if (!fila) continue;
      const descuento = delBorrador.filter((x) => x.worker_role === role).reduce((s, x) => s + Number(x.discount || 0), 0);
      await insertarFilaPago(client, fila, "processing_batch", opts.batchId, opts.createdBy, descuento);
    }
    await sincronizarPolvilloCuadrilla(client, {
      referencia_id: opts.batchId, qq: Number(opts.polvillo) || 0, yaPagadoQq: pagado.get("POLVILLO")?.qq,
      accionista_id: batchOwner.rows[0]?.accionista_id ?? null,
      nota: `Llenado de polvillo · producción ${batchOwner.rows[0]?.batch_number ?? ""}`.trim(), created_by: opts.createdBy
    });
  } catch (err) {
    // La nómina nunca debe romper la producción, PERO tampoco puede perderse en
    // silencio: si falla el registro del pago, el trabajador queda sin cobrar.
    // Se deja constancia con contexto para poder detectarlo y corregirlo.
    console.error("[nomina] No se pudo registrar el pago de pilada", {
      batchId: opts.batchId,
      pilador: opts.piladorName ?? null,
      estibador: opts.estibadorName ?? null,
      qq: opts.qq,
      tulas: opts.tulas ?? 0,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

// ── Tarifas ────────────────────────────────────────────────────────────────
// 👷 Nombres de la gente de NÓMINA (dueño 2026-12-04: «voy a dar un anticipo a TINTON pero me sale como si fuera nuevo,
// pero él ya está en nómina»): planta (estibador, pilador, secador…) de los últimos 4 meses, cuadrilla y sueldos activos.
laborRouter.get("/nombres-nomina", asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT DISTINCT ON (k) nombre, rol FROM (
       SELECT upper(regexp_replace(btrim(worker_name), '\\s+', ' ', 'g')) AS k, upper(btrim(worker_name)) AS nombre, worker_role::text AS rol, created_at AS f
         FROM worker_payments WHERE worker_name IS NOT NULL AND btrim(worker_name) <> '' AND created_at > now() - interval '120 days'
       UNION ALL
       SELECT upper(regexp_replace(btrim(worker_name), '\\s+', ' ', 'g')),upper(btrim(worker_name)), COALESCE(cargo, 'SUELDO'), now()
         FROM admin_staff WHERE is_active AND btrim(worker_name) <> ''
     ) x ORDER BY k, f DESC`
  );
  res.json(r.rows);
}));

laborRouter.get("/rates", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  res.json(await getRates(pool, (req as AuthenticatedRequest).accionistaId));
}));

laborRouter.put("/rates", requireAdmin, asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    accionista_id: z.string().uuid().nullable().optional(),
    pilador_per_qq: z.number().nonnegative(),
    pilador_per_saca: z.number().nonnegative(),
    estibador_per_qq: z.number().nonnegative(),
    estibador_per_saca: z.number().nonnegative(),
    estibador_per_arrocillo: z.number().nonnegative(),
    estibador_por_3tulas: z.number().nonnegative().default(5),
    polvillo_per_qq: z.number().nonnegative().default(0.25),
    secador_guardiania: z.number().nonnegative(),
    secador_per_tunel: z.number().nonnegative(),
    precio_gas_bombona: z.number().nonnegative().default(0),
    precio_gas_cilindro: z.number().nonnegative().default(0),
    precio_diesel: z.number().nonnegative().default(0),
    tendal_per_qq: z.number().nonnegative().default(0),
    secado_servicio_per_qq: z.number().nonnegative().default(0),
    // Opcional a propósito: si no llega se CONSERVA el valor guardado (COALESCE).
    secado_servicio_saco_per_qq: z.number().nonnegative().optional(),
    recalentado_servicio_per_qq: z.number().nonnegative().optional(),
    gas_bombona_kg_por_punto: z.number().positive().max(10000).optional()
  }).parse(req.body);

  await inTransaction(async (client) => {
    const requestedAccionistaId = body.accionista_id ?? (req as AuthenticatedRequest).accionistaId;
    const socioId = await resolveRatesSocioId(client, requestedAccionistaId);
    if (requestedAccionistaId && socioId === null) {
      const acc = await client.query("SELECT tipo FROM accionistas WHERE id = $1", [requestedAccionistaId]);
      if (acc.rows[0]?.tipo !== "MATRIZ") throw new ApiError(400, "No se pudo resolver el socio activo para guardar tarifas.");
    }
    await ensureRatesForSocio(client, socioId);
    await client.query(
      `UPDATE labor_rates SET
         pilador_per_qq = $2, pilador_per_saca = $3,
         estibador_per_qq = $4, estibador_per_saca = $5, estibador_per_arrocillo = $6,
         secador_guardiania = $7, secador_per_tunel = $8,
         precio_gas_bombona = $9, precio_gas_cilindro = $10, precio_diesel = $11,
         estibador_por_3tulas = $12, polvillo_per_qq = $13, tendal_per_qq = $14,
         secado_servicio_per_qq = $15,
         secado_servicio_saco_per_qq = COALESCE($16, secado_servicio_saco_per_qq),
         gas_bombona_kg_por_punto = COALESCE($17, gas_bombona_kg_por_punto),
         recalentado_servicio_per_qq = COALESCE($18, recalentado_servicio_per_qq), updated_at = now()
       WHERE socio_id IS NOT DISTINCT FROM $1::uuid`,
      [socioId, body.pilador_per_qq, body.pilador_per_saca, body.estibador_per_qq, body.estibador_per_saca,
       body.estibador_per_arrocillo, body.secador_guardiania, body.secador_per_tunel,
       body.precio_gas_bombona, body.precio_gas_cilindro, body.precio_diesel, body.estibador_por_3tulas, body.polvillo_per_qq, body.tendal_per_qq,
       body.secado_servicio_per_qq, body.secado_servicio_saco_per_qq ?? null, body.gas_bombona_kg_por_punto ?? null,
       body.recalentado_servicio_per_qq ?? null]
    );
  });
  res.json(await getRates(pool, (req as AuthenticatedRequest).accionistaId));
}));

// ── Lista de pagos ─────────────────────────────────────────────────────────
laborRouter.get("/payments", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]).optional(),
    status: z.enum(["PENDING", "PAID"]).optional()
  }).parse(req.query);

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conditions.push(`work_date >= $${params.length}`); }
  if (q.to) { params.push(q.to); conditions.push(`work_date <= $${params.length}`); }
  if (q.role) { params.push(q.role); conditions.push(`worker_role = $${params.length}`); }
  if (q.status) { params.push(q.status); conditions.push(`status = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await pool.query(
    `SELECT id, worker_role, worker_name, work_date, reference_type, reference_id, qq, sacas, arrocillo, tulas, base_amount, discount, net_amount, status, paid_at, cash_register_id, created_by, created_at,
            detail
     FROM worker_payments ${where} ORDER BY work_date DESC, created_at DESC LIMIT 500`,
    params
  );
  res.json(result.rows);
}));

// Detalle DÍA POR DÍA de un trabajador (para el recibo: qué hizo cada día).
laborRouter.get("/worker-detail", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]),
    name: z.string().min(1),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  }).parse(req.query);

  const result = await pool.query(
    `SELECT work_date::date AS fecha,
            COUNT(*)::int AS piladas,
            SUM(qq)::float AS qq,
            SUM(sacas)::float AS sacas,
            SUM(arrocillo)::float AS arrocillo,
            SUM(tulas)::float AS tulas,
            SUM(base_amount)::float AS ganado
     FROM worker_payments
     WHERE worker_role = $1 AND worker_name = $2 AND work_date BETWEEN $3 AND $4
     GROUP BY work_date::date
     ORDER BY work_date::date ASC`,
    [q.role, q.name, q.from, q.to]
  );
  res.json({ rows: result.rows });
}));

// ── Recibo semanal desglosado (Rol de Pago Individual) ─────────────────────
// Detalle registro por registro para el recibo: cada pilada/estibaje/día con su
// LOTE, cantidad, tarifa aplicada y subtotal, + la caja de cierre financiero
// (Total ganado − Anticipos = Líquido). No cambia el endpoint /worker-detail
// (que agrega por día): es aditivo.
laborRouter.get("/worker-receipt", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]),
    name: z.string().min(1),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(["PENDING", "PAID"]).optional()
  }).parse(req.query);

  const rates = await getRates(pool, (req as AuthenticatedRequest).accionistaId);
  const recs = await pool.query(
    `SELECT wp.id, wp.work_date::date AS fecha, wp.reference_type, wp.reference_id, wp.notes,
            wp.qq::float qq, wp.sacas::float sacas, wp.arrocillo::float arrocillo,
            wp.tulas::float tulas, wp.tunnels, wp.base_amount::float base_amount,
            wp.discount::float discount, wp.net_amount::float net_amount, wp.status,
            l.lot_code, b.batch_number, sb.batch_number AS selectado_aqui
       FROM worker_payments wp
       LEFT JOIN selection_batches sb ON wp.reference_type = 'selection_batch' AND sb.id = wp.reference_id
       LEFT JOIN processing_batches b
         ON wp.reference_type IN ('processing_batch', 'processing_batches') AND b.id = wp.reference_id
       LEFT JOIN drying_tunnel_reports dt ON wp.reference_type = 'milling_draft' AND dt.id = wp.reference_id
       LEFT JOIN lots l ON l.id = COALESCE(b.lot_id, dt.lot_id, CASE WHEN wp.reference_type = 'milling_draft' THEN wp.reference_id END)
      WHERE wp.worker_role = $1 AND wp.worker_name = $2 AND wp.work_date BETWEEN $3 AND $4
        ${q.status ? "AND wp.status = $5" : ""}
      ORDER BY wp.work_date ASC, wp.created_at ASC`,
    q.status ? [q.role, q.name, q.from, q.to, q.status] : [q.role, q.name, q.from, q.to]
  );

  const rows = recs.rows.map((r: Record<string, unknown>) => {
    const qq = Number(r.qq) || 0, sacas = Number(r.sacas) || 0, tulas = Number(r.tulas) || 0;
    const arrocillo = Number(r.arrocillo) || 0, tunnels = Number(r.tunnels) || 0;
    const lote = (r.lot_code as string) ?? null;
    let concepto = "", cantidad = "", tarifa = "";
    // Numéricos para el resguardo/fallback del frontend (cantidad × tarifa).
    // `unidad` = "QQ" cuando la cantidad se mide en quintales (POLVILLO/PILADOR).
    let cantidad_num = 0, tarifa_num = 0, unidad = "";
    if (q.role === "SECADOR") {
      // Detalle explícito con el ANCLA DE INICIO (ej. "Secado - Inicio: 15/09/2026 18:30 · Guardianía + 2 túnel(es)").
      concepto = (r.notes as string | null)?.trim() || `Guardianía${tunnels ? ` + ${tunnels} túnel(es)` : ""}`;
      cantidad = `${tunnels} túnel(es)`;
      tarifa = `$${rates.secador_per_tunel}/túnel + $${rates.secador_guardiania} guard.`;
      cantidad_num = tunnels; unidad = "túnel(es)";
    } else if (q.role === "PILADOR") {
      concepto = lote ? `Pilada · Lote ${lote}` : "Pilada";
      cantidad = `${qq.toFixed(2)} QQ${sacas ? ` · ${sacas.toFixed(0)} sacas` : ""}`;
      tarifa = `$${rates.pilador_per_qq}/QQ`;
      cantidad_num = qq; tarifa_num = Number(rates.pilador_per_qq) || 0; unidad = "QQ";
    } else if (q.role === "POLVILLO") {
      concepto = lote ? `Polvillo · Lote ${lote}` : "Polvillo";
      cantidad = `${qq.toFixed(2)} QQ`;
      tarifa = `$${rates.polvillo_per_qq}/QQ`;
      cantidad_num = qq; tarifa_num = Number(rates.polvillo_per_qq) || 0; unidad = "QQ";
    } else {
      const parts: string[] = [];
      if (tulas) parts.push(`${tulas.toFixed(0)} tulas`);
      if (qq) parts.push(`${qq.toFixed(2)} QQ`);
      if (sacas) parts.push(`${sacas.toFixed(0)} sacas`);
      if (arrocillo) parts.push(`${arrocillo.toFixed(2)} arroc.`);
      concepto = lote ? `Estibaje · Lote ${lote}` : "Estibaje";
      cantidad = parts.join(" · ") || "—";
      tarifa = tulas ? `$${rates.estibador_por_3tulas}/3 tulas` : `$${rates.estibador_per_qq}/QQ`;
      cantidad_num = qq; // referencia; el estibaje es compuesto, no se fuerza QQ
    }
    if (r.reference_type === REF_NOMINA_BORRADOR) concepto += " (proceso guardado)";
    if (r.selectado_aqui) concepto = `🔁 Selectado aquí · ${r.selectado_aqui}`;
    return {
      fecha: r.fecha, concepto, lote, cantidad, tarifa, cantidad_num, tarifa_num, unidad,
      subtotal: round2(Number(r.net_amount) || 0), status: r.status
    };
  });

  const earned = round2(rows.reduce((s, r) => s + r.subtotal, 0));
  const adv = await pool.query(
    `SELECT COALESCE(SUM(amount), 0)::float total FROM worker_advances
      WHERE worker_role = $1 AND worker_name = $2 AND advance_date BETWEEN $3 AND $4 AND status ${q.status === "PENDING" ? "= 'PENDING'" : "<> 'CANCELLED'"}`,
    [q.role, q.name, q.from, q.to]
  );
  const advances = round2(Number(adv.rows[0].total));
  const net = round2(Math.max(0, earned - advances));

  res.json({
    worker: { role: q.role, name: q.name },
    range: { from: q.from, to: q.to },
    rows,
    totals: { earned, advances, net },
    rates
  });
}));

// ── Resumen por trabajador (para el pago semanal) ──────────────────────────
laborRouter.get("/summary", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const today = new Date();
  const monday = new Date(today);
  const day = (monday.getDay() + 6) % 7; // 0 = lunes
  monday.setDate(monday.getDate() - day);
  const from = q.from ?? fechaEc(monday);
  const to = q.to ?? fechaEc(today);

  const result = await pool.query(
    `SELECT wp.worker_role, wp.worker_name,
            COUNT(*)::int cnt,
            SUM(wp.qq)::float qq,
            SUM(wp.sacas)::float sacas,
            SUM(wp.arrocillo)::float arrocillo,
            SUM(wp.tulas)::float tulas,
            SUM(wp.tunnels)::int tunnels,
            MIN(wp.work_date) FILTER (WHERE wp.status = 'PENDING') AS oldest_pending,
            COUNT(*) FILTER (WHERE wp.status = 'PENDING')::int pending_count,
            SUM(wp.base_amount)::float base_amount,
            COALESCE(SUM(wp.base_amount) FILTER (WHERE wp.status = 'PENDING'), 0)::float pending_base_amount,
            SUM(wp.net_amount)::float net_amount,
            SUM(wp.net_amount) FILTER (WHERE wp.status = 'PENDING')::float pending_amount,
            SUM(wp.net_amount) FILTER (WHERE wp.status = 'PAID')::float paid_amount,
            (SELECT COALESCE(SUM(a.amount),0)::float FROM worker_advances a
             WHERE a.worker_role = wp.worker_role AND a.worker_name = wp.worker_name
               AND a.status = 'PENDING' AND a.advance_date BETWEEN $1 AND $2) AS advances
     FROM worker_payments wp
     WHERE wp.work_date BETWEEN $1 AND $2
     GROUP BY wp.worker_role, wp.worker_name
     ORDER BY wp.worker_role, net_amount DESC`,
    [from, to]
  );
  const rows = result.rows.map((r) => ({
    ...r,
    to_pay: round2(Math.max(0, (r.pending_amount ?? 0) - (r.advances ?? 0)))
  }));
  res.json({ range: { from, to }, rows });
}));

// ── Historial de pagos (semanas ya pagadas) ───────────────────────────────
laborRouter.get("/history", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const today = new Date();
  const past = new Date(today);
  past.setDate(past.getDate() - 60);
  const from = q.from ?? fechaEc(past);
  const to = q.to ?? fechaEc(today);

  const result = await pool.query(
    `SELECT wp.worker_role, wp.worker_name,
            date_trunc('week', wp.paid_at)::date AS week_start,
            COUNT(*)::int cnt,
            SUM(wp.qq)::float qq,
            SUM(wp.sacas)::float sacas,
            SUM(wp.arrocillo)::float arrocillo,
            SUM(wp.tulas)::float tulas,
            SUM(wp.net_amount)::float earned,
            MAX(wp.paid_at) AS paid_at,
            (SELECT COALESCE(SUM(a.amount),0)::float FROM worker_advances a
             WHERE a.worker_role = wp.worker_role AND a.worker_name = wp.worker_name
               AND a.status = 'APPLIED'
               AND date_trunc('week', a.applied_at) = date_trunc('week', MAX(wp.paid_at))) AS advances_applied
     FROM worker_payments wp
     WHERE wp.status = 'PAID' AND wp.paid_at::date BETWEEN $1 AND $2
     GROUP BY wp.worker_role, wp.worker_name, date_trunc('week', wp.paid_at)
     ORDER BY week_start DESC, wp.worker_role, wp.worker_name`,
    [from, to]
  );
  res.json({ range: { from, to }, rows: result.rows });
}));

// ── Anticipos a trabajadores ───────────────────────────────────────────────
laborRouter.get("/advances", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]).optional(),
    name: z.string().optional()
  }).parse(req.query);
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conditions.push(`advance_date >= $${params.length}`); }
  if (q.to) { params.push(q.to); conditions.push(`advance_date <= $${params.length}`); }
  if (q.role) { params.push(q.role); conditions.push(`worker_role = $${params.length}`); }
  if (q.name) { params.push(q.name); conditions.push(`worker_name = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await pool.query(`SELECT * FROM worker_advances ${where} ORDER BY advance_date DESC, created_at DESC LIMIT 500`, params);
  res.json(result.rows);
}));

laborRouter.post("/advances", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    worker_role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]),
    worker_name: z.string().min(1),
    amount: z.number().positive(),
    description: z.string().optional(),
    advance_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    cash_register_id: z.string().uuid()
  }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;

  const result = await inTransaction(async (client) => {
    await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, (req as AuthenticatedRequest).accionistaId);
    await avisarSobregiro(client, body.cash_register_id, body.amount, req);
    const adv = await client.query(
      `INSERT INTO worker_advances (worker_role, worker_name, amount, description, advance_date, cash_register_id, created_by)
       VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, $7)
       RETURNING *`,
      [body.worker_role, body.worker_name.trim(), body.amount, body.description ?? null, body.advance_date ?? null, body.cash_register_id, user?.id ?? null]
    );
    // El anticipo sale de caja en el momento en que se entrega.
    await client.query(
      `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
       VALUES ($1, 'EXPENSE', 'PAGO_MANO_OBRA', 'worker_advances', $2, $3, $4, $5)`,
      [body.cash_register_id, adv.rows[0].id, body.amount,
       `Anticipo ${body.worker_role.toLowerCase()} ${body.worker_name.trim()}`, user?.id ?? null]
    );
    return adv.rows[0];
  });
  res.status(201).json(result);
}));

// ── Ajustar descuento de un pago ───────────────────────────────────────────
laborRouter.put("/payments/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({ discount: z.number().nonnegative() }).parse(req.body);
  const result = await pool.query(
    `UPDATE worker_payments
     SET discount = $2, net_amount = GREATEST(0, base_amount - $2)
     WHERE id = $1 AND status = 'PENDING'
     RETURNING *`,
    [req.params.id, body.discount]
  );
  if (!result.rowCount) throw new ApiError(400, "Pago no encontrado o ya pagado");
  res.json(result.rows[0]);
}));

type GuardiaRow = {
  id: string;
  work_date: string | Date;
  worker_name: string;
};

async function materializarGuardiasSecador(client: PoolClient, accionistaId: string, throughDate: string): Promise<void> {
  const guardias = await client.query<GuardiaRow>(
    `SELECT id, work_date, worker_name
       FROM secador_guardias
      WHERE accionista_id = $1 AND work_date <= $2::date
      ORDER BY work_date`,
    [accionistaId, throughDate]
  );
  if (!guardias.rowCount) return;
  const rates = await getRates(client, accionistaId);
  const guardiania = round2(Number(rates.secador_guardiania ?? 0));

  for (const guardia of guardias.rows) {
    const workDate = guardia.work_date instanceof Date
      ? guardia.work_date.toISOString().slice(0, 10)
      : String(guardia.work_date).slice(0, 10);
    const existing = await client.query(
      `SELECT id FROM worker_payments
        WHERE worker_role = 'SECADOR' AND btrim(worker_name) = $1 AND work_date = $2::date
        LIMIT 1`,
      [guardia.worker_name.trim(), workDate]
    );
    if (existing.rowCount) continue;

    await client.query(
      `INSERT INTO worker_payments
         (worker_role, worker_name, work_date, tunnels, base_amount, net_amount, status, notes, reference_type, reference_id)
       VALUES ('SECADOR', $1, $2::date, 0, $3, $3, 'PENDING', 'Guardianía de turno · sin túneles finalizados', 'secador_guardia', $4)`,
      [guardia.worker_name.trim(), workDate, guardiania, guardia.id]
    );
  }
}

async function obtenerGuardiaSemanal(client: PoolClient, accionistaId: string, weekStart: string) {
  const days = fechasLaborablesDeSemana(weekStart);
  const todayResult = await client.query<{ today: string | Date }>("SELECT CURRENT_DATE AS today");
  const rawToday = todayResult.rows[0]?.today;
  const today = rawToday instanceof Date ? rawToday.toISOString().slice(0, 10) : String(rawToday).slice(0, 10);
  await materializarGuardiasSecador(client, accionistaId, today);

  const result = await client.query(
    `SELECT g.id, g.work_date, g.worker_name,
            wp.id AS payment_id, wp.status AS payment_status,
            COALESCE(wp.tunnels, 0)::int AS tunnels,
            COALESCE(wp.base_amount, 0)::float AS base_amount,
            COALESCE(wp.net_amount, 0)::float AS net_amount
       FROM secador_guardias g
       LEFT JOIN LATERAL (
         SELECT p.id, p.status, p.tunnels, p.base_amount, p.net_amount
           FROM worker_payments p
          WHERE p.worker_role = 'SECADOR'
            AND btrim(p.worker_name) = btrim(g.worker_name)
            AND p.work_date = g.work_date
          ORDER BY p.created_at ASC LIMIT 1
       ) wp ON true
      WHERE g.accionista_id = $1 AND g.work_date = ANY($2::date[])
      ORDER BY g.work_date`,
    [accionistaId, days]
  );
  return { week_start: days[0], week_end: days[4], today, rows: result.rows };
}

// Guardia semanal del secador: se guarda por día para admitir reemplazos desde
// cualquier jornada sin reescribir quién cubrió los días anteriores.
laborRouter.get("/secador-guardia", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const dbWeek = await pool.query<{ week_start: string | Date }>("SELECT date_trunc('week', CURRENT_DATE)::date AS week_start");
  const rawWeek = q.week_start ?? dbWeek.rows[0].week_start;
  const weekStart = rawWeek instanceof Date ? rawWeek.toISOString().slice(0, 10) : String(rawWeek).slice(0, 10);
  fechasLaborablesDeSemana(weekStart);
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona la operación de la planta");
  const data = await inTransaction((client) => obtenerGuardiaSemanal(client, accionistaId, weekStart));
  res.json(data);
}));

laborRouter.put("/secador-guardia", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    week_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    worker_name: z.string().trim().min(2).max(140),
    effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  }).parse(req.body);
  const days = fechasLaborablesDeSemana(body.week_start);
  if (!days.includes(body.effective_from)) {
    throw new ApiError(400, "La fecha de inicio debe estar entre lunes y viernes de esta semana");
  }
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona la operación de la planta");
  const user = (req as AuthenticatedRequest).user;
  const worker = body.worker_name.trim().toUpperCase();

  const data = await inTransaction(async (client) => {
    for (const workDate of days.filter((day) => day >= body.effective_from)) {
      const previous = await client.query<{ worker_name: string }>(
        `SELECT worker_name FROM secador_guardias
          WHERE accionista_id = $1 AND work_date = $2::date FOR UPDATE`,
        [accionistaId, workDate]
      );
      const oldWorker = previous.rows[0]?.worker_name?.trim();
      if (oldWorker && oldWorker !== worker) {
        const paid = await client.query(
          `SELECT 1 FROM worker_payments
            WHERE worker_role='SECADOR' AND btrim(worker_name)=$1 AND work_date=$2::date AND status='PAID'
            LIMIT 1`,
          [oldWorker, workDate]
        );
        if (paid.rowCount) throw new ApiError(409, `La guardianía del ${workDate} ya fue pagada a ${oldWorker}; no se puede reasignar.`);
        await client.query(
          `DELETE FROM worker_payments
            WHERE worker_role='SECADOR' AND btrim(worker_name)=$1 AND work_date=$2::date
              AND status='PENDING' AND reference_type='secador_guardia' AND tunnels=0`,
          [oldWorker, workDate]
        );
      }
      await client.query(
        `INSERT INTO secador_guardias (accionista_id, work_date, worker_name, created_by)
         VALUES ($1, $2::date, $3, $4)
         ON CONFLICT (accionista_id, work_date) DO UPDATE
           SET worker_name = EXCLUDED.worker_name, updated_at = now()`,
        [accionistaId, workDate, worker, user?.id ?? null]
      );
    }
    return obtenerGuardiaSemanal(client, accionistaId, body.week_start);
  });
  res.json(data);
}));

// ── Secador: días detectados desde Secadora (reportes de secado) ───────────
laborRouter.get("/secador-suggestions", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const today = new Date();
  const monday = new Date(today);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const from = q.from ?? fechaEc(monday);
  const to = q.to ?? fechaEc(today);
  const rates = await getRates(pool, (req as AuthenticatedRequest).accionistaId);

  // El secador se cobra por el DÍA DE LA HORA DE INICIO (regla del dueño 2026-10-29: el llenado fecha a la
  // cuadrilla y el inicio al secador; ver diaSecadorSql). La hora de inicio es única por corrida, así que una
  // corrida que cruza la medianoche (inició el 1, terminó el 2) sigue en una sola fila.
  // Los días de guardianía independientes se pueden agregar a mano en secador-days.
  const result = await pool.query(
    `WITH corrida_tunnels AS (
       -- Túneles distintos de cada día de INICIO
       SELECT ${diaSecadorSql()} AS work_date,
              COUNT(DISTINCT tunnel_number)::int AS total_tunnels_active,
              MIN(COALESCE(dry_start_at::date, filled_at, created_at::date)) AS dia_inicio,
              MAX(COALESCE(dry_end_at::date, dry_start_at::date, filled_at, created_at::date)) AS dia_fin
       FROM drying_tunnel_reports
       WHERE ${diaSecadorSql()} BETWEEN $1 AND $2
       GROUP BY ${diaSecadorSql()}
     ),
     corrida_workers AS (
       -- Qué secadores trabajaron cada corrida (por nombre del operador)
       SELECT DISTINCT
         COALESCE(NULLIF(TRIM(operator_name), ''), 'Secador') AS worker_name,
         ${diaSecadorSql()} AS work_date
       FROM drying_tunnel_reports
       WHERE ${diaSecadorSql()} BETWEEN $1 AND $2
     )
     SELECT
       cw.worker_name,
       cw.work_date,
       ct.total_tunnels_active AS tunnels,
       ct.dia_inicio,
       ct.dia_fin,
       (ct.dia_fin - ct.dia_inicio + 1)::int AS dias_corrida,
       EXISTS(
         SELECT 1 FROM worker_payments wp
         WHERE wp.worker_role = 'SECADOR'
           AND wp.worker_name = cw.worker_name
           AND wp.work_date = cw.work_date
       ) AS already_generated
     FROM corrida_workers cw
     JOIN corrida_tunnels ct ON cw.work_date = ct.work_date
     WHERE EXTRACT(ISODOW FROM cw.work_date) BETWEEN 1 AND 5
     ORDER BY cw.work_date DESC`,
    [from, to]
  ).catch(() => ({ rows: [] as Array<{ worker_name: string; work_date: string; tunnels: number; dia_inicio: string; dia_fin: string; dias_corrida: number; already_generated: boolean }> }));

  const rows = result.rows.map((r) => ({
    worker_name: r.worker_name,
    work_date: r.work_date,
    tunnels: r.tunnels,
    dia_inicio: r.dia_inicio,
    dia_fin: r.dia_fin,
    dias_corrida: r.dias_corrida,
    suggested_amount: round2(rates.secador_guardiania + rates.secador_per_tunel * r.tunnels),
    already_generated: r.already_generated
  }));
  res.json({ range: { from, to }, rows });
}));

// Crea pagos de secador por día (guardianía + túneles). Sirve para "generar"
// los días detectados de Secadora y para agregar días de solo guardianía.
laborRouter.post("/secador-days", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    days: z.array(z.object({
      worker_name: z.string().min(1),
      work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      tunnels: z.number().int().min(0).max(10)
    })).min(1)
  }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;
  const rates = await getRates(pool, (req as AuthenticatedRequest).accionistaId);

  const weekend = body.days.find((day) => !esDiaPagableSecador(day.work_date));
  if (weekend) {
    throw new ApiError(400, `No se generan pagos de secador sábado ni domingo (${weekend.work_date}).`);
  }

  const created = await inTransaction(async (client) => {
    let count = 0;
    for (const d of body.days) {
      const dup = await client.query(
        `SELECT 1 FROM worker_payments WHERE worker_role='SECADOR' AND worker_name=$1 AND work_date=$2 LIMIT 1`,
        [d.worker_name.trim(), d.work_date]
      );
      if (dup.rowCount) continue;
      const base = round2(rates.secador_guardiania + rates.secador_per_tunel * d.tunnels);
      await client.query(
        `INSERT INTO worker_payments (worker_role, worker_name, work_date, tunnels, base_amount, net_amount, created_by)
         VALUES ('SECADOR', $1, $2, $3, $4, $4, $5)`,
        [d.worker_name.trim(), d.work_date, d.tunnels, base, user?.id ?? null]
      );
      count++;
    }
    return count;
  });
  res.json({ created });
}));

// ── Pagar toda la semana de un trabajador de una vez ───────────────────────
// Paga (o, con ejecutar=false, solo CALCULA) lo pendiente de UN trabajador de
// planta/secador entre `from` y `to`. Lo comparten «Pagar» por persona y el cierre
// semanal (routes/modules/nomina-semanal): así lo que se muestra es lo que se paga.
// Devuelve null si no hay nada pendiente.
export async function pagarTrabajadorPlanta(
  client: PoolClient,
  p: { role: string; name: string; from: string; to: string; cashRegisterId: string; userId: string | null },
  ejecutar = true
): Promise<{ gross: number; advances: number; paid: number; count: number } | null> {
  const lock = ejecutar ? "FOR UPDATE" : "";
  const pending = await client.query(
    `SELECT * FROM worker_payments
     WHERE worker_role = $1 AND worker_name = $2 AND status = 'PENDING'
       AND work_date BETWEEN $3 AND $4
     ${lock}`,
    [p.role, p.name, p.from, p.to]
  );
  if (!pending.rowCount) return null;

  const gross = round2(pending.rows.reduce((s: number, r: { net_amount: string }) => s + Number(r.net_amount), 0));

  // Anticipos pendientes del período: ya salieron de caja, se descuentan.
  const advResult = await client.query(
    `SELECT * FROM worker_advances
     WHERE worker_role = $1 AND worker_name = $2 AND status = 'PENDING'
       AND advance_date BETWEEN $3 AND $4
     ${lock}`,
    [p.role, p.name, p.from, p.to]
  );
  const advances = round2(advResult.rows.reduce((s: number, a: { amount: string }) => s + Number(a.amount), 0));
  const net = round2(Math.max(0, gross - advances));
  const ids = pending.rows.map((r: { id: string }) => r.id);
  if (!ejecutar) return { gross, advances, paid: net, count: ids.length };

  await client.query(
    `UPDATE worker_payments SET status = 'PAID', paid_at = now(), cash_register_id = $2 WHERE id = ANY($1)`,
    [ids, p.cashRegisterId]
  );
  if (advResult.rowCount) {
    await client.query(
      `UPDATE worker_advances SET status = 'APPLIED', applied_at = now() WHERE id = ANY($1)`,
      [advResult.rows.map((a: { id: string }) => a.id)]
    );
  }
  // El anticipo ya salió de caja antes; ahora solo sale el saldo restante.
  if (net > 0) {
    await client.query(
      `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, amount, description, created_by)
       VALUES ($1, 'EXPENSE', 'PAGO_MANO_OBRA', 'worker_payments', $2, $3, $4)`,
      [p.cashRegisterId, net, `Pago semana ${p.role.toLowerCase()} ${p.name}`, p.userId]
    );
  }
  return { gross, advances, paid: net, count: ids.length };
}

laborRouter.post("/pay-worker", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    worker_role: z.enum(["PILADOR", "ESTIBADOR", "SECADOR", "POLVILLO"]),
    worker_name: z.string().min(1),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    cash_register_id: z.string().uuid()
  }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;

  const result = await inTransaction(async (client) => {
    await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, (req as AuthenticatedRequest).accionistaId);
    const previa = await pagarTrabajadorPlanta(client, {
      role: body.worker_role, name: body.worker_name, from: body.from, to: body.to,
      cashRegisterId: body.cash_register_id, userId: user?.id ?? null
    }, false);
    if (previa) await avisarSobregiro(client, body.cash_register_id, previa.paid, req);
    const r = await pagarTrabajadorPlanta(client, {
      role: body.worker_role, name: body.worker_name, from: body.from, to: body.to,
      cashRegisterId: body.cash_register_id, userId: user?.id ?? null
    });
    if (!r) throw new ApiError(400, "No hay pagos pendientes de este trabajador en el período");
    return r;
  });

  res.json(result);
}));

// ── Registrar el pago (egreso de caja) ─────────────────────────────────────
laborRouter.post("/payments/:id/pay", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({ cash_register_id: z.string().uuid() }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;

  const result = await inTransaction(async (client) => {
    await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, (req as AuthenticatedRequest).accionistaId);
    const wp = await client.query("SELECT * FROM worker_payments WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!wp.rows[0]) throw new ApiError(404, "Pago no encontrado");
    const p = wp.rows[0];
    if (p.status === "PAID") throw new ApiError(400, "Este pago ya fue registrado");
    const net = Number(p.net_amount);
    if (net <= 0) throw new ApiError(400, "El monto a pagar es cero");
    await avisarSobregiro(client, body.cash_register_id, net, req);

    await client.query(
      `UPDATE worker_payments SET status = 'PAID', paid_at = now(), cash_register_id = $2 WHERE id = $1`,
      [req.params.id, body.cash_register_id]
    );
    await client.query(
      `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
       VALUES ($1, 'EXPENSE', 'PAGO_MANO_OBRA', 'worker_payments', $2, $3, $4, $5)`,
      [body.cash_register_id, req.params.id, net,
       `Pago ${p.worker_role.toLowerCase()} ${p.worker_name}`, user?.id ?? null]
    );
    return { paid: net };
  });

  res.json(result);
}));
