import { Router } from "express";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { avisarSobregiro } from "../../services/caja.js";
import type { AuthenticatedRequest } from "../../auth/require-auth.js";
import { getMatrizId } from "../../services/matriz.js";
import { ensureLaborTables, pagarTrabajadorPlanta } from "./labor.js";
import { contarBajadasSinNombre, contarNombresPorRevisar, pagarBajadasPendientes, pagarTrabajadorCuadrilla } from "./cuadrilla.js";
import type { MedioPago } from "../../http/medio-pago.js";
import { lunesDeSemana, pagarSueldo } from "./admin-payroll.js";

// 🗓️ Cierre semanal de Nómina en UN clic: paga a toda la planta/secador, la cuadrilla y
// la bajada de carro hasta una fecha de corte (por defecto, el último viernes).
//
// No tiene reglas propias de dinero: llama a las MISMAS funciones que el «Pagar» de
// cada persona (pagarTrabajadorPlanta / pagarTrabajadorCuadrilla / pagarBajadasPendientes),
// primero en modo «solo calcular» (vista previa) y luego pagando, todo en UNA
// transacción: o se paga todo o no se paga nada. Así lo que se revisó es lo que se paga.
export const nominaSemanalRouter = Router();

const FECHA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const SIN_LIMITE = "2999-12-31";
const DESDE_SIEMPRE = "2000-01-01";
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const normNombre = (s: string) => String(s ?? "").trim().replace(/\s+/g, " ").toUpperCase();

export type PersonaSemana = {
  grupo: "planta" | "cuadrilla" | "bajada" | "sueldo";
  rol: string;
  nombre: string;
  ganado: number;
  anticipos: number;
  neto: number;
  registros: number;
  /** Para elegir a quién NO pagar hoy (casillas): `grupo|rol|nombre`; la bajada va toda junta (`bajada`). */
  clave: string;
  /** Bajada de carro: lo ganado sin redondear (la pantalla recalcula el total si se deja a alguien fuera). */
  exacto?: number;
  /** Sueldo semanal: empleado, pago por día y días que se pagan. */
  staff_id?: string;
  pago_dia?: number;
  dias?: number;
  /** Cómo se le paga: en efectivo o por transferencia. */
  medio?: MedioPago;
};

/** Clave de una persona en la lista del viernes. Desde 2026-11-19 la bajada de carro también va por persona
 *  (pedido del dueño: si a alguien no se le paga, su bajada queda pendiente y sale la semana siguiente).
 *  `bajada` a secas (versión vieja de la pantalla) sigue dejando fuera toda la bajada. */
export const claveSemana = (grupo: PersonaSemana["grupo"], rol: string, nombre: string) => `${grupo}|${rol}|${nombre}`;
export const ROL_BAJADA = "BAJADA DE CARRO";
/** 👷 Anticipo al personal (Por Cobrar) que se descuenta del pago de la semana (dueño 2026-12-04). */
export type DescuentoAnticipo = { nombre: string; saldo: number; descuento: number };
export type ResumenSemana = {
  personas: PersonaSemana[];
  /** Anticipos al personal de quien cobra esta semana: lo que debe y lo que se le descuenta. */
  anticipos_personal: DescuentoAnticipo[];
  totales: { ganado: number; anticipos: number; neto: number; personas: number; descuento_anticipos: number };
  bajada: Awaited<ReturnType<typeof pagarBajadasPendientes>>;
};

/** Último viernes (hoy si es viernes), en hora de Ecuador. */
export function ultimoViernes(hoyIso: string): string {
  const d = new Date(`${hoyIso}T12:00:00Z`);
  const atras = (d.getUTCDay() - 5 + 7) % 7; // dom=0 … vie=5 … sáb=6
  d.setUTCDate(d.getUTCDate() - atras);
  return d.toISOString().slice(0, 10);
}

/** Calcula (ejecutar=false) o paga (ejecutar=true) TODO lo pendiente hasta `hasta`. */
export async function procesarSemana(
  client: PoolClient,
  p: {
    hasta: string; cashRegisterId: string; userId: string | null;
    /** Claves que NO se pagan hoy (siguen pendientes). */
    excluir?: string[];
    /** Sueldo semanal: días a pagar por empleado (si no, los de su ficha). */
    dias?: Record<string, number>;
    /** Matriz: dueña de los sueldos semanales. */
    matrizId?: string | null;
    /** Nombres a los que esta semana NO se les descuenta su anticipo al personal. */
    sinDescuento?: string[];
    /** Claves que se pagan por TRANSFERENCIA (el resto, en efectivo). La bajada de carro va toda junta: clave «bajada». */
    porBanco?: string[];
  },
  ejecutar: boolean
): Promise<ResumenSemana> {
  const personas: PersonaSemana[] = [];
  const fuera = new Set(p.excluir ?? []);
  // Al pagar, los que se dejaron fuera no se tocan: quedan pendientes para después.
  const pagarA = (clave: string) => ejecutar && !fuera.has(clave);
  // 💵/🏦 Efectivo o transferencia de CADA persona: el disparador de cash_movements toma app.medio_pago de la transacción.
  const porBanco = new Set(p.porBanco ?? []);
  const medioDe = (clave: string): MedioPago => (porBanco.has(clave) ? "BANCO" : "EFECTIVO");
  const usarMedio = async (medio: MedioPago) => {
    if (ejecutar) await client.query("SELECT set_config('app.medio_pago', $1, true)", [medio]);
  };

  const planta = (await client.query(
    `SELECT DISTINCT worker_role, worker_name FROM worker_payments
      WHERE status = 'PENDING' AND work_date <= $1::date ORDER BY worker_role, worker_name`,
    [p.hasta]
  )).rows as Array<{ worker_role: string; worker_name: string }>;
  for (const w of planta) {
    const clave = claveSemana("planta", w.worker_role, w.worker_name);
    if (ejecutar && fuera.has(clave)) continue;
    await usarMedio(medioDe(clave));
    const r = await pagarTrabajadorPlanta(
      client,
      { role: w.worker_role, name: w.worker_name, from: DESDE_SIEMPRE, to: p.hasta, cashRegisterId: p.cashRegisterId, userId: p.userId },
      pagarA(clave)
    );
    if (r) personas.push({ grupo: "planta", rol: w.worker_role, nombre: w.worker_name, ganado: r.gross, anticipos: r.advances, neto: r.paid, registros: r.count, clave, medio: medioDe(clave) });
  }

  const cuadrilla = (await client.query(
    `SELECT DISTINCT worker_name FROM cuadrilla_entries
      WHERE paid_at IS NULL AND origen <> 'BASCULA' AND work_date <= $1::date ORDER BY worker_name`,
    [p.hasta]
  )).rows as Array<{ worker_name: string }>;
  for (const w of cuadrilla) {
    const clave = claveSemana("cuadrilla", "CUADRILLA", w.worker_name);
    if (ejecutar && fuera.has(clave)) continue;
    await usarMedio(medioDe(clave));
    const r = await pagarTrabajadorCuadrilla(
      client,
      { name: w.worker_name, from: DESDE_SIEMPRE, to: p.hasta, cashRegisterId: p.cashRegisterId, userId: p.userId },
      pagarA(clave)
    );
    if (r) personas.push({ grupo: "cuadrilla", rol: "CUADRILLA", nombre: w.worker_name, ganado: r.gross, anticipos: r.anticipos, neto: r.paid, registros: r.count, clave, medio: medioDe(clave) });
  }

  // Bajada de carro por persona: al pagar, los desmarcados no se tocan (siguen pendientes y salen la próxima semana).
  const prefijoBajada = `bajada|${ROL_BAJADA}|`;
  const bajadaFuera = [...fuera].filter((k) => k.startsWith(prefijoBajada)).map((k) => k.slice(prefijoBajada.length));
  const conBajada = !(ejecutar && fuera.has("bajada"));
  await usarMedio(medioDe("bajada"));
  const bajada = conBajada
    ? await pagarBajadasPendientes(client, { cashRegisterId: p.cashRegisterId, hasta: p.hasta, userId: p.userId, excluirTrabajadores: ejecutar ? bajadaFuera : [] }, ejecutar)
    : null;
  for (const b of bajada?.por_trabajador ?? []) {
    const clave = claveSemana("bajada", ROL_BAJADA, b.trabajador);
    personas.push({ grupo: "bajada", rol: ROL_BAJADA, nombre: b.trabajador, ganado: b.monto, anticipos: 0, neto: b.monto, exacto: b.monto_exacto, registros: b.tickets, clave, medio: medioDe("bajada") });
  }

  // 🗓️ Sueldos SEMANALES de la Matriz (la cocinera…): pago por día × días, la semana del corte, si aún no cobró.
  if (p.matrizId) {
    const periodo = `Semana ${lunesDeSemana(p.hasta)}`;
    const semanales = (await client.query(
      `SELECT s.id, s.cargo, s.worker_name, s.base_salary::float AS pago_dia, s.dias_semana
         FROM admin_staff s
        WHERE s.accionista_id = $1 AND s.is_active AND s.periodicidad = 'SEMANAL'
          AND NOT EXISTS (SELECT 1 FROM admin_salary_payments pp WHERE pp.staff_id = s.id AND pp.periodo = $2 AND pp.anulado_at IS NULL)
        ORDER BY s.worker_name`,
      [p.matrizId, periodo]
    )).rows as Array<{ id: string; cargo: string | null; worker_name: string; pago_dia: number; dias_semana: number }>;
    for (const s of semanales) {
      const clave = claveSemana("sueldo", s.cargo || "SUELDO", s.worker_name);
      const dias = Math.min(7, Math.max(0, Number(p.dias?.[s.id] ?? s.dias_semana)));
      if (!(dias > 0)) continue;
      if (ejecutar && fuera.has(clave)) continue;
      const neto = r2(s.pago_dia * dias);
      if (pagarA(clave)) {
        await usarMedio(medioDe(clave));
        await pagarSueldo(client, {
          staff_id: s.id, incentivo: 0, descuentos: 0, periodo, cash_register_id: p.cashRegisterId, dias,
          accionista: p.matrizId, userId: p.userId
        });
      }
      personas.push({ grupo: "sueldo", rol: s.cargo || "SUELDO", nombre: s.worker_name, ganado: neto, anticipos: 0, neto, registros: dias, clave, staff_id: s.id, pago_dia: s.pago_dia, dias, medio: medioDe(clave) });
    }
  }

  // 👷 Anticipos al personal (Por Cobrar › Anticipos al personal, de la Matriz) de quien cobra: se descuentan de su
  // pago hasta lo que gana esta semana (lo más viejo primero). El pago sale completo como mano de obra y el descuento
  // entra como cobro de su anticipo, así la gaveta mueve solo la diferencia y el anticipo baja en Por Cobrar.
  const anticiposPersonal: DescuentoAnticipo[] = [];
  const sinDesc = new Set((p.sinDescuento ?? []).map(normNombre));
  if (p.matrizId) {
    const netoPorNombre = new Map<string, { nombre: string; neto: number; efectivo: number }>();
    for (const x of personas) {
      if (fuera.has(x.clave)) continue;
      const k = normNombre(x.nombre);
      const cur = netoPorNombre.get(k) ?? { nombre: x.nombre, neto: 0, efectivo: 0 };
      cur.neto = r2(cur.neto + x.neto);
      if (x.medio !== "BANCO") cur.efectivo = r2(cur.efectivo + x.neto);
      netoPorNombre.set(k, cur);
    }
    if (netoPorNombre.size) {
      const deudas = (await client.query(
        `SELECT ar.id, ar.balance::float AS balance, upper(regexp_replace(btrim(c.full_name), '\\s+', ' ', 'g')) AS k
           FROM accounts_receivable ar JOIN customers c ON c.id = ar.customer_id
          WHERE ar.accionista_id = $1 AND ar.reference_type = 'anticipo_personal' AND ar.balance > 0.004
            AND ar.status NOT IN ('PAID', 'CANCELLED')
            AND upper(regexp_replace(btrim(c.full_name), '\\s+', ' ', 'g')) = ANY($2::text[])
          ORDER BY ar.created_at ${ejecutar ? "FOR UPDATE OF ar" : ""}`,
        [p.matrizId, [...netoPorNombre.keys()]]
      )).rows as Array<{ id: string; balance: number; k: string }>;
      for (const [k, w] of netoPorNombre) {
        const suyas = deudas.filter((d) => d.k === k);
        const saldo = r2(suyas.reduce((a, d) => a + d.balance, 0));
        if (saldo <= 0.004) continue;
        const descuento = sinDesc.has(k) ? 0 : r2(Math.min(saldo, Math.max(0, w.neto)));
        anticiposPersonal.push({ nombre: w.nombre, saldo, descuento });
        if (!ejecutar || descuento <= 0.004) continue;
        let resto = descuento;
        // El descuento vuelve por donde salió su pago: primero lo que cobra en efectivo y lo demás por el banco.
        let restoEfectivo = r2(Math.min(descuento, w.efectivo));
        for (const d of suyas) {
          if (resto <= 0.004) break;
          const toma = r2(Math.min(resto, d.balance));
          const nuevo = r2(d.balance - toma);
          await client.query(
            "UPDATE accounts_receivable SET balance = $2, status = (CASE WHEN $2::numeric < 0.01 THEN 'PAID' ELSE 'PARTIAL' END)::document_status WHERE id = $1",
            [d.id, nuevo]
          );
          const enEfectivo = r2(Math.min(toma, restoEfectivo));
          restoEfectivo = r2(restoEfectivo - enEfectivo);
          for (const [medio, monto] of [["EFECTIVO", enEfectivo], ["BANCO", r2(toma - enEfectivo)]] as Array<[MedioPago, number]>) {
            if (monto <= 0.004) continue;
            await usarMedio(medio);
            await client.query(
              `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
               VALUES ($1, 'INCOME', 'COBRO_CREDITO', 'accounts_receivable', $2, $3, $4, $5)`,
              [p.cashRegisterId, d.id, monto, `Descuento de nómina · anticipo al personal de ${w.nombre}`, p.userId]
            );
          }
          resto = r2(resto - toma);
        }
      }
    }
  }
  const descuentoTotal = r2(anticiposPersonal.reduce((a, x) => a + x.descuento, 0));
  const suma = (k: "ganado" | "anticipos" | "neto") => r2(personas.reduce((a, x) => a + x[k], 0));
  return {
    personas,
    anticipos_personal: anticiposPersonal,
    totales: {
      ganado: suma("ganado"), anticipos: suma("anticipos"), neto: r2(suma("neto") - descuentoTotal),
      personas: new Set(personas.map((x) => x.nombre)).size, descuento_anticipos: descuentoTotal
    },
    bajada
  };
}

async function hoyEcuador(db: Pick<PoolClient, "query"> = pool): Promise<string> {
  return (await db.query("SELECT (now() AT TIME ZONE 'America/Guayaquil')::date::text AS d")).rows[0].d as string;
}

async function exigirMatriz(req: AuthenticatedRequest): Promise<string> {
  const acc = req.accionistaId;
  if (!acc || acc !== (await getMatrizId())) throw new ApiError(403, "La nómina semanal es de la Matriz: cambia al accionista principal.");
  return acc;
}

// Vista previa: nada se paga ni se marca. Lo que muestra es exactamente lo que pagaría.
nominaSemanalRouter.get("/vista", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const q = z.object({ hasta: FECHA.optional() }).parse(req.query);
  await exigirMatriz(req as AuthenticatedRequest);
  const sugerido = ultimoViernes(await hoyEcuador());
  const hasta = q.hasta ?? sugerido;
  const matrizId = await getMatrizId();
  const out = await inTransaction(async (client) => {
    const corte = await procesarSemana(client, { hasta, cashRegisterId: "", userId: null, matrizId }, false);
    const todo = await procesarSemana(client, { hasta: SIN_LIMITE, cashRegisterId: "", userId: null }, false);
    const sinNombre = await contarBajadasSinNombre(client, hasta);
    const porRevisar = await contarNombresPorRevisar(client, hasta);
    return { corte, todo, sinNombre, porRevisar };
  });
  res.json({
    hasta,
    hasta_sugerido: sugerido,
    personas: out.corte.personas,
    anticipos_personal: out.corte.anticipos_personal,
    totales: out.corte.totales,
    // Lo trabajado DESPUÉS del corte no entra: queda pendiente para la próxima semana.
    posterior: { ganado: r2(Math.max(0, out.todo.totales.ganado - out.corte.totales.ganado)) },
    bajada_sin_nombre: out.sinNombre,
    bajada_nombres_por_revisar: out.porRevisar
  });
}));

// Pago: una sola transacción. `confirmar_neto` es el total que la persona vio en la
// vista previa; si al pagar el cálculo es otro (llegó un ticket nuevo, alguien pagó a
// alguien…), se CANCELA todo y se pide revisar de nuevo.
nominaSemanalRouter.post("/pagar", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  const body = z.object({
    hasta: FECHA,
    cash_register_id: z.string().uuid(),
    confirmar_neto: z.number().min(0),
    // Casillas: a quién NO se le paga hoy (queda pendiente) y días de cada sueldo semanal.
    excluir: z.array(z.string().max(300)).max(200).optional().default([]),
    dias: z.record(z.string().uuid(), z.number().min(0).max(7)).optional().default({}),
    sin_descuento: z.array(z.string().max(200)).max(200).optional().default([]),
    // A quién se le paga por transferencia (claves de la vista; «bajada» = toda la bajada de carro).
    por_banco: z.array(z.string().max(300)).max(200).optional().default([])
  }).parse(req.body);
  const r = req as AuthenticatedRequest;
  const accionistaId = await exigirMatriz(r);
  const userId = r.user?.id ?? null;

  const out = await inTransaction(async (client) => {
    // Un solo cierre a la vez (doble clic, dos personas).
    await client.query("SELECT pg_advisory_xact_lock($1)", [71003]);
    const caja = (await client.query("SELECT status, accionista_id FROM cash_registers WHERE id = $1", [body.cash_register_id])).rows[0];
    if (!caja || caja.status !== "OPEN") throw new ApiError(409, "La caja no está abierta.");
    if (caja.accionista_id && caja.accionista_id !== accionistaId) throw new ApiError(409, "Esa caja es de otro accionista.");
    await avisarSobregiro(client, body.cash_register_id, body.confirmar_neto, req);

    const resumen = await procesarSemana(client, {
      hasta: body.hasta, cashRegisterId: body.cash_register_id, userId, excluir: body.excluir, dias: body.dias, matrizId: accionistaId,
      sinDescuento: body.sin_descuento, porBanco: body.por_banco
    }, true);
    if (resumen.personas.length === 0) throw new ApiError(400, "No hay nada que pagar: marca al menos a una persona.");
    if (Math.abs(resumen.totales.neto - body.confirmar_neto) > 0.009) {
      throw new ApiError(409, `Los montos cambiaron desde que los revisaste (revisado $${body.confirmar_neto.toFixed(2)}, ahora $${resumen.totales.neto.toFixed(2)}). No se pagó nada: vuelve a revisar.`);
    }
    return resumen;
  });

  res.json({ ok: true, hasta: body.hasta, paid_at: new Date().toISOString(), ...out });
}));
