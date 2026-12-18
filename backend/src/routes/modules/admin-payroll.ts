import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { avisarSobregiro } from "../../services/caja.js";
import type { PoolClient } from "pg";
import type { Request as ExpressRequest } from "express";

// Nómina administrativa (personal de oficina) POR ACCIONISTA. Cada accionista
// (matriz y socios) administra su propio personal y le paga de su propia caja.
// Sueldo fijo QUINCENAL + incentivo opcional − descuentos. Lo de la quincena (día 15) es `base_salary`;
// lo de FIN DE MES es `salario_fin_mes` (vacío = igual a la quincena). Todo lo scope el
// accionista activo (req.accionistaId, que deja resolveAccionista).
// 🗓️ SEMANAL (2026-10-28, la cocinera): `base_salary` es el PAGO POR DÍA y `dias_semana` los días de lunes a sábado;
// se paga cada viernes (POST /nomina-semanal/pagar) o aquí, con período «Semana AAAA-MM-DD» (el lunes).
export const adminPayrollRouter = Router();

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

// Un pago cuenta para el período que dice. La fecha solo decide en los viejos sin período de quincena / fin de mes: una
// quincena pagada el 17 caía en la ventana del fin de mes y ese sueldo ya no salía pendiente el 30 (2026-12-17).
const SIN_PERIODO = "(pp.periodo IS NULL OR pp.periodo !~ '(Quincena|Fin de mes)$')";

function accId(req: unknown): string {
  const id = (req as AuthenticatedRequest).accionistaId;
  if (!id) throw new ApiError(400, "Selecciona un accionista activo");
  return id;
}

// ── Personal (staff) ────────────────────────────────────────────────────────
adminPayrollRouter.get("/staff", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT id, cargo, worker_name, base_salary::float AS base_salary, salario_fin_mes::float AS salario_fin_mes,
            (base_salary + COALESCE(salario_fin_mes, base_salary))::float AS sueldo_mes, is_active, periodicidad, dias_semana
     FROM admin_staff
     WHERE accionista_id = $1 AND is_active = true
     ORDER BY worker_name`,
    [accId(req)]
  );
  res.json(result.rows);
}));

// Sueldo de fin de mes: número (si es distinto de la quincena) o null (= igual a la quincena).
// (z.null() primero: z.coerce.number() convertiría null en 0.)
const salarioFinMes = z.union([z.null(), z.coerce.number().min(0)]).optional();

adminPayrollRouter.post("/staff", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    cargo: z.string().max(80).optional().default(""),
    worker_name: z.string().min(2),
    base_salary: z.coerce.number().min(0),
    salario_fin_mes: salarioFinMes,
    periodicidad: z.enum(["QUINCENA", "SEMANAL"]).optional().default("QUINCENA"),
    dias_semana: z.coerce.number().int().min(1).max(7).optional().default(6)
  }).parse(req.body);
  const result = await pool.query(
    `INSERT INTO admin_staff (accionista_id, cargo, worker_name, base_salary, salario_fin_mes, periodicidad, dias_semana)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, cargo, worker_name, base_salary::float AS base_salary, salario_fin_mes::float AS salario_fin_mes,
            (base_salary + COALESCE(salario_fin_mes, base_salary))::float AS sueldo_mes, is_active, periodicidad, dias_semana`,
    [accId(req), body.cargo.trim(), body.worker_name.trim(), body.base_salary,
     body.periodicidad === "SEMANAL" ? null : body.salario_fin_mes ?? null, body.periodicidad, body.dias_semana]
  );
  res.status(201).json(result.rows[0]);
}));

// Dados de baja (ocultos) del accionista activo, con cuántos pagos conservan: para reactivarlos.
adminPayrollRouter.get("/staff/bajas", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT s.id, s.cargo, s.worker_name, s.base_salary::float AS base_salary, s.salario_fin_mes::float AS salario_fin_mes, s.is_active,
            (SELECT count(*)::int FROM admin_salary_payments p WHERE p.staff_id = s.id AND p.anulado_at IS NULL) AS pagos
       FROM admin_staff s
      WHERE s.accionista_id = $1 AND s.is_active = false
      ORDER BY s.worker_name`,
    [accId(req)]
  );
  res.json(result.rows);
}));

// Reactivar a un dado de baja: vuelve a la lista y a los pagos pendientes, con su historial intacto.
adminPayrollRouter.post("/staff/:id/reactivar", requireAdmin, asyncRoute(async (req, res) => {
  const accionista = accId(req);
  const out = await inTransaction(async (client) => {
    const s = await client.query<{ worker_name: string; is_active: boolean }>(
      "SELECT worker_name, is_active FROM admin_staff WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionista]
    );
    if (!s.rows[0]) throw new ApiError(404, "Empleado no encontrado");
    if (s.rows[0].is_active) throw new ApiError(409, `${s.rows[0].worker_name} ya está activo.`);
    // No dejar dos activos con el mismo nombre (se pagaría doble).
    const dup = await client.query(
      "SELECT 1 FROM admin_staff WHERE accionista_id = $1 AND is_active = true AND upper(btrim(worker_name)) = upper(btrim($2)) AND id <> $3 LIMIT 1",
      [accionista, s.rows[0].worker_name, req.params.id]
    );
    if (dup.rowCount) throw new ApiError(409, `Ya hay un empleado activo llamado ${s.rows[0].worker_name}. Dalo de baja o cámbiale el nombre antes de reactivar.`);
    await client.query("UPDATE admin_staff SET is_active = true WHERE id = $1", [req.params.id]);
    return { worker_name: s.rows[0].worker_name };
  });
  res.json({ ok: true, ...out });
}));

adminPayrollRouter.put("/staff/:id", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    cargo: z.string().max(80).optional(),
    worker_name: z.string().min(2).optional(),
    base_salary: z.coerce.number().min(0).optional(),
    salario_fin_mes: salarioFinMes,
    periodicidad: z.enum(["QUINCENA", "SEMANAL"]).optional(),
    dias_semana: z.coerce.number().int().min(1).max(7).optional()
  }).parse(req.body);
  const result = await pool.query(
    `UPDATE admin_staff SET
        cargo = COALESCE($3, cargo),
        worker_name = COALESCE($4, worker_name),
        base_salary = COALESCE($5, base_salary),
        salario_fin_mes = CASE WHEN $8 = 'SEMANAL' THEN NULL WHEN $6 THEN $7::numeric ELSE salario_fin_mes END,
        periodicidad = COALESCE($8, periodicidad),
        dias_semana = COALESCE($9, dias_semana)
     WHERE id = $1 AND accionista_id = $2
     RETURNING id, cargo, worker_name, base_salary::float AS base_salary, salario_fin_mes::float AS salario_fin_mes,
            (base_salary + COALESCE(salario_fin_mes, base_salary))::float AS sueldo_mes, is_active, periodicidad, dias_semana`,
    [req.params.id, accId(req), body.cargo?.trim() ?? null, body.worker_name?.trim() ?? null, body.base_salary ?? null,
     body.salario_fin_mes !== undefined, body.salario_fin_mes ?? null, body.periodicidad ?? null, body.dias_semana ?? null]
  );
  if (!result.rows[0]) throw new ApiError(404, "Empleado no encontrado");
  res.json(result.rows[0]);
}));

// Dar de baja a un empleado (decisión del dueño, 2026-10-08): el trabajador desaparece del
// módulo (listas y pendientes filtran is_active) pero su HISTORIAL DE SUELDOS SE CONSERVA.
//  · Con pagos registrados (aunque estén anulados) → is_active = false (oculto).
//  · Sin ningún pago → se borra el registro (no hay historia que cuidar).
// Antes se borraban también sus pagos y se perdía qué se le pagó (la caja sí quedaba).
adminPayrollRouter.delete("/staff/:id", requireAdmin, asyncRoute(async (req, res) => {
  const accionista = accId(req);
  const out = await inTransaction(async (client) => {
    const staff = await client.query(
      "SELECT id FROM admin_staff WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionista]
    );
    if (!staff.rows[0]) throw new ApiError(404, "Empleado no encontrado");
    const pagos = Number((await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM admin_salary_payments WHERE staff_id = $1 AND accionista_id = $2",
      [req.params.id, accionista]
    )).rows[0]?.n ?? 0);
    if (pagos > 0) {
      await client.query("UPDATE admin_staff SET is_active = false WHERE id = $1 AND accionista_id = $2", [req.params.id, accionista]);
      return { resultado: "OCULTO" as const, pagos };
    }
    await client.query("DELETE FROM admin_staff WHERE id = $1 AND accionista_id = $2", [req.params.id, accionista]);
    return { resultado: "ELIMINADO" as const, pagos: 0 };
  });
  res.json({ ok: true, resultado: out.resultado, pagos_conservados: out.pagos });
}));

// ── Pendientes de cobro del período de corte ─────────────────────────────────
// El sueldo administrativo NO se acumula a diario: solo se habilita el cobro en
// las fechas de corte → día 15 (Quincena) o el ÚLTIMO día del mes (Fin de Mes).
// Fuera de esas fechas devuelve lista vacía (fecha_habilitada:false). En un corte
// válido, excluye al personal que YA cobró dentro de la ventana del corte:
//   · Quincena  → ventana [día 1 .. día 15]
//   · Fin de mes → ventana [día 16 .. último día]
adminPayrollRouter.get("/pending", asyncRoute(async (req, res) => {
  const accionista = accId(req);
  const meta = await pool.query(
    `SELECT EXTRACT(DAY FROM CURRENT_DATE)::int AS dom,
            EXTRACT(DAY FROM (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day'))::int AS last_dom,
            to_char(CURRENT_DATE, 'YYYY-MM') AS ym`
  );
  const dom = Number(meta.rows[0].dom);
  const lastDom = Number(meta.rows[0].last_dom);
  const ym = meta.rows[0].ym as string;

  // Períodos de corte YA VENCIDOS (due) del mes en curso: la Quincena vence al
  // llegar al día 15 y el Fin de Mes el último día. PERSISTEN mientras no se
  // paguen (antes solo se mostraban EXACTAMENTE el día del corte y desaparecían
  // al día siguiente aunque quedaran pendientes). Se acumulan ambos si aplican.
  const due: Array<{ corte: string; periodo: string; esQuincena: boolean }> = [];
  if (dom >= 15) due.push({ corte: "QUINCENA", periodo: `${ym} Quincena`, esQuincena: true });
  if (dom >= lastDom) due.push({ corte: "FIN_DE_MES", periodo: `${ym} Fin de mes`, esQuincena: false });

  // ⏰ El FIN DE MES del mes ANTERIOR sin pagar (dueño 2026-12-18): sigue pendiente hasta pagarlo, a quien ya estaba en la
  // nómina ese mes. Solo cuenta un pago con ese período exacto (desde hoy cada pago guarda su período).
  const staff: Array<Record<string, unknown>> = [];
  const atrasado = await pool.query(
    `SELECT s.id, s.cargo, s.worker_name, COALESCE(s.salario_fin_mes, s.base_salary)::float AS base_salary,
            s.base_salary::float AS sueldo_quincena, COALESCE(s.salario_fin_mes, s.base_salary)::float AS sueldo_fin_mes,
            to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 month', 'YYYY-MM') || ' Fin de mes' AS periodo
       FROM admin_staff s
      WHERE s.accionista_id = $1 AND s.is_active = true AND s.periodicidad <> 'SEMANAL'
        AND COALESCE(s.salario_fin_mes, s.base_salary) > 0
        AND (s.created_at AT TIME ZONE 'America/Guayaquil')::date < date_trunc('month', CURRENT_DATE)::date
        AND NOT EXISTS (SELECT 1 FROM admin_salary_payments pp WHERE pp.staff_id = s.id AND pp.anulado_at IS NULL
                         AND pp.periodo = to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '1 month', 'YYYY-MM') || ' Fin de mes')
      ORDER BY s.worker_name`,
    [accionista]
  );
  for (const r of atrasado.rows) staff.push({ ...r, corte: "FIN_DE_MES" });

  if (!due.length) {
    res.json({
      fecha_habilitada: staff.length > 0, corte: staff.length ? "FIN_DE_MES" : null, periodo: (staff[0]?.periodo as string) ?? null,
      dia_del_mes: dom, ultimo_dia_mes: lastDom, staff
    });
    return;
  }

  // Un sueldo se considera PAGADO de un período si existe un pago con ese `periodo`
  // canónico (pago puntual o tardío) O con paid_at dentro de la ventana del corte
  // (compatibilidad con pagos anteriores que no guardaban el período unificado).
  for (const p of due) {
    const rows = await pool.query(
      `WITH win AS (
         SELECT date_trunc('month', CURRENT_DATE)::date AS mstart,
                (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day')::date AS mend
       ),
       v AS (
         SELECT CASE WHEN $2 THEN mstart ELSE (mstart + INTERVAL '15 days')::date END AS win_start,
                CASE WHEN $2 THEN (mstart + INTERVAL '15 days')::date ELSE (mend + INTERVAL '1 day')::date END AS win_end
         FROM win
       )
       -- base_salary = el sueldo de ESTE corte (quincena o fin de mes): lo que se paga y suma la pantalla.
       SELECT s.id, s.cargo, s.worker_name,
              (CASE WHEN $2 THEN s.base_salary ELSE COALESCE(s.salario_fin_mes, s.base_salary) END)::float AS base_salary,
              s.base_salary::float AS sueldo_quincena, COALESCE(s.salario_fin_mes, s.base_salary)::float AS sueldo_fin_mes
       FROM admin_staff s, v
       WHERE s.accionista_id = $1 AND s.is_active = true AND s.periodicidad <> 'SEMANAL'
         AND NOT EXISTS (
           SELECT 1 FROM admin_salary_payments pp
           WHERE pp.staff_id = s.id AND pp.anulado_at IS NULL
             AND (pp.periodo = $3 OR (${SIN_PERIODO} AND pp.paid_at >= v.win_start AND pp.paid_at < v.win_end))
         )
       ORDER BY s.worker_name`,
      [accionista, p.esQuincena, p.periodo]
    );
    for (const r of rows.rows) staff.push({ ...r, corte: p.corte, periodo: p.periodo });
  }

  res.json({
    fecha_habilitada: staff.length > 0,
    corte: due[due.length - 1].corte,
    periodo: due[due.length - 1].periodo,
    dia_del_mes: dom, ultimo_dia_mes: lastDom, staff
  });
}));

// 💼 Para la 📒 Hoja del día (dueño 2026-12-17: «quiero pagarle a Lenin la quincena y me sale bajada de carro»): el sueldo que
// le toca a cada uno en el mes de `fecha`, quincena primero y luego fin de mes, aunque el corte no haya llegado.
adminPayrollRouter.get("/por-pagar", asyncRoute(async (req, res) => {
  const { fecha } = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  res.json(await sueldosPorPagar(pool, accId(req), fecha));
}));

export async function sueldosPorPagar(db: Pick<PoolClient, "query">, accionistaId: string | null | undefined, fecha: string) {
  const ym = fecha.slice(0, 7);
  const r = await db.query<{ id: string; nombre: string; cargo: string; periodo: string; monto: number; pagado: boolean }>(
    `SELECT s.id, s.worker_name AS nombre, s.cargo, c.periodo, c.monto::float AS monto,
            EXISTS (SELECT 1 FROM admin_salary_payments pp
                     WHERE pp.staff_id = s.id AND pp.anulado_at IS NULL
                       AND (pp.periodo = c.periodo OR (${SIN_PERIODO} AND (pp.paid_at AT TIME ZONE 'America/Guayaquil')::date BETWEEN c.desde AND c.hasta))) AS pagado
       FROM admin_staff s
       CROSS JOIN LATERAL (VALUES
         (1, $2 || ' Quincena', s.base_salary, ($2 || '-01')::date, ($2 || '-15')::date),
         (2, $2 || ' Fin de mes', COALESCE(s.salario_fin_mes, s.base_salary), ($2 || '-16')::date, (($2 || '-01')::date + INTERVAL '1 month - 1 day')::date)
       ) AS c(orden, periodo, monto, desde, hasta)
      WHERE s.accionista_id = $1 AND s.is_active AND s.periodicidad <> 'SEMANAL' AND c.monto > 0
      ORDER BY s.worker_name, c.orden`,
    [accionistaId, ym]
  );
  const porPersona = new Map<string, (typeof r.rows)[number]>();
  for (const x of r.rows) { const ya = porPersona.get(x.id); if (!ya || ya.pagado) porPersona.set(x.id, x); }
  return [...porPersona.values()];
}

export type PeriodoSueldo = { periodo: string; monto: number; pagado: boolean; vencido: boolean };

/**
 * 💼 ¿Qué sueldo se paga? (dueño 2026-12-18: el fin de mes de noviembre pagado el 04/12 quedó como «Quincena» de diciembre
 * y después la quincena no salía para pagar). Los cortes posibles: el FIN DE MES del mes anterior, la QUINCENA y el FIN DE
 * MES de este mes, cada uno con su monto y si ya se pagó. `porDefecto` = el más viejo sin pagar; el fin de mes anterior
 * solo cuenta para el defecto si la persona ya estaba en la nómina ese mes (a uno nuevo no se le debe el mes pasado).
 */
export async function periodosSueldo(db: Pick<PoolClient, "query">, accionistaId: string | null | undefined, staffId: string, hoy: string) {
  const st = (await db.query(
    `SELECT id, base_salary::float AS q, COALESCE(salario_fin_mes, base_salary)::float AS f, periodicidad,
            (created_at AT TIME ZONE 'America/Guayaquil')::date::text AS alta
       FROM admin_staff WHERE id = $1 AND accionista_id = $2`, [staffId, accionistaId])).rows[0];
  if (!st) throw new ApiError(404, "Empleado no encontrado");
  if (st.periodicidad === "SEMANAL") return { periodos: [] as PeriodoSueldo[], porDefecto: null as string | null };
  const ym = hoy.slice(0, 7);
  const ant = new Date(`${ym}-01T12:00:00Z`); ant.setUTCMonth(ant.getUTCMonth() - 1);
  const ymAnt = ant.toISOString().slice(0, 7);
  const dom = Number(hoy.slice(8, 10));
  const ultimo = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  const cand = [
    { periodo: `${ymAnt} Fin de mes`, monto: st.f, vencido: true },
    { periodo: `${ym} Quincena`, monto: st.q, vencido: dom >= 15 },
    { periodo: `${ym} Fin de mes`, monto: st.f, vencido: dom >= ultimo }
  ].filter((c) => c.monto > 0);
  const pagados = new Set((await db.query(
    "SELECT periodo FROM admin_salary_payments WHERE staff_id = $1 AND anulado_at IS NULL AND periodo = ANY($2::text[])",
    [staffId, cand.map((c) => c.periodo)])).rows.map((r) => r.periodo as string));
  const periodos: PeriodoSueldo[] = cand.map((c) => ({ ...c, pagado: pagados.has(c.periodo) }));
  const yaEstaba = st.alta < `${ym}-01`;
  const porDefecto = periodos.find((p) => !p.pagado && (p.periodo !== `${ymAnt} Fin de mes` || yaEstaba))?.periodo ?? null;
  return { periodos, porDefecto };
}

adminPayrollRouter.get("/staff/:id/periodos", asyncRoute(async (req, res) => {
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
  res.json(await periodosSueldo(pool, accId(req), String(req.params.id), hoy));
}));

/** Lunes (AAAA-MM-DD) de la semana de `iso`: el período de un sueldo semanal es «Semana <lunes>». Lógica pura. */
export function lunesDeSemana(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export type PagoSueldo = {
  staff_id: string; incentivo: number; descuentos: number; periodo?: string | null; cash_register_id: string;
  /** Solo sueldo SEMANAL: días trabajados (por defecto los de su ficha). */
  dias?: number | null;
};

/**
 * Paga un sueldo (quincena, fin de mes o semana) desde la caja del accionista. La usan «Pagar» de Personal y el pago de
 * la nómina del viernes. Va DENTRO de una transacción; `req` (opcional) avisa si la caja queda en negativo.
 */
export async function pagarSueldo(client: PoolClient, o: PagoSueldo & { accionista: string; userId: string | null; req?: Pick<ExpressRequest, "headers"> }) {
  const body = o;
  const accionista = o.accionista;
  const user = { id: o.userId };
  const req = o.req;
  {
    // La caja debe ser del accionista activo y estar abierta.
    const reg = await client.query(
      "SELECT id, status FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [body.cash_register_id, accionista]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no está abierta");

    const staff = await client.query(
      `SELECT id, cargo, worker_name, base_salary::float AS base_salary, COALESCE(salario_fin_mes, base_salary)::float AS sueldo_fin_mes,
              periodicidad, dias_semana
         FROM admin_staff WHERE id = $1 AND accionista_id = $2 FOR UPDATE`,
      [body.staff_id, accionista]
    );
    if (!staff.rows[0]) throw new ApiError(404, "Empleado no encontrado");
    const semanal = staff.rows[0].periodicidad === "SEMANAL";
    const dias = semanal ? Number(body.dias ?? staff.rows[0].dias_semana) : null;
    if (semanal && !(dias! > 0 && dias! <= 7)) throw new ApiError(400, "Los días trabajados van de 1 a 7.");

    // Período de corte legible (Quincena / Fin de mes del mes en curso; la semana por su lunes) si no se
    // indicó uno. paid_at (fecha_pago) lo pone la BD por defecto (now()).
    let periodo = body.periodo ?? null;
    if (!periodo && semanal) {
      const hoy = (await client.query("SELECT (now() AT TIME ZONE 'America/Guayaquil')::date::text AS d")).rows[0].d as string;
      periodo = `Semana ${lunesDeSemana(hoy)}`;
    }
    // Sin período elegido: el corte más viejo sin pagar (el fin de mes anterior va primero si se le debe).
    if (!periodo) {
      const hoy = (await client.query("SELECT (now() AT TIME ZONE 'America/Guayaquil')::date::text AS d")).rows[0].d as string;
      periodo = (await periodosSueldo(client, accionista, body.staff_id, hoy)).porDefecto;
    }
    if (!periodo) {
      const m = await client.query(
        `SELECT to_char(CURRENT_DATE, 'YYYY-MM') AS ym, EXTRACT(DAY FROM CURRENT_DATE)::int AS dom,
                EXTRACT(DAY FROM (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month - 1 day'))::int AS last_dom`
      );
      const dom = Number(m.rows[0].dom);
      periodo = `${m.rows[0].ym} ${dom < 16 ? "Quincena" : "Fin de mes"}`;
    }

    // El sueldo depende del corte: lo de la quincena o lo de fin de mes.
    const esFinDeMes = /fin de mes/i.test(periodo);
    // Semanal: pago por día × días trabajados.
    const base = semanal ? round2(Number(staff.rows[0].base_salary) * dias!)
      : round2(Number(esFinDeMes ? staff.rows[0].sueldo_fin_mes : staff.rows[0].base_salary));
    const incentivo = round2(body.incentivo);
    const descuentos = round2(body.descuentos);
    const net = round2(Math.max(0, base + incentivo - descuentos));
    if (net <= 0) throw new ApiError(400, "El neto a pagar debe ser mayor a 0");

    // El mismo sueldo del mismo período no se paga dos veces (doble clic o dos personas).
    // Si se pagó por error, se anula el movimiento en Caja y entonces se puede volver a pagar.
    const yaPagado = await client.query(
      "SELECT 1 FROM admin_salary_payments WHERE staff_id = $1 AND periodo = $2 AND anulado_at IS NULL LIMIT 1",
      [body.staff_id, periodo]
    );
    if (yaPagado.rowCount) {
      throw new ApiError(409, `${staff.rows[0].worker_name} ya cobró «${periodo}». Si fue un error, anula ese pago en Caja y luego vuelve a pagarlo.`);
    }
    if (req) await avisarSobregiro(client, body.cash_register_id, net, req);

    const pay = await client.query(
      `INSERT INTO admin_salary_payments
         (accionista_id, staff_id, worker_name, cargo, base_salary, incentivo, descuentos, net_amount, periodo, cash_register_id, created_by, dias)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, worker_name, cargo, net_amount::float AS net_amount, paid_at`,
      [accionista, body.staff_id, staff.rows[0].worker_name, staff.rows[0].cargo, base, incentivo, descuentos, net, periodo, body.cash_register_id, user?.id ?? null, dias]
    );
    // El egreso queda ENLAZADO a su pago (reference_id): al anularlo en Caja vuelve a pendiente ESE sueldo y no otro
    // pagado en la misma operación (el viernes se pagan varios a la vez, con la misma hora).
    await client.query(
      `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
       VALUES ($1, 'EXPENSE', 'PAGO_MANO_OBRA', 'admin_salary_payments', $2, $3, $4, $5)`,
      [body.cash_register_id, pay.rows[0].id, net,
       `Sueldo ${staff.rows[0].cargo ? staff.rows[0].cargo + " " : ""}${staff.rows[0].worker_name}${semanal ? ` · ${periodo} · ${dias} día(s)` : ""}`, user?.id ?? null]
    );
    return { base, incentivo, descuentos, paid: net, payment: pay.rows[0], periodo, dias };
  }
}

// ── Pago de sueldo (sale de la caja del accionista activo) ───────────────────
adminPayrollRouter.post("/pay", asyncRoute(async (req, res) => {
  const body = z.object({
    staff_id: z.string().uuid(),
    incentivo: z.coerce.number().min(0).optional().default(0),
    descuentos: z.coerce.number().min(0).optional().default(0),
    periodo: z.string().max(40).optional(),
    cash_register_id: z.string().uuid(),
    dias: z.coerce.number().min(0.5).max(7).optional()
  }).parse(req.body);
  const result = await inTransaction((client) => pagarSueldo(client, {
    ...body, accionista: accId(req), userId: (req as AuthenticatedRequest).user?.id ?? null, req
  }));
  res.json(result);
}));

// ── Historial de sueldos pagados ─────────────────────────────────────────────
adminPayrollRouter.get("/history", asyncRoute(async (req, res) => {
  const q = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.query);
  const conds = ["accionista_id = $1", "anulado_at IS NULL"];   // anulado en Caja = no pagado
  const params: unknown[] = [accId(req)];
  if (q.from) { params.push(q.from); conds.push(`paid_at >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`paid_at < ($${params.length}::date + 1)`); }
  const result = await pool.query(
    `SELECT id, worker_name, cargo,
            base_salary::float AS base_salary, incentivo::float AS incentivo,
            descuentos::float AS descuentos, net_amount::float AS net_amount,
            periodo, paid_at
     FROM admin_salary_payments
     WHERE ${conds.join(" AND ")}
     ORDER BY paid_at DESC
     LIMIT 500`,
    params
  );
  res.json(result.rows);
}));
