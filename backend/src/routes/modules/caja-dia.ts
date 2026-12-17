import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { round2 } from "../../utils/rice-formulas.js";
import { hoyEc } from "../../utils/fechas.js";
import { REF_PAGADO_CON_BANCO } from "../../services/pagado-con-banco.js";
import { editarFilaDeLaHoja } from "../../services/editar-caja-dia.js";
import { cajaDeLaHoja, cuentaLinea, leerDia, type CajaHoja } from "../../services/caja-dia.js";
import { anularMovimientoDeCaja, listarPorPagar } from "./cash.js";
import { anularSinGaveta, anularVentaSinCaja, renglonDeLaCaja } from "./caja-dia-anular.js";
import { listarPorCobrar } from "./receivable.js";
import { comprobantesCaja, guardarArchivoComprobante, insertarComprobantes } from "../../services/comprobantes-caja.js";
import { SELECT_FOMENTO, accionistasVisibles } from "./fomentos.js";
import { procesarSemana } from "./nomina-semanal.js";
import { ensureLaborTables } from "./labor.js";

// 📒 Caja del día: leer y cuidar la hoja (services/caja-dia.ts). Guardar un renglón lo hace el flujo que le toca (fomento,
// cobro, venta…) con la cabecera X-Caja-Renglon (http/caja-contexto.ts). Va montada en /cash/dia: mismos permisos de Caja.
export const cajaDiaRouter = Router();

const FECHA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const limpio = (x: string) => x.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9ñ]+/g, " ").trim();
const acc = (req: unknown) => (req as AuthenticatedRequest).accionistaId ?? null;

function diaDeLaHoja(caja: CajaHoja, fecha: string | undefined): string {
  const hoy = hoyEc();
  const f = fecha ?? hoy;
  if (f > hoy) throw new ApiError(400, "Ese día todavía no llega.");
  return f < caja.abierta ? caja.abierta : f;
}

// ── La hoja de un día ────────────────────────────────────────────────────────
cajaDiaRouter.get("/:cajaId", asyncRoute(async (req, res) => {
  const q = z.object({ fecha: FECHA.optional() }).parse(req.query);
  const caja = await cajaDeLaHoja(pool, String(req.params.cajaId), acc(req));
  res.json(await leerDia(pool, caja, diaDeLaHoja(caja, q.fecha)));
}));

// ── Lo que hace falta para entender lo que escribe la cajera ────────────────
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

cajaDiaRouter.get("/:cajaId/contexto", asyncRoute(async (req, res) => {
  const q = z.object({ fecha: FECHA.optional() }).parse(req.query);
  const caja = await cajaDeLaHoja(pool, String(req.params.cajaId), acc(req));
  const fecha = diaDeLaHoja(caja, q.fecha);
  const visibles = caja.es_matriz ? [...new Set([caja.accionista_id, ...(await accionistasVisibles(req))])] : [caja.accionista_id];
  const socios = (await pool.query(
    "SELECT id, name, tipo FROM accionistas WHERE id = ANY($1::uuid[]) AND is_active = true AND tipo IN ('MATRIZ', 'SOCIO') ORDER BY (id <> $2), name", [visibles, caja.accionista_id]
  )).rows as Array<{ id: string; name: string; tipo: string }>;

  const cobros: Persona[] = [];
  const pagos: Persona[] = [];
  for (const s of socios) {
    const cxc = (await listarPorCobrar(pool, s.id)) as Array<Record<string, unknown>>;
    cobros.push(...agrupar(cxc.filter((x) => !x.entre_socios && x.reference_type !== "campo_cxp" && !x.por_confirmar && x.customer_name).map((x) => ({
      nombre: String(x.customer_name).trim(), accionista_id: s.id, socio: s.name, tipo: "cliente", farmer_id: (x.farmer_id as string | null) ?? null,
      cuenta: { id: String(x.id), saldo: round2(Number(x.balance)), que: String(x.description ?? "").slice(0, 90), fecha: new Date(x.created_at as string).toISOString().slice(0, 10) }
    }))));
    const cxp = (await listarPorPagar(pool, s.id)) as Array<Record<string, unknown>>;
    pagos.push(...agrupar(cxp.filter((x) => Number(x.balance) > 0.005 && (!x.entre_socios || x.reference_type === "campo_servicio")).map((x) => ({
      nombre: String(x.farmer_name ?? "").trim(), accionista_id: s.id, socio: s.name,
      tipo: x.reference_type === "campo_servicio" ? "transporte" : x.farmer_id ? "agricultor" : "proveedor", farmer_id: (x.farmer_id as string | null) ?? null,
      cuenta: { id: String(x.id), saldo: round2(Number(x.balance)), que: String(x.detalle_humano ?? x.description ?? "").slice(0, 90), fecha: new Date(x.created_at as string).toISOString().slice(0, 10) }
    }))));
  }

  const fomentos = (await pool.query(
    `SELECT x.id, x.farmer_name AS nombre, x.farmer_id, x.accionista_id, a.name AS socio, x.status, x.deuda_total::float AS deuda, x.cuadras::float AS cuadras, x.monto_limite::float AS limite
       FROM (${SELECT_FOMENTO} WHERE f.accionista_id = ANY($1::uuid[]) AND f.status IN ('ACTIVOS', 'APROBADOS') AND f.liquidado_at IS NULL) x
       JOIN accionistas a ON a.id = x.accionista_id ORDER BY x.farmer_name`,
    [visibles]
  )).rows;
  const agricultores = (await pool.query(
    `SELECT f.id, f.full_name AS nombre, COALESCE(array_agg(DISTINCT a.alias_nombre) FILTER (WHERE a.alias_nombre IS NOT NULL), '{}') AS alias
       FROM farmers f LEFT JOIN agricultor_alias a ON a.agricultor_id = f.id WHERE f.is_active GROUP BY f.id ORDER BY f.full_name`
  )).rows;
  const apodos = (await pool.query("SELECT tipo, apodo, nombre FROM caja_apodos ORDER BY veces DESC LIMIT 500")).rows;

  let trabajadores: unknown[] = [], nomina: unknown[] = [], maquinas: unknown[] = [], transporte: unknown[] = [], operadores: unknown[] = [];
  if (caja.es_matriz) {
    await ensureLaborTables();
    trabajadores = (await pool.query(
      `SELECT 'planta' AS grupo, worker_role AS rol, worker_name AS nombre FROM worker_payments WHERE work_date > CURRENT_DATE - 120 GROUP BY 2, 3
       UNION SELECT 'cuadrilla', 'CUADRILLA', worker_name FROM cuadrilla_entries WHERE work_date > CURRENT_DATE - 120 AND worker_name !~* '^(s[-/ ]?n|cuadrilla)$' GROUP BY 3
       UNION SELECT 'sueldo', COALESCE(cargo, 'SUELDO'), worker_name FROM admin_staff WHERE is_active`
    )).rows;
    const semana = await inTransaction((client) => procesarSemana(client, { hasta: fecha, cashRegisterId: "", userId: null, matrizId: caja.accionista_id }, false));
    nomina = semana.personas.map((p) => ({ grupo: p.grupo, rol: p.rol, nombre: p.nombre, neto: p.neto, clave: p.clave }));
    maquinas = (await pool.query(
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
  transporte = (await pool.query(
    `SELECT a.id, a.nombre, a.tipo,
            COALESCE((SELECT json_agg(u) FROM (
              SELECT m.fecha::text AS f, left(m.detalle, 90) AS t, COALESCE(m.costo, 0)::float AS v FROM campo_mantenimientos m
               WHERE m.activo_id = a.id AND m.anulado_at IS NULL ORDER BY m.fecha DESC LIMIT 12) u), '[]'::json) AS ultimos
       FROM campo_activos a WHERE a.activo ORDER BY a.nombre`
  )).rows;
  operadores = (await pool.query("SELECT nombre FROM campo_operadores WHERE activo ORDER BY nombre")).rows.map((x) => x.nombre);
  // Lo que más se repite en el último mes: un toque lo deja escrito.
  const frecuentes = (await pool.query(
    `SELECT bloque, quien, detalle, count(*)::int AS veces, (array_agg(monto::float ORDER BY created_at DESC))[1] AS ultimo
       FROM caja_renglones WHERE cash_register_id = $1 AND anulado_at IS NULL AND created_at > now() - interval '45 days'
      GROUP BY 1, 2, 3 HAVING count(*) >= 2 ORDER BY count(*) DESC LIMIT 24`,
    [caja.id]
  )).rows;
  res.json({ fecha, socios, cobros, pagos, fomentos, agricultores, apodos, trabajadores, nomina, maquinas, transporte, operadores, frecuentes });
}));

// ── Conteo de la gaveta («13*20»): queda anotado, no mueve el saldo ─────────
cajaDiaRouter.put("/:cajaId/conteo", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: FECHA, lineas: z.array(z.string().trim().max(60)).max(40), apartado: z.string().trim().max(60).default(""), nota: z.string().trim().max(300).optional()
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const caja = await cajaDeLaHoja(client, String(req.params.cajaId), acc(req));
    if (caja.tipo === "BANCO") throw new ApiError(400, "Una caja de banco no tiene billetes que contar.");
    if (body.fecha > hoyEc() || body.fecha < caja.abierta) throw new ApiError(400, "Ese día no es de esta caja.");
    const dia = await leerDia(client, caja, body.fecha);
    const lineas = body.lineas.filter((x) => x !== "");
    const contado = round2(lineas.reduce((s, x) => s + cuentaLinea(x), 0) - cuentaLinea(body.apartado));
    const diferencia = lineas.length ? round2(contado - dia.totales.disponible) : 0;
    return (await client.query(
      `INSERT INTO caja_conteos (cash_register_id, fecha, lineas, apartado, contado, disponible, diferencia, nota, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (cash_register_id, fecha) DO UPDATE SET lineas = EXCLUDED.lineas, apartado = EXCLUDED.apartado, contado = EXCLUDED.contado,
         disponible = EXCLUDED.disponible, diferencia = EXCLUDED.diferencia, nota = EXCLUDED.nota, created_by = EXCLUDED.created_by, updated_at = now()
       RETURNING lineas, apartado, contado::float AS contado, disponible::float AS disponible, diferencia::float AS diferencia, nota, updated_at`,
      [caja.id, body.fecha, JSON.stringify(lineas), body.apartado, contado, dia.totales.disponible, diferencia, body.nota ?? null, (req as AuthenticatedRequest).user?.id ?? null]
    )).rows[0];
  });
  res.json(out);
}));

// ── Renglones ────────────────────────────────────────────────────────────────
cajaDiaRouter.post("/renglones/:id/reportado", asyncRoute(async (req, res) => {
  const body = z.object({ nota: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  const out = await inTransaction(async (client) => {
    const r = await renglonDeLaCaja(client, String(req.params.id), acc(req));
    if (!r.reportar) throw new ApiError(409, "Ese renglón no está por reportar.");
    return (await client.query(
      "UPDATE caja_renglones SET reportado_at = now(), reportado_by = $2, reportado_nota = $3 WHERE id = $1 RETURNING id, reportado_at",
      [r.id, (req as AuthenticatedRequest).user?.id ?? null, body.nota ?? null]
    )).rows[0];
  });
  res.json(out);
}));

// 📅 «Se hizo el»: se puede corregir después de guardado.
cajaDiaRouter.patch("/renglones/:id", asyncRoute(async (req, res) => {
  const body = z.object({ fecha_trabajo: FECHA }).parse(req.body);
  if (body.fecha_trabajo > hoyEc()) throw new ApiError(400, "El trabajo no puede tener fecha futura.");
  await inTransaction(async (client) => {
    const r = await renglonDeLaCaja(client, String(req.params.id), acc(req));
    await client.query("UPDATE caja_renglones SET datos = datos || jsonb_build_object('fecha_trabajo', $2::text) WHERE id = $1", [r.id, body.fecha_trabajo]);
    await client.query(
      `UPDATE equipment_maintenance em SET fecha_trabajo = $2
         FROM cash_movements m
        WHERE m.renglon_id = $1 AND (em.cash_movement_id = m.id OR (m.reference_type = 'equipment_maintenance' AND em.id = m.reference_id))`,
      [r.id, body.fecha_trabajo]
    );
    await client.query(
      `UPDATE campo_mantenimientos mt SET fecha = $2 FROM cash_movements m
        WHERE m.renglon_id = $1 AND m.reference_type = 'campo_cxp' AND mt.cxp_id = m.reference_id`,
      [r.id, body.fecha_trabajo]
    );
  });
  res.json({ ok: true });
}));

// ✏️ Corregir fecha, descripción o valor de una fila de la hoja (dueño 2026-12-08). Con la clave, como anular.
cajaDiaRouter.post("/filas/editar", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    clave: z.string().regex(/^[rm]:[0-9a-f-]{36}$/i),
    descripcion: z.string().trim().min(2).max(300).optional(),
    monto: z.number().positive().max(100000000).optional(),
    fecha: FECHA.optional()
  }).parse(req.body);
  const out = await inTransaction((client) => editarFilaDeLaHoja(client, { ...body, accionistaId: acc(req), hoy: hoyEc() }));
  res.locals.auditResumen = `✏️ Corrigió en la Hoja del día: ${out.resumen}`;
  res.json(out);
}));

// Anula el renglón completo: sus movimientos (cada uno deshace lo suyo) o, si no movió la gaveta, lo que dejó.
// 📎 Foto de la nota de venta o factura de un renglón ya guardado (dueño 2026-12-11), opcional.
// k = «r:<renglón>» (lo escrito en esta hoja: se pega al renglón, a sus egresos y a la Cuenta por Pagar que dejó) o
// «m:<movimiento>» (lo hecho con F3 u otra pantalla).
cajaDiaRouter.post("/filas/comprobante", asyncRoute(async (req, res) => {
  const body = z.object({
    k: z.string().regex(/^[rm]:[0-9a-f-]{36}$/i),
    archivo: z.string().min(20).max(2_000_000),
    nombre: z.string().trim().max(160).optional()
  }).parse(req.body);
  const id = body.k.slice(2);
  const refs: string[] = [];
  if (body.k.startsWith("r:")) {
    const r = await inTransaction((client) => renglonDeLaCaja(client, id, acc(req)));
    if (r.anulado_at) throw new ApiError(409, "Ese renglón está anulado.");
    refs.push(r.id);
    const movs = (await pool.query("SELECT id FROM cash_movements WHERE renglon_id = $1 AND reversal_of IS NULL AND reversed_at IS NULL", [r.id])).rows;
    refs.push(...movs.map((m) => m.id as string));
    const datos = (r.datos ?? {}) as { refs?: Array<{ t: string; id: string }> };
    refs.push(...(datos.refs ?? []).filter((x) => x.t === "accounts_payable").map((x) => x.id));
  } else {
    const m = (await pool.query(
      `SELECT m.id FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id
        WHERE m.id = $1 AND c.accionista_id = $2 AND m.reversed_at IS NULL`, [id, acc(req)]
    )).rows[0];
    if (!m) throw new ApiError(404, "Ese movimiento no existe o es de otra caja. Refresca la hoja.");
    refs.push(m.id);
  }
  const url = guardarArchivoComprobante(body.archivo);
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const unicos = [...new Set(refs)];
  await inTransaction((client) => insertarComprobantes(client, unicos, url, body.nombre ?? null, userId));
  res.status(201).json({ url: (await comprobantesCaja(pool, [id])).get(id) ?? null });
}));

cajaDiaRouter.post("/renglones/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction(async (client) => {
    const r = await renglonDeLaCaja(client, String(req.params.id), acc(req));
    if (r.anulado_at) throw new ApiError(409, "Ese renglón ya está anulado.");
    const movs = (await client.query(
      `SELECT id FROM cash_movements WHERE renglon_id = $1 AND cash_register_id = $2 AND reversal_of IS NULL AND reversed_at IS NULL
          AND COALESCE(reference_type, '') <> $3 ORDER BY created_at, id`,
      [r.id, r.cash_register_id, REF_PAGADO_CON_BANCO]
    )).rows as Array<{ id: string }>;
    for (const m of movs) {
      // Una línea que acompaña a otra (traspaso, lo pagó un socio) ya se anuló con ella.
      const vigente = await client.query("SELECT 1 FROM cash_movements WHERE id = $1 AND reversed_at IS NULL", [m.id]);
      if (vigente.rowCount) await anularMovimientoDeCaja(client, { id: m.id, accionistaId: auth.accionistaId, user: auth.user, reason: body.motivo, mismoDia: true });
    }
    if (!movs.length) await anularSinGaveta(client, r, body.motivo);
    await client.query("UPDATE caja_renglones SET anulado_at = now(), anulado_by = $2, anulado_motivo = $3 WHERE id = $1", [r.id, auth.user?.id ?? null, body.motivo]);
    return { ok: true, movimientos: movs.length };
  });
  res.json(out);
}));

// 🗑️ Anular una venta detalle que no movió la caja (⏳ por confirmar o fiada) desde la hoja o desde «Ventas por confirmar»
// (pedido del dueño 2026-12-08: ahora ninguna venta entra a la gaveta, así que ya no se anula anulando su ingreso).
cajaDiaRouter.post("/ventas/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = z.object({ motivo: z.string().trim().min(3).max(300) }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const v = (await client.query(
      `SELECT s.id, s.sale_number, s.sale_status, s.accionista_id, cr.accionista_id AS caja_de,
              EXISTS (SELECT 1 FROM sales_orders o WHERE o.sale_id = s.id) AS de_pedido,
              EXISTS (SELECT 1 FROM cash_movements m WHERE m.reference_type = 'sales' AND m.reference_id = s.id AND m.reversed_at IS NULL AND m.reversal_of IS NULL) AS con_caja
         FROM sales s LEFT JOIN cash_registers cr ON cr.id = s.caja_origen_id WHERE s.id = $1 FOR UPDATE OF s`,
      [req.params.id]
    )).rows[0];
    if (!v || (v.accionista_id !== accionistaId && v.caja_de !== accionistaId)) throw new ApiError(404, "Esa venta no existe o es de otro socio.");
    if (v.sale_status === "CANCELLED") throw new ApiError(409, "Esa venta ya está anulada.");
    if (v.de_pedido) throw new ApiError(409, "Esa venta salió de un pedido: se anula desde el pedido (anular el despacho).");
    if (v.con_caja) throw new ApiError(409, "Esa venta entró a la caja: anula su ingreso en Caja.");
    await anularVentaSinCaja(client, v.id, body.motivo);
    res.locals.auditResumen = `Anuló la venta ${v.sale_number ?? ""} (sin caja): ${body.motivo}`;
    return { ok: true, sale_number: v.sale_number };
  });
  res.json(out);
}));

// ── Apodos que aprende la hoja ──────────────────────────────────────────────
cajaDiaRouter.post("/apodos", asyncRoute(async (req, res) => {
  const body = z.object({
    tipo: z.enum(["fomento", "cobro", "pago", "agricultor", "trabajador", "maquina"]), apodo: z.string().trim().min(2).max(120), nombre: z.string().trim().min(2).max(160)
  }).parse(req.body);
  const apodo = limpio(body.apodo);
  if (!apodo || apodo === limpio(body.nombre)) { res.json({ ok: true, aprendido: false }); return; }
  await pool.query(
    `INSERT INTO caja_apodos (tipo, apodo, nombre, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tipo, apodo) DO UPDATE SET nombre = EXCLUDED.nombre, veces = caja_apodos.veces + 1`,
    [body.tipo, apodo, body.nombre, (req as AuthenticatedRequest).user?.id ?? null]
  );
  res.json({ ok: true, aprendido: true });
}));
