import type { PoolClient } from "pg";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import type { CajaHoja } from "../../services/caja-dia.js";
import { round2 } from "../../utils/rice-formulas.js";
import { listarPorPagar } from "./cash.js";
import { SELECT_FOMENTO } from "./fomentos.js";
import { procesarSemana } from "./nomina-semanal.js";
import { listarPorCobrar } from "./receivable.js";

// 📒 Lo que hace falta para entender lo que escribe la cajera: a quién se le debe, quién debe, fomentos, nómina, máquinas…
// Lo usan la captura de la Hoja del día y ✏️ Corregir (que lo lee como si la fila corregida no existiera).

export const limpio = (x: string) => x.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9ñ]+/g, " ").trim();

type Cuenta = { id: string; saldo: number; que: string; fecha: string };
type Persona = { nombre: string; accionista_id: string; socio: string; tipo: string; farmer_id: string | null; saldo: number; cuentas: Cuenta[] };
function agrupar(filas: Array<{ nombre: string; accionista_id: string; socio: string; tipo: string; farmer_id: string | null; cuenta: Cuenta }>): Persona[] {
  const m = new Map<string, Persona>();
  for (const f of filas) {
    const k = `${f.accionista_id}|${f.tipo}|${limpio(f.nombre)}`;
    const p = m.get(k) ?? { nombre: f.nombre, accionista_id: f.accionista_id, socio: f.socio, tipo: f.tipo, farmer_id: f.farmer_id, saldo: 0, cuentas: [] };
    p.cuentas.push(f.cuenta);
    p.saldo = round2(p.saldo + f.cuenta.saldo);
    p.farmer_id = p.farmer_id ?? f.farmer_id;
    m.set(k, p);
  }
  return [...m.values()].map((p) => ({ ...p, cuentas: p.cuentas.sort((a, b) => (a.fecha < b.fecha ? -1 : 1)) }));
}

/** `client` = leer dentro de esa transacción (✏️ Corregir). Antes hay que llamar a ensureLaborTables() si es la Matriz. */
export async function leerContexto(o: { caja: CajaHoja; fecha: string; visibles: string[]; client?: PoolClient }) {
  const { caja, fecha, visibles } = o;
  const db = (o.client ?? pool) as typeof pool;
  const socios = (await db.query(
    "SELECT id, name, tipo FROM accionistas WHERE id = ANY($1::uuid[]) AND is_active = true AND tipo IN ('MATRIZ', 'SOCIO') ORDER BY (id <> $2), name", [visibles, caja.accionista_id]
  )).rows as Array<{ id: string; name: string; tipo: string }>;

  const cobros: Persona[] = [];
  const pagos: Persona[] = [];
  for (const s of socios) {
    const cxc = (await listarPorCobrar(db, s.id)) as Array<Record<string, unknown>>;
    cobros.push(...agrupar(cxc.filter((x) => !x.entre_socios && x.reference_type !== "campo_cxp" && !x.por_confirmar && x.customer_name).map((x) => ({
      nombre: String(x.customer_name).trim(), accionista_id: s.id, socio: s.name, tipo: "cliente", farmer_id: (x.farmer_id as string | null) ?? null,
      cuenta: { id: String(x.id), saldo: round2(Number(x.balance)), que: String(x.description ?? "").slice(0, 90), fecha: new Date(x.created_at as string).toISOString().slice(0, 10) }
    }))));
    const cxp = (await listarPorPagar(db, s.id)) as Array<Record<string, unknown>>;
    pagos.push(...agrupar(cxp.filter((x) => Number(x.balance) > 0.005 && (!x.entre_socios || x.reference_type === "campo_servicio")).map((x) => ({
      nombre: String(x.farmer_name ?? "").trim(), accionista_id: s.id, socio: s.name,
      tipo: x.reference_type === "campo_servicio" ? "transporte" : x.farmer_id ? "agricultor" : "proveedor", farmer_id: (x.farmer_id as string | null) ?? null,
      cuenta: { id: String(x.id), saldo: round2(Number(x.balance)), que: String(x.detalle_humano ?? x.description ?? "").slice(0, 90), fecha: new Date(x.created_at as string).toISOString().slice(0, 10) }
    }))));
  }

  const fomentos = (await db.query(
    `SELECT x.id, x.farmer_name AS nombre, x.farmer_id, x.accionista_id, a.name AS socio, x.status, x.deuda_total::float AS deuda, x.cuadras::float AS cuadras, x.monto_limite::float AS limite
       FROM (${SELECT_FOMENTO} WHERE f.accionista_id = ANY($1::uuid[]) AND f.status IN ('ACTIVOS', 'APROBADOS') AND f.liquidado_at IS NULL) x
       JOIN accionistas a ON a.id = x.accionista_id ORDER BY x.farmer_name`,
    [visibles]
  )).rows;
  const agricultores = (await db.query(
    `SELECT f.id, f.full_name AS nombre, COALESCE(array_agg(DISTINCT a.alias_nombre) FILTER (WHERE a.alias_nombre IS NOT NULL), '{}') AS alias
       FROM farmers f LEFT JOIN agricultor_alias a ON a.agricultor_id = f.id WHERE f.is_active GROUP BY f.id ORDER BY f.full_name`
  )).rows;
  const apodos = (await db.query("SELECT tipo, apodo, nombre FROM caja_apodos ORDER BY veces DESC LIMIT 500")).rows;

  let trabajadores: unknown[] = [], nomina: unknown[] = [], maquinas: unknown[] = [];
  if (caja.es_matriz) {
    trabajadores = (await db.query(
      `SELECT 'planta' AS grupo, worker_role AS rol, worker_name AS nombre FROM worker_payments WHERE work_date > CURRENT_DATE - 120 GROUP BY 2, 3
       UNION SELECT 'cuadrilla', 'CUADRILLA', worker_name FROM cuadrilla_entries WHERE work_date > CURRENT_DATE - 120 AND worker_name !~* '^(s[-/ ]?n|cuadrilla)$' GROUP BY 3
       UNION SELECT 'sueldo', COALESCE(cargo, 'SUELDO'), worker_name FROM admin_staff WHERE is_active`
    )).rows;
    const pedido = { hasta: fecha, cashRegisterId: "", userId: null, matrizId: caja.accionista_id };
    const semana = o.client ? await procesarSemana(o.client, pedido, false) : await inTransaction((client) => procesarSemana(client, pedido, false));
    // 👷 Con un anticipo pendiente, «Pagar» lo descuenta solo: la hoja tiene que saber cuánto sale de verdad.
    const anticipos = new Map(semana.anticipos_personal.map((x) => [limpio(x.nombre), x.saldo]));
    nomina = semana.personas.map((p) => ({
      grupo: p.grupo, rol: p.rol, nombre: p.nombre, neto: p.neto, clave: p.clave, anticipo: round2(Math.min(anticipos.get(limpio(p.nombre)) ?? 0, Math.max(0, p.neto)))
    }));
    maquinas = (await db.query(
      `SELECT c.id, c.area, c.nombre AS section,
              COALESCE((SELECT json_agg(u) FROM (
                SELECT COALESCE(em.fecha_trabajo, (em.created_at AT TIME ZONE 'America/Guayaquil')::date)::text AS f, left(em.description, 90) AS t, em.amount::float AS v
                  FROM equipment_maintenance em
                 WHERE em.area = c.area AND em.section = c.nombre AND COALESCE(em.status, '') <> 'ANULADO'
                 ORDER BY 1 DESC LIMIT 12) u), '[]'::json) AS ultimos
         FROM maintenance_categories c WHERE c.kind = 'SECTION' AND c.activo ORDER BY c.area, c.nombre`
    )).rows;
  }
  // 🚜 Transporte también en la caja de un socio (dueño 2026-12-08): Transporte le queda debiendo a quien pagó.
  const transporte = (await db.query(
    `SELECT a.id, a.nombre, a.tipo,
            COALESCE((SELECT json_agg(u) FROM (
              SELECT m.fecha::text AS f, left(m.detalle, 90) AS t, COALESCE(m.costo, 0)::float AS v FROM campo_mantenimientos m
               WHERE m.activo_id = a.id AND m.anulado_at IS NULL ORDER BY m.fecha DESC LIMIT 12) u), '[]'::json) AS ultimos
       FROM campo_activos a WHERE a.activo ORDER BY a.nombre`
  )).rows;
  const operadores = (await db.query("SELECT nombre FROM campo_operadores WHERE activo ORDER BY nombre")).rows.map((x) => x.nombre as string);
  // Lo que más se repite en el último mes: un toque lo deja escrito.
  const frecuentes = (await db.query(
    `SELECT bloque, quien, detalle, count(*)::int AS veces, (array_agg(monto::float ORDER BY created_at DESC))[1] AS ultimo
       FROM caja_renglones WHERE cash_register_id = $1 AND anulado_at IS NULL AND created_at > now() - interval '45 days'
      GROUP BY 1, 2, 3 HAVING count(*) >= 2 ORDER BY count(*) DESC LIMIT 24`,
    [caja.id]
  )).rows;
  return { fecha, socios, cobros, pagos, fomentos, agricultores, apodos, trabajadores, nomina, maquinas, transporte, operadores, frecuentes };
}
