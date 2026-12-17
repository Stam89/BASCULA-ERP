import { Router } from "express";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import { signUploadUrl } from "../../auth/upload-sign.js";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { asignarCosecha, cosechasPorAsignar } from "../../services/cosecha-por-asignar.js";
import { crearParteDesdeBascula } from "../../services/campo-flete-bascula.js";
import { calcularNominaCampo, esSemanaLunesDomingo, tipoServicioPorActivo, totalFilaNomina, valeEsDeOperador, type CampoUnidadNomina } from "../../utils/campo.js";
import { repartirCompensacion, saldoNeto } from "../../utils/campo-cuentas.js";
import { armarResultado, informativo, lineasDelPeriodo, notasDelPeriodo, porMaquinaDesdeLineas, qqPorActivo, rangoMes } from "../../services/campo-resultados.js";
import { alertasDeCampo } from "../../services/campo-alertas.js";
import { hoyEc } from "../../utils/fechas.js";
import { calcularFilaOperador, causasMayores, diasMarcadosPendientes, reglaDe, tarifaPara, tarifasActivas, type DiaMarcado } from "../../services/nomina-dias-operador.js";
import { compensarClienteCampo, cruzarMatrizConTransporte } from "../../services/campo-compensar.js";

// MÓDULO INDEPENDIENTE: Caja de Campo (cosechadora + transporte/fletes).
// V1 = solo captura (CRUD). Sin relación con túneles, piladora, ventas ni
// fomentos. Todas las tablas llevan prefijo campo_ (ver migración
// 20260826_campo_caja_modulo.sql).
export const campoRouter = Router();

const userId = (req: unknown): string | null =>
  (req as AuthenticatedRequest).user?.id ?? null;

const fechaSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// ── Sesión de caja (apertura/arqueo/cierre) ─────────────────────────────────
// La cuenta "CAJA" requiere una sesión ABIERTA para registrar ingresos/egresos
// (y transferencias que la toquen). Helpers reutilizados por varios endpoints.
type Q = { query: typeof pool.query };
async function cajaCuentaId(client: Q = pool): Promise<string | null> {
  return (await client.query("SELECT id FROM campo_cuentas WHERE nombre = 'CAJA' LIMIT 1")).rows[0]?.id ?? null;
}
async function sesionAbierta(client: Q = pool): Promise<{ id: string; fecha_apertura: string; saldo_inicial: string } | null> {
  return (await client.query(
    "SELECT id, fecha_apertura, saldo_inicial FROM campo_caja_sesiones WHERE estado = 'ABIERTA' ORDER BY fecha_apertura DESC LIMIT 1"
  )).rows[0] ?? null;
}
// CRUCE PILADORA es una cuenta puente contable (crédito a favor de las piladoras): no es dinero. Nunca puede
// ser origen/destino de un pago, cobro, gasto o transferencia manual; solo la mueve el cruce de liquidaciones.
const CUENTA_INTERNA_CRUCE = "CRUCE PILADORA";
const MSG_CUENTA_INTERNA = "CRUCE PILADORA es una cuenta interna (crédito de piladoras): no se usa para pagos, cobros ni transferencias. Elige CAJA o BANCO.";
// Bloquea si alguna de las cuentas es CAJA y no hay sesión abierta (400).
async function requireCajaAbierta(cuentaIds: string[], client: Q = pool): Promise<void> {
  const cajaId = await cajaCuentaId(client);
  if (!cajaId || !cuentaIds.includes(cajaId)) return;
  if (!(await sesionAbierta(client))) {
    throw new ApiError(400, "Debe abrir caja antes de registrar movimientos");
  }
}

// Serializa las salidas de CAJA bloqueando la cuenta antes de leer su saldo.
// Solo se aplica al efectivo fisico; BANCO/OTROS pueden conciliarse con fuentes
// externas que aun no esten cargadas en el ERP.
async function requireSaldoCajaDisponible(client: Q, cuentaId: string, monto: number): Promise<void> {
  const cuenta = (await client.query(
    "SELECT id, nombre FROM campo_cuentas WHERE id = $1 FOR UPDATE",
    [cuentaId]
  )).rows[0];
  if (!cuenta) throw new ApiError(404, "Cuenta no encontrada");
  if (cuenta.nombre !== "CAJA") return;
  const saldo = Number((await client.query(
    `SELECT COALESCE(SUM(CASE WHEN signo = 'entrada' THEN monto ELSE -monto END), 0)::float AS saldo
       FROM campo_movimientos WHERE cuenta_id = $1`,
    [cuentaId]
  )).rows[0].saldo);
  if (monto > saldo + 0.005) {
    throw new ApiError(422, `Saldo insuficiente en CAJA. Disponible: ${saldo.toFixed(2)}; salida solicitada: ${monto.toFixed(2)}.`);
  }
}

const CONCEPTO_APERTURA_CAJA = "Apertura de caja / Saldo inicial";
const NATURALEZA_APERTURA_CAJA = "apertura_caja";
const NATURALEZA_CIERRE_CAJA = "cierre_caja";

// Inserta exactamente un movimiento de apertura por sesion. El indice parcial
// de la migracion protege tambien frente a dos cargas simultaneas del panel.
async function asegurarMovimientoApertura(client: Q, sesion: {
  id: string;
  fecha_apertura: string;
  saldo_inicial: string | number;
  usuario_id?: string | null;
}) {
  const saldoInicial = Number(sesion.saldo_inicial);
  if (!(saldoInicial > 0)) return null;
  const cajaId = await cajaCuentaId(client);
  if (!cajaId) throw new ApiError(409, "No existe la cuenta CAJA para registrar el saldo inicial.");
  return (await client.query(
    `INSERT INTO campo_movimientos
       (fecha, cuenta_id, signo, monto, concepto, naturaleza, caja_sesion_id, created_by, created_at)
     VALUES (($1::timestamptz AT TIME ZONE 'America/Guayaquil')::date,
             $2, 'entrada', $3, $4, $5, $6, $7, $1::timestamptz)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [sesion.fecha_apertura, cajaId, saldoInicial, CONCEPTO_APERTURA_CAJA,
     NATURALEZA_APERTURA_CAJA, sesion.id, sesion.usuario_id ?? null]
  )).rows[0] ?? null;
}

// Saldo del BANCO de Transporte al abrir la caja o al editar el saldo inicial (como en la caja de los socios).
// El banco es una cuenta continua: si el saldo que se escribe difiere del libro, se asienta la diferencia con
// naturaleza 'ajuste_saldo_banco' (no es ingreso ni gasto: los reportes de resultados no la cuentan).
const NATURALEZA_AJUSTE_BANCO = "ajuste_saldo_banco";
async function ajustarSaldoBanco(client: Q, nuevo: number, usuarioId: string | null, concepto: string) {
  const banco = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = 'BANCO' LIMIT 1 FOR UPDATE")).rows[0];
  if (!banco) throw new ApiError(409, "No existe la cuenta BANCO de Transporte.");
  const actual = Number((await client.query(
    "SELECT COALESCE(SUM(CASE WHEN signo = 'entrada' THEN monto ELSE -monto END), 0)::float AS s FROM campo_movimientos WHERE cuenta_id = $1",
    [banco.id]
  )).rows[0].s);
  const dif = Math.round((nuevo - actual) * 100) / 100;
  if (Math.abs(dif) < 0.005) return null;
  return (await client.query(
    `INSERT INTO campo_movimientos (cuenta_id, signo, monto, concepto, naturaleza, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [banco.id, dif > 0 ? "entrada" : "salida", Math.abs(dif), `${concepto} (de ${actual.toFixed(2)} a ${nuevo.toFixed(2)})`, NATURALEZA_AJUSTE_BANCO, usuarioId]
  )).rows[0];
}

type ParteClienteInput = {
  cliente: string;
  cliente_id?: string;
  is_nuevo_externo?: boolean;
};

// Convierte la seleccion del directorio de Bascula (farmers) o un nombre libre
// en un cliente de Campo. El nombre historico sigue guardandose en campo_partes,
// pero cliente_id es la fuente confiable para su categoria.
async function resolverClienteParte(client: Q, input: ParteClienteInput): Promise<{ id: string; nombre: string; tipo: "piladora" | "externo" }> {
  const nombreIngresado = input.cliente.trim();

  if (input.cliente_id) {
    const farmer = (await client.query(
      "SELECT id, full_name, identification, phone FROM farmers WHERE id = $1",
      [input.cliente_id]
    )).rows[0];
    if (farmer) {
      return (await client.query(
        `INSERT INTO campo_clientes (nombre, tipo, identificacion, telefono)
         VALUES (trim($1), 'piladora', $2, $3)
         ON CONFLICT (lower(trim(nombre))) DO UPDATE SET
           tipo = 'piladora',
           identificacion = COALESCE(campo_clientes.identificacion, EXCLUDED.identificacion),
           telefono = COALESCE(campo_clientes.telefono, EXCLUDED.telefono)
         RETURNING id, nombre, tipo`,
        [farmer.full_name, farmer.identification, farmer.phone]
      )).rows[0];
    }

    // Compatibilidad con partes ya enlazados: al editar, el id recibido puede
    // ser directamente el de campo_clientes.
    const clienteCampo = (await client.query(
      "SELECT id, nombre, tipo FROM campo_clientes WHERE id = $1",
      [input.cliente_id]
    )).rows[0];
    if (clienteCampo) return clienteCampo;
    throw new ApiError(404, "El cliente seleccionado ya no existe en el directorio.");
  }

  const existente = (await client.query(
    "SELECT id, nombre, tipo FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($1)) LIMIT 1",
    [nombreIngresado]
  )).rows[0];
  if (existente) return existente;

  // Peticiones antiguas no enviaban el flag. Si el nombre coincide exactamente
  // con Bascula, se conserva como cliente regular para no romper integraciones.
  if (!input.is_nuevo_externo) {
    const farmer = (await client.query(
      "SELECT id, full_name, identification, phone FROM farmers WHERE lower(trim(full_name)) = lower(trim($1)) LIMIT 1",
      [nombreIngresado]
    )).rows[0];
    if (farmer) {
      return resolverClienteParte(client, { cliente: farmer.full_name, cliente_id: farmer.id });
    }
  }

  return (await client.query(
    `INSERT INTO campo_clientes (nombre, tipo)
     VALUES (trim($1), 'externo')
     ON CONFLICT (lower(trim(nombre))) DO UPDATE SET nombre = campo_clientes.nombre
     RETURNING id, nombre, tipo`,
    [nombreIngresado]
  )).rows[0];
}

// Resuelve el agricultor global sin asumir que cliente_id pertenece a farmers:
// en ediciones antiguas puede ser el id de campo_clientes.
async function resolverFarmerIdParte(client: Q, clienteId: string | undefined, nombre: string): Promise<string | null> {
  if (clienteId) {
    const directo = await client.query("SELECT id FROM farmers WHERE id = $1", [clienteId]);
    if (directo.rowCount) return directo.rows[0].id;
  }
  const porNombre = await client.query(
    "SELECT id FROM farmers WHERE lower(trim(full_name)) = lower(trim($1)) LIMIT 2",
    [nombre]
  );
  return porNombre.rowCount === 1 ? porNombre.rows[0].id : null;
}

/** Impide duplicar nombres de un catálogo (sin importar mayúsculas ni espacios). `exceptoId` = el registro que se está editando. */
async function exigirNombreLibre(tabla: "campo_activos" | "campo_operadores", nombre: string, que: string, exceptoId?: string): Promise<void> {
  const r = await pool.query(
    `SELECT id FROM ${tabla} WHERE lower(trim(nombre)) = lower(trim($1)) AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`,
    [nombre, exceptoId ?? null]
  );
  if (r.rowCount) throw new ApiError(409, `Ya existe ${que} con el nombre «${nombre.trim()}». Edítalo o usa otro nombre.`);
}

// Alertas del módulo (vales sin rendir, mantenimientos vencidos, partes sin cobrar, operadores sin pagar, cartera).
campoRouter.get("/alertas", asyncRoute(async (_req, res) => {
  res.json({ alertas: await alertasDeCampo() });
}));

// ── Catálogo: maquinaria/flota (activos: cosechadora/camión/vehículo/otro) ────
// La FK "maquinaria_id" es campo_movimientos.activo_id → campo_activos.
const TIPO_MAQUINARIA = ["cosechadora", "camion", "vehiculo", "transporte", "otro"] as const;

campoRouter.get("/activos", asyncRoute(async (req, res) => {
  const q = z.object({ solo_activos: z.enum(["1", "0"]).optional() }).parse(req.query);
  const where = q.solo_activos === "1" ? "WHERE a.activo = true AND NOT a.por_asignar" : "WHERE NOT a.por_asignar";
  const result = await pool.query(
    // 👷 Último operador que la manejó (su último parte con operador): se sugiere al elegir la máquina en un parte.
    `SELECT a.id, a.nombre, a.tipo, a.placa_codigo, a.operador, a.activo, a.created_at,
            u.operador AS ultimo_operador, u.fecha AS ultimo_operador_fecha
     FROM campo_activos a
     LEFT JOIN LATERAL (
       SELECT p.operador, p.fecha FROM campo_partes p
        WHERE p.activo_id = a.id AND NULLIF(trim(p.operador), '') IS NOT NULL
        ORDER BY p.fecha DESC, p.created_at DESC LIMIT 1
     ) u ON true
     ${where} ORDER BY a.activo DESC, a.nombre`
  );
  res.json(result.rows);
}));

campoRouter.post("/activos", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(140),
    tipo: z.enum(TIPO_MAQUINARIA),
    placa_codigo: z.string().max(40).optional(),
    operador: z.string().max(140).optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  await exigirNombreLibre("campo_activos", body.nombre, "una máquina o vehículo");
  const result = await pool.query(
    `INSERT INTO campo_activos (nombre, tipo, placa_codigo, operador, activo)
     VALUES ($1, $2, $3, $4, COALESCE($5, true))
     RETURNING *`,
    [body.nombre.trim(), body.tipo, body.placa_codigo?.trim() || null, body.operador?.trim() || null, body.activo ?? null]
  );
  res.status(201).json(result.rows[0]);
}));

campoRouter.patch("/activos/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(140).optional(),
    tipo: z.enum(TIPO_MAQUINARIA).optional(),
    placa_codigo: z.string().max(40).nullable().optional(),
    operador: z.string().max(140).nullable().optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["nombre", "tipo", "placa_codigo", "operador", "activo"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k]); }
  }
  if (fields.length === 0) throw new ApiError(400, "Sin cambios");
  if (body.nombre !== undefined) await exigirNombreLibre("campo_activos", body.nombre, "una máquina o vehículo", String(req.params.id));
  values.push(req.params.id);
  const result = await pool.query(
    `UPDATE campo_activos SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`,
    values
  );
  if (!result.rows[0]) throw new ApiError(404, "Maquinaria no encontrada");
  res.json(result.rows[0]);
}));

// ── Catálogo: operadores (para Partes Diarios) ───────────────────────────────
campoRouter.get("/operadores", asyncRoute(async (req, res) => {
  const q = z.object({ solo_activos: z.enum(["1", "0"]).optional() }).parse(req.query);
  const where = q.solo_activos === "1" ? "WHERE activo = true" : "";
  const result = await pool.query(
    `SELECT id, nombre, identificacion, telefono, cargo,
            sueldo_semanal::float AS sueldo_semanal, activo, created_at
     FROM campo_operadores ${where} ORDER BY activo DESC, nombre`
  );
  res.json(result.rows);
}));

campoRouter.post("/operadores", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(140),
    identificacion: z.string().max(40).optional(),
    telefono: z.string().max(40).optional(),
    cargo: z.string().max(80).nullable().optional(),
    sueldo_semanal: z.coerce.number().nonnegative().max(1_000_000).optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  await exigirNombreLibre("campo_operadores", body.nombre, "un operador");
  const result = await pool.query(
    `INSERT INTO campo_operadores (nombre, identificacion, telefono, cargo, sueldo_semanal, activo, created_by)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, true), $7)
     RETURNING id, nombre, identificacion, telefono, cargo, sueldo_semanal::float AS sueldo_semanal, activo, created_at`,
    [body.nombre.trim(), body.identificacion?.trim() || null, body.telefono?.trim() || null,
     body.cargo?.trim() || null, body.sueldo_semanal ?? 0, body.activo ?? null, userId(req)]
  );
  res.status(201).json(result.rows[0]);
}));

campoRouter.patch("/operadores/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(140).optional(),
    identificacion: z.string().max(40).nullable().optional(),
    telefono: z.string().max(40).nullable().optional(),
    cargo: z.string().max(80).nullable().optional(),
    sueldo_semanal: z.coerce.number().nonnegative().max(1_000_000).optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["nombre", "identificacion", "telefono", "cargo", "sueldo_semanal", "activo"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k]); }
  }
  if (fields.length === 0) throw new ApiError(400, "Sin cambios");
  if (body.nombre !== undefined) await exigirNombreLibre("campo_operadores", body.nombre, "un operador", String(req.params.id));
  values.push(req.params.id);
  const result = await pool.query(
    `UPDATE campo_operadores SET ${fields.join(", ")} WHERE id = $${i}
     RETURNING id, nombre, identificacion, telefono, cargo, sueldo_semanal::float AS sueldo_semanal, activo, created_at`,
    values
  );
  if (!result.rows[0]) throw new ApiError(404, "Operador no encontrado");
  res.json(result.rows[0]);
}));

// ── Catálogo: categorías de gasto ────────────────────────────────────────────
campoRouter.get("/categorias-gasto", asyncRoute(async (_req, res) => {
  const result = await pool.query("SELECT id, nombre FROM campo_categorias_gasto ORDER BY nombre");
  res.json(result.rows);
}));

campoRouter.post("/categorias-gasto", asyncRoute(async (req, res) => {
  const body = z.object({ nombre: z.string().min(2).max(60) }).parse(req.body);
  const result = await pool.query(
    `INSERT INTO campo_categorias_gasto (nombre) VALUES ($1)
     ON CONFLICT (nombre) DO UPDATE SET nombre = EXCLUDED.nombre
     RETURNING id, nombre`,
    [body.nombre.trim().toUpperCase()]
  );
  res.status(201).json(result.rows[0]);
}));

// ── Catálogo: cuentas (con saldo derivado = entradas - salidas) ──────────────
campoRouter.get("/cuentas", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT c.id, c.nombre,
            (COALESCE(SUM(m.monto) FILTER (WHERE m.signo = 'entrada'), 0)
             - COALESCE(SUM(m.monto) FILTER (WHERE m.signo = 'salida'), 0))::float AS saldo
     FROM campo_cuentas c
     LEFT JOIN campo_movimientos m ON m.cuenta_id = c.id
     GROUP BY c.id, c.nombre
     ORDER BY c.nombre`
  );
  res.json(result.rows);
}));

campoRouter.post("/cuentas", asyncRoute(async (req, res) => {
  const body = z.object({ nombre: z.string().min(2).max(60) }).parse(req.body);
  const result = await pool.query(
    `INSERT INTO campo_cuentas (nombre) VALUES ($1)
     ON CONFLICT (nombre) DO UPDATE SET nombre = EXCLUDED.nombre
     RETURNING id, nombre`,
    [body.nombre.trim().toUpperCase()]
  );
  res.status(201).json(result.rows[0]);
}));

// ── Catálogo: clientes (con autocompletar + alta rápida, como en ventas) ─────
campoRouter.get("/clientes", asyncRoute(async (req, res) => {
  const q = z.object({ q: z.string().optional() }).parse(req.query);
  const params: unknown[] = [];
  let where = "";
  if (q.q && q.q.trim()) {
    params.push(`%${q.q.trim().toLowerCase()}%`);
    where = `WHERE lower(nombre) LIKE $1 OR lower(coalesce(identificacion,'')) LIKE $1`;
  }
  const result = await pool.query(
    `SELECT id, nombre, tipo, identificacion, telefono, created_at FROM campo_clientes ${where} ORDER BY nombre LIMIT 50`,
    params
  );
  res.json(result.rows);
}));

campoRouter.post("/clientes", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(160),
    tipo: z.enum(["piladora", "externo"]).default("externo"),
    identificacion: z.string().max(40).optional(),
    telefono: z.string().max(40).optional()
  }).parse(req.body);
  // Alta rápida: si ya existe uno con ese nombre (sin distinguir mayúsculas), se
  // reutiliza para no duplicar al capturar rápido.
  const existing = await pool.query(
    "SELECT id, nombre, tipo, identificacion, telefono, created_at FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($1)) LIMIT 1",
    [body.nombre]
  );
  if (existing.rowCount) { res.status(200).json(existing.rows[0]); return; }
  const result = await pool.query(
    `INSERT INTO campo_clientes (nombre, tipo, identificacion, telefono) VALUES (trim($1), $2, $3, $4) RETURNING id, nombre, tipo, identificacion, telefono, created_at`,
    [body.nombre, body.tipo, body.identificacion?.trim() || null, body.telefono?.trim() || null]
  );
  res.status(201).json(result.rows[0]);
}));

campoRouter.patch("/clientes/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(160).optional(),
    tipo: z.enum(["piladora", "externo"]).optional(),
    identificacion: z.string().max(40).nullable().optional(),
    telefono: z.string().max(40).nullable().optional()
  }).parse(req.body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["nombre", "tipo", "identificacion", "telefono"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(typeof body[k] === "string" ? (body[k] as string).trim() : body[k]); }
  }
  if (fields.length === 0) throw new ApiError(400, "Sin cambios");
  values.push(req.params.id);
  const result = await pool.query(`UPDATE campo_clientes SET ${fields.join(", ")} WHERE id = $${i} RETURNING id, nombre, tipo, identificacion, telefono, created_at`, values);
  if (!result.rows[0]) throw new ApiError(404, "Cliente no encontrado");
  res.json(result.rows[0]);
}));

// ── Estado de Cuenta de clientes (Campo) ─────────────────────────────────────
// Lista: cada cliente con debe (Σ servicios), haber (Σ abonos) y saldo (todo el
// histórico = saldo pendiente real). Filtros: q (nombre/identificación), estado.
campoRouter.get("/clientes/estado-cuenta", asyncRoute(async (req, res) => {
  const q = z.object({
    q: z.string().optional(),
    estado: z.enum(["al_dia", "pendiente"]).optional()
  }).parse(req.query);
  const rows = (await pool.query(
    `WITH serv AS (
       SELECT cliente_id, SUM(valor)::float AS debe, COUNT(*)::int AS servicios
       FROM campo_servicios GROUP BY cliente_id
     ), ab AS (
       SELECT s.cliente_id, SUM(m.monto)::float AS haber
       FROM campo_movimientos m JOIN campo_servicios s ON s.id = m.servicio_id
       WHERE m.signo = 'entrada' GROUP BY s.cliente_id
     )
     SELECT c.id, c.nombre, c.identificacion, c.telefono, c.tipo,
            -- 👷 Quién le cosechó / le hizo el flete (de los partes cobrados con un servicio): para preguntarle quién es.
            (SELECT string_agg(DISTINCT trim(p.operador), ', ') FROM campo_partes p JOIN campo_servicios_saldo sv ON sv.id = p.servicio_id
              WHERE sv.cliente_id = c.id AND sv.saldo_pendiente > 0.005 AND NULLIF(trim(p.operador), '') IS NOT NULL) AS operadores,
            COALESCE(serv.debe, 0)::float AS debe,
            COALESCE(ab.haber, 0)::float AS haber,
            (COALESCE(serv.debe, 0) - COALESCE(ab.haber, 0))::float AS saldo,
            COALESCE(serv.servicios, 0)::int AS servicios
     FROM campo_clientes c
     LEFT JOIN serv ON serv.cliente_id = c.id
     LEFT JOIN ab ON ab.cliente_id = c.id
     ORDER BY saldo DESC, c.nombre`
  )).rows;
  const term = q.q?.trim().toLowerCase();
  let out = rows;
  if (term) out = out.filter((r) => r.nombre.toLowerCase().includes(term) || (r.identificacion ?? "").toLowerCase().includes(term));
  if (q.estado === "al_dia") out = out.filter((r) => r.saldo <= 0.005);
  if (q.estado === "pendiente") out = out.filter((r) => r.saldo > 0.005);
  const totalPendiente = out.reduce((s, r) => s + (r.saldo > 0 ? r.saldo : 0), 0);
  res.json({ clientes: out, total_pendiente: Math.round(totalPendiente * 100) / 100 });
}));

// Detalle: línea de tiempo del cliente (servicios = Debe, abonos = Haber) con
// saldo corrido. Rango opcional from/to: se incluye un SALDO ANTERIOR (apertura)
// con el neto previo a `from`, para que el corrido del período sea correcto.
campoRouter.get("/clientes/:id/estado-cuenta", asyncRoute(async (req, res) => {
  const q = z.object({ from: fechaSchema.optional(), to: fechaSchema.optional() }).parse(req.query);
  const from = q.from ?? "1900-01-01";
  const to = q.to ?? hoyEc();
  const cli = (await pool.query("SELECT id, nombre, identificacion, tipo FROM campo_clientes WHERE id = $1", [req.params.id])).rows[0];
  if (!cli) throw new ApiError(404, "Cliente no encontrado");

  // Saldo de apertura = (servicios − abonos) con fecha < from.
  const apertura = (await pool.query(
    `SELECT (
       COALESCE((SELECT SUM(valor) FROM campo_servicios WHERE cliente_id = $1 AND fecha < $2), 0)
       - COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m JOIN campo_servicios s ON s.id = m.servicio_id
                   WHERE s.cliente_id = $1 AND m.signo = 'entrada' AND m.fecha < $2), 0)
     )::float AS saldo`,
    [req.params.id, from]
  )).rows[0].saldo;

  // Servicios (Debe) y abonos (Haber) del rango, unificados y ordenados.
  const movs = (await pool.query(
    `SELECT * FROM (
       SELECT s.fecha, s.created_at, 'servicio' AS clase,
              COALESCE(NULLIF(trim(s.notas), ''),
                       CASE WHEN s.tipo = 'cosecha' THEN 'Servicio de cosechadora' ELSE 'Servicio de flete' END) AS detalle,
              a.nombre AS maquina, s.qq::float AS qq, s.precio_unitario::float AS precio_unitario,
              s.valor::float AS debe, 0::float AS haber, NULL::text AS cuenta,
              (SELECT string_agg(DISTINCT trim(p.operador), ', ') FROM campo_partes p
                WHERE p.servicio_id = s.id AND NULLIF(trim(p.operador), '') IS NOT NULL) AS operador
       FROM campo_servicios s JOIN campo_activos a ON a.id = s.activo_id
       WHERE s.cliente_id = $1 AND s.fecha BETWEEN $2 AND $3
       UNION ALL
       SELECT m.fecha, m.created_at, 'abono' AS clase,
              COALESCE(m.concepto, 'Abono') AS detalle,
              NULL AS maquina, NULL::float AS qq, NULL::float AS precio_unitario,
              0::float AS debe, m.monto::float AS haber, ct.nombre AS cuenta, NULL::text AS operador
       FROM campo_movimientos m
         JOIN campo_servicios s ON s.id = m.servicio_id
         JOIN campo_cuentas ct ON ct.id = m.cuenta_id
       WHERE s.cliente_id = $1 AND m.signo = 'entrada' AND m.fecha BETWEEN $2 AND $3
     ) t ORDER BY t.fecha, t.created_at`,
    [req.params.id, from, to]
  )).rows;

  let saldo = Number(apertura);
  const lineas = movs.map((m) => {
    saldo = Math.round((saldo + m.debe - m.haber) * 100) / 100;
    return { ...m, saldo };
  });
  const totalDebe = Math.round(movs.reduce((s, m) => s + m.debe, 0) * 100) / 100;
  const totalHaber = Math.round(movs.reduce((s, m) => s + m.haber, 0) * 100) / 100;
  res.json({
    cliente: cli, periodo: { from, to },
    saldo_apertura: Math.round(Number(apertura) * 100) / 100,
    lineas, total_debe: totalDebe, total_haber: totalHaber,
    saldo_final: Math.round((Number(apertura) + totalDebe - totalHaber) * 100) / 100
  });
}));

// ── Servicios (cobrado / saldo_pendiente / estado DERIVADOS) ─────────────────
// FUENTE ÚNICA: la vista campo_servicios_saldo (misma fórmula que el reporte).
// Aquí solo se le agregan los nombres de cliente y activo.
const SERVICIO_SELECT = `
  s.id, s.fecha, s.cliente_id, s.activo_id, s.tipo, s.qq, s.precio_unitario, s.valor, s.notas, s.created_at,
  cl.nombre AS cliente_nombre, cl.tipo AS cliente_tipo,
  a.nombre AS activo_nombre, a.tipo AS activo_tipo,
  s.cobrado::float AS cobrado,
  s.saldo_pendiente::float AS saldo_pendiente,
  s.estado AS estado,
  (SELECT string_agg(DISTINCT trim(p.operador), ', ') FROM campo_partes p
                WHERE p.servicio_id = s.id AND NULLIF(trim(p.operador), '') IS NOT NULL) AS operador`;

const SERVICIO_FROM = `
  FROM campo_servicios_saldo s
  JOIN campo_clientes cl ON cl.id = s.cliente_id
  JOIN campo_activos a ON a.id = s.activo_id`;

campoRouter.get("/servicios", asyncRoute(async (req, res) => {
  const q = z.object({
    from: fechaSchema.optional(),
    to: fechaSchema.optional(),
    estado: z.enum(["pendiente", "abonado", "pagado"]).optional(),
    cliente_id: z.string().uuid().optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conds.push(`s.fecha >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`s.fecha <= $${params.length}`); }
  if (q.cliente_id) { params.push(q.cliente_id); conds.push(`s.cliente_id = $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = (await pool.query(
    `SELECT ${SERVICIO_SELECT} ${SERVICIO_FROM} ${where} ORDER BY s.fecha DESC, s.created_at DESC LIMIT 500`,
    params
  )).rows;
  // El estado se calcula en SQL; el filtro por estado se aplica sobre el derivado.
  res.json(q.estado ? rows.filter((r) => r.estado === q.estado) : rows);
}));

campoRouter.get("/servicios/:id", asyncRoute(async (req, res) => {
  const svc = await pool.query(
    `SELECT ${SERVICIO_SELECT} ${SERVICIO_FROM} WHERE s.id = $1`,
    [req.params.id]
  );
  if (!svc.rows[0]) throw new ApiError(404, "Servicio no encontrado");
  // Abonos (movimientos entrada) del servicio, para ver el detalle del cobro.
  const abonos = await pool.query(
    `SELECT m.id, m.fecha, m.monto, m.concepto, m.cuenta_id, c.nombre AS cuenta_nombre
     FROM campo_movimientos m JOIN campo_cuentas c ON c.id = m.cuenta_id
     WHERE m.servicio_id = $1 AND m.signo = 'entrada'
     ORDER BY m.fecha, m.created_at`,
    [req.params.id]
  );
  res.json({ ...svc.rows[0], abonos: abonos.rows });
}));

campoRouter.post("/servicios", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    cliente_id: z.string().uuid(),
    activo_id: z.string().uuid(),
    tipo: z.enum(["cosecha", "flete"]),
    qq: z.number().positive().nullable().optional(),
    precio_unitario: z.number().positive().nullable().optional(),
    valor: z.number().nonnegative().optional(),
    notas: z.string().max(400).optional(),
    // Opcional: crear el servicio DESDE un Parte Diario pendiente (lo liquida).
    parte_id: z.string().uuid().optional()
  }).parse(req.body);

  // Regla del valor: con qq y precio_unitario se calcula; si no, se ingresa a mano.
  let valor = body.valor;
  if (body.qq != null && body.precio_unitario != null) {
    valor = Math.round(body.qq * body.precio_unitario * 100) / 100;
  }
  if (valor == null || !(valor >= 0)) {
    throw new ApiError(400, "Indica el valor del servicio, o el QQ y el precio unitario para calcularlo.");
  }

  const cli = await pool.query("SELECT 1 FROM campo_clientes WHERE id = $1", [body.cliente_id]);
  if (!cli.rowCount) throw new ApiError(404, "Cliente no encontrado");
  const act = await pool.query("SELECT 1 FROM campo_activos WHERE id = $1", [body.activo_id]);
  if (!act.rowCount) throw new ApiError(404, "Activo (cosechadora/transporte) no encontrado");

  const insertSvc = (client: { query: typeof pool.query }) => client.query(
    `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, qq, precio_unitario, valor, notas, created_by)
     VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [body.fecha ?? null, body.cliente_id, body.activo_id, body.tipo,
     body.qq ?? null, body.precio_unitario ?? null, valor, body.notas?.trim() || null, userId(req)]
  );

  // Registro manual (sin parte): comportamiento habitual.
  if (!body.parte_id) {
    const result = await insertSvc(pool);
    res.status(201).json(result.rows[0]);
    return;
  }

  // Importar/liquidar un Parte Diario: transacción atómica con lock. Verifica que
  // el parte siga 'por_cobrar', crea el servicio y marca el parte 'cobrado'
  // enlazándolo (misma semántica que POST /partes/:id/cobrar).
  const row = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT estado FROM campo_partes WHERE id = $1 FOR UPDATE", [body.parte_id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.estado !== "por_cobrar") throw new ApiError(409, "El parte ya fue liquidado (tiene un cobro generado).");
    const svc = (await insertSvc(client)).rows[0];
    await client.query("UPDATE campo_partes SET estado = 'cobrado', servicio_id = $2 WHERE id = $1", [body.parte_id, svc.id]);
    return svc;
  });
  res.status(201).json(row);
}));

// ── Movimientos de caja (gastos, cobros/abonos, entradas/salidas) ────────────
campoRouter.get("/movimientos", asyncRoute(async (req, res) => {
  const q = z.object({
    from: fechaSchema.optional(),
    to: fechaSchema.optional(),
    cuenta_id: z.string().uuid().optional(),
    signo: z.enum(["entrada", "salida"]).optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conds.push(`m.fecha >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`m.fecha <= $${params.length}`); }
  if (q.cuenta_id) { params.push(q.cuenta_id); conds.push(`m.cuenta_id = $${params.length}`); }
  if (q.signo) { params.push(q.signo); conds.push(`m.signo = $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const result = await pool.query(
    `SELECT m.id, m.fecha, m.cuenta_id, m.signo, m.monto, m.concepto, m.proveedor,
            m.categoria_id, m.activo_id, m.servicio_id, m.created_at,
            c.nombre AS cuenta_nombre, cat.nombre AS categoria_nombre, a.nombre AS activo_nombre
     FROM campo_movimientos m
     JOIN campo_cuentas c ON c.id = m.cuenta_id
     LEFT JOIN campo_categorias_gasto cat ON cat.id = m.categoria_id
     LEFT JOIN campo_activos a ON a.id = m.activo_id
     ${where}
     ORDER BY m.fecha DESC, m.created_at DESC
     LIMIT 500`,
    params
  );
  const notas = await comprobantesDe(result.rows.map((r) => r.id));
  res.json(result.rows.map((r) => ({ ...r, comprobante_url: notas.get(r.id) ?? null })));
}));

campoRouter.post("/movimientos", asyncRoute(async (req, res) => {
  const parsed = z.object({
    fecha: fechaSchema.optional(),
    // Obligatoria salvo en un egreso A CRÉDITO (no sale de ninguna cuenta).
    cuenta_id: z.string().uuid().optional(),
    signo: z.enum(["entrada", "salida"]),
    monto: z.number().positive().transform((n) => Math.round(n * 100) / 100),
    concepto: z.string().max(400).optional(),
    categoria_id: z.string().uuid().nullable().optional(),
    activo_id: z.string().uuid().nullable().optional(),
    servicio_id: z.string().uuid().nullable().optional(),
    // Fondos por rendir: marca el egreso como anticipo pendiente de rendición.
    es_anticipo: z.boolean().optional(),
    // Proveedor del egreso y modalidad: CONTADO (sale de la cuenta, lo de
    // siempre) o CREDITO (CxP de Transporte al proveedor; no toca las cuentas).
    proveedor: z.string().trim().max(160).optional(),
    modalidad_pago: z.enum(["CONTADO", "CREDITO"]).optional().default("CONTADO"),
    vence: fechaSchema.optional(),
    // Desgaste de la máquina al momento del gasto (DIESEL, GASOLINA…): horómetro
    // (HORAS) o kilometraje (KM). Opcional; base de cálculos de rendimiento.
    lectura: z.number().nonnegative().max(100_000_000).nullable().optional(),
    unidad_lectura: z.enum(["KM", "HORAS"]).nullable().optional()
  }).superRefine((v, ctx) => {
    if (v.lectura == null) return;
    if (!v.unidad_lectura) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unidad_lectura"], message: "Indica si la lectura está en KM u HORAS" });
    if (!v.activo_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lectura"], message: "El horómetro / kilometraje necesita la máquina o vehículo" });
    if (v.signo !== "salida") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lectura"], message: "Solo un egreso lleva horómetro / kilometraje" });
  }).parse(req.body);
  const lectura = parsed.lectura ?? null;
  const unidadLectura = lectura != null ? parsed.unidad_lectura ?? null : null;

  // ── A CRÉDITO: nace una Cuenta por Pagar de Transporte al proveedor.
  if (parsed.modalidad_pago === "CREDITO") {
    if (parsed.signo !== "salida" || parsed.servicio_id) throw new ApiError(400, "Solo un egreso (gasto) puede registrarse a crédito.");
    if (parsed.es_anticipo) throw new ApiError(400, "Un anticipo por rendir sale de caja: no puede ser a crédito.");
    const proveedor = (parsed.proveedor ?? "").trim();
    if (proveedor.length < 2) throw new ApiError(400, "Para un egreso a crédito indica el proveedor.");
    let catNombre: string | null = null;
    if (parsed.categoria_id) {
      const cat = await pool.query("SELECT nombre FROM campo_categorias_gasto WHERE id = $1", [parsed.categoria_id]);
      if (!cat.rowCount) throw new ApiError(404, "Categoría de gasto no encontrada");
      catNombre = cat.rows[0].nombre;
    }
    const concepto = [catNombre, parsed.concepto?.trim()].filter(Boolean).join(" · ") || null;
    const nuevo = (await pool.query(
      `INSERT INTO campo_cxp (fecha, acreedor, concepto, monto, created_by, categoria_id, activo_id, vence, origen, lectura, unidad_lectura, cliente_id)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2::text, $3, $4, $5, $6, $7, $8, 'EGRESO_CREDITO', $9, $10,
               (SELECT id FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($2::text)) LIMIT 1)) RETURNING id`,
      [parsed.fecha ?? null, proveedor.toUpperCase(), concepto, parsed.monto, userId(req),
       parsed.categoria_id ?? null, parsed.activo_id ?? null, parsed.vence ?? null, lectura, unidadLectura]
    )).rows[0];
    const cxp = (await pool.query(`${CXP_SELECT} WHERE c.id = $1`, [nuevo.id])).rows[0];
    res.status(201).json({ credito: true, cxp });
    return;
  }
  if (!parsed.cuenta_id) throw new ApiError(400, "Elige la cuenta de la que sale o entra el dinero.");
  const body = { ...parsed, cuenta_id: parsed.cuenta_id };

  // Un anticipo (vale por rendir) es SIEMPRE un egreso suelto (no un abono).
  if (body.es_anticipo && (body.signo !== "salida" || body.servicio_id)) {
    throw new ApiError(400, "Un anticipo por rendir debe ser un egreso (salida), no un abono de servicio.");
  }
  const estado = body.es_anticipo ? "PENDIENTE_RENDICION" : null;

  const cta = await pool.query("SELECT nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id]);
  if (!cta.rowCount) throw new ApiError(404, "Cuenta no encontrada");
  if (cta.rows[0].nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);
  // Integridad: si el movimiento es sobre CAJA, exige una sesión de caja abierta.
  await requireCajaAbierta([body.cuenta_id]);
  if (body.categoria_id) {
    const cat = await pool.query("SELECT 1 FROM campo_categorias_gasto WHERE id = $1", [body.categoria_id]);
    if (!cat.rowCount) throw new ApiError(404, "Categoría de gasto no encontrada");
  }

  // El abono/cobro de un servicio se valida DENTRO de una transacción con lock
  // sobre el servicio: se toma el saldo pendiente y se rechaza el sobrepago
  // (422). El FOR UPDATE evita la carrera de dos abonos simultáneos que juntos
  // superarían el saldo. Un movimiento suelto (sin servicio) no necesita lock.
  const insert = async (client: { query: typeof pool.query }) => (await client.query(
    `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id, servicio_id, estado, created_by, proveedor, lectura, unidad_lectura)
     VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING *`,
    [body.fecha ?? null, body.cuenta_id, body.signo, body.monto, body.concepto?.trim() || null,
     body.categoria_id ?? null, body.activo_id ?? null, body.servicio_id ?? null, estado, userId(req),
     body.signo === "salida" ? (body.proveedor?.trim().toUpperCase() || null) : null, lectura, unidadLectura]
  )).rows[0];

  if (!body.servicio_id) {
    const row = await inTransaction(async (client) => {
      if (body.signo === "salida") await requireSaldoCajaDisponible(client, body.cuenta_id, body.monto);
      return insert(client);
    });
    res.status(201).json(row);
    return;
  }

  if (body.signo !== "entrada") throw new ApiError(400, "El cobro de un servicio debe ser una entrada.");
  const row = await inTransaction(async (client) => {
    // Lock de la fila base para serializar dos abonos simultáneos…
    const svc = await client.query("SELECT 1 FROM campo_servicios WHERE id = $1 FOR UPDATE", [body.servicio_id]);
    if (!svc.rowCount) throw new ApiError(404, "Servicio no encontrado");
    // …y el saldo sale de la MISMA fuente que el reporte (la vista).
    const saldo = Number((await client.query(
      "SELECT saldo_pendiente FROM campo_servicios_saldo WHERE id = $1", [body.servicio_id]
    )).rows[0].saldo_pendiente);
    if (body.monto > saldo + 0.005) {
      throw new ApiError(422, `El abono (${body.monto.toFixed(2)}) supera el saldo pendiente (${saldo.toFixed(2)}) del servicio.`);
    }
    return insert(client);
  });
  res.status(201).json(row);
}));

// Última lectura (horómetro / kilometraje) registrada de una máquina: la del
// egreso, crédito o mantenimiento más reciente que la trajo. El formulario de
// egreso la muestra como referencia y avisa si la nueva es menor.
campoRouter.get("/lecturas/ultima", asyncRoute(async (req, res) => {
  const q = z.object({ activo_id: z.string().uuid() }).parse(req.query);
  const r = await pool.query(
    `SELECT lectura::float AS lectura, unidad_lectura, to_char(fecha, 'YYYY-MM-DD') AS fecha, origen FROM (
       SELECT m.lectura, m.unidad_lectura, m.fecha, m.created_at, 'egreso' AS origen
         FROM campo_movimientos m
        WHERE m.activo_id = $1 AND m.lectura IS NOT NULL AND m.reversado_at IS NULL
       UNION ALL
       SELECT c.lectura, c.unidad_lectura, c.fecha, c.created_at, 'credito'
         FROM campo_cxp c
        WHERE c.activo_id = $1 AND c.lectura IS NOT NULL
       UNION ALL
       SELECT mt.lectura, mt.unidad_lectura, mt.fecha, mt.created_at, 'mantenimiento'
         FROM campo_mantenimientos mt
        WHERE mt.activo_id = $1 AND mt.lectura IS NOT NULL AND mt.anulado_at IS NULL
     ) x
     ORDER BY fecha DESC, created_at DESC
     LIMIT 1`,
    [q.activo_id]
  );
  res.json(r.rows[0] ?? null);
}));

// ── Hoja de vida de flota ──────────────────────────────────────────────────
// Un mantenimiento con costo crea su egreso y su ficha tecnica en la misma
// transaccion. Si una de las dos inserciones falla, no queda informacion a
// medias. Los mantenimientos sin costo sirven para inspecciones y controles.
campoRouter.get("/mantenimientos", asyncRoute(async (req, res) => {
  const q = z.object({
    activo_id: z.string().uuid().optional(),
    from: fechaSchema.optional(),
    to: fechaSchema.optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (q.activo_id) { params.push(q.activo_id); conds.push(`mt.activo_id = $${params.length}`); }
  if (q.from) { params.push(q.from); conds.push(`mt.fecha >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`mt.fecha <= $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = (await pool.query(
    `SELECT mt.id, mt.fecha, mt.activo_id, a.nombre AS activo_nombre,
            a.tipo AS activo_tipo, a.placa_codigo, mt.tipo, mt.componente,
            mt.detalle, mt.lectura::float AS lectura, mt.unidad_lectura,
            mt.proxima_fecha, mt.proxima_lectura::float AS proxima_lectura,
            mt.proveedor, mt.factura, mt.costo::float AS costo,
            mt.cuenta_id, c.nombre AS cuenta_nombre, mt.movimiento_id,
            mt.observaciones, mt.anulado_at, mt.created_at, u.name AS creado_por, mt.nota_id,
            CASE
              WHEN mt.anulado_at IS NOT NULL THEN 'ANULADO'
              WHEN mt.proxima_fecha IS NULL THEN 'SIN_PROGRAMAR'
              WHEN mt.proxima_fecha < CURRENT_DATE THEN 'VENCIDO'
              WHEN mt.proxima_fecha <= CURRENT_DATE + 30 THEN 'PROXIMO'
              ELSE 'PROGRAMADO'
            END AS estado_proximo
       FROM campo_mantenimientos mt
       JOIN campo_activos a ON a.id = mt.activo_id
       LEFT JOIN campo_cuentas c ON c.id = mt.cuenta_id
       LEFT JOIN users u ON u.id = mt.created_by
       ${where}
      ORDER BY mt.fecha DESC, mt.created_at DESC
      LIMIT 1000`,
    params
  )).rows;
  const notas = await comprobantesDe(rows.flatMap((r) => [r.id, r.nota_id]));
  res.json(rows.map((r) => ({ ...r, comprobante_url: notas.get(r.id) ?? (r.nota_id ? notas.get(r.nota_id) : undefined) ?? null })));
}));

campoRouter.post("/mantenimientos", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    activo_id: z.string().uuid(),
    tipo: z.enum(["CAMBIO_ACEITE", "PREVENTIVO", "CORRECTIVO", "REPUESTO", "LLANTAS", "INSPECCION", "OTRO"]),
    componente: z.string().trim().max(180).nullable().optional(),
    detalle: z.string().trim().min(2).max(1000),
    lectura: z.number().nonnegative().nullable().optional(),
    unidad_lectura: z.enum(["KM", "HORAS"]).nullable().optional(),
    proxima_fecha: fechaSchema.nullable().optional(),
    proxima_lectura: z.number().nonnegative().nullable().optional(),
    proveedor: z.string().trim().max(180).nullable().optional(),
    factura: z.string().trim().max(80).nullable().optional(),
    costo: z.number().nonnegative().default(0),
    cuenta_id: z.string().uuid().nullable().optional(),
    observaciones: z.string().trim().max(1000).nullable().optional()
  }).superRefine((v, ctx) => {
    if (v.lectura != null && !v.unidad_lectura) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unidad_lectura"], message: "Indica si la lectura esta en KM u HORAS" });
    }
    if (v.proxima_lectura != null && !v.unidad_lectura) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unidad_lectura"], message: "Indica la unidad de la proxima lectura" });
    }
    if (v.costo > 0 && !v.cuenta_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cuenta_id"], message: "Elige la cuenta de donde se pago el mantenimiento" });
    }
    if (v.costo === 0 && v.cuenta_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cuenta_id"], message: "No elijas cuenta cuando el mantenimiento no tiene costo" });
    }
  }).parse(req.body);

  const row = await inTransaction(async (client) => {
    const activo = (await client.query(
      "SELECT id, nombre, tipo FROM campo_activos WHERE id = $1",
      [body.activo_id]
    )).rows[0];
    if (!activo) throw new ApiError(404, "Maquina o vehiculo no encontrado");

    let movimientoId: string | null = null;
    if (body.costo > 0) {
      const cuenta = (await client.query(
        "SELECT id, nombre FROM campo_cuentas WHERE id = $1",
        [body.cuenta_id]
      )).rows[0];
      if (!cuenta) throw new ApiError(404, "Cuenta no encontrada");
      if (cuenta.nombre === "CRUCE PILADORA") {
        throw new ApiError(400, "CRUCE PILADORA no es una cuenta de pago de mantenimiento");
      }
      await requireCajaAbierta([body.cuenta_id!], client);
      await requireSaldoCajaDisponible(client, body.cuenta_id!, body.costo);
      const categoria = (await client.query(
        `INSERT INTO campo_categorias_gasto (nombre) VALUES ('REPARACION_MANT')
         ON CONFLICT (nombre) DO UPDATE SET nombre = EXCLUDED.nombre
         RETURNING id`
      )).rows[0];
      const movimiento = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id, naturaleza, created_by)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, 'salida', $3, $4, $5, $6, 'mantenimiento_flota', $7)
         RETURNING id`,
        [body.fecha ?? null, body.cuenta_id, body.costo, body.detalle,
         categoria.id, body.activo_id, userId(req)]
      )).rows[0];
      movimientoId = movimiento.id;
    }

    const mantenimiento = (await client.query(
      `INSERT INTO campo_mantenimientos
         (fecha, activo_id, tipo, componente, detalle, lectura, unidad_lectura,
          proxima_fecha, proxima_lectura, proveedor, factura, costo, cuenta_id,
          movimiento_id, observaciones, created_by)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7,
               $8, $9, $10, $11, $12, $13, $14, $15, $16)
       RETURNING *`,
      [body.fecha ?? null, body.activo_id, body.tipo, body.componente || null,
       body.detalle, body.lectura ?? null, body.unidad_lectura ?? null,
       body.proxima_fecha || null, body.proxima_lectura ?? null,
       body.proveedor || null, body.factura || null, body.costo,
       body.costo > 0 ? body.cuenta_id : null, movimientoId,
       body.observaciones || null, userId(req)]
    )).rows[0];
    // Reutiliza el historial oficial que ya existe en Caja principal. No crea
    // otro movimiento de caja: el egreso de Campo ya se registro arriba.
    await client.query(
      `INSERT INTO equipment_maintenance
         (equipment_id, area, section, maquina, maintenance_type, description,
          provider, invoice_number, amount, created_by, created_at,
          work_done, next_maintenance_date, status, campo_mantenimiento_id)
       VALUES (NULL, 'TRANSPORTE Y COSECHADORA', $1, $2, $3, $4,
               $5, $6, $7, $8,
               ((COALESCE($9::date, CURRENT_DATE) + TIME '12:00') AT TIME ZONE 'America/Guayaquil'),
               $4, $10, 'COMPLETADO', $11)
       ON CONFLICT (campo_mantenimiento_id)
       WHERE campo_mantenimiento_id IS NOT NULL DO NOTHING`,
      [activo.tipo, activo.nombre, body.tipo, body.detalle,
       body.proveedor || null, body.factura || null, body.costo, userId(req),
       body.fecha ?? null, body.proxima_fecha || null, mantenimiento.id]
    );
    return mantenimiento;
  });
  res.status(201).json(row);
}));

// 🧾 Nota del taller con varios renglones (2026-10-26): repuestos y mano de obra de una misma nota de venta. Cada
// renglón entra a la hoja de vida de la máquina; de la caja sale UN solo egreso por el total (contado) o queda UNA
// Cuenta por Pagar al taller (crédito). Todo en una transacción.
campoRouter.post("/mantenimientos/nota", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    activo_id: z.string().uuid(),
    tipo: z.enum(["PREVENTIVO", "CORRECTIVO"]).default("CORRECTIVO"),
    proveedor: z.string().trim().max(160).optional(),
    factura: z.string().trim().max(80).optional(),
    lectura: z.number().nonnegative().max(100_000_000).nullable().optional(),
    unidad_lectura: z.enum(["KM", "HORAS"]).nullable().optional(),
    modalidad_pago: z.enum(["CONTADO", "CREDITO"]).default("CONTADO"),
    cuenta_id: z.string().uuid().optional(),
    vence: fechaSchema.optional(),
    observaciones: z.string().trim().max(600).optional(),
    lineas: z.array(z.object({
      cantidad: z.number().positive().max(100_000),
      descripcion: z.string().trim().min(2).max(180),
      clase: z.enum(["REPUESTO", "MANO_OBRA"]),
      valor: z.number().positive().max(10_000_000).transform((n) => Math.round(n * 100) / 100)
    })).min(1).max(40)
  }).superRefine((v, ctx) => {
    if (v.lectura != null && !v.unidad_lectura) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unidad_lectura"], message: "Indica si la lectura está en KM u HORAS" });
    if (v.modalidad_pago === "CONTADO" && !v.cuenta_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cuenta_id"], message: "Elige la cuenta de la que sale el pago" });
    if (v.modalidad_pago === "CREDITO" && (v.proveedor ?? "").trim().length < 2) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["proveedor"], message: "Para una nota a crédito indica el taller / proveedor" });
  }).parse(req.body);

  const total = Math.round(body.lineas.reduce((s, l) => s + l.valor, 0) * 100) / 100;
  const proveedor = (body.proveedor ?? "").trim().toUpperCase() || null;
  const lectura = body.lectura ?? null;
  const unidad = lectura != null ? body.unidad_lectura ?? null : null;
  const cant = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));
  const resumen = body.lineas.map((l) => `${cant(l.cantidad)} ${l.descripcion}`).join(", ");
  const encabezado = `Nota${body.factura ? ` N° ${body.factura}` : ""}${proveedor ? ` de ${proveedor}` : ""}`;

  const result = await inTransaction(async (client) => {
    const activo = (await client.query("SELECT id, nombre, tipo FROM campo_activos WHERE id = $1", [body.activo_id])).rows[0];
    if (!activo) throw new ApiError(404, "Máquina o vehículo no encontrado");
    const categoria = (await client.query(
      `INSERT INTO campo_categorias_gasto (nombre) VALUES ('REPARACION_MANT')
       ON CONFLICT (nombre) DO UPDATE SET nombre = EXCLUDED.nombre RETURNING id`
    )).rows[0];
    const concepto = `${encabezado} · ${activo.nombre}: ${resumen}`.slice(0, 400);

    let movimientoId: string | null = null;
    let cxpId: string | null = null;
    let cuentaId: string | null = null;
    if (body.modalidad_pago === "CONTADO") {
      const cuenta = (await client.query("SELECT id, nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id])).rows[0];
      if (!cuenta) throw new ApiError(404, "Cuenta no encontrada");
      if (cuenta.nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);
      await requireCajaAbierta([cuenta.id], client);
      await requireSaldoCajaDisponible(client, cuenta.id, total);
      cuentaId = cuenta.id;
      movimientoId = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id, naturaleza, created_by, proveedor, lectura, unidad_lectura)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, 'salida', $3, $4, $5, $6, 'mantenimiento_flota', $7, $8, $9, $10)
         RETURNING id`,
        [body.fecha ?? null, cuenta.id, total, concepto, categoria.id, activo.id, userId(req), proveedor, lectura, unidad]
      )).rows[0].id;
    } else {
      cxpId = (await client.query(
        `INSERT INTO campo_cxp (fecha, acreedor, concepto, monto, created_by, categoria_id, activo_id, vence, origen, lectura, unidad_lectura, cliente_id)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2::text, $3, $4, $5, $6, $7, $8, 'EGRESO_CREDITO', $9, $10,
                 (SELECT id FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($2::text)) LIMIT 1)) RETURNING id`,
        [body.fecha ?? null, proveedor, `REPARACION_MANT · ${concepto}`.slice(0, 400), total, userId(req), categoria.id, activo.id,
         body.vence ?? null, lectura, unidad]
      )).rows[0].id;
    }

    const notaId = (await client.query("SELECT gen_random_uuid() AS id")).rows[0].id as string;
    const observaciones = [`${encabezado} · total $${total.toFixed(2)}${body.modalidad_pago === "CREDITO" ? " (a crédito)" : ""}`, body.observaciones?.trim()]
      .filter(Boolean).join(" · ").slice(0, 1000);
    const renglones = [];
    for (const l of body.lineas) {
      const detalle = `${cant(l.cantidad)} × ${l.descripcion} (${l.clase === "MANO_OBRA" ? "mano de obra" : "repuesto"})`.slice(0, 1000);
      const mt = (await client.query(
        `INSERT INTO campo_mantenimientos
           (fecha, activo_id, tipo, componente, detalle, lectura, unidad_lectura, proveedor, factura, costo, cuenta_id,
            movimiento_id, cxp_id, observaciones, created_by, nota_id, clase)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING id, componente, detalle, costo::float AS costo, clase`,
        [body.fecha ?? null, activo.id, body.tipo, l.descripcion, detalle, lectura, unidad, proveedor, body.factura || null,
         l.valor, cuentaId, movimientoId, cxpId, observaciones, userId(req), notaId, l.clase]
      )).rows[0];
      await client.query(
        `INSERT INTO equipment_maintenance
           (equipment_id, area, section, maquina, maintenance_type, description, provider, invoice_number, amount, created_by,
            created_at, work_done, status, campo_mantenimiento_id)
         VALUES (NULL, 'TRANSPORTE Y COSECHADORA', $1, $2, $3, $4, $5, $6, $7, $8,
                 ((COALESCE($9::date, CURRENT_DATE) + TIME '12:00') AT TIME ZONE 'America/Guayaquil'), $4, 'COMPLETADO', $10)
         ON CONFLICT (campo_mantenimiento_id) WHERE campo_mantenimiento_id IS NOT NULL DO NOTHING`,
        [activo.tipo, activo.nombre, body.tipo, detalle, proveedor, body.factura || null, l.valor, userId(req), body.fecha ?? null, mt.id]
      );
      renglones.push(mt);
    }
    return { nota_id: notaId, total, renglones, movimiento_id: movimientoId, cxp_id: cxpId, credito: body.modalidad_pago === "CREDITO" };
  });
  res.status(201).json(result);
}));

// Reversion contable: conserva el original y crea un movimiento opuesto. Solo
// aplica a movimientos manuales y mantenimientos. Los registros ligados a
// servicios, nomina, CxP, vales, transferencias o cierres tienen flujos propios
// y se bloquean para no desajustar sus modulos de origen.
campoRouter.post("/movimientos/:id/reversar", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(5).max(400) }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const mov = (await client.query(
      `SELECT m.*, c.nombre AS cuenta_nombre
         FROM campo_movimientos m
         JOIN campo_cuentas c ON c.id = m.cuenta_id
        WHERE m.id = $1
        FOR UPDATE OF m`,
      [req.params.id]
    )).rows[0];
    if (!mov) throw new ApiError(404, "Movimiento no encontrado");
    if (mov.reversado_at) throw new ApiError(409, "Este movimiento ya fue reversado");
    if (mov.movimiento_origen_id) throw new ApiError(409, "Una reversion no puede volver a reversarse");

    const naturalezaPermitida = mov.naturaleza === "operativo" || mov.naturaleza === "mantenimiento_flota";
    const tieneVinculos = mov.servicio_id || mov.cxp_id || mov.vale_id || mov.par_id || mov.caja_sesion_id || mov.estado;
    if (!naturalezaPermitida || tieneVinculos || mov.cuenta_nombre === "CRUCE PILADORA") {
      throw new ApiError(409, "Este movimiento pertenece a otro proceso y debe corregirse desde su modulo de origen");
    }

    await requireCajaAbierta([mov.cuenta_id], client);
    const signo = mov.signo === "entrada" ? "salida" : "entrada";
    const naturalezaReversion = mov.signo === "salida" ? "reversion_gasto" : "reversion_ingreso";
    if (signo === "salida") await requireSaldoCajaDisponible(client, mov.cuenta_id, Number(mov.monto));
    const uid = userId(req);
    const reversion = (await client.query(
      `INSERT INTO campo_movimientos
         (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id,
          naturaleza, movimiento_origen_id, motivo_reversion, created_by)
       VALUES (CURRENT_DATE, $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10)
       RETURNING *`,
      [mov.cuenta_id, signo, mov.monto,
       `Reversion: ${mov.concepto || "movimiento sin concepto"}`,
       mov.categoria_id, mov.activo_id, naturalezaReversion, mov.id, body.motivo, uid]
    )).rows[0];
    await client.query(
      "UPDATE campo_movimientos SET reversado_at = now(), reversado_por = $2 WHERE id = $1",
      [mov.id, uid]
    );
    await client.query(
      "UPDATE campo_mantenimientos SET anulado_at = now(), anulado_por = $2 WHERE movimiento_id = $1 AND anulado_at IS NULL",
      [mov.id, uid]
    );
    await client.query(
      `UPDATE equipment_maintenance em
          SET status = 'ANULADO'
         FROM campo_mantenimientos mt
        WHERE mt.movimiento_id = $1
          AND em.campo_mantenimiento_id = mt.id`,
      [mov.id]
    );
    return { original_id: mov.id, reversion };
  });
  res.status(201).json(result);
}));

// ✏️ Corregir en el mismo renglón del libro (sin reversar) un movimiento que no es de otro proceso: los mismos que se
// pueden reversar. La hoja de vida de la máquina cambia junto con él.
campoRouter.post("/movimientos/:id/corregir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema,
    cuenta_id: z.string().uuid(),
    monto: z.number().positive().max(10_000_000).transform((n) => Math.round(n * 100) / 100),
    concepto: z.string().trim().min(2).max(400),
    categoria_id: z.string().uuid().nullable(),
    activo_id: z.string().uuid().nullable(),
    proveedor: z.string().trim().max(160).nullable()
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const LEER = `SELECT m.*, m.monto::float AS valor, to_char(m.fecha, 'YYYY-MM-DD') AS dia, c.nombre AS cuenta, cat.nombre AS categoria, a.nombre AS maquina, a.tipo AS maquina_tipo
         FROM campo_movimientos m JOIN campo_cuentas c ON c.id = m.cuenta_id
         LEFT JOIN campo_categorias_gasto cat ON cat.id = m.categoria_id LEFT JOIN campo_activos a ON a.id = m.activo_id
        WHERE m.id = $1`;
    const mov = (await client.query(`${LEER} FOR UPDATE OF m`, [req.params.id])).rows[0];
    if (!mov) throw new ApiError(404, "Movimiento no encontrado");
    if (mov.reversado_at || mov.movimiento_origen_id) throw new ApiError(409, "Este movimiento ya fue reversado: no se corrige.");
    if (!["operativo", "mantenimiento_flota"].includes(mov.naturaleza) || mov.servicio_id || mov.cxp_id || mov.vale_id || mov.par_id || mov.caja_sesion_id || mov.estado || mov.cuenta === CUENTA_INTERNA_CRUCE) {
      throw new ApiError(409, "Este movimiento pertenece a otro proceso y debe corregirse desde su módulo de origen");
    }
    const hoy = (await client.query("SELECT to_char(now() AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS d")).rows[0].d as string;
    if (body.fecha > hoy) throw new ApiError(400, "La fecha no puede ser después de hoy.");
    const cuenta = (await client.query("SELECT nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id])).rows[0];
    if (!cuenta) throw new ApiError(404, "Cuenta no encontrada");
    if (cuenta.nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);

    const otraCuenta = body.cuenta_id !== mov.cuenta_id, otroMonto = Math.abs(body.monto - mov.valor) > 0.004;
    if ((otraCuenta || otroMonto) && (mov.cuenta === "CAJA" || cuenta.nombre === "CAJA")) {
      await requireCajaAbierta([mov.cuenta_id, body.cuenta_id], client);
      const yaCerrada = (await client.query(
        "SELECT 1 FROM campo_caja_sesiones s, campo_movimientos m WHERE m.id = $1 AND s.estado = 'CERRADA' AND s.fecha_cierre >= m.created_at LIMIT 1", [mov.id]
      )).rowCount;
      if (yaCerrada) throw new ApiError(409, "La caja de ese día ya se cerró y se contó: el valor y la cuenta ya no cambian. Usa ↩ Reversar y regístralo de nuevo.");
      // Lo que la corrección le quita de más a cada cuenta (una entrada que baja también quita).
      const efecto = (signo: string, monto: number) => (signo === "entrada" ? monto : -monto);
      const antes = efecto(mov.signo, mov.valor), ahora = efecto(mov.signo, body.monto);
      const quita = otraCuenta ? [[mov.cuenta_id, antes], [body.cuenta_id, -ahora]] as const : [[mov.cuenta_id, antes - ahora]] as const;
      for (const [cta, q] of quita) if (q > 0.004) await requireSaldoCajaDisponible(client, cta, Math.round(q * 100) / 100);
    }

    const fichas = (await client.query("SELECT id, detalle FROM campo_mantenimientos WHERE movimiento_id = $1 AND anulado_at IS NULL FOR UPDATE", [mov.id])).rows as Array<{ id: string; detalle: string }>;
    if (fichas.length && !body.activo_id) throw new ApiError(400, "Está en la hoja de vida de una máquina: elige la máquina.");
    if (fichas.length > 1 && otroMonto) throw new ApiError(409, "Es una nota del taller con varios renglones: para cambiar el valor usa ↩ Reversar y regístrala de nuevo.");

    await client.query(
      `UPDATE campo_movimientos SET fecha = $2, cuenta_id = $3, monto = $4, concepto = $5, categoria_id = $6, activo_id = $7, proveedor = $8 WHERE id = $1`,
      [mov.id, body.fecha, body.cuenta_id, body.monto, body.concepto, body.categoria_id, body.activo_id, body.proveedor?.toUpperCase() || null]
    );
    const nuevo = (await client.query(LEER, [mov.id])).rows[0];
    if (fichas.length) {
      const una = fichas.length === 1;
      const detalle = una && body.concepto !== mov.concepto ? body.concepto : null;
      const proveedor = (body.proveedor ?? "") !== (mov.proveedor ?? "") ? nuevo.proveedor : undefined;
      await client.query(
        `UPDATE campo_mantenimientos SET fecha = $2, activo_id = $3, cuenta_id = $4, costo = CASE WHEN $5::boolean THEN $6::numeric ELSE costo END,
                detalle = COALESCE($7, detalle), proveedor = CASE WHEN $8::boolean THEN $9 ELSE proveedor END
          WHERE movimiento_id = $1 AND anulado_at IS NULL`,
        [mov.id, body.fecha, body.activo_id, body.cuenta_id, una, body.monto, detalle, proveedor !== undefined, proveedor ?? null]
      );
      await client.query(
        `UPDATE equipment_maintenance em SET maquina = $2, section = $3, provider = mt.proveedor, amount = mt.costo, description = mt.detalle,
                work_done = CASE WHEN $4::boolean THEN mt.detalle ELSE em.work_done END,
                created_at = CASE WHEN $5::boolean THEN ((mt.fecha + TIME '12:00') AT TIME ZONE 'America/Guayaquil') ELSE em.created_at END
           FROM campo_mantenimientos mt WHERE mt.movimiento_id = $1 AND mt.anulado_at IS NULL AND em.campo_mantenimiento_id = mt.id`,
        [mov.id, nuevo.maquina, nuevo.maquina_tipo, detalle !== null, body.fecha !== mov.dia]
      );
    }
    const cambios = ([["fecha", mov.dia, nuevo.dia], ["concepto", mov.concepto, nuevo.concepto], ["valor", `$${mov.valor.toFixed(2)}`, `$${nuevo.valor.toFixed(2)}`],
      ["cuenta", mov.cuenta, nuevo.cuenta], ["categoría", mov.categoria, nuevo.categoria], ["máquina", mov.maquina, nuevo.maquina], ["proveedor", mov.proveedor, nuevo.proveedor]] as Array<[string, string | null, string | null]>)
      .filter(([, x, y]) => (x ?? "") !== (y ?? "")).map(([n, x, y]) => `${n}: ${x || "—"} → ${y || "—"}`);
    return { id: mov.id, cambios, concepto: mov.concepto as string | null };
  });
  res.locals.auditCorreccion = `✏️ Corrigió en Transporte «${result.concepto ?? "movimiento"}» · ${result.cambios.join(" · ") || "sin cambios"}`.slice(0, 900);
  res.json(result);
}));

// ── Fondos por rendir / Vales de anticipo ────────────────────────────────────
// Un vale es un egreso con estado 'PENDIENTE_RENDICION'. Al liquidarlo se compara
// lo entregado (monto del vale) con lo realmente gastado y se genera un ajuste.
const VALE_SELECT = `
  m.id, m.fecha, m.monto::float AS entregado, m.monto_rendido::float AS monto_rendido,
  m.concepto, m.estado, m.cuenta_id, c.nombre AS cuenta_nombre,
  m.categoria_id, cat.nombre AS categoria_nombre, m.activo_id, a.nombre AS activo_nombre
  FROM campo_movimientos m
  JOIN campo_cuentas c ON c.id = m.cuenta_id
  LEFT JOIN campo_categorias_gasto cat ON cat.id = m.categoria_id
  LEFT JOIN campo_activos a ON a.id = m.activo_id
  WHERE m.signo = 'salida' AND m.estado IN ('PENDIENTE_RENDICION', 'LIQUIDADO') AND m.reversado_at IS NULL`;

campoRouter.get("/movimientos/vales", asyncRoute(async (req, res) => {
  const q = z.object({ estado: z.enum(["PENDIENTE_RENDICION", "LIQUIDADO"]).optional() }).parse(req.query);
  const params: unknown[] = [];
  const cond = q.estado ? ` AND m.estado = $${(params.push(q.estado), params.length)}` : "";
  const rows = (await pool.query(
    `SELECT ${VALE_SELECT}${cond} ORDER BY (m.estado = 'PENDIENTE_RENDICION') DESC, m.fecha DESC, m.created_at DESC LIMIT 500`,
    params
  )).rows;
  res.json(rows);
}));

// Liquidar (rendir) un vale: se ingresa el monto REALMENTE gastado. Todo en una
// transacción con lock sobre el vale (evita doble rendición). El ajuste hereda
// cuenta/activo/categoría del vale para que la caja y el reporte por-máquina
// queden en el gasto REAL (ver netting de 'ajuste_vale' en /reportes/por-maquina).
campoRouter.post("/movimientos/:id/liquidar", asyncRoute(async (req, res) => {
  const body = z.object({
    monto_real: z.number().nonnegative(),
    fecha: fechaSchema.optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    const vale = (await client.query(
      "SELECT * FROM campo_movimientos WHERE id = $1 AND signo = 'salida' FOR UPDATE",
      [req.params.id]
    )).rows[0];
    if (!vale) throw new ApiError(404, "Vale no encontrado");
    if (vale.reversado_at) throw new ApiError(409, "Este vale fue anulado: ya no se puede rendir.");
    if (vale.estado !== "PENDIENTE_RENDICION") {
      throw new ApiError(409, "Este movimiento no es un vale pendiente de rendición.");
    }
    const entregado = Number(vale.monto);
    const real = body.monto_real;
    const diff = Math.round((entregado - real) * 100) / 100; // >0 = devuelve; <0 = reembolso

    let ajuste = null;
    if (Math.abs(diff) > 0.005) {
      const esDevolucion = diff > 0;                    // gastó menos → entra dinero
      const signo = esDevolucion ? "entrada" : "salida";
      const monto = Math.abs(diff);
      // La devolución o el reembolso mueven efectivo: con la caja cerrada no se puede (hay que abrirla primero).
      await requireCajaAbierta([vale.cuenta_id], client);
      if (signo === "salida") await requireSaldoCajaDisponible(client, vale.cuenta_id, monto);
      const concepto = esDevolucion
        ? `Devolución de saldo de vale${vale.concepto ? ` · ${vale.concepto}` : ""}`
        : `Reembolso adicional de vale${vale.concepto ? ` · ${vale.concepto}` : ""}`;
      ajuste = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id, naturaleza, vale_id, created_by)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, 'ajuste_vale', $8, $9)
         RETURNING *`,
        [body.fecha ?? null, vale.cuenta_id, signo, monto, concepto,
         vale.categoria_id, vale.activo_id, vale.id, userId(req)]
      )).rows[0];
    }

    const upd = (await client.query(
      "UPDATE campo_movimientos SET estado = 'LIQUIDADO', monto_rendido = $2 WHERE id = $1 RETURNING *",
      [vale.id, real]
    )).rows[0];

    return {
      vale: upd,
      entregado, monto_real: real,
      devolucion: diff > 0 ? diff : 0,
      reembolso: diff < 0 ? -diff : 0,
      ajuste
    };
  });
  res.status(201).json(result);
}));

// Anular un vale MAL ENTREGADO (monto o persona equivocados): el dinero vuelve a la cuenta con un contra-movimiento y el vale
// deja de aparecer en pendientes. Solo si sigue pendiente de rendir (uno ya rendido tiene su ajuste: se corrige rindiéndolo).
// La naturaleza 'reversion_vale' no cuenta como gasto ni ingreso en los reportes (un vale pendiente tampoco era gasto).
campoRouter.post("/movimientos/:id/anular-vale", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(5).max(400) }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const vale = (await client.query(
      "SELECT * FROM campo_movimientos WHERE id = $1 AND signo = 'salida' FOR UPDATE",
      [req.params.id]
    )).rows[0];
    if (!vale) throw new ApiError(404, "Vale no encontrado");
    if (vale.reversado_at) throw new ApiError(409, "Este vale ya fue anulado.");
    if (vale.estado !== "PENDIENTE_RENDICION") {
      throw new ApiError(409, "Solo se anula un vale que sigue pendiente de rendir. Si ya se rindió, no se puede anular: corrige con la rendición.");
    }
    await requireCajaAbierta([vale.cuenta_id], client);
    const uid = userId(req);
    const reversion = (await client.query(
      `INSERT INTO campo_movimientos
         (fecha, cuenta_id, signo, monto, concepto, categoria_id, activo_id, naturaleza, movimiento_origen_id, motivo_reversion, created_by)
       VALUES (CURRENT_DATE, $1, 'entrada', $2, $3, $4, $5, 'reversion_vale', $6, $7, $8)
       RETURNING id`,
      [vale.cuenta_id, vale.monto, `Anulación de vale${vale.concepto ? ` · ${vale.concepto}` : ""}`.slice(0, 400),
       vale.categoria_id, vale.activo_id, vale.id, body.motivo, uid]
    )).rows[0];
    await client.query("UPDATE campo_movimientos SET reversado_at = now(), reversado_por = $2 WHERE id = $1", [vale.id, uid]);
    return { ok: true, vale_id: vale.id, reversion_id: reversion.id, devuelto: Number(vale.monto) };
  });
  res.status(201).json(result);
}));

// ── Partes Diarios de Cosecha (reporte de operadores) ───────────────────────
// Registro diario por máquina (campo_activos). El estado del cobro es
// 'por_cobrar' por defecto.
async function liquidacionActivaDeParte(client: Q, parteId: string): Promise<{ liquidation_number: string } | null> {
  return (await client.query(
    `SELECT l.liquidation_number
       FROM liquidations l
      WHERE l.status <> 'CANCELLED'
        AND (
          EXISTS (
            SELECT 1 FROM liquidation_harvest_details d
             WHERE d.liquidation_id = l.id AND d.campo_parte_id = $1
          )
          OR EXISTS (
            SELECT 1 FROM campo_partes p
             WHERE p.id = $1
               AND p.origen_uid = 'weighing_ticket:' || l.weighing_ticket_id::text
               AND COALESCE((l.discount_breakdown->>'flete')::numeric, 0) > 0
          )
        )
      ORDER BY l.created_at DESC
      LIMIT 1`,
    [parteId]
  )).rows[0] ?? null;
}

campoRouter.get("/partes", asyncRoute(async (req, res) => {
  const q = z.object({
    from: fechaSchema.optional(), to: fechaSchema.optional(),
    activo_id: z.string().uuid().optional(),
    estado: z.enum(["por_cobrar", "cobrado"]).optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conds.push(`p.fecha >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`p.fecha <= $${params.length}`); }
  if (q.activo_id) { params.push(q.activo_id); conds.push(`p.activo_id = $${params.length}`); }
  if (q.estado) {
    params.push(q.estado);
    conds.push(`CASE WHEN liq.id IS NOT NULL THEN 'cobrado' ELSE p.estado END = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const result = await pool.query(
    `SELECT p.id, p.fecha, p.activo_id, p.operador, p.cliente, p.cliente_id, p.qq::float AS qq,
            p.observaciones,
            -- 🌾 Agricultor del arroz (el del parte o el del ticket de báscula que lo generó): se muestra en vez del nº de ticket.
            COALESCE(fp.full_name, ft.full_name) AS agricultor,
            CASE WHEN liq.id IS NOT NULL THEN 'cobrado' ELSE p.estado END AS estado,
            p.origen, p.created_at,
            COALESCE(c.tipo, CASE WHEN p.origen = 'bascula' THEN 'piladora' END) AS cliente_tipo,
            a.nombre AS activo_nombre, a.tipo AS activo_tipo, a.por_asignar,
            p.operador_pagado_at,
            p.servicio_id,
            sv.valor::float AS servicio_valor,
            sv.saldo_pendiente::float AS servicio_saldo,
            sv.estado AS servicio_estado,
            (liq.id IS NOT NULL) AS cobro_automatico,
            liq.id AS liquidacion_id,
            liq.liquidation_number AS liquidacion_numero,
            liq.accionista_nombre AS liquidacion_socio,
            liq.tipo_cobro AS liquidacion_tipo
     FROM campo_partes p
     JOIN campo_activos a ON a.id = p.activo_id
     LEFT JOIN campo_clientes c ON c.id = p.cliente_id
     LEFT JOIN campo_servicios_saldo sv ON sv.id = p.servicio_id
     LEFT JOIN farmers fp ON fp.id = p.farmer_id
     LEFT JOIN weighing_tickets wt ON p.origen_uid LIKE 'weighing_ticket:%' AND wt.id::text = substring(p.origen_uid FROM 17)
     LEFT JOIN farmers ft ON ft.id = wt.farmer_id
     LEFT JOIN LATERAL (
       SELECT l.id, l.liquidation_number, ac.name AS accionista_nombre,
              CASE WHEN EXISTS (
                SELECT 1 FROM liquidation_harvest_details d
                 WHERE d.liquidation_id = l.id AND d.campo_parte_id = p.id
              ) THEN 'cosechadora' ELSE 'flete' END AS tipo_cobro
         FROM liquidations l
         LEFT JOIN accionistas ac ON ac.id = l.accionista_id
        WHERE l.status <> 'CANCELLED'
          AND (
            EXISTS (
              SELECT 1 FROM liquidation_harvest_details d
               WHERE d.liquidation_id = l.id AND d.campo_parte_id = p.id
            )
            OR (
              p.origen_uid = 'weighing_ticket:' || l.weighing_ticket_id::text
              AND COALESCE((l.discount_breakdown->>'flete')::numeric, 0) > 0
            )
          )
        ORDER BY l.created_at DESC
        LIMIT 1
     ) liq ON true
     ${where}
     ORDER BY p.fecha DESC, p.created_at DESC
     LIMIT 500`,
    params
  );
  res.json(result.rows);
}));

// 🚜 Cosechas descontadas en una liquidación sin parte ingresado: falta ponerles máquina y operador.
campoRouter.get("/partes/por-asignar", asyncRoute(async (_req, res) => {
  const [pendientes, libres] = await Promise.all([
    cosechasPorAsignar(pool),
    // Partes ya ingresados y sin cobrar que podrían ser esa misma cosecha (para enlazarlos y no cobrarla dos veces).
    pool.query(
      `SELECT p.id, p.fecha::text AS fecha, p.qq::float AS qq, p.operador, a.nombre AS maquina, COALESCE(f.full_name, p.cliente) AS agricultor, p.farmer_id
         FROM campo_partes p JOIN campo_activos a ON a.id = p.activo_id LEFT JOIN farmers f ON f.id = p.farmer_id
        WHERE a.tipo = 'cosechadora' AND NOT a.por_asignar AND p.estado = 'por_cobrar' AND p.servicio_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM liquidation_harvest_details d WHERE d.campo_parte_id = p.id)
        ORDER BY p.fecha DESC LIMIT 200`
    )
  ]);
  res.json({ pendientes, libres: pendientes.length ? libres.rows : [] });
}));

campoRouter.post("/partes/:id/asignar", asyncRoute(async (req, res) => {
  const body = z.union([
    z.object({ parte_existente_id: z.string().uuid() }),
    z.object({ activo_id: z.string().uuid(), operador: z.string().max(140).nullable().optional(), fecha: fechaSchema.optional() })
  ]).parse(req.body);
  const id = z.string().uuid().parse(req.params.id);
  res.json(await inTransaction((client) => asignarCosecha(client, id, body)));
}));

// Generar el COBRO de un parte: crea un campo_servicio de cosecha o flete segun
// parte (qq × precio) y marca el parte 'cobrado' enlazándolo. El cliente (texto
// libre del parte) se resuelve/crea en campo_clientes (alta rápida). El cobro
// real (abonos/saldo) sigue con la maquinaria de servicios. Todo en 1 transacción
// con lock sobre el parte (evita doble cobro).
async function cobrarParte(client: Q, id: string, precio: { precio_unitario?: number; valor_viaje?: number }, creadoPor: string | null) {
  const parte = (await client.query(
    `SELECT p.*, a.tipo AS activo_tipo
     FROM campo_partes p JOIN campo_activos a ON a.id = p.activo_id
     WHERE p.id = $1 FOR UPDATE OF p`, [id]
  )).rows[0];
  if (!parte) throw new ApiError(404, "Parte no encontrado");
  const liquidacion = await liquidacionActivaDeParte(client, parte.id);
  if (liquidacion) {
    throw new ApiError(409, `Este parte ya fue cobrado en la liquidacion ${liquidacion.liquidation_number}.`);
  }
  if (parte.estado !== "por_cobrar") throw new ApiError(409, "Este parte ya tiene un cobro generado.");

  const nombre = String(parte.cliente).trim();
  const cliente = parte.cliente_id
    ? (await client.query("SELECT id, nombre, tipo FROM campo_clientes WHERE id = $1", [parte.cliente_id])).rows[0]
    : await resolverClienteParte(client, { cliente: nombre });
  if (!cliente) throw new ApiError(409, "El cliente enlazado al parte ya no existe.");

  const qq = Number(parte.qq);
  const tipoServicio = tipoServicioPorActivo(parte.activo_tipo);
  const tipoDetalle = tipoServicio === "cosecha" ? "cosecha" : "flete";
  const porViaje = precio.valor_viaje != null;
  if (porViaje && tipoServicio !== "flete") throw new ApiError(400, "Solo un flete se cobra por viaje.");
  const valor = porViaje ? Math.round((precio.valor_viaje as number) * 100) / 100 : Math.round(qq * (precio.precio_unitario as number) * 100) / 100;
  // Por viaje se guarda el precio equivalente por QQ (para reportes); el valor manda.
  const precioUnit = porViaje ? (qq > 0 ? Math.round((valor / qq) * 10000) / 10000 : null) : precio.precio_unitario;
  const servicio = (await client.query(
    `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, qq, precio_unitario, valor, notas, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [parte.fecha, cliente.id, parte.activo_id, tipoServicio, qq, precioUnit, valor,
     `Cobro de parte de ${tipoDetalle}${porViaje ? " por viaje" : ""} (${nombre})`, creadoPor]
  )).rows[0];

  const parteUpd = (await client.query(
    "UPDATE campo_partes SET estado = 'cobrado', servicio_id = $2, cliente_id = $3 WHERE id = $1 RETURNING *",
    [parte.id, servicio.id, cliente.id]
  )).rows[0];

  return { parte: parteUpd, servicio, cliente_id: cliente.id, valor };
}

campoRouter.post("/partes/:id/cobrar", asyncRoute(async (req, res) => {
  // Por QQ (precio_unitario × QQ) o, en un FLETE, por VIAJE: monto fijo del viaje completo
  // (se cobra cuando el carro no llevó los QQ que debía).
  const body = z.object({
    precio_unitario: z.number().positive().optional(),
    valor_viaje: z.number().positive().max(1_000_000).optional()
  }).refine((b) => (b.precio_unitario != null) !== (b.valor_viaje != null), "Indica el precio por QQ o el valor del viaje.").parse(req.body);
  const result = await inTransaction((client) => cobrarParte(client, String(req.params.id), body, userId(req)));
  res.status(201).json(result);
}));

// Facturar varios partes de una vez (pedido del dueño 2026-11-03): un precio por QQ para la cosecha y otro para el
// flete. Es todo o nada: si uno no se puede, no se factura ninguno.
campoRouter.post("/partes/cobrar-varios", asyncRoute(async (req, res) => {
  const body = z.object({
    parte_ids: z.array(z.string().uuid()).min(1).max(200),
    precio_cosecha: z.number().positive().optional(),
    precio_flete: z.number().positive().optional()
  }).parse(req.body);
  const ids = [...new Set(body.parte_ids)].sort();
  const out = await inTransaction(async (client) => {
    const tipos = (await client.query(
      "SELECT p.id, a.tipo FROM campo_partes p JOIN campo_activos a ON a.id = p.activo_id WHERE p.id = ANY($1::uuid[])", [ids]
    )).rows as Array<{ id: string; tipo: string }>;
    if (tipos.length !== ids.length) throw new ApiError(404, "Algún parte ya no existe: actualiza la lista.");
    let total = 0;
    for (const t of tipos.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const cosecha = tipoServicioPorActivo(t.tipo) === "cosecha";
      const precio = cosecha ? body.precio_cosecha : body.precio_flete;
      if (precio == null) throw new ApiError(400, `Falta el precio por QQ de ${cosecha ? "cosecha" : "flete"}.`);
      total += (await cobrarParte(client, t.id, { precio_unitario: precio }, userId(req))).valor;
    }
    return { partes: tipos.length, total: Math.round(total * 100) / 100 };
  });
  res.status(201).json(out);
}));

// Editar un parte. Solo si aún NO tiene cobro generado (estado 'por_cobrar'):
// cambiar qq/cliente/máquina de un parte ya cobrado desincronizaría su servicio.
campoRouter.patch("/partes/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    activo_id: z.string().uuid().optional(),
    operador: z.string().max(140).nullable().optional(),
    cliente: z.string().min(1).max(160).optional(),
    cliente_id: z.string().uuid().optional(),
    is_nuevo_externo: z.boolean().optional(),
    qq: z.number().positive().optional(),
    observaciones: z.string().max(400).nullable().optional()
  }).parse(req.body);
  if (body.activo_id) {
    const act = await pool.query("SELECT 1 FROM campo_activos WHERE id = $1", [body.activo_id]);
    if (!act.rowCount) throw new ApiError(404, "Máquina no encontrada");
  }
  const row = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT estado, operador_pagado_at FROM campo_partes WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.operador_pagado_at) throw new ApiError(409, "El parte ya se le pagó al operador en la nómina: no se puede editar (cambiaría lo que ya se pagó).");
    const liquidacion = await liquidacionActivaDeParte(client, String(req.params.id));
    if (liquidacion) {
      throw new ApiError(409, `El parte pertenece a la liquidacion ${liquidacion.liquidation_number}; anula esa liquidacion antes de editarlo.`);
    }
    if (parte.estado !== "por_cobrar") throw new ApiError(409, "El parte ya tiene un cobro generado; anula el cobro (des-cobrar) antes de editarlo.");
    const fields: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if ((body.cliente_id || body.is_nuevo_externo !== undefined) && body.cliente === undefined) {
      throw new ApiError(400, "Envia el nombre del cliente junto con su seleccion.");
    }
    if (body.cliente !== undefined) {
      const nombre = body.cliente.trim();
      if (!nombre) throw new ApiError(400, "El cliente no puede quedar vacio.");
      const cliente = await resolverClienteParte(client, {
        cliente: nombre,
        cliente_id: body.cliente_id,
        is_nuevo_externo: body.is_nuevo_externo
      });
      const farmerId = await resolverFarmerIdParte(client, body.cliente_id, cliente.nombre);
      fields.push(`cliente = $${i++}`); values.push(cliente.nombre);
      fields.push(`cliente_id = $${i++}`); values.push(cliente.id);
      fields.push(`farmer_id = $${i++}`); values.push(farmerId);
    }
    for (const k of ["fecha", "activo_id", "operador", "qq", "observaciones"] as const) {
      if (body[k] !== undefined) {
        const v = (k === "operador" || k === "observaciones")
          ? (typeof body[k] === "string" ? (body[k] as string).trim() || null : body[k])
          : body[k];
        fields.push(`${k} = $${i++}`); values.push(v);
      }
    }
    if (fields.length === 0) throw new ApiError(400, "Sin cambios");
    values.push(req.params.id);
    return (await client.query(`UPDATE campo_partes SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`, values)).rows[0];
  });
  res.json(row);
}));

// Anular (borrar) un parte. Solo si NO tiene cobro generado (sin servicio).
campoRouter.delete("/partes/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const row = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT estado, operador_pagado_at FROM campo_partes WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.operador_pagado_at) throw new ApiError(409, "El parte ya se le pagó al operador en la nómina: no se puede borrar (el pago quedaría sin respaldo).");
    const liquidacion = await liquidacionActivaDeParte(client, String(req.params.id));
    if (liquidacion) {
      throw new ApiError(409, `El parte pertenece a la liquidacion ${liquidacion.liquidation_number}; anula esa liquidacion antes de borrarlo.`);
    }
    if (parte.estado !== "por_cobrar") throw new ApiError(409, "El parte ya tiene un cobro generado; anula el cobro (des-cobrar) antes de borrarlo.");
    await client.query("DELETE FROM campo_partes WHERE id = $1", [req.params.id]);
    return { id: req.params.id };
  });
  res.json(row);
}));

// Des-cobrar: revierte 'cobrado' → 'por_cobrar', borrando el servicio generado.
// Solo si ese servicio NO tiene abonos (movimientos); si ya cobró algo, se rechaza
// (primero hay que reversar los abonos en Caja/Servicios).
campoRouter.post("/partes/:id/descobrar", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const row = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT * FROM campo_partes WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.estado !== "cobrado" || !parte.servicio_id) throw new ApiError(409, "El parte no tiene un cobro para anular.");
    const abonos = await client.query(
      "SELECT 1 FROM campo_movimientos WHERE servicio_id = $1 LIMIT 1", [parte.servicio_id]
    );
    if (abonos.rowCount) throw new ApiError(409, "El cobro ya tiene abonos registrados; reversa los abonos en Caja antes de des-cobrar.");
    const parteUpd = (await client.query(
      "UPDATE campo_partes SET estado = 'por_cobrar', servicio_id = NULL WHERE id = $1 RETURNING *", [req.params.id]
    )).rows[0];
    await client.query("DELETE FROM campo_servicios WHERE id = $1", [parte.servicio_id]);
    return { parte: parteUpd, servicio_id_borrado: parte.servicio_id };
  });
  res.json(row);
}));

// Editar la TARIFA de un parte ya cobrado SIN des-cobrar: actualiza el
// campo_servicio vinculado (precio_unitario y/o valor). Se acepta precio por QQ
// (valor = qq × precio) o un monto total directo. BLOQUEA con 409 si el servicio
// ya tiene abonos (primero reversar los abonos en Caja). Lock sobre el parte.
campoRouter.patch("/partes/:id/tarifa", asyncRoute(async (req, res) => {
  const body = z.object({
    precio_unitario: z.number().positive().optional(),
    valor: z.number().nonnegative().optional()
  }).parse(req.body);
  if (body.precio_unitario == null && body.valor == null) {
    throw new ApiError(400, "Indica el precio por QQ o el monto total.");
  }
  const row = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT * FROM campo_partes WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.estado !== "cobrado" || !parte.servicio_id) throw new ApiError(409, "El parte no tiene un cobro para editar su tarifa.");
    const abonos = await client.query("SELECT 1 FROM campo_movimientos WHERE servicio_id = $1 LIMIT 1", [parte.servicio_id]);
    if (abonos.rowCount) throw new ApiError(409, "Reverse los abonos en Caja antes de modificar la tarifa.");

    const qq = Number(parte.qq);
    // Precio manda si viene; si no, se deriva del monto total (precio = valor/qq).
    let precio: number | null;
    let valor: number;
    if (body.precio_unitario != null) {
      precio = body.precio_unitario;
      valor = Math.round(qq * precio * 100) / 100;
    } else {
      valor = Math.round((body.valor as number) * 100) / 100;
      precio = qq > 0 ? Math.round((valor / qq) * 10000) / 10000 : null;
    }
    const svc = (await client.query(
      "UPDATE campo_servicios SET precio_unitario = $2, valor = $3 WHERE id = $1 RETURNING *",
      [parte.servicio_id, precio, valor]
    )).rows[0];
    return { servicio: svc, precio_unitario: precio, valor };
  });
  res.json(row);
}));

// Integración Báscula → Campo: crea un Parte Diario de flete interno a partir de
// un ingreso de materia prima (cliente_id = cliente 'piladora', maquina_id = flota,
// qq = peso neto, referencia = ticket). estado 'por_cobrar', operador NULL,
// observaciones = referencia, origen 'bascula'.
campoRouter.post("/partes/integracion-bascula", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    cliente_id: z.string().uuid(),
    maquina_id: z.string().uuid(),
    qq: z.number().positive(),
    referencia: z.string().min(1).max(300)
  }).parse(req.body);
  const parte = await crearParteDesdeBascula({
    fecha: body.fecha ?? null, cliente_id: body.cliente_id, maquina_id: body.maquina_id,
    qq: body.qq, referencia: body.referencia, created_by: userId(req)
  });
  res.status(201).json(parte);
}));

// Un parte = una máquina + un cliente + QQ de un día. Usado por POST /partes y POST /partes/varios.
const lineaParteSchema = z.object({
  cliente: z.string().min(1).max(160),
  cliente_id: z.string().uuid().optional(),
  is_nuevo_externo: z.boolean().optional(),
  qq: z.number().positive(),
  observaciones: z.string().max(400).optional()
});
async function crearParte(
  client: Q,
  cab: { fecha?: string; activo_id: string; operador?: string },
  l: z.infer<typeof lineaParteSchema>,
  creadoPor: string | null
) {
  const act = await client.query("SELECT activo FROM campo_activos WHERE id = $1", [cab.activo_id]);
  if (!act.rowCount) throw new ApiError(404, "Maquina no encontrada");
  if (act.rows[0].activo === false) throw new ApiError(409, "Esa máquina está dada de baja: reactívala en el catálogo o elige otra.");
  const cliente = await resolverClienteParte(client, { cliente: l.cliente, cliente_id: l.cliente_id, is_nuevo_externo: l.is_nuevo_externo });
  const farmerId = await resolverFarmerIdParte(client, l.cliente_id, cliente.nombre);
  const parte = (await client.query(
    `INSERT INTO campo_partes (fecha, activo_id, operador, cliente, cliente_id, farmer_id, qq, observaciones, created_by)
     VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, fecha, activo_id, operador, cliente, cliente_id, farmer_id, qq::float AS qq,
               observaciones, estado, origen, created_at`,
    [cab.fecha ?? null, cab.activo_id, cab.operador?.trim() || null, cliente.nombre,
     cliente.id, farmerId, l.qq, l.observaciones?.trim() || null, creadoPor]
  )).rows[0];
  return { ...parte, cliente_tipo: cliente.tipo };
}

campoRouter.post("/partes", asyncRoute(async (req, res) => {
  const body = lineaParteSchema.extend({
    fecha: fechaSchema.optional(),
    activo_id: z.string().uuid(),
    operador: z.string().max(140).optional()
  }).parse(req.body);
  const parte = await inTransaction((client) => crearParte(client, body, body, userId(req)));
  res.status(201).json(parte);
}));

// VARIOS CLIENTES EL MISMO DÍA (una cosechadora le cosecha a varios dueños en un día): un parte por
// cliente con la misma fecha, máquina y operador, todos en UNA transacción (se guardan todos o ninguno).
// Cada parte se cobra aparte; la nómina del operador por DÍA cuenta ese día una sola vez.
campoRouter.post("/partes/varios", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    activo_id: z.string().uuid(),
    operador: z.string().max(140).optional(),
    lineas: z.array(lineaParteSchema).min(1).max(30)
  }).parse(req.body);
  const partes = await inTransaction(async (client) => {
    const out = [];
    for (const l of body.lineas) out.push(await crearParte(client, body, l, userId(req)));
    return out;
  });
  res.status(201).json({ partes, total_qq: Math.round(partes.reduce((s, p) => s + Number(p.qq), 0) * 100) / 100 });
}));

// 🌾 Regla del día (dueño 2026-12-09): «si ese día cosecha qq_minimo QQ o menos, se le paga tarifa_dia_corto»
// (solo con $ / Día) y el día de mantenimiento se paga tarifa_mantenimiento. null = sin esa regla.
const reglaDiaSchema = {
  qq_minimo: z.number().positive().max(100000).nullable().optional(),
  tarifa_dia_corto: z.number().nonnegative().max(100000).nullable().optional(),
  tarifa_mantenimiento: z.number().nonnegative().max(100000).nullable().optional()
};
function validarReglaDia(b: { qq_minimo?: number | null; tarifa_dia_corto?: number | null }) {
  if ((b.qq_minimo == null) !== (b.tarifa_dia_corto == null) && (b.qq_minimo !== undefined || b.tarifa_dia_corto !== undefined)) {
    throw new ApiError(400, "Para el día corto pon las dos cosas: hasta cuántos QQ y cuánto se le paga ese día.");
  }
}

// ── Tarifas de operadores (por operador + máquina) ──────────────────────────
// Alimentan el motor de nómina de operadores. unidad: 'QQ' (cosecha, $/QQ) o
// 'VIAJE' (transporte/flete, $/viaje = $/parte).
campoRouter.get("/tarifas-operador", asyncRoute(async (_req, res) => {
  const rows = (await pool.query(
    `SELECT t.id, t.operador, t.activo_id, t.tarifa::float AS tarifa, t.unidad, t.activo,
            t.qq_minimo::float AS qq_minimo, t.tarifa_dia_corto::float AS tarifa_dia_corto,
            t.tarifa_mantenimiento::float AS tarifa_mantenimiento,
            a.nombre AS activo_nombre, a.tipo AS activo_tipo
       FROM campo_tarifas_operador t
       JOIN campo_activos a ON a.id = t.activo_id
      ORDER BY t.activo DESC, t.operador, a.nombre`
  )).rows;
  res.json(rows);
}));

campoRouter.post("/tarifas-operador", asyncRoute(async (req, res) => {
  const body = z.object({
    operador: z.string().min(1).max(140),
    activo_id: z.string().uuid(),
    tarifa: z.number().nonnegative(),
    unidad: z.enum(["QQ", "VIAJE", "DIA"]).default("QQ"),
    ...reglaDiaSchema
  }).parse(req.body);
  validarReglaDia(body);
  const act = await pool.query("SELECT 1 FROM campo_activos WHERE id = $1", [body.activo_id]);
  if (!act.rowCount) throw new ApiError(404, "Máquina no encontrada");
  // Upsert por (operador, máquina): reasignar la tarifa no crea duplicados.
  const row = (await pool.query(
    `INSERT INTO campo_tarifas_operador (operador, activo_id, tarifa, unidad, qq_minimo, tarifa_dia_corto, tarifa_mantenimiento)
     VALUES (trim($1), $2, $3, $4, $5, $6, $7)
     ON CONFLICT (lower(operador), activo_id)
       DO UPDATE SET tarifa = EXCLUDED.tarifa, unidad = EXCLUDED.unidad, activo = true,
                     qq_minimo = EXCLUDED.qq_minimo, tarifa_dia_corto = EXCLUDED.tarifa_dia_corto,
                     tarifa_mantenimiento = EXCLUDED.tarifa_mantenimiento
     RETURNING *`,
    [body.operador, body.activo_id, body.tarifa, body.unidad,
     body.unidad === "DIA" ? body.qq_minimo ?? null : null, body.unidad === "DIA" ? body.tarifa_dia_corto ?? null : null,
     body.tarifa_mantenimiento ?? null]
  )).rows[0];
  res.status(201).json(row);
}));

campoRouter.patch("/tarifas-operador/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    tarifa: z.number().nonnegative().optional(),
    unidad: z.enum(["QQ", "VIAJE", "DIA"]).optional(),
    activo: z.boolean().optional(),
    ...reglaDiaSchema
  }).parse(req.body);
  validarReglaDia(body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["tarifa", "unidad", "activo", "qq_minimo", "tarifa_dia_corto", "tarifa_mantenimiento"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k]); }
  }
  if (!fields.length) throw new ApiError(400, "Sin cambios");
  values.push(req.params.id);
  const row = (await pool.query(`UPDATE campo_tarifas_operador SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`, values)).rows[0];
  if (!row) throw new ApiError(404, "Tarifa no encontrada");
  res.json(row);
}));

campoRouter.delete("/tarifas-operador/:id", requireAdmin, asyncRoute(async (req, res) => {
  const r = await pool.query("DELETE FROM campo_tarifas_operador WHERE id = $1", [req.params.id]);
  if (!r.rowCount) throw new ApiError(404, "Tarifa no encontrada");
  res.json({ ok: true });
}));

// ── 🔧 Días del operador (dueño 2026-12-09): DÍA DE MANTENIMIENTO (no cosechó, arregló la máquina: se le paga
// su tarifa de mantenimiento) y CAUSA MAYOR (el día que cosechó poco por algo ajeno a él se le paga completo).
// GET: los días marcados y los «días cortos» sin pagar que todavía no tienen causa mayor.
campoRouter.get("/dias-operador", asyncRoute(async (req, res) => {
  const q = z.object({ from: fechaSchema.optional(), to: fechaSchema.optional() }).parse(req.query);
  const desde = q.from ?? (await pool.query("SELECT (CURRENT_DATE - 60)::text AS d")).rows[0].d;
  const params: unknown[] = [desde];
  if (q.to) params.push(q.to);
  const [dias, partes, tarifas] = await Promise.all([
    pool.query(
      `SELECT d.id, to_char(d.fecha, 'YYYY-MM-DD') AS fecha, d.operador, d.activo_id, a.nombre AS activo_nombre, d.tipo,
              d.motivo, d.nota, d.operador_pagado_at IS NOT NULL AS pagado, d.operador_pago_monto::float AS pago_monto
         FROM campo_dias_operador d LEFT JOIN campo_activos a ON a.id = d.activo_id
        WHERE d.fecha >= $1 ${q.to ? "AND d.fecha <= $2" : ""}
        ORDER BY d.fecha DESC, d.created_at DESC`, params),
    pool.query(
      `SELECT to_char(p.fecha, 'YYYY-MM-DD') AS fecha, p.operador, p.activo_id, a.nombre AS activo_nombre, a.tipo AS activo_tipo,
              SUM(p.qq)::float AS qq, count(*)::int AS partes
         FROM campo_partes p JOIN campo_activos a ON a.id = p.activo_id
        WHERE p.operador IS NOT NULL AND trim(p.operador) <> '' AND p.operador_pagado_at IS NULL
          AND p.fecha >= $1 ${q.to ? "AND p.fecha <= $2" : ""}
        GROUP BY 1, 2, 3, 4, 5
        ORDER BY 1 DESC, 2`, params),
    tarifasActivas(pool)
  ]);
  const marcado = new Set(dias.rows.map((d) => `${String(d.operador).trim().toLowerCase()}::${d.fecha}`));
  const cortos = partes.rows.flatMap((p) => {
    const regla = reglaDe(tarifaPara(tarifas, p.operador, p.activo_id, p.activo_tipo), p.activo_tipo);
    if (regla.unidad !== "DIA" || regla.qqMinimo == null || regla.tarifaDiaCorto == null || regla.tarifa == null) return [];
    if (Number(p.qq) > regla.qqMinimo + 1e-9 || marcado.has(`${String(p.operador).trim().toLowerCase()}::${p.fecha}`)) return [];
    return [{ ...p, qq_minimo: regla.qqMinimo, tarifa: regla.tarifa, tarifa_dia_corto: regla.tarifaDiaCorto }];
  });
  res.json({ dias: dias.rows, cortos });
}));

campoRouter.post("/dias-operador", asyncRoute(async (req, res) => {
  const body = z.object({
    tipo: z.enum(["MANTENIMIENTO", "CAUSA_MAYOR"]),
    fecha: fechaSchema,
    operador: z.string().trim().min(1).max(140),
    activo_id: z.string().uuid().nullable().optional(),
    motivo: z.string().trim().max(80).optional(),
    nota: z.string().trim().max(400).optional()
  }).parse(req.body);
  if (body.fecha > hoyEc()) throw new ApiError(400, "La fecha no puede ser futura.");
  if (body.tipo === "CAUSA_MAYOR" && !body.motivo) throw new ApiError(400, "Elige el motivo de la causa mayor.");
  if (body.tipo === "MANTENIMIENTO" && !body.activo_id) throw new ApiError(400, "Elige la máquina que se arregló.");
  const row = await inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`campo-dia-op:${body.operador.toLowerCase()}:${body.fecha}`]);
    const ya = (await client.query(
      `SELECT tipo FROM campo_dias_operador WHERE lower(btrim(operador)) = lower(btrim($1)) AND fecha = $2`, [body.operador, body.fecha]
    )).rows[0];
    if (ya) throw new ApiError(409, `${body.operador} ya tiene ese día marcado como ${ya.tipo === "MANTENIMIENTO" ? "mantenimiento" : "causa mayor"}. Quítalo primero si te equivocaste.`);
    const partes = (await client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE operador_pagado_at IS NOT NULL)::int AS pagados
         FROM campo_partes WHERE lower(btrim(operador)) = lower(btrim($1)) AND fecha = $2`, [body.operador, body.fecha]
    )).rows[0];
    if (body.tipo === "MANTENIMIENTO" && partes.n > 0) {
      throw new ApiError(409, `${body.operador} ya tiene partes de cosecha ese día: no es día de mantenimiento. Si cosechó poco porque arregló la máquina, márcalo como ⚠️ causa mayor y se le paga el día completo.`);
    }
    if (body.tipo === "CAUSA_MAYOR" && partes.n === 0) throw new ApiError(409, `${body.operador} no tiene partes ese día: la causa mayor es para un día que cosechó poco.`);
    if (partes.pagados > 0) throw new ApiError(409, `Ese día de ${body.operador} ya se pagó en la nómina. Anula ese pago si hay que corregirlo.`);
    return (await client.query(
      `INSERT INTO campo_dias_operador (fecha, operador, activo_id, tipo, motivo, nota, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [body.fecha, body.operador, body.activo_id ?? null, body.tipo, body.motivo || null, body.nota || null, userId(req)]
    )).rows[0];
  });
  res.status(201).json(row);
}));

campoRouter.delete("/dias-operador/:id", asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const r = await pool.query("DELETE FROM campo_dias_operador WHERE id = $1 AND operador_pagado_at IS NULL RETURNING id", [id]);
  if (!r.rowCount) throw new ApiError(409, "Ese día ya se pagó en la nómina (o ya no existe). Anula el pago si hay que corregirlo.");
  res.json({ ok: true });
}));

// ── Nómina de operadores: agrupa partes NO pagados al operador por operador+máquina
// en un rango de fechas, y calcula el total con la tarifa asignada. ──────────
async function gruposNominaPendiente(db: Q, q: { from?: string; to?: string }) {
  const conds = ["p.operador IS NOT NULL", "trim(p.operador) <> ''", "p.operador_pagado_at IS NULL"];
  const params: unknown[] = [];
  if (q.from) { params.push(q.from); conds.push(`p.fecha >= $${params.length}`); }
  if (q.to) { params.push(q.to); conds.push(`p.fecha <= $${params.length}`); }
  const rows = (await db.query(
    `SELECT p.operador, p.activo_id, a.nombre AS activo_nombre, a.tipo AS activo_tipo,
            COUNT(*)::int AS viajes,
            COUNT(DISTINCT p.fecha)::int AS dias,
            SUM(p.qq)::float AS qq,
            MIN(p.fecha) AS desde, MAX(p.fecha) AS hasta,
            t.tarifa::float AS tarifa, t.unidad AS unidad, t.maquina_tarifa,
            array_agg(p.id) AS parte_ids,
            -- 📄 Recibo: cada parte con su fecha, agricultor (o cliente) y QQ.
            json_agg(json_build_object('fecha', to_char(p.fecha, 'YYYY-MM-DD'), 'qq', p.qq::float,
                     'agricultor', COALESCE(fp.full_name, ft.full_name, p.cliente)) ORDER BY p.fecha, p.created_at) AS detalle
       FROM campo_partes p
       JOIN campo_activos a ON a.id = p.activo_id
       LEFT JOIN farmers fp ON fp.id = p.farmer_id
       LEFT JOIN weighing_tickets wt ON p.origen_uid LIKE 'weighing_ticket:%' AND wt.id::text = substring(p.origen_uid FROM 17)
       LEFT JOIN farmers ft ON ft.id = wt.farmer_id
       -- Tarifa del operador en ESTA máquina; si no tiene, la suya de otra máquina del mismo tipo (pedido del dueño
       -- 2026-10-29: LEONEL manejó la COS.8 un día y su tarifa está en la COS.10).
       LEFT JOIN LATERAL (
         SELECT t.tarifa, t.unidad, CASE WHEN t.activo_id = p.activo_id THEN NULL ELSE a2.nombre END AS maquina_tarifa
           FROM campo_tarifas_operador t JOIN campo_activos a2 ON a2.id = t.activo_id
          WHERE lower(t.operador) = lower(p.operador) AND t.activo = true
            AND (t.activo_id = p.activo_id OR a2.tipo = a.tipo)
          ORDER BY (t.activo_id = p.activo_id) DESC, a2.nombre
          LIMIT 1
       ) t ON true
      WHERE ${conds.join(" AND ")}
      GROUP BY p.operador, p.activo_id, a.nombre, a.tipo, t.tarifa, t.unidad, t.maquina_tarifa
      ORDER BY p.operador, a.nombre`,
    params
  )).rows;
  type Detalle = { fecha: string; qq: number; agricultor: string | null; marca?: string | null };
  const grupos = rows.map((r) => {
    const unidad = r.unidad ?? (r.activo_tipo === "cosechadora" ? "QQ" : "VIAJE");
    const tarifa = r.tarifa;
    // Base según la unidad: QQ = quintales, VIAJE = nº de partes, DIA = días únicos.
    const base = unidad === "QQ" ? Number(r.qq || 0)
               : unidad === "DIA" ? Number(r.dias || 0)
               : Number(r.viajes || 0);
    const total = tarifa != null ? Math.round(base * Number(tarifa) * 100) / 100 : null;
    return {
      operador: r.operador as string, activo_id: r.activo_id as string | null, activo_nombre: r.activo_nombre as string | null,
      activo_tipo: r.activo_tipo as string | null,
      viajes: r.viajes as number, qq: Number(r.qq || 0), dias: r.dias as number, desde: r.desde, hasta: r.hasta,
      unidad, tarifa, base, sin_tarifa: r.tarifa == null, total: total as number | null, parte_ids: r.parte_ids as string[],
      tarifa_de_maquina: (r.maquina_tarifa ?? null) as string | null,
      detalle: (r.detalle ?? []) as Detalle[],
      dia_ids: [] as string[], desglose: "" as string
    };
  });

  // 🌾 Día corto / causa mayor / mantenimiento (dueño 2026-12-09).
  const [tarifas, marcados] = await Promise.all([tarifasActivas(db), diasMarcadosPendientes(db, q)]);
  const k = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase();
  const causa = new Map<string, DiaMarcado>(); // operador::fecha
  for (const d of marcados) if (d.tipo === "CAUSA_MAYOR") causa.set(`${k(d.operador)}::${d.fecha}`, d);
  const mantDe = new Map<number, DiaMarcado[]>();
  const diasCosecha = new Map<string, number>(); // operador::fecha → índice del grupo con ese día
  grupos.forEach((g, i) => { for (const d of g.detalle) if (!diasCosecha.has(`${k(g.operador)}::${d.fecha}`)) diasCosecha.set(`${k(g.operador)}::${d.fecha}`, i); });
  const activosMant = new Map<string, { nombre: string; tipo: string }>();
  const ids = [...new Set(marcados.filter((d) => d.tipo === "MANTENIMIENTO" && d.activo_id).map((d) => d.activo_id as string))];
  if (ids.length) for (const a of (await db.query("SELECT id, nombre, tipo FROM campo_activos WHERE id = ANY($1::uuid[])", [ids])).rows) activosMant.set(a.id, a);
  for (const d of marcados) {
    if (d.tipo !== "MANTENIMIENTO") continue;
    let i = diasCosecha.get(`${k(d.operador)}::${d.fecha}`) ?? grupos.findIndex((g) => k(g.operador) === k(d.operador) && g.activo_id === d.activo_id);
    if (i < 0) {
      const a = d.activo_id ? activosMant.get(d.activo_id) ?? null : null;
      const t = tarifaPara(tarifas, d.operador, d.activo_id, a?.tipo ?? null);
      grupos.push({
        operador: d.operador, activo_id: d.activo_id, activo_nombre: a?.nombre ?? null, activo_tipo: a?.tipo ?? null,
        viajes: 0, qq: 0, dias: 0, desde: d.fecha, hasta: d.fecha, unidad: t?.unidad ?? "DIA", tarifa: t?.tarifa ?? null, base: 0,
        sin_tarifa: false, total: null, parte_ids: [], tarifa_de_maquina: t && t.activo_id !== d.activo_id ? t.activo_nombre : null,
        detalle: [], dia_ids: [], desglose: ""
      });
      i = grupos.length - 1;
    }
    mantDe.set(i, [...(mantDe.get(i) ?? []), d]);
  }
  grupos.forEach((g, i) => {
    const regla = reglaDe(tarifaPara(tarifas, g.operador, g.activo_id, g.activo_tipo), g.activo_tipo);
    const mants = mantDe.get(i) ?? [];
    const causasG = [...new Set(g.detalle.map((d) => d.fecha))].map((f) => causa.get(`${k(g.operador)}::${f}`)).filter((d): d is DiaMarcado => !!d);
    const calc = calcularFilaOperador({ regla, partes: g.detalle, causas: causasG.map((d) => d.fecha), mantenimientos: mants });
    g.total = calc.total; g.sin_tarifa = calc.sin_tarifa; g.desglose = calc.desglose;
    g.dia_ids = [...causasG, ...mants].map((d) => d.id);
    const motivoDe = new Map(causasG.map((d) => [d.fecha, `⚠️ Causa mayor: ${d.motivo ?? ""}${d.nota ? ` (${d.nota})` : ""}`]));
    for (const m of mants) if (g.detalle.some((d) => d.fecha === m.fecha)) motivoDe.set(m.fecha, `🔧 Mantenimiento ese día${m.nota ? `: ${m.nota}` : ""} (cuenta como causa mayor)`);
    g.detalle = g.detalle.map((d) => (motivoDe.has(d.fecha) ? { ...d, marca: motivoDe.get(d.fecha) } : d));
    for (const m of mants) if (!g.detalle.some((d) => d.fecha === m.fecha)) {
      g.detalle.push({ fecha: m.fecha, qq: 0, agricultor: null, marca: `🔧 Día de mantenimiento${m.nota ? `: ${m.nota}` : ""}` });
    }
    g.detalle.sort((a, b) => a.fecha.localeCompare(b.fecha));
    const fechas = g.detalle.map((d) => d.fecha);
    if (fechas.length) { g.desde = fechas[0]; g.hasta = fechas[fechas.length - 1]; }
  });
  return grupos;
}

campoRouter.get("/nomina-operadores", asyncRoute(async (req, res) => {
  const q = z.object({ from: fechaSchema.optional(), to: fechaSchema.optional() }).parse(req.query);
  const grupos = await gruposNominaPendiente(pool, q);
  const total_general = grupos.reduce((s, g) => s + (g.total ?? 0), 0);
  res.json({ grupos, total_general: Math.round(total_general * 100) / 100 });
}));

// ── MATRIZ de nómina (entrada masiva estilo Excel) ──────────────────────────
// Una fila por operador + máquina con partes pendientes en el periodo (base
// sugerida = producción × tarifa) y una por cada operador ACTIVO sin partes (para
// bonos o pagos fijos), con su máquina habitual. Los vales por rendir que nombran
// al operador en su concepto se proponen como descuento (en su primera fila).
const areaDeTipo = (tipo: string | null | undefined) =>
  tipo === "cosechadora" ? "cosechadora" : tipo ? "transporte" : "otro";

campoRouter.get("/nomina-operadores/matriz", asyncRoute(async (req, res) => {
  const q = z.object({
    from: fechaSchema.optional(),
    to: fechaSchema.optional(),
    periodo_desde: fechaSchema.optional(),
    periodo_hasta: fechaSchema.optional()
  }).parse(req.query);
  const periodoSemanal = esSemanaLunesDomingo(q.periodo_desde, q.periodo_hasta);
  const [grupos, operadores, habituales, vales, sueldosPagados] = await Promise.all([
    gruposNominaPendiente(pool, q),
    pool.query(
      `SELECT id, nombre, cargo, sueldo_semanal::float AS sueldo_semanal
         FROM campo_operadores WHERE activo ORDER BY nombre`
    ),
    // Máquina habitual de cada operador: la que tiene asignada o la de su tarifa.
    pool.query(
      `SELECT DISTINCT ON (lower(operador)) operador, activo_id, nombre, tipo FROM (
         SELECT a.operador, a.id AS activo_id, a.nombre, a.tipo, 0 AS prioridad FROM campo_activos a
          WHERE a.activo AND a.operador IS NOT NULL AND trim(a.operador) <> ''
         UNION ALL
         SELECT t.operador, a.id, a.nombre, a.tipo, 1 FROM campo_tarifas_operador t
           JOIN campo_activos a ON a.id = t.activo_id
          WHERE t.activo AND a.activo
       ) x ORDER BY lower(operador), prioridad`
    ),
    pool.query(
      `SELECT id, to_char(fecha, 'YYYY-MM-DD') AS fecha, concepto, monto::float AS monto FROM campo_movimientos
        WHERE signo = 'salida' AND estado = 'PENDIENTE_RENDICION' AND reversado_at IS NULL
        ORDER BY fecha, created_at`
    ),
    periodoSemanal
      ? pool.query(
          `SELECT operador_id FROM campo_nomina_pagos
            WHERE es_sueldo_semanal = true AND anulado_at IS NULL
              AND desde = $1::date AND hasta = $2::date`,
          [q.periodo_desde, q.periodo_hasta]
        )
      : Promise.resolve({ rows: [] as Array<{ operador_id: string }> })
  ]);
  type Fila = {
    clave: string; operador_id: string | null; operador: string; cargo: string | null;
    activo_id: string | null; activo_nombre: string | null; activo_tipo: string | null; area: string;
    unidad: CampoUnidadNomina; tarifa: number | null; qq: number; viajes: number; dias: number; sugerido: number | null;
    produccion_sugerida: number | null; sueldo_semanal: number; modalidad_fija: boolean;
    sueldo_semanal_principal: boolean; sueldo_semanal_pagado: boolean; periodo_semanal: boolean;
    sin_tarifa: boolean; parte_ids: string[]; desde: string | null; hasta: string | null;
    vales: Array<{ id: string; fecha: string; concepto: string | null; monto: number }>;
    detalle: Array<{ fecha: string; qq: number; agricultor: string | null; marca?: string | null }>;
    tarifa_de_maquina?: string | null;
    dia_ids: string[]; desglose: string;
  };
  type OperadorNomina = { id: string; nombre: string; cargo: string | null; sueldo_semanal: number };
  const operadoresNomina = operadores.rows as OperadorNomina[];
  const operadorPorNombre = new Map(operadoresNomina.map((o) => [o.nombre.trim().toLowerCase(), o]));
  const filas: Fila[] = grupos.map((g) => ({
    clave: `${g.operador.toLowerCase()}::${g.activo_id}`, operador_id: null, operador: g.operador, cargo: null,
    activo_id: g.activo_id, activo_nombre: g.activo_nombre,
    activo_tipo: g.activo_tipo, area: areaDeTipo(g.activo_tipo), unidad: g.unidad as CampoUnidadNomina, tarifa: g.tarifa,
    qq: g.qq, viajes: g.viajes, dias: g.dias, sugerido: g.total, produccion_sugerida: g.total,
    sueldo_semanal: 0, modalidad_fija: false, sueldo_semanal_principal: false,
    sueldo_semanal_pagado: false, periodo_semanal: periodoSemanal,
    sin_tarifa: g.sin_tarifa, parte_ids: g.parte_ids,
    desde: g.desde, hasta: g.hasta, vales: [], detalle: g.detalle, tarifa_de_maquina: g.tarifa_de_maquina,
    dia_ids: g.dia_ids, desglose: g.desglose
  }));
  const conFilas = new Set(filas.map((f) => f.operador.trim().toLowerCase()));
  const habitual = new Map(habituales.rows.map((h) => [String(h.operador).trim().toLowerCase(), h]));
  for (const o of operadoresNomina) {
    const k = String(o.nombre).trim().toLowerCase();
    if (conFilas.has(k)) continue;
    const h = habitual.get(k);
    filas.push({
      clave: `${k}::${h?.activo_id ?? ""}`, operador_id: o.id, operador: o.nombre, cargo: o.cargo ?? null,
      activo_id: h?.activo_id ?? null, activo_nombre: h?.nombre ?? null,
      activo_tipo: h?.tipo ?? null, area: areaDeTipo(h?.tipo), unidad: h?.tipo === "cosechadora" ? "QQ" : h ? "VIAJE" : "DIA",
      tarifa: null, qq: 0, viajes: 0, dias: 0, sugerido: null, produccion_sugerida: null,
      sueldo_semanal: Number(o.sueldo_semanal || 0), modalidad_fija: Number(o.sueldo_semanal || 0) > 0,
      sueldo_semanal_principal: false, sueldo_semanal_pagado: false, periodo_semanal: periodoSemanal,
      sin_tarifa: false, parte_ids: [], desde: null, hasta: null, vales: [], detalle: [], dia_ids: [], desglose: ""
    });
    conFilas.add(k);
  }
  filas.sort((a, b) => a.area.localeCompare(b.area) || a.operador.localeCompare(b.operador) || (a.activo_nombre ?? "").localeCompare(b.activo_nombre ?? ""));
  const pagados = new Set(sueldosPagados.rows.map((p) => String(p.operador_id)));
  const principalAsignado = new Set<string>();
  for (const fila of filas) {
    const op = operadorPorNombre.get(fila.operador.trim().toLowerCase());
    if (!op) continue;
    fila.operador_id = op.id;
    fila.cargo = op.cargo ?? null;
    fila.sueldo_semanal = Number(op.sueldo_semanal || 0);
    fila.modalidad_fija = fila.sueldo_semanal > 0;
    if (!fila.modalidad_fija) continue;
    fila.sin_tarifa = false;
    fila.sueldo_semanal_pagado = pagados.has(op.id);
    const esPrincipal = periodoSemanal && !fila.sueldo_semanal_pagado && !principalAsignado.has(op.id);
    fila.sueldo_semanal_principal = esPrincipal;
    fila.sugerido = esPrincipal ? fila.sueldo_semanal : 0;
    if (esPrincipal) principalAsignado.add(op.id);
  }
  // Vales por rendir del operador → su primera fila ya ordenada (para proponerlos como descuento).
  for (const v of vales.rows) {
    const fila = filas.find((f) => valeEsDeOperador(v.concepto, f.operador));
    if (fila) fila.vales.push({ id: v.id, fecha: v.fecha, concepto: v.concepto, monto: Number(v.monto) });
  }
  res.json({ filas, periodo_semanal: periodoSemanal });
}));

// Procesar la nómina EN LOTE: todas las filas en UNA transacción (si una falla,
// no se paga ninguna). Por fila: total = base + extras − descuentos; se registra
// en campo_nomina_pagos (con el desglose en el motivo), su egreso de caja, los
// partes quedan pagados y los vales descontados quedan rendidos.
campoRouter.post("/nomina-operadores/lote", asyncRoute(async (req, res) => {
  const body = z.object({
    cuenta_id: z.string().uuid(),
    desde: fechaSchema.optional(),
    hasta: fechaSchema.optional(),
    filas: z.array(z.object({
      operador_id: z.string().uuid().nullable().optional(),
      operador: z.string().trim().min(1).max(120),
      activo_id: z.string().uuid().nullable().optional(),
      parte_ids: z.array(z.string().uuid()).default([]),
      dia_ids: z.array(z.string().uuid()).default([]),
      base: z.number().nonnegative().max(1_000_000),
      extras: z.number().nonnegative().max(1_000_000).default(0),
      descuentos: z.number().nonnegative().max(1_000_000).default(0),
      vale_ids: z.array(z.string().uuid()).default([]),
      es_sueldo_semanal: z.boolean().default(false),
      nota: z.string().trim().max(300).optional()
    })).min(1).max(300)
  }).parse(req.body);
  const todosPartes = body.filas.flatMap((f) => f.parte_ids);
  const todosVales = body.filas.flatMap((f) => f.vale_ids);
  if (new Set(todosPartes).size !== todosPartes.length) throw new ApiError(400, "Un parte aparece en dos filas.");
  if (new Set(todosVales).size !== todosVales.length) throw new ApiError(400, "Un vale aparece en dos filas.");
  const todosDias = body.filas.flatMap((f) => f.dia_ids);
  if (new Set(todosDias).size !== todosDias.length) throw new ApiError(400, "Un día marcado aparece en dos filas.");
  const filasSueldo = body.filas.filter((f) => f.es_sueldo_semanal);
  if (filasSueldo.length && !esSemanaLunesDomingo(body.desde, body.hasta)) {
    throw new ApiError(400, "El sueldo fijo se procesa por semana completa, de lunes a domingo.");
  }
  const idsSueldo = filasSueldo.map((f) => f.operador_id).filter((id): id is string => !!id);
  if (idsSueldo.length !== filasSueldo.length || new Set(idsSueldo).size !== idsSueldo.length) {
    throw new ApiError(400, "Cada trabajador puede tener un solo sueldo fijo en la semana.");
  }
  const usd = (n: number) => `$${n.toFixed(2)}`;

  const result = await inTransaction(async (client) => {
    const cuenta = (await client.query("SELECT id, nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id])).rows[0];
    if (!cuenta) throw new ApiError(404, "Cuenta de pago no encontrada.");
    if (cuenta.nombre === "CRUCE PILADORA") throw new ApiError(400, "La cuenta CRUCE PILADORA no puede usarse para pagar nomina.");
    const montos = body.filas.map((f) => totalFilaNomina(f));
    const negativa = body.filas.find((_, i) => montos[i] < 0);
    if (negativa) throw new ApiError(400, `${negativa.operador}: los descuentos superan la base más los extras.`);
    const totalLote = Math.round(montos.reduce((s, m) => s + m, 0) * 100) / 100;
    if (totalLote > 0) {
      await requireCajaAbierta([body.cuenta_id], client);
      await requireSaldoCajaDisponible(client, body.cuenta_id, totalLote);
    }

    const pagos: Array<{ operador: string; activo_nombre: string | null; monto: number; pago_id: string; partes: number; vales: number }> = [];
    const tarifasOp = await tarifasActivas(client);
    for (const [i, f] of body.filas.entries()) {
      const monto = montos[i];
      const operador = f.operador.trim();
      const operadorCfg = (await client.query(
        `SELECT id, nombre, cargo, sueldo_semanal::float AS sueldo_semanal, activo
           FROM campo_operadores
          WHERE ($1::uuid IS NOT NULL AND id = $1::uuid)
             OR ($1::uuid IS NULL AND lower(btrim(nombre)) = lower(btrim($2)))
          ORDER BY activo DESC, created_at
          LIMIT 1
          FOR UPDATE`,
        [f.operador_id ?? null, operador]
      )).rows[0] ?? null;
      if (f.operador_id && !operadorCfg) throw new ApiError(404, `${operador}: el trabajador ya no existe en la configuración.`);
      if (operadorCfg && String(operadorCfg.nombre).trim().toLowerCase() !== operador.toLowerCase()) {
        throw new ApiError(409, `${operador}: el nombre no coincide con el trabajador configurado. Actualiza la matriz.`);
      }
      const sueldoSemanal = Number(operadorCfg?.sueldo_semanal || 0);
      const modalidadFija = sueldoSemanal > 0;
      if (modalidadFija && !f.es_sueldo_semanal && f.base > 0.005) {
        throw new ApiError(400, `${operador}: el sueldo base fijo solo se paga en una semana de lunes a domingo. Usa Adicional / Bonos para valores ocasionales.`);
      }
      if (f.es_sueldo_semanal) {
        if (!operadorCfg?.activo) throw new ApiError(409, `${operador}: el trabajador está inactivo.`);
        if (!modalidadFija) throw new ApiError(409, `${operador}: no tiene sueldo semanal configurado.`);
        // Serializa dos intentos simultáneos antes de comprobar el periodo. El
        // índice parcial de la BD es el segundo candado de seguridad.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`campo-sueldo:${operadorCfg.id}:${body.desde}:${body.hasta}`]);
        const yaPagado = await client.query(
          `SELECT 1 FROM campo_nomina_pagos
            WHERE operador_id = $1 AND es_sueldo_semanal = true AND anulado_at IS NULL
              AND desde = $2::date AND hasta = $3::date LIMIT 1`,
          [operadorCfg.id, body.desde, body.hasta]
        );
        if (yaPagado.rowCount) {
          throw new ApiError(409, `${operador} ya cobró el sueldo de la semana ${body.desde} al ${body.hasta}. Actualiza la matriz.`);
        }
      }
      // Partes del operador en esta fila (mismo operador y máquina, aún no pagados).
      const partes = f.parte_ids.length ? (await client.query(
        `SELECT p.id, p.fecha, p.operador, p.activo_id, p.qq::float AS qq, a.nombre AS activo_nombre, a.tipo AS activo_tipo,
                t.tarifa::float AS tarifa, t.unidad
           FROM campo_partes p
           JOIN campo_activos a ON a.id = p.activo_id
           LEFT JOIN LATERAL (
             SELECT t.tarifa, t.unidad
               FROM campo_tarifas_operador t JOIN campo_activos a2 ON a2.id = t.activo_id
              WHERE lower(t.operador) = lower(p.operador) AND t.activo = true
                AND (t.activo_id = p.activo_id OR a2.tipo = a.tipo)
              ORDER BY (t.activo_id = p.activo_id) DESC, a2.nombre
              LIMIT 1
           ) t ON true
          WHERE p.id = ANY($1::uuid[]) AND p.operador_pagado_at IS NULL
          ORDER BY p.fecha, p.id
          FOR UPDATE OF p`,
        [f.parte_ids]
      )).rows : [];
      if (partes.length !== f.parte_ids.length) throw new ApiError(409, `${operador}: uno o más partes ya fueron pagados o ya no existen. Actualiza la matriz.`);
      if (partes.some((p) => String(p.operador ?? "").trim().toLowerCase() !== operador.toLowerCase() || (f.activo_id && String(p.activo_id) !== f.activo_id))) {
        throw new ApiError(409, `${operador}: los partes no son de este operador y máquina.`);
      }
      const activoId = partes[0]?.activo_id ?? f.activo_id ?? null;
      const activo = activoId
        ? (await client.query("SELECT nombre, tipo FROM campo_activos WHERE id = $1", [activoId])).rows[0] ?? null
        : null;
      // 🌾 Días marcados de esta fila (mantenimiento y causa mayor) y causas mayores de los días de sus partes.
      const diasFila = f.dia_ids.length ? await diasMarcadosPendientes(client, { ids: f.dia_ids, forUpdate: true }) : [];
      if (diasFila.length !== f.dia_ids.length) throw new ApiError(409, `${operador}: un día de mantenimiento o causa mayor ya se pagó o se quitó. Actualiza la matriz.`);
      if (diasFila.some((d) => d.operador.trim().toLowerCase() !== operador.toLowerCase())) throw new ApiError(409, `${operador}: hay días marcados de otro operador en esta fila.`);
      const fechaDe = (x: unknown) => (x instanceof Date ? x.toISOString() : String(x)).slice(0, 10);
      const partesDia = partes.map((p) => ({ fecha: fechaDe(p.fecha), qq: Number(p.qq || 0) }));
      const causas = await causasMayores(client, operador, [...new Set(partesDia.map((p) => p.fecha))]);
      const regla = reglaDe(tarifaPara(tarifasOp, operador, activoId, activo?.tipo ?? null), activo?.tipo ?? null);
      const tarifa = regla.tarifa;
      const unidad = regla.unidad;
      const calc = partes.length || diasFila.length
        ? calcularFilaOperador({ regla, partes: partesDia, causas: causas.keys(), mantenimientos: diasFila })
        : null;
      const calculo = calc && calc.total != null ? { total: calc.total } : null;
      const nota = f.nota?.trim() || "";
      const baseEsperada = f.es_sueldo_semanal ? sueldoSemanal : modalidadFija ? 0 : calculo?.total ?? null;
      const baseAjustada = baseEsperada != null ? Math.abs(f.base - baseEsperada) > 0.005 : partes.length > 0;
      if (baseAjustada && !nota) {
        throw new ApiError(400, baseEsperada != null
          ? `${operador}: la base cambió de ${usd(baseEsperada)} a ${usd(f.base)}; escribe la nota del ajuste.`
          : `${operador} no tiene tarifa para esa máquina: escribe una nota con cómo se calculó la base.`);
      }
      // Vales descontados: deben estar pendientes y quedar cubiertos por el descuento.
      const vales = f.vale_ids.length ? (await client.query(
        `SELECT id, monto::float AS monto, concepto FROM campo_movimientos
          WHERE id = ANY($1::uuid[]) AND signo = 'salida' AND estado = 'PENDIENTE_RENDICION' AND reversado_at IS NULL
          FOR UPDATE`,
        [f.vale_ids]
      )).rows : [];
      if (vales.length !== f.vale_ids.length) throw new ApiError(409, `${operador}: un vale ya fue rendido o anulado. Actualiza la matriz.`);
      const totalVales = Math.round(vales.reduce((s, v) => s + Number(v.monto), 0) * 100) / 100;
      if (f.descuentos + 0.005 < totalVales) {
        throw new ApiError(400, `${operador}: el descuento (${usd(f.descuentos)}) no cubre sus vales (${usd(totalVales)}). Sube el descuento o quita los vales.`);
      }
      if (!partes.length && !diasFila.length && !vales.length && !(monto > 0)) continue; // fila sin nada que pagar

      const motivo = [
        nota,
        baseAjustada && baseEsperada != null ? `Base ajustada de ${usd(baseEsperada)} a ${usd(f.base)}` : "",
        f.es_sueldo_semanal ? `Sueldo semanal ${usd(f.base)}` : `Base ${usd(f.base)}`,
        !modalidadFija && calc?.desglose ? calc.desglose : "",
        f.extras > 0 ? `Extras/bonos ${usd(f.extras)}` : "",
        f.descuentos > 0 ? `Descuentos ${usd(f.descuentos)}${vales.length ? ` (${vales.length} vale(s) ${usd(totalVales)})` : ""}` : ""
      ].filter(Boolean).join(" · ");
      const pagoActivoId = f.es_sueldo_semanal ? null : activoId;
      const pago = (await client.query(
        `INSERT INTO campo_nomina_pagos
           (operador_id, operador, activo_id, unidad, base, tarifa, monto_sugerido, monto, ajustado, motivo,
            desde, hasta, partes_count, cuenta_id, created_by, vale_ids, es_sueldo_semanal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12::date, $13, $14, $15, $16::uuid[], $17)
         RETURNING id`,
        [operadorCfg?.id ?? null, operador, pagoActivoId, unidad, f.base, modalidadFija ? null : tarifa, baseEsperada, monto,
         baseAjustada || f.extras > 0 || f.descuentos > 0, motivo,
         f.es_sueldo_semanal ? body.desde : [...partesDia.map((p) => p.fecha), ...diasFila.map((d) => d.fecha)].sort()[0] ?? body.desde ?? null,
         f.es_sueldo_semanal ? body.hasta : [...partesDia.map((p) => p.fecha), ...diasFila.map((d) => d.fecha)].sort().pop() ?? body.hasta ?? null,
         partes.length, body.cuenta_id, userId(req), vales.map((v) => v.id), f.es_sueldo_semanal]
      )).rows[0];
      if (monto > 0) {
        const extra = [f.extras > 0 ? `+ extras ${usd(f.extras)}` : "", f.descuentos > 0 ? `- desc. ${usd(f.descuentos)}` : ""].filter(Boolean).join(" ");
        const conceptoPago = f.es_sueldo_semanal
          ? `Sueldo semanal: ${operador} (${body.desde} al ${body.hasta})`
          : `Pago nomina: ${operador}${activo ? ` - ${activo.nombre}` : ""}`;
        const mov = (await client.query(
          `INSERT INTO campo_movimientos
             (fecha, cuenta_id, signo, monto, concepto, activo_id, naturaleza, created_by)
           VALUES (CURRENT_DATE, $1, 'salida', $2, $3, $4, 'pago_nomina_operador', $5)
           RETURNING id`,
          [body.cuenta_id, monto, `${conceptoPago}${extra ? ` (${extra})` : ""}`.slice(0, 400), pagoActivoId, userId(req)]
        )).rows[0];
        await client.query("UPDATE campo_nomina_pagos SET movimiento_id = $2 WHERE id = $1", [pago.id, mov.id]);
      }
      if (partes.length) {
        await client.query(
          `UPDATE campo_partes SET operador_pagado_at = now(), operador_pago_monto = $2, operador_pago_id = $3
            WHERE id = ANY($1::uuid[]) AND operador_pagado_at IS NULL`,
          [f.parte_ids, monto, pago.id]
        );
      }
      const diasPagados = [...new Set([...diasFila.map((d) => d.id), ...[...causas.values()].map((d) => d.id)])];
      if (diasPagados.length) {
        await client.query(
          `UPDATE campo_dias_operador SET operador_pagado_at = now(), operador_pago_monto = $2, operador_pago_id = $3
            WHERE id = ANY($1::uuid[]) AND operador_pagado_at IS NULL`,
          [diasPagados, monto, pago.id]
        );
      }
      // Vales descontados en la nómina: quedan rendidos por su monto (sin ajuste de caja).
      for (const v of vales) {
        await client.query(
          `UPDATE campo_movimientos
              SET estado = 'LIQUIDADO', monto_rendido = monto,
                  concepto = left(COALESCE(concepto, '') || ' · Descontado en nómina de ' || $2, 400)
            WHERE id = $1`,
          [v.id, operador]
        );
      }
      pagos.push({ operador, activo_nombre: activo?.nombre ?? null, monto, pago_id: pago.id, partes: partes.length, vales: vales.length });
    }
    if (!pagos.length) throw new ApiError(400, "No hay filas con algo que pagar.");
    return { pagos, total: Math.round(pagos.reduce((s, p) => s + p.monto, 0) * 100) / 100 };
  });
  res.status(201).json({ ok: true, ...result });
}));

// Liquidar (pagar al operador): marca los partes indicados como pagados para que
// no se vuelvan a sumar en la próxima nómina. No toca el cobro al cliente.
campoRouter.post("/nomina-operadores/liquidar", asyncRoute(async (req, res) => {
  const body = z.object({
    parte_ids: z.array(z.string().uuid()).min(1),
    cuenta_id: z.string().uuid(),
    monto: z.number().nonnegative(),
    motivo: z.string().max(300).optional()
  }).parse(req.body);
  if (new Set(body.parte_ids).size !== body.parte_ids.length) throw new ApiError(400, "La seleccion contiene partes repetidos.");
  const result = await inTransaction(async (client) => {
    const partes = (await client.query(
      `SELECT p.id, p.fecha, p.operador, p.activo_id, p.qq::float AS qq,
              a.nombre AS activo_nombre, a.tipo AS activo_tipo,
              t.tarifa::float AS tarifa, t.unidad
       FROM campo_partes p
       JOIN campo_activos a ON a.id = p.activo_id
       -- Tarifa del operador en ESTA máquina; si no tiene, la suya de otra máquina del mismo tipo (pedido del dueño
       -- 2026-10-29: LEONEL manejó la COS.8 un día y su tarifa está en la COS.10).
       LEFT JOIN LATERAL (
         SELECT t.tarifa, t.unidad, CASE WHEN t.activo_id = p.activo_id THEN NULL ELSE a2.nombre END AS maquina_tarifa
           FROM campo_tarifas_operador t JOIN campo_activos a2 ON a2.id = t.activo_id
          WHERE lower(t.operador) = lower(p.operador) AND t.activo = true
            AND (t.activo_id = p.activo_id OR a2.tipo = a.tipo)
          ORDER BY (t.activo_id = p.activo_id) DESC, a2.nombre
          LIMIT 1
       ) t ON true
       WHERE p.id = ANY($1::uuid[]) AND p.operador_pagado_at IS NULL
       ORDER BY p.fecha, p.id
       FOR UPDATE OF p`,
      [body.parte_ids]
    )).rows;
    if (partes.length !== body.parte_ids.length) throw new ApiError(409, "Uno o mas partes ya fueron liquidados o ya no existen.");

    const operador = String(partes[0].operador ?? "").trim();
    const activoId = String(partes[0].activo_id);
    if (!operador) throw new ApiError(409, "Los partes seleccionados no tienen operador asignado.");
    if (partes.some((p) => String(p.operador ?? "").trim().toLowerCase() !== operador.toLowerCase() || String(p.activo_id) !== activoId)) {
      throw new ApiError(409, "Solo se pueden liquidar juntos partes del mismo operador y maquina.");
    }
    const tarifa = partes[0].tarifa == null ? null : Number(partes[0].tarifa);
    if (tarifa == null) throw new ApiError(409, "Configura la tarifa del operador y la maquina antes de liquidar.");
    const fechaDe = (x: unknown) => (x instanceof Date ? x.toISOString() : String(x)).slice(0, 10);
    const partesDia = partes.map((p) => ({ fecha: fechaDe(p.fecha), qq: Number(p.qq || 0) }));
    const regla = reglaDe(tarifaPara(await tarifasActivas(client), operador, activoId, partes[0].activo_tipo), partes[0].activo_tipo);
    const unidad = regla.unidad;
    const causas = await causasMayores(client, operador, [...new Set(partesDia.map((p) => p.fecha))]);
    const calc = calcularFilaOperador({ regla, partes: partesDia, causas: causas.keys(), mantenimientos: [] });
    const calculo = { base: unidad === "QQ" ? partesDia.reduce((s, p) => s + p.qq, 0) : unidad === "DIA" ? new Set(partesDia.map((p) => p.fecha)).size : partes.length,
      total: calc.total ?? 0 };
    const ajustado = Math.abs(body.monto - calculo.total) > 0.005;
    const motivo = body.motivo?.trim() || null;
    if (ajustado && !motivo) throw new ApiError(400, "Indica el motivo del ajuste del pago.");

    const cuenta = (await client.query("SELECT id, nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id])).rows[0];
    if (!cuenta) throw new ApiError(404, "Cuenta de pago no encontrada.");
    if (cuenta.nombre === "CRUCE PILADORA") throw new ApiError(400, "La cuenta CRUCE PILADORA no puede usarse para pagar nomina.");
    if (body.monto > 0) await requireCajaAbierta([body.cuenta_id], client);
    if (body.monto > 0) await requireSaldoCajaDisponible(client, body.cuenta_id, body.monto);

    const pago = (await client.query(
      `INSERT INTO campo_nomina_pagos
         (operador, activo_id, unidad, base, tarifa, monto_sugerido, monto, ajustado, motivo,
          desde, hasta, partes_count, cuenta_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
               $10::date, $11::date, $12, $13, $14)
       RETURNING id`,
      [operador, activoId, unidad, calculo.base, tarifa, calculo.total,
       body.monto, ajustado, motivo, partes[0].fecha, partes[partes.length - 1].fecha,
       partes.length, body.cuenta_id, userId(req)]
    )).rows[0];

    let movimiento = null;
    if (body.monto > 0) {
      movimiento = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, activo_id, naturaleza, created_by)
         VALUES (CURRENT_DATE, $1, 'salida', $2, $3, $4, 'pago_nomina_operador', $5)
         RETURNING id`,
        [body.cuenta_id, body.monto, `Pago nomina: ${operador} - ${partes[0].activo_nombre}`, activoId, userId(req)]
      )).rows[0];
      await client.query("UPDATE campo_nomina_pagos SET movimiento_id = $2 WHERE id = $1", [pago.id, movimiento.id]);
    }
    const upd = await client.query(
      `UPDATE campo_partes
          SET operador_pagado_at = now(), operador_pago_monto = $2, operador_pago_id = $3
        WHERE id = ANY($1::uuid[]) AND operador_pagado_at IS NULL
        RETURNING id`,
      [body.parte_ids, body.monto, pago.id]
    );
    if (upd.rowCount !== partes.length) throw new ApiError(409, "No se pudo completar la liquidacion de todos los partes.");
    return { pago_id: pago.id, movimiento_id: movimiento?.id ?? null, pagados: upd.rowCount ?? 0, monto_sugerido: calculo.total };
  });
  res.status(201).json({ ok: true, ...result });
}));

// Historial de pagos de nómina de operadores (los más recientes primero), con su estado.
campoRouter.get("/nomina-operadores/pagos", asyncRoute(async (req, res) => {
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
  const rows = (await pool.query(
    `SELECT p.id, p.created_at, p.operador, o.cargo, a.nombre AS activo_nombre, p.monto::float AS monto,
            p.partes_count, p.desde::text AS desde, p.hasta::text AS hasta, p.motivo,
            p.es_sueldo_semanal, c.nombre AS cuenta_nombre, p.anulado_at, p.anulado_motivo
       FROM campo_nomina_pagos p
       LEFT JOIN campo_operadores o ON o.id = p.operador_id
       LEFT JOIN campo_activos a ON a.id = p.activo_id
       LEFT JOIN campo_cuentas c ON c.id = p.cuenta_id
      ORDER BY p.created_at DESC
      LIMIT $1`,
    [limit]
  )).rows;
  res.json(rows);
}));

// Anular un pago de nómina: devuelve el dinero a la cuenta (contra-movimiento), deja los partes otra vez
// «sin pagar» y devuelve los vales que ese pago había descontado. Conserva el historial (queda marcado anulado).
campoRouter.post("/nomina-operadores/pagos/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(5).max(400) }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const pago = (await client.query(
      "SELECT * FROM campo_nomina_pagos WHERE id = $1 FOR UPDATE",
      [req.params.id]
    )).rows[0];
    if (!pago) throw new ApiError(404, "Pago de nómina no encontrado");
    if (pago.anulado_at) throw new ApiError(409, "Este pago ya fue anulado.");
    const valeIds: string[] = pago.vale_ids ?? [];
    // Pagos anteriores a esta función no guardaron qué vales descontaron: no se pueden devolver solos.
    if (!pago.vale_ids && /vale\(s\)/.test(String(pago.motivo ?? ""))) {
      throw new ApiError(409, "Este pago descontó vales y es anterior a la función de anular: corrige los vales a mano antes.");
    }
    const uid = userId(req);

    let reversion = null;
    if (pago.movimiento_id) {
      const mov = (await client.query("SELECT * FROM campo_movimientos WHERE id = $1 FOR UPDATE", [pago.movimiento_id])).rows[0];
      if (!mov) throw new ApiError(409, "El movimiento de este pago ya no existe.");
      if (mov.reversado_at) throw new ApiError(409, "El movimiento de este pago ya fue reversado.");
      await requireCajaAbierta([mov.cuenta_id], client);
      reversion = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, activo_id, naturaleza, movimiento_origen_id, motivo_reversion, created_by)
         VALUES (CURRENT_DATE, $1, 'entrada', $2, $3, $4, 'reversion_nomina', $5, $6, $7)
         RETURNING id`,
        [mov.cuenta_id, mov.monto, `Anulación de pago de nómina: ${pago.operador}`.slice(0, 400), mov.activo_id, mov.id, body.motivo, uid]
      )).rows[0];
      await client.query("UPDATE campo_movimientos SET reversado_at = now(), reversado_por = $2 WHERE id = $1", [mov.id, uid]);
    }

    const partes = await client.query(
      `UPDATE campo_partes SET operador_pagado_at = NULL, operador_pago_monto = NULL, operador_pago_id = NULL
        WHERE operador_pago_id = $1 RETURNING id`,
      [pago.id]
    );
    await client.query(
      `UPDATE campo_dias_operador SET operador_pagado_at = NULL, operador_pago_monto = NULL, operador_pago_id = NULL
        WHERE operador_pago_id = $1`,
      [pago.id]
    );
    let vales = 0;
    if (valeIds.length) {
      const v = await client.query(
        `UPDATE campo_movimientos
            SET estado = 'PENDIENTE_RENDICION', monto_rendido = NULL,
                concepto = regexp_replace(COALESCE(concepto, ''), ' · Descontado en nómina de .*$', '')
          WHERE id = ANY($1::uuid[]) AND estado = 'LIQUIDADO' AND concepto LIKE '%Descontado en nómina de%'
          RETURNING id`,
        [valeIds]
      );
      if (v.rowCount !== valeIds.length) throw new ApiError(409, "Uno de los vales de este pago ya cambió de estado: corrígelo antes de anular.");
      vales = v.rowCount ?? 0;
    }
    await client.query(
      "UPDATE campo_nomina_pagos SET anulado_at = now(), anulado_por = $2, anulado_motivo = $3 WHERE id = $1",
      [pago.id, uid, body.motivo]
    );
    return { ok: true, reversion_id: reversion?.id ?? null, partes_liberados: partes.rowCount ?? 0, vales_devueltos: vales };
  });
  res.status(201).json(result);
}));

// ── Conciliación / Cruce de fletes: crédito a favor → convertir parte y aplicar ─
// El "crédito a favor" de un cliente-piladora = Σ(entradas − salidas) en la cuenta
// interna 'CRUCE PILADORA' con servicio_id NULL (entrada = crédito generado al
// cruzar un flete sin servicio que emparejar; salida = crédito consumido al
// aplicarlo). El SELECT es la ÚNICA fuente del crédito disponible. Las salidas de una COMPENSACIÓN (pagan una CxP de
// Transporte, `cxp_id`) no consumen crédito: su entrada abona un servicio (2026-10-28, quedaba en negativo).
const CREDITO_DISPONIBLE_SQL = `
  COALESCE(SUM(CASE WHEN m.signo = 'entrada' THEN m.monto ELSE -m.monto END)
    FILTER (WHERE m.servicio_id IS NULL AND m.cxp_id IS NULL AND ct.nombre = 'CRUCE PILADORA'), 0)`;

// Lista de clientes-piladora con crédito a favor disponible + cuántos partes
// pendientes ('por_cobrar') tienen (por nombre) para poder convertirlos.
campoRouter.get("/conciliacion/creditos", asyncRoute(async (_req, res) => {
  const rows = (await pool.query(
    `SELECT c.id AS cliente_id, c.nombre AS cliente_nombre,
            (${CREDITO_DISPONIBLE_SQL})::float AS credito,
            (SELECT COUNT(*) FROM campo_partes p
              WHERE p.estado = 'por_cobrar' AND lower(trim(p.cliente)) = lower(trim(c.nombre)))::int AS partes_pendientes
     FROM campo_clientes c
     LEFT JOIN campo_movimientos m ON m.cliente_id = c.id
     LEFT JOIN campo_cuentas ct ON ct.id = m.cuenta_id
     WHERE c.tipo = 'piladora'
     GROUP BY c.id, c.nombre
     HAVING (${CREDITO_DISPONIBLE_SQL}) > 0.005
     ORDER BY credito DESC`
  )).rows;
  const total = rows.reduce((s: number, r: { credito: number }) => s + r.credito, 0);
  res.json({ creditos: rows, total_credito: Math.round(total * 100) / 100 });
}));

// Convertir un Parte Diario en Servicio y aplicar el crédito a favor del cliente.
// Transacción atómica: (a) crea el servicio desde el parte, (b) marca el parte
// 'cobrado', (c) aplica el crédito con doble asiento en 'CRUCE PILADORA' (salida
// que consume el crédito + entrada/abono que salda el servicio).
campoRouter.post("/conciliacion/convertir-y-aplicar", asyncRoute(async (req, res) => {
  const body = z.object({
    parte_id: z.string().uuid(),
    cliente_id: z.string().uuid(),
    // Tarifa del flete: valor cerrado, o precio por QQ (se calcula con el qq del parte).
    precio_unitario: z.number().positive().nullable().optional(),
    valor: z.number().positive().nullable().optional(),
    // Crédito a aplicar; por defecto el máximo posible (min entre disponible y valor).
    aplicar_credito: z.number().nonnegative().nullable().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    const parte = (await client.query("SELECT * FROM campo_partes WHERE id = $1 FOR UPDATE", [body.parte_id])).rows[0];
    if (!parte) throw new ApiError(404, "Parte no encontrado");
    if (parte.estado !== "por_cobrar") throw new ApiError(409, "Este parte ya tiene un cobro generado.");

    const cli = (await client.query("SELECT id, nombre FROM campo_clientes WHERE id = $1", [body.cliente_id])).rows[0];
    if (!cli) throw new ApiError(404, "Cliente no encontrado");
    // El crédito de una piladora solo paga fletes de ESA piladora: el parte debe ser suyo.
    const esDelCliente = parte.cliente_id
      ? String(parte.cliente_id) === String(cli.id)
      : String(parte.cliente ?? "").trim().toLowerCase() === String(cli.nombre ?? "").trim().toLowerCase();
    if (!esDelCliente) {
      throw new ApiError(409, `Este parte es de «${String(parte.cliente).trim()}», no de «${cli.nombre}»: su crédito no puede pagarlo.`);
    }

    // Valor del servicio: por precio×qq o valor cerrado.
    const qq = Number(parte.qq);
    let valor = body.valor ?? null;
    if (body.precio_unitario != null) valor = Math.round(qq * body.precio_unitario * 100) / 100;
    if (valor == null || !(valor > 0)) throw new ApiError(400, "Indica la tarifa del flete (valor cerrado o precio por QQ).");

    // (a) Servicio (tipo 'flete') desde el parte + (b) marcar parte cobrado.
    const servicio = (await client.query(
      `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, qq, precio_unitario, valor, notas, created_by)
       VALUES ($1, $2, $3, 'flete', $4, $5, $6, $7, $8)
       RETURNING *`,
      [parte.fecha, cli.id, parte.activo_id, qq, body.precio_unitario ?? null, valor,
       `Conversión de parte de flete (${String(parte.cliente).trim()})`, userId(req)]
    )).rows[0];
    await client.query("UPDATE campo_partes SET estado = 'cobrado', servicio_id = $2 WHERE id = $1", [parte.id, servicio.id]);

    // (c) Crédito disponible del cliente (lock de sus filas de crédito para serializar).
    const cuentaCruce = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = 'CRUCE PILADORA'")).rows[0]?.id ?? null;
    let disponible = 0;
    if (cuentaCruce) {
      await client.query(
        "SELECT 1 FROM campo_movimientos WHERE cliente_id = $1 AND cuenta_id = $2 AND servicio_id IS NULL AND cxp_id IS NULL FOR UPDATE",
        [cli.id, cuentaCruce]
      );
      disponible = Number((await client.query(
        `SELECT COALESCE(SUM(CASE WHEN signo = 'entrada' THEN monto ELSE -monto END), 0)::float AS c
         FROM campo_movimientos WHERE cliente_id = $1 AND cuenta_id = $2 AND servicio_id IS NULL AND cxp_id IS NULL`,
        [cli.id, cuentaCruce]
      )).rows[0].c);
    }

    // Aplicar = min(pedido|disponible, disponible, valor). No sobrepasa el servicio.
    const pedido = body.aplicar_credito != null ? body.aplicar_credito : disponible;
    const aplicar = Math.round(Math.min(pedido, disponible, valor) * 100) / 100;
    if (aplicar > 0.005 && cuentaCruce) {
      // Salida que CONSUME el crédito a favor (servicio_id NULL).
      await client.query(
        `INSERT INTO campo_movimientos (cuenta_id, signo, monto, concepto, cliente_id, created_by)
         VALUES ($1, 'salida', $2, $3, $4, $5)`,
        [cuentaCruce, aplicar, `Consumo de crédito a favor · Servicio de flete`, cli.id, userId(req)]
      );
      // Entrada/abono que SALDA el nuevo servicio (servicio_id set).
      await client.query(
        `INSERT INTO campo_movimientos (cuenta_id, signo, monto, concepto, servicio_id, cliente_id, created_by)
         VALUES ($1, 'entrada', $2, $3, $4, $5, $6)`,
        [cuentaCruce, aplicar, `Aplicación de crédito a favor`, servicio.id, cli.id, userId(req)]
      );
    }

    const saldo = Number((await client.query(
      "SELECT saldo_pendiente FROM campo_servicios_saldo WHERE id = $1", [servicio.id]
    )).rows[0].saldo_pendiente);

    return {
      servicio,
      aplicado: aplicar,
      credito_restante: Math.round((disponible - aplicar) * 100) / 100,
      saldo_servicio: saldo
    };
  });
  res.status(201).json(result);
}));

// ── Cuentas por Cobrar (CxC) de Transporte: abono manual del agricultor ──────
// La CxC se LEE del estado de cuenta de clientes (saldos de campo_servicios, misma
// fuente única). Aquí solo se agrega un abono directo (efectivo) que se reparte
// FIFO entre los servicios pendientes del cliente. NO hay doble contabilidad: si
// un servicio ya se cruzó desde la Liquidación, su saldo ya viene reducido.
campoRouter.post("/cxc/abono", asyncRoute(async (req, res) => {
  const body = z.object({
    cliente_id: z.string().uuid(),
    monto: z.number().positive(),
    cuenta_id: z.string().uuid(),
    fecha: fechaSchema.optional(),
    concepto: z.string().max(300).optional(),
    // Efectivo (CAJA) · Transferencia o Cheque (BANCO u otra cuenta que no sea CAJA), con su número.
    medio_pago: z.enum(["EFECTIVO", "TRANSFERENCIA", "CHEQUE"]).optional(),
    referencia: z.string().trim().max(60).optional()
  }).parse(req.body);
  const cta = await pool.query("SELECT nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id]);
  if (!cta.rowCount) throw new ApiError(404, "Cuenta no encontrada");
  if (cta.rows[0].nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);
  const esCaja = String(cta.rows[0].nombre).trim().toUpperCase() === "CAJA";
  const medio = body.medio_pago ?? (esCaja ? "EFECTIVO" : "TRANSFERENCIA");
  if (medio !== "EFECTIVO" && esCaja) {
    throw new ApiError(400, `Un cobro por ${medio === "CHEQUE" ? "cheque" : "transferencia"} entra al BANCO, no a la CAJA.`);
  }
  const referencia = body.referencia?.trim() || null;
  const etiquetaMedio = medio === "EFECTIVO" ? "" : ` · ${medio === "CHEQUE" ? "Cheque" : "Transferencia"}${referencia ? ` N.º ${referencia}` : ""}`;
  const cli = await pool.query("SELECT nombre FROM campo_clientes WHERE id = $1", [body.cliente_id]);
  if (!cli.rowCount) throw new ApiError(404, "Cliente no encontrado");

  const result = await inTransaction(async (client) => {
    await requireCajaAbierta([body.cuenta_id], client);
    // 1) Se BLOQUEAN los servicios del cliente. 2) Recién entonces se lee el saldo con una consulta NUEVA: si el
    //    candado y el saldo van en la misma consulta, el saldo se lee ANTES de esperar al otro abono y dos abonos
    //    simultáneos cobran de más (el saldo del servicio quedaba negativo).
    await client.query("SELECT s.id FROM campo_servicios s WHERE s.cliente_id = $1 ORDER BY s.fecha, s.created_at FOR UPDATE", [body.cliente_id]);
    // Servicios pendientes del cliente (FIFO por fecha) con su saldo real.
    const pend = (await client.query(
      `SELECT s.id, sv.saldo_pendiente::float AS saldo
       FROM campo_servicios s JOIN campo_servicios_saldo sv ON sv.id = s.id
       WHERE s.cliente_id = $1 AND sv.saldo_pendiente > 0.005
       ORDER BY s.fecha ASC, s.created_at ASC`,
      [body.cliente_id]
    )).rows as Array<{ id: string; saldo: number }>;
    const totalPend = Math.round(pend.reduce((s, r) => s + Number(r.saldo), 0) * 100) / 100;
    if (body.monto > totalPend + 0.005) {
      throw new ApiError(422, `El abono (${body.monto.toFixed(2)}) supera el saldo pendiente del cliente (${totalPend.toFixed(2)}).`);
    }
    let restante = Math.round(body.monto * 100) / 100;
    let afectados = 0;
    for (const s of pend) {
      if (restante <= 0.005) break;
      const abono = Math.round(Math.min(restante, Number(s.saldo)) * 100) / 100;
      await client.query(
        `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, servicio_id, cliente_id, created_by, medio_pago, referencia)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, 'entrada', $3, $4, $5, $6, $7, $8, $9)`,
        [body.fecha ?? null, body.cuenta_id, abono, (body.concepto?.trim() || "Abono directo de flete/cosecha") + etiquetaMedio, s.id, body.cliente_id, userId(req),
         medio, referencia]
      );
      restante = Math.round((restante - abono) * 100) / 100;
      afectados++;
    }
    return { aplicado: Math.round((body.monto - restante) * 100) / 100, servicios_afectados: afectados, medio_pago: medio, cuenta: cta.rows[0].nombre };
  });
  res.status(201).json(result);
}));

// ── Cuenta consolidada CxC/CxP por persona ──────────────────────────────────
// No fusiona ni elimina documentos: presenta el neto y permite compensar ambos
// saldos mediante la cuenta puente, dejando cada aplicación trazable.
campoRouter.get("/cuentas-consolidadas", asyncRoute(async (_req, res) => {
  const rows = (await pool.query(
    `WITH cxc AS (
       SELECT s.cliente_id, SUM(v.saldo_pendiente)::float AS por_cobrar,
              COUNT(*) FILTER (WHERE v.saldo_pendiente > 0.005)::int AS cargos_cxc
         FROM campo_servicios s JOIN campo_servicios_saldo v ON v.id = s.id
        WHERE v.saldo_pendiente > 0.005 GROUP BY s.cliente_id
     ), cxp AS (
       SELECT p.cliente_id,
              SUM(p.monto - COALESCE(m.pagado, 0))::float AS por_pagar,
              COUNT(*) FILTER (WHERE p.monto - COALESCE(m.pagado, 0) > 0.005)::int AS cargos_cxp
         FROM campo_cxp p
         LEFT JOIN (SELECT cxp_id, SUM(monto) AS pagado FROM campo_movimientos
                     WHERE signo = 'salida' AND cxp_id IS NOT NULL GROUP BY cxp_id) m ON m.cxp_id = p.id
        WHERE p.cliente_id IS NOT NULL AND p.monto - COALESCE(m.pagado, 0) > 0.005
        GROUP BY p.cliente_id
     )
     SELECT c.id AS cliente_id, c.nombre, c.identificacion,
            COALESCE(x.por_cobrar, 0)::float AS por_cobrar,
            COALESCE(p.por_pagar, 0)::float AS por_pagar,
            COALESCE(x.cargos_cxc, 0)::int AS cargos_cxc,
            COALESCE(p.cargos_cxp, 0)::int AS cargos_cxp
       FROM campo_clientes c
       LEFT JOIN cxc x ON x.cliente_id = c.id
       LEFT JOIN cxp p ON p.cliente_id = c.id
      WHERE COALESCE(x.por_cobrar, 0) > 0.005 OR COALESCE(p.por_pagar, 0) > 0.005
      ORDER BY abs(COALESCE(x.por_cobrar, 0) - COALESCE(p.por_pagar, 0)) DESC, c.nombre`
  )).rows.map((r) => ({ ...r, ...saldoNeto(r.por_cobrar, r.por_pagar) }));
  const totales = rows.reduce((a, r) => ({
    por_cobrar: Math.round((a.por_cobrar + r.por_cobrar) * 100) / 100,
    por_pagar: Math.round((a.por_pagar + r.por_pagar) * 100) / 100,
    saldo_neto: Math.round((a.saldo_neto + r.saldo_neto) * 100) / 100
  }), { por_cobrar: 0, por_pagar: 0, saldo_neto: 0 });
  res.json({ cuentas: rows, totales });
}));

async function leerComprobanteCompensacion(db: Q, id: string) {
  const cabecera = (await db.query(
    `SELECT x.id, x.fecha, x.monto::float AS monto, x.cxc_antes::float AS cxc_antes,
            x.cxp_antes::float AS cxp_antes, x.created_at, c.id AS cliente_id,
            c.nombre, c.identificacion
       FROM campo_compensaciones x JOIN campo_clientes c ON c.id = x.cliente_id
      WHERE x.id = $1`, [id]
  )).rows[0];
  if (!cabecera) throw new ApiError(404, "Comprobante de compensación no encontrado.");
  const cxc = (await db.query(
    `SELECT s.id, s.fecha, s.tipo, s.notas AS detalle, a.nombre AS maquina,
            m.monto::float AS aplicado
       FROM campo_movimientos m JOIN campo_servicios s ON s.id = m.servicio_id
       JOIN campo_activos a ON a.id = s.activo_id
      WHERE m.compensacion_id = $1 AND m.signo = 'entrada'
      ORDER BY s.fecha, s.created_at`, [id]
  )).rows;
  const cxp = (await db.query(
    `SELECT p.id, p.fecha, p.concepto AS detalle, p.acreedor, m.monto::float AS aplicado
       FROM campo_movimientos m JOIN campo_cxp p ON p.id = m.cxp_id
      WHERE m.compensacion_id = $1 AND m.signo = 'salida'
      ORDER BY p.fecha, p.created_at`, [id]
  )).rows;
  return { ...cabecera, saldo_neto: Math.round((cabecera.cxc_antes - cabecera.cxp_antes) * 100) / 100, cxc, cxp };
}

campoRouter.get("/cuentas-consolidadas/comprobantes/:id", asyncRoute(async (req, res) => {
  res.json(await leerComprobanteCompensacion(pool, String(req.params.id)));
}));

campoRouter.post("/cuentas-consolidadas/:clienteId/compensar", asyncRoute(async (req, res) => {
  const body = z.object({ fecha: fechaSchema.optional() }).parse(req.body);
  const comprobante = await inTransaction(async (client) => {
    const persona = (await client.query(
      "SELECT id, nombre FROM campo_clientes WHERE id = $1 FOR UPDATE", [req.params.clienteId]
    )).rows[0];
    if (!persona) throw new ApiError(404, "Persona no encontrada.");

    const comp = await compensarClienteCampo(client, String(persona.id), { fecha: body.fecha ?? null, userId: userId(req) });
    if (!comp) throw new ApiError(409, "Esta persona no tiene saldos pendientes en ambos lados para compensar.");
    return leerComprobanteCompensacion(client, comp.id);
  });
  res.status(201).json(comprobante);
}));

// ── Cuentas por Pagar (CxP) de Transporte: deudas operativas propias ─────────
// Mantenedor independiente (talleres, repuestos, gasolinera, choferes…). El saldo
// y el estado se DERIVAN de los abonos (campo_movimientos 'salida' con cxp_id).
const CXP_SELECT = `
  SELECT c.id, c.fecha, c.acreedor, c.concepto, c.monto::float AS monto, c.created_at,
    c.categoria_id, c.activo_id, c.vence, c.origen, c.cliente_id, cl.nombre AS cliente_nombre,
    COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m WHERE m.cxp_id = c.id AND m.signo = 'salida'), 0)::float AS pagado,
    (c.monto - COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m WHERE m.cxp_id = c.id AND m.signo = 'salida'), 0))::float AS saldo,
    CASE WHEN c.monto - COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m WHERE m.cxp_id = c.id AND m.signo = 'salida'), 0) <= 0.005
         THEN 'pagado' ELSE 'pendiente' END AS estado
  FROM campo_cxp c
  LEFT JOIN campo_clientes cl ON cl.id = c.cliente_id`;

campoRouter.get("/cxp", asyncRoute(async (req, res) => {
  const q = z.object({ estado: z.enum(["pendiente", "pagado"]).optional() }).parse(req.query);
  const rows0 = (await pool.query(`${CXP_SELECT} ORDER BY c.fecha DESC, c.created_at DESC LIMIT 500`)).rows;
  const notasCxp = await comprobantesDe(rows0.map((r) => r.id));
  const rows = rows0.map((r) => ({ ...r, comprobante_url: notasCxp.get(r.id) ?? null }));
  const out = q.estado ? rows.filter((r) => r.estado === q.estado) : rows;
  const totalPendiente = out.reduce((s: number, r: { saldo: number }) => s + (r.saldo > 0 ? r.saldo : 0), 0);
  res.json({ cuentas: out, total_pendiente: Math.round(totalPendiente * 100) / 100 });
}));

campoRouter.post("/cxp", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    acreedor: z.string().min(1).max(160),
    cliente_id: z.string().uuid().nullable().optional(),
    concepto: z.string().max(400).optional(),
    monto: z.number().positive()
  }).parse(req.body);
  const cliente = body.cliente_id
    ? (await pool.query("SELECT id, nombre FROM campo_clientes WHERE id = $1", [body.cliente_id])).rows[0]
    : (await pool.query("SELECT id, nombre FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($1)) LIMIT 1", [body.acreedor])).rows[0];
  if (body.cliente_id && !cliente) throw new ApiError(404, "La persona seleccionada ya no existe en el directorio.");
  const row = (await pool.query(
    `INSERT INTO campo_cxp (fecha, acreedor, cliente_id, concepto, monto, created_by)
     VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, $6) RETURNING id`,
    [body.fecha ?? null, cliente?.nombre ?? body.acreedor.trim(), cliente?.id ?? null,
     body.concepto?.trim() || null, body.monto, userId(req)]
  )).rows[0];
  const full = (await pool.query(`${CXP_SELECT} WHERE c.id = $1`, [row.id])).rows[0];
  res.status(201).json(full);
}));

// Pago de una cuenta agrupada por persona/proveedor. Conserva cada documento
// CxP y reparte el pago FIFO dentro de una sola transaccion.
campoRouter.post("/cxp/pagar-grupo", asyncRoute(async (req, res) => {
  const body = z.object({
    cliente_id: z.string().uuid().optional(),
    acreedor: z.string().trim().min(1).max(160).optional(),
    monto: z.number().positive(),
    cuenta_id: z.string().uuid(),
    fecha: fechaSchema.optional()
  }).superRefine((v, ctx) => {
    if (!v.cliente_id && !v.acreedor) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Indica la persona o acreedor" });
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const cuenta = (await client.query("SELECT id, nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id])).rows[0];
    if (!cuenta) throw new ApiError(404, "Cuenta no encontrada");
    if (cuenta.nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);
    const persona = body.cliente_id
      ? (await client.query("SELECT nombre FROM campo_clientes WHERE id = $1", [body.cliente_id])).rows[0]
      : null;
    if (body.cliente_id && !persona) throw new ApiError(404, "La persona ya no existe en el directorio.");
    const nombre = persona?.nombre ?? body.acreedor!.trim();
    if (body.cliente_id) {
      await client.query(
        "UPDATE campo_cxp SET cliente_id = $1 WHERE cliente_id IS NULL AND lower(trim(acreedor)) = lower(trim($2))",
        [body.cliente_id, nombre]
      );
    }
    const params = body.cliente_id ? [body.cliente_id] : [nombre];
    const condicion = body.cliente_id ? "p.cliente_id = $1" : "lower(trim(p.acreedor)) = lower(trim($1))";
    await client.query(`SELECT p.id FROM campo_cxp p WHERE ${condicion} ORDER BY p.fecha, p.created_at FOR UPDATE`, params);
    const deudas = (await client.query(
      `SELECT p.id, p.fecha, p.acreedor, p.concepto, p.categoria_id, p.activo_id,
              (p.monto - COALESCE((SELECT SUM(m.monto) FROM campo_movimientos m
                                    WHERE m.cxp_id = p.id AND m.signo = 'salida'), 0))::float AS saldo
         FROM campo_cxp p WHERE ${condicion} ORDER BY p.fecha, p.created_at`, params
    )).rows.filter((p) => Number(p.saldo) > 0.005);
    const total = Math.round(deudas.reduce((s, p) => s + Number(p.saldo), 0) * 100) / 100;
    if (!(total > 0.005)) throw new ApiError(409, "Esta cuenta ya no tiene saldo pendiente.");
    if (body.monto > total + 0.005) throw new ApiError(422, `El pago (${body.monto.toFixed(2)}) supera el saldo agrupado (${total.toFixed(2)}).`);
    await requireCajaAbierta([body.cuenta_id], client);
    await requireSaldoCajaDisponible(client, body.cuenta_id, body.monto);
    const aplicaciones = repartirCompensacion(deudas, body.monto);
    const detalle: Array<{ id: string; fecha: string; concepto: string | null; saldo_antes: number; aplicado: number }> = [];
    for (const aplicacion of aplicaciones) {
      const deuda = deudas.find((p) => p.id === aplicacion.id)!;
      await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, cxp_id, created_by, categoria_id, activo_id, proveedor)
         VALUES (COALESCE($1::date, CURRENT_DATE), $2, 'salida', $3, $4, $5, $6, $7, $8, $9)`,
        [body.fecha ?? null, body.cuenta_id, aplicacion.monto, `Pago agrupado CxP · ${nombre}`,
         deuda.id, userId(req), deuda.categoria_id ?? null, deuda.activo_id ?? null, nombre]
      );
      detalle.push({ id: deuda.id, fecha: deuda.fecha, concepto: deuda.concepto, saldo_antes: Number(deuda.saldo), aplicado: aplicacion.monto });
    }
    return {
      fecha: body.fecha ?? hoyEc(), acreedor: nombre,
      cuenta: cuenta.nombre, monto: Math.round(body.monto * 100) / 100,
      saldo_antes: total, saldo_despues: Math.round((total - body.monto) * 100) / 100,
      aplicaciones: detalle
    };
  });
  res.status(201).json(result);
}));

campoRouter.post("/cxp/:id/abono", asyncRoute(async (req, res) => {
  const body = z.object({
    monto: z.number().positive(),
    cuenta_id: z.string().uuid(),
    fecha: fechaSchema.optional(),
    concepto: z.string().max(300).optional()
  }).parse(req.body);
  const cta = await pool.query("SELECT nombre FROM campo_cuentas WHERE id = $1", [body.cuenta_id]);
  if (!cta.rowCount) throw new ApiError(404, "Cuenta no encontrada");
  if (cta.rows[0].nombre === CUENTA_INTERNA_CRUCE) throw new ApiError(400, MSG_CUENTA_INTERNA);
  const row = await inTransaction(async (client) => {
    const cxp = (await client.query("SELECT id, acreedor, monto, categoria_id, activo_id FROM campo_cxp WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!cxp) throw new ApiError(404, "Cuenta por pagar no encontrada");
    await requireCajaAbierta([body.cuenta_id], client);
    await requireSaldoCajaDisponible(client, body.cuenta_id, body.monto);
    const pagado = Number((await client.query(
      "SELECT COALESCE(SUM(monto),0)::float AS p FROM campo_movimientos WHERE cxp_id = $1 AND signo = 'salida'", [req.params.id]
    )).rows[0].p);
    const saldo = Math.round((Number(cxp.monto) - pagado) * 100) / 100;
    if (body.monto > saldo + 0.005) {
      throw new ApiError(422, `El pago (${body.monto.toFixed(2)}) supera el saldo pendiente (${saldo.toFixed(2)}).`);
    }
    await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, cxp_id, created_by, categoria_id, activo_id, proveedor)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, 'salida', $3, $4, $5, $6, $7, $8, $9)`,
      [body.fecha ?? null, body.cuenta_id, body.monto, body.concepto?.trim() || `Pago CxP · ${cxp.acreedor}`, req.params.id, userId(req),
       cxp.categoria_id ?? null, cxp.activo_id ?? null, cxp.acreedor]
    );
    return (await client.query(`${CXP_SELECT} WHERE c.id = $1`, [req.params.id])).rows[0];
  });
  res.status(201).json(row);
}));

campoRouter.delete("/cxp/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  await inTransaction(async (client) => {
    const cxp = (await client.query("SELECT origen FROM campo_cxp WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!cxp) throw new ApiError(404, "Cuenta por pagar no encontrada");
    if (cxp.origen === "GASTO_PAGADO_MATRIZ" || cxp.origen === "ANTICIPO_MATRIZ") throw new ApiError(409, "Este gasto lo pagó la caja de la piladora: se anula desde esa Caja.");
    const pagos = Number((await client.query(
      "SELECT COUNT(*)::int AS n FROM campo_movimientos WHERE cxp_id = $1", [req.params.id]
    )).rows[0].n);
    if (pagos > 0) throw new ApiError(409, "No se puede eliminar: la cuenta ya tiene pagos registrados. Reversa los pagos primero.");
    // Una nota del taller a crédito dejó sus renglones en la hoja de vida: se van con la cuenta.
    await client.query(
      `DELETE FROM equipment_maintenance WHERE campo_mantenimiento_id IN (SELECT id FROM campo_mantenimientos WHERE cxp_id = $1)`,
      [req.params.id]
    );
    await client.query("DELETE FROM campo_mantenimientos WHERE cxp_id = $1", [req.params.id]);
    await client.query("DELETE FROM campo_cxp WHERE id = $1", [req.params.id]);
  });
  res.json({ ok: true });
}));

// ════════════════════════════════════════════════════════════════════════════
// REPORTES DE CAMPO (V2). Solo lectura. TODO el cálculo es SQL (GROUP BY / SUM);
// el servidor solo arma la forma de la respuesta. No hay tablas nuevas: todo
// sale de campo_servicios / campo_movimientos / vista campo_servicios_saldo.
// ════════════════════════════════════════════════════════════════════════════

// Rango del período: por mes (YYYY-MM) o por desde/hasta. Devuelve fechas ISO.
function rangoPeriodo(q: { mes?: string; desde?: string; hasta?: string }): { desde: string; hasta: string } {
  if (q.mes) {
    const [y, m] = q.mes.split("-").map(Number);
    const desde = `${q.mes}-01`;
    const hasta = new Date(y, m, 0).toISOString().slice(0, 10); // último día del mes
    return { desde, hasta };
  }
  const hoy = hoyEc();
  return { desde: q.desde ?? "1900-01-01", hasta: q.hasta ?? hoy };
}

// 1) SALDO DE CAJA por cuenta (entradas − salidas) a una fecha de corte, + total.
campoRouter.get("/reportes/saldo-caja", asyncRoute(async (req, res) => {
  const q = z.object({ hasta: fechaSchema.optional() }).parse(req.query);
  const hasta = q.hasta ?? hoyEc();
  const cuentas = (await pool.query(
    `SELECT c.id, c.nombre,
            COALESCE(SUM(CASE WHEN m.signo = 'entrada' THEN m.monto ELSE -m.monto END), 0)::float AS saldo
     FROM campo_cuentas c
     LEFT JOIN campo_movimientos m ON m.cuenta_id = c.id AND m.fecha <= $1
     GROUP BY c.id, c.nombre
     ORDER BY c.nombre`,
    [hasta]
  )).rows;
  const total = (await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN signo = 'entrada' THEN monto ELSE -monto END), 0)::float AS total
     FROM campo_movimientos WHERE fecha <= $1`,
    [hasta]
  )).rows[0].total;
  const total_disponible = cuentas
    .filter((c) => c.nombre !== "CRUCE PILADORA")
    .reduce((sum, c) => sum + Number(c.saldo || 0), 0);
  res.json({ corte: hasta, cuentas, total, total_disponible: Math.round(total_disponible * 100) / 100 });
}));

// 2) CUENTAS POR COBRAR (a HOY): servicios con saldo > 0, agrupados por cliente
//    con antigüedad y TRAMO (0-30/31-60/61-90/+90 según hoy − fecha), subtotales
//    por tramo, detalle por servicio y total general. Todo el cálculo en SQL.
// Expresión de tramo reutilizada (recibe la columna de días).
const TRAMO_SQL = (dias: string) => `
  CASE WHEN ${dias} <= 30 THEN '0-30'
       WHEN ${dias} <= 60 THEN '31-60'
       WHEN ${dias} <= 90 THEN '61-90'
       ELSE '+90' END`;
const TRAMOS = ["0-30", "31-60", "61-90", "+90"];

campoRouter.get("/reportes/por-cobrar", asyncRoute(async (_req, res) => {
  // Por cliente: saldo, antigüedad máx/mín y el tramo según su deuda más vieja.
  const porCliente = (await pool.query(
    `SELECT cl.id AS cliente_id, cl.nombre AS cliente_nombre,
            COUNT(*)::int AS servicios,
            SUM(v.saldo_pendiente)::float AS saldo,
            MAX((CURRENT_DATE - v.fecha))::int AS antiguedad_max_dias,
            MIN((CURRENT_DATE - v.fecha))::int AS antiguedad_min_dias,
            ${TRAMO_SQL("MAX((CURRENT_DATE - v.fecha))")} AS tramo
     FROM campo_servicios_saldo v
     JOIN campo_clientes cl ON cl.id = v.cliente_id
     WHERE v.saldo_pendiente > 0.005
     GROUP BY cl.id, cl.nombre
     ORDER BY saldo DESC`
  )).rows;
  const detalle = (await pool.query(
    `SELECT v.id AS servicio_id, v.fecha, v.cliente_id, cl.nombre AS cliente_nombre, a.nombre AS activo_nombre,
            (SELECT string_agg(DISTINCT trim(p.operador), ', ') FROM campo_partes p
                WHERE p.servicio_id = v.id AND NULLIF(trim(p.operador), '') IS NOT NULL) AS operador,
            v.tipo, v.valor::float AS valor, v.cobrado::float AS cobrado, v.saldo_pendiente::float AS saldo,
            (CURRENT_DATE - v.fecha)::int AS antiguedad_dias,
            ${TRAMO_SQL("(CURRENT_DATE - v.fecha)")} AS tramo
     FROM campo_servicios_saldo v
     JOIN campo_clientes cl ON cl.id = v.cliente_id
     JOIN campo_activos a ON a.id = v.activo_id
     WHERE v.saldo_pendiente > 0.005
     ORDER BY antiguedad_dias DESC, cl.nombre`
  )).rows;
  // Subtotal por tramo (por SERVICIO): cada saldo cae en su bucket de antigüedad.
  const tramoRows = (await pool.query(
    `SELECT ${TRAMO_SQL("(CURRENT_DATE - fecha)")} AS tramo,
            SUM(saldo_pendiente)::float AS saldo, COUNT(*)::int AS servicios
     FROM campo_servicios_saldo
     WHERE saldo_pendiente > 0.005
     GROUP BY tramo`
  )).rows;
  const total = (await pool.query(
    `SELECT COALESCE(SUM(saldo_pendiente), 0)::float AS total
     FROM campo_servicios_saldo WHERE saldo_pendiente > 0.005`
  )).rows[0].total;
  // Los 4 tramos SIEMPRE presentes y en orden (relleno a 0 lo que SQL no trajo).
  const porTramo = TRAMOS.map((t) => {
    const r = tramoRows.find((x) => x.tramo === t);
    return { tramo: t, saldo: r ? r.saldo : 0, servicios: r ? r.servicios : 0 };
  });
  res.json({ por_cliente: porCliente, detalle, por_tramo: porTramo, total_general: total });
}));

// 3) POR MÁQUINA Y MES: ingresos, gastos por categoría y ganancia por activo.
//    Los gastos SIN activo_id NO se prorratean: van en la fila "SIN ASIGNAR".
campoRouter.get("/reportes/por-maquina", asyncRoute(async (req, res) => {
  const q = z.object({
    mes: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    desde: fechaSchema.optional(),
    hasta: fechaSchema.optional()
  }).parse(req.query);
  const { desde, hasta } = rangoPeriodo(q);

  // Mismas cuentas que el Estado de resultados (services/campo-resultados.ts): ingresos devengados, gastos de caja,
  // compras a crédito y lo que pagaron CEYRO o un socio. Los cruces no son gasto.
  const activos = (await pool.query("SELECT id, nombre, tipo FROM campo_activos")).rows;
  const [lineas, qq] = await Promise.all([lineasDelPeriodo(pool, desde, hasta), qqPorActivo(pool, desde, hasta)]);
  const maquinas = porMaquinaDesdeLineas(lineas, activos, qq);
  res.json({ periodo: { desde, hasta }, maquinas });
}));

// 📊 RESUMEN de Transporte (2026-12-09, «que se vea más claro»): en una sola llamada lo que el dueño mira primero en
// la caja: el dinero (sin la cuenta puente de cruces), quién le debe y a quién le debe Transporte, la posición neta,
// cómo va el mes (mismas cuentas del Estado de resultados), lo que pagaron CEYRO o los socios por Transporte en el
// mes (se descuenta de lo que le deben) y el resultado por máquina.
campoRouter.get("/resumen", asyncRoute(async (req, res) => {
  const q = z.object({ mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }).parse(req.query);
  const hoy = hoyEc();
  const mes = q.mes ?? hoy.slice(0, 7);
  const { desde, hasta } = rangoMes(mes);
  const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
  const [cuentas, cobrar, pagar, socios, activos, lineas, qq] = await Promise.all([
    pool.query(
      `SELECT c.nombre, COALESCE(SUM(CASE WHEN m.signo = 'entrada' THEN m.monto ELSE -m.monto END), 0)::float AS saldo
         FROM campo_cuentas c LEFT JOIN campo_movimientos m ON m.cuenta_id = c.id
        WHERE c.nombre <> 'CRUCE PILADORA' GROUP BY c.nombre ORDER BY c.nombre`),
    pool.query(
      `SELECT cl.id AS cliente_id, cl.nombre, SUM(v.saldo_pendiente)::float AS saldo, MAX(CURRENT_DATE - v.fecha)::int AS dias
         FROM campo_servicios_saldo v JOIN campo_clientes cl ON cl.id = v.cliente_id
        WHERE v.saldo_pendiente > 0.005 GROUP BY cl.id, cl.nombre ORDER BY saldo DESC`),
    pool.query(
      `SELECT x.acreedor, SUM(x.saldo)::float AS saldo, COUNT(*)::int AS cuentas
         FROM (${CXP_SELECT}) x WHERE x.saldo > 0.005 GROUP BY x.acreedor ORDER BY saldo DESC`),
    pool.query(
      `SELECT c.acreedor, COUNT(*)::int AS veces, SUM(c.monto)::float AS total,
              SUM(CASE WHEN c.origen = 'ANTICIPO_MATRIZ' THEN c.monto ELSE 0 END)::float AS anticipos
         FROM campo_cxp c
        WHERE c.fecha BETWEEN $1 AND $2 AND c.origen IN ('GASTO_PAGADO_MATRIZ', 'ANTICIPO_MATRIZ')
        GROUP BY c.acreedor ORDER BY total DESC`, [desde, hasta]),
    pool.query("SELECT id, nombre, tipo FROM campo_activos"),
    lineasDelPeriodo(pool, desde, hasta),
    qqPorActivo(pool, desde, hasta)
  ]);
  const dinero = {
    cuentas: cuentas.rows.map((c: { nombre: string; saldo: number }) => ({ nombre: c.nombre, saldo: r2(c.saldo) })),
    total: r2(cuentas.rows.reduce((t: number, c: { saldo: number }) => t + Number(c.saldo || 0), 0))
  };
  const porCobrar = { total: r2(cobrar.rows.reduce((t: number, c: { saldo: number }) => t + Number(c.saldo || 0), 0)), clientes: cobrar.rows };
  const porPagar = { total: r2(pagar.rows.reduce((t: number, c: { saldo: number }) => t + Number(c.saldo || 0), 0)), acreedores: pagar.rows };
  const resultado = armarResultado(lineas, activos.rows, qq);
  const gastos = r2(resultado.costos_directos.total + resultado.gastos_generales.total);
  res.json({
    hoy, mes, periodo: { desde, hasta }, en_curso: hasta >= hoy,
    dinero, por_cobrar: porCobrar, por_pagar: porPagar,
    posicion: r2(dinero.total + porCobrar.total - porPagar.total),
    del_mes: { ingresos: resultado.ingresos.total, gastos, resultado: resultado.resultado },
    pagado_por_socios: { total: r2(socios.rows.reduce((t: number, c: { total: number }) => t + Number(c.total || 0), 0)), socios: socios.rows },
    por_maquina: porMaquinaDesdeLineas(lineas, activos.rows, qq)
      .filter((m) => Math.abs(m.ingresos) >= 0.005 || Math.abs(m.gastos) >= 0.005 || m.qq > 0)
  });
}));

// 4) ESTADO DE RESULTADOS del mes (base devengada): ingresos, costos directos por
//    máquina, gastos generales, resultado, comparación con el mes anterior,
//    indicadores por QQ y notas de lectura. Ver services/campo-resultados.ts.
campoRouter.get("/reportes/estado-resultados", asyncRoute(async (req, res) => {
  const q = z.object({ mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).parse(req.query);
  const { desde, hasta, anterior } = rangoMes(q.mes);
  const activos = (await pool.query("SELECT id, nombre, tipo FROM campo_activos")).rows;
  const [lineas, lineasAnt, info, qq] = await Promise.all([
    lineasDelPeriodo(pool, desde, hasta),
    lineasDelPeriodo(pool, anterior.desde, anterior.hasta),
    informativo(pool, desde, hasta),
    qqPorActivo(pool, desde, hasta)
  ]);
  const actual = armarResultado(lineas, activos, qq);
  info.en_curso = hasta >= hoyEc();
  const previo = armarResultado(lineasAnt, activos);
  const gastos = Math.round((actual.costos_directos.total + actual.gastos_generales.total) * 100) / 100;
  const porQq = (v: number) => (info.qq_trabajados > 0.005 ? Math.round((v / info.qq_trabajados) * 100) / 100 : null);
  res.json({
    mes: q.mes,
    periodo: { desde, hasta },
    ...actual,
    total_gastos: gastos,
    anterior: {
      mes: anterior.mes,
      ingresos: previo.ingresos.total,
      gastos: Math.round((previo.costos_directos.total + previo.gastos_generales.total) * 100) / 100,
      resultado: previo.resultado
    },
    informativo: info,
    indicadores: {
      qq_trabajados: info.qq_trabajados,
      ingreso_por_qq: porQq(actual.ingresos.total),
      costo_por_qq: porQq(gastos),
      combustible_por_qq: porQq(actual.combustible)
    },
    notas: notasDelPeriodo(actual, { resultado: previo.resultado, ingresos: previo.ingresos.total }, info)
  });
}));

// ════════════════════════════════════════════════════════════════════════════
// CONFIG de la operación (nombre editable) · TRANSFERENCIAS · LIBRO de caja (V3)
// ════════════════════════════════════════════════════════════════════════════

async function ensureConfig(): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS campo_config (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    nombre_operacion VARCHAR(60) NOT NULL DEFAULT 'Campo',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query("INSERT INTO campo_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
}

campoRouter.get("/config", asyncRoute(async (_req, res) => {
  await ensureConfig();
  const r = await pool.query("SELECT nombre_operacion FROM campo_config WHERE id = 1");
  res.json({ nombre_operacion: r.rows[0]?.nombre_operacion ?? "Campo" });
}));

campoRouter.put("/config", asyncRoute(async (req, res) => {
  await ensureConfig();
  const body = z.object({ nombre_operacion: z.string().trim().min(1).max(60) }).parse(req.body);
  const r = await pool.query(
    "UPDATE campo_config SET nombre_operacion = $1, updated_at = now() WHERE id = 1 RETURNING nombre_operacion",
    [body.nombre_operacion]
  );
  res.json({ nombre_operacion: r.rows[0].nombre_operacion });
}));

// ════════════════════════════════════════════════════════════════════════════
// ⚙️ CONFIGURACIÓN COMPLETA (pedido del dueño 2026-10-12: «la veo incompleta y no tengo cómo agregar si alguien le
// debe o tenga que pagar»). Estado de la configuración y SALDOS DE ARRANQUE de Transporte:
//  · Le deben (de antes del sistema) → campo_servicios con origen_tipo 'saldo_inicial'. Si el cliente es un socio
//    (tipo piladora con el nombre de un accionista), también nace su Por Pagar espejo (campo_servicio).
//  · Transporte le debe a alguien → campo_cxp con origen 'SALDO_INICIAL'.
//  · Dinero en el banco al arrancar → campo_movimientos entrada en BANCO, naturaleza 'saldo_inicial'.
// Ninguno es ingreso ni gasto del período (los reportes los excluyen); el efectivo de la CAJA se pone al abrirla.
// ════════════════════════════════════════════════════════════════════════════
const ORIGEN_SALDO_INICIAL = "saldo_inicial";

campoRouter.get("/config/estado", asyncRoute(async (_req, res) => {
  await ensureConfig();
  const r = (await pool.query(
    `SELECT (SELECT nombre_operacion FROM campo_config WHERE id = 1) AS nombre,
            (SELECT count(*)::int FROM campo_activos WHERE activo) AS flota,
            (SELECT count(*)::int FROM campo_operadores WHERE activo) AS operadores,
            (SELECT count(*)::int FROM campo_tarifas_operador WHERE activo) AS tarifas_operador,
            (SELECT count(*)::int FROM campo_categorias_gasto) AS categorias,
            (SELECT count(*)::int FROM campo_clientes) AS clientes,
            (SELECT count(*)::int FROM campo_caja_sesiones) AS sesiones_caja,
            (SELECT count(*)::int FROM campo_caja_sesiones WHERE estado = 'ABIERTA') AS caja_abierta,
            (SELECT count(*)::int FROM campo_servicios WHERE origen_tipo = $1) AS saldos_cobrar,
            (SELECT count(*)::int FROM campo_cxp WHERE origen = 'SALDO_INICIAL') AS saldos_pagar,
            (SELECT count(*)::int FROM campo_movimientos WHERE naturaleza = $1) AS saldo_banco`,
    [ORIGEN_SALDO_INICIAL]
  )).rows[0];
  res.json(r);
}));

campoRouter.get("/saldos-iniciales", asyncRoute(async (_req, res) => {
  const cobrar = (await pool.query(
    `SELECT s.id, s.fecha, s.tipo, s.valor::float AS valor, s.notas, cl.nombre AS cliente, cl.tipo AS cliente_tipo,
            (s.valor - v.saldo_pendiente)::float AS cobrado, v.saldo_pendiente::float AS saldo
       FROM campo_servicios s JOIN campo_clientes cl ON cl.id = s.cliente_id JOIN campo_servicios_saldo v ON v.id = s.id
      WHERE s.origen_tipo = $1 ORDER BY s.fecha, cl.nombre`,
    [ORIGEN_SALDO_INICIAL]
  )).rows;
  const pagar = (await pool.query(`${CXP_SELECT} WHERE c.origen = 'SALDO_INICIAL' ORDER BY c.fecha, c.acreedor`)).rows;
  const banco = (await pool.query(
    `SELECT m.id, m.fecha, m.monto::float AS monto, ct.nombre AS cuenta FROM campo_movimientos m JOIN campo_cuentas ct ON ct.id = m.cuenta_id
      WHERE m.naturaleza = $1 ORDER BY m.fecha`,
    [ORIGEN_SALDO_INICIAL]
  )).rows;
  res.json({ cobrar, pagar, banco });
}));

// Le deben a Transporte desde antes del sistema.
campoRouter.post("/saldos-iniciales/cobrar", asyncRoute(async (req, res) => {
  const body = z.object({
    cliente_id: z.string().uuid(),
    tipo: z.enum(["cosecha", "flete"]),
    monto: z.number().positive(),
    fecha: fechaSchema,
    nota: z.string().trim().max(300).optional()
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const cli = (await client.query("SELECT id, nombre, tipo FROM campo_clientes WHERE id = $1", [body.cliente_id])).rows[0];
    if (!cli) throw new ApiError(404, "Cliente no encontrado.");
    const tipos = body.tipo === "cosecha" ? ["cosechadora"] : ["camion", "transporte", "vehiculo"];
    const activo = (await client.query(
      `SELECT id FROM campo_activos WHERE activo = true AND tipo = ANY($1::varchar[]) ORDER BY nombre LIMIT 1`, [tipos]
    )).rows[0] ?? (await client.query("SELECT id FROM campo_activos WHERE activo = true ORDER BY nombre LIMIT 1")).rows[0];
    if (!activo) throw new ApiError(409, "Primero registra la flota (Configuración → Flota y maquinaria).");
    const monto = Math.round(body.monto * 100) / 100;
    const svc = (await client.query(
      `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, valor, notas, created_by, origen_tipo, origen_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, gen_random_uuid()) RETURNING id`,
      [body.fecha, cli.id, activo.id, body.tipo, monto,
       `Saldo inicial (deuda de antes del sistema)${body.nota ? ` · ${body.nota}` : ""}`, userId(req), ORIGEN_SALDO_INICIAL]
    )).rows[0];
    // Si el que debe es un SOCIO (cliente interno con el nombre de un accionista), lo ve en su Por Pagar.
    let socio: string | null = null;
    if (cli.tipo === "piladora") {
      const acc = (await client.query(
        "SELECT id, name FROM accionistas WHERE is_active AND upper(btrim(name)) = upper(btrim($1)) LIMIT 1", [cli.nombre]
      )).rows[0];
      if (acc) {
        await client.query(
          `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
           VALUES ($1, 'campo_servicio', $2, $3, $4, $4, 'CONFIRMED')`,
          [acc.id, svc.id, `Transporte y Cosechadora · saldo inicial (${body.tipo === "cosecha" ? "cosecha" : "flete"})${body.nota ? ` · ${body.nota}` : ""}`, monto]
        );
        socio = acc.name;
        await cruzarMatrizConTransporte(client, acc.id, userId(req));
      }
    }
    return { id: svc.id, cliente: cli.nombre, monto, espejo_socio: socio };
  });
  res.status(201).json(out);
}));

campoRouter.delete("/saldos-iniciales/cobrar/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  await inTransaction(async (client) => {
    const s = (await client.query("SELECT id FROM campo_servicios WHERE id = $1 AND origen_tipo = $2 FOR UPDATE", [req.params.id, ORIGEN_SALDO_INICIAL])).rows[0];
    if (!s) throw new ApiError(404, "Saldo inicial no encontrado.");
    const abonos = Number((await client.query("SELECT count(*)::int AS n FROM campo_movimientos WHERE servicio_id = $1", [s.id])).rows[0].n);
    if (abonos > 0) throw new ApiError(409, "Ya tiene abonos: anúlalos en la Caja de Transporte antes de quitar este saldo.");
    const espejo = (await client.query("SELECT id, amount, balance FROM accounts_payable WHERE reference_type = 'campo_servicio' AND reference_id = $1 FOR UPDATE", [s.id])).rows;
    if (espejo.some((p) => Number(p.balance) < Number(p.amount) - 0.005)) {
      throw new ApiError(409, "El socio ya abonó a esta deuda desde su Por Pagar: anula ese pago primero.");
    }
    await client.query("DELETE FROM accounts_payable WHERE reference_type = 'campo_servicio' AND reference_id = $1", [s.id]);
    await client.query("DELETE FROM campo_servicios WHERE id = $1", [s.id]);
  });
  res.json({ ok: true });
}));

// Transporte le debe a alguien desde antes del sistema.
campoRouter.post("/saldos-iniciales/pagar", asyncRoute(async (req, res) => {
  const body = z.object({
    acreedor: z.string().trim().min(2).max(160),
    monto: z.number().positive(),
    fecha: fechaSchema,
    nota: z.string().trim().max(300).optional()
  }).parse(req.body);
  const row = (await pool.query(
    `INSERT INTO campo_cxp (fecha, acreedor, concepto, monto, created_by, origen, cliente_id)
     VALUES ($1, $2::text, $3, $4, $5, 'SALDO_INICIAL',
             -- $2::text en ambos lados: sin el cast Postgres deduce varchar y text para el mismo parámetro (42P08).
             (SELECT id FROM campo_clientes WHERE lower(trim(nombre)) = lower(trim($2::text)) LIMIT 1)) RETURNING id`,
    [body.fecha, body.acreedor.toUpperCase(), `Saldo inicial (deuda de antes del sistema)${body.nota ? ` · ${body.nota}` : ""}`,
     Math.round(body.monto * 100) / 100, userId(req)]
  )).rows[0];
  res.status(201).json((await pool.query(`${CXP_SELECT} WHERE c.id = $1`, [row.id])).rows[0]);
}));

// Dinero en el BANCO de Transporte al arrancar (el efectivo de la CAJA se pone al abrir la caja).
campoRouter.post("/saldos-iniciales/banco", asyncRoute(async (req, res) => {
  const body = z.object({ monto: z.number().positive(), fecha: fechaSchema }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const banco = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = 'BANCO' LIMIT 1")).rows[0];
    if (!banco) throw new ApiError(409, "No existe la cuenta BANCO de Transporte.");
    const ya = (await client.query("SELECT 1 FROM campo_movimientos WHERE naturaleza = $1 AND cuenta_id = $2", [ORIGEN_SALDO_INICIAL, banco.id])).rowCount;
    if (ya) throw new ApiError(409, "El saldo inicial del banco ya está registrado: quítalo primero si quieres cambiarlo.");
    return (await client.query(
      `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, naturaleza, created_by)
       VALUES ($1, $2, 'entrada', $3, 'Saldo inicial del banco (al arrancar el sistema)', $4, $5) RETURNING id, fecha, monto::float AS monto`,
      [body.fecha, banco.id, Math.round(body.monto * 100) / 100, ORIGEN_SALDO_INICIAL, userId(req)]
    )).rows[0];
  });
  res.status(201).json(out);
}));

campoRouter.delete("/saldos-iniciales/banco/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = await pool.query("DELETE FROM campo_movimientos WHERE id = $1 AND naturaleza = $2", [req.params.id, ORIGEN_SALDO_INICIAL]);
  if (!r.rowCount) throw new ApiError(404, "Saldo inicial del banco no encontrado.");
  res.json({ ok: true });
}));

// Transferencia entre dos cuentas: PAR de movimientos (salida en origen +
// entrada en destino), naturaleza='transferencia', mismo par_id. En una sola
// transacción. NO cuenta como ingreso/egreso real (los reportes la excluyen),
// pero SÍ mueve el saldo de cada cuenta.
campoRouter.post("/transferencias", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: fechaSchema.optional(),
    cuenta_origen_id: z.string().uuid(),
    cuenta_destino_id: z.string().uuid(),
    monto: z.number().positive(),
    concepto: z.string().max(400).optional()
  }).parse(req.body);
  if (body.cuenta_origen_id === body.cuenta_destino_id) {
    throw new ApiError(400, "La cuenta origen y destino deben ser distintas.");
  }
  const cuentas = await pool.query(
    "SELECT id, nombre FROM campo_cuentas WHERE id = ANY($1)",
    [[body.cuenta_origen_id, body.cuenta_destino_id]]
  );
  if (cuentas.rowCount !== 2) throw new ApiError(404, "Cuenta origen o destino no encontrada.");
  if (cuentas.rows.some((c) => c.nombre === CUENTA_INTERNA_CRUCE)) throw new ApiError(400, MSG_CUENTA_INTERNA);
  // Integridad: una transferencia que toca CAJA también exige sesión abierta.
  await requireCajaAbierta([body.cuenta_origen_id, body.cuenta_destino_id]);
  const nombre = (id: string) => cuentas.rows.find((c) => c.id === id)?.nombre ?? "";
  const uid = userId(req);
  const concepto = body.concepto?.trim() ||
    `Transferencia ${nombre(body.cuenta_origen_id)} → ${nombre(body.cuenta_destino_id)}`;

  const result = await inTransaction(async (client) => {
    await requireSaldoCajaDisponible(client, body.cuenta_origen_id, body.monto);
    const par = (await client.query("SELECT gen_random_uuid() AS id")).rows[0].id;
    const insert = (cuentaId: string, signo: "salida" | "entrada") => client.query(
      `INSERT INTO campo_movimientos
         (fecha, cuenta_id, signo, monto, concepto, naturaleza, par_id, created_by)
       VALUES (COALESCE($1::date, CURRENT_DATE), $2, $3, $4, $5, 'transferencia', $6, $7)
       RETURNING *`,
      [body.fecha ?? null, cuentaId, signo, body.monto, concepto, par, uid]
    );
    const salida = (await insert(body.cuenta_origen_id, "salida")).rows[0];
    const entrada = (await insert(body.cuenta_destino_id, "entrada")).rows[0];
    return { par_id: par, salida, entrada };
  });
  res.status(201).json(result);
}));

// Libro de movimientos con SALDO CORRIDO (running balance). El saldo acumula
// desde el inicio (respetando el filtro de cuenta) y luego se muestran solo las
// filas del rango de fechas. Incluye transferencias (afectan el saldo).
campoRouter.get("/caja/libro", asyncRoute(async (req, res) => {
  const q = z.object({
    cuenta_id: z.string().uuid().optional(),
    from: fechaSchema.optional(),
    to: fechaSchema.optional()
  }).parse(req.query);
  const params: unknown[] = [];
  const cuentaCond = q.cuenta_id ? `WHERE m.cuenta_id = $${(params.push(q.cuenta_id), params.length)}` : "";
  const fromCond = q.from ? `AND l.fecha >= $${(params.push(q.from), params.length)}` : "";
  const toCond = q.to ? `AND l.fecha <= $${(params.push(q.to), params.length)}` : "";
  const rows = (await pool.query(
    `WITH libro AS (
       SELECT m.id, m.fecha, m.created_at, m.cuenta_id, m.signo, m.monto, m.concepto, m.proveedor,
              m.categoria_id, m.activo_id, m.naturaleza, m.par_id, m.estado, m.cliente_id,
              m.servicio_id, m.cxp_id, m.vale_id, m.caja_sesion_id,
              m.movimiento_origen_id, m.motivo_reversion, m.reversado_at,
              c.nombre AS cuenta_nombre, cat.nombre AS categoria_nombre, a.nombre AS activo_nombre,
              SUM(CASE WHEN m.signo = 'entrada' THEN m.monto ELSE -m.monto END)
                OVER (PARTITION BY m.cuenta_id ORDER BY m.fecha, m.created_at, (m.signo = 'salida'), m.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS saldo_corrido
       FROM campo_movimientos m
       JOIN campo_cuentas c ON c.id = m.cuenta_id
       LEFT JOIN campo_categorias_gasto cat ON cat.id = m.categoria_id
       LEFT JOIN campo_activos a ON a.id = m.activo_id
       ${cuentaCond}
     )
     SELECT l.id, l.fecha, l.cuenta_id, l.signo, l.monto::float AS monto, l.concepto, l.proveedor,
            l.categoria_id, l.activo_id, l.naturaleza, l.par_id, l.estado,
            l.movimiento_origen_id, l.motivo_reversion, l.reversado_at,
            l.cuenta_nombre, l.categoria_nombre, l.activo_nombre,
            l.saldo_corrido::float AS saldo_corrido,
            (CASE WHEN l.signo = 'entrada' THEN l.monto ELSE 0 END)::float AS entrada,
            (CASE WHEN l.signo = 'salida' THEN l.monto ELSE 0 END)::float AS salida,
            (l.reversado_at IS NULL
             AND l.movimiento_origen_id IS NULL
             AND l.naturaleza IN ('operativo', 'mantenimiento_flota')
             AND l.servicio_id IS NULL AND l.cxp_id IS NULL AND l.vale_id IS NULL
             AND l.par_id IS NULL AND l.caja_sesion_id IS NULL AND l.estado IS NULL
             AND l.cuenta_nombre <> 'CRUCE PILADORA') AS reversible
     FROM libro l
     WHERE 1 = 1 ${fromCond} ${toCond}
     -- Mismo orden que el saldo corrido (al revés): en un cruce la entrada va antes que su salida y el saldo no salta a negativo.
     ORDER BY l.fecha DESC, l.created_at DESC, (l.signo = 'salida') DESC, l.id DESC
     LIMIT 1000`,
    params
  )).rows;
  const notasLibro = await comprobantesDe(rows.map((r) => r.id));
  res.json(rows.map((r) => ({ ...r, comprobante_url: notasLibro.get(r.id) ?? null })));
}));

// ════════════════════════════════════════════════════════════════════════════
// SESIÓN DE CAJA · Apertura / Arqueo / Cierre (cuenta CAJA)
// El saldo teorico = saldo_inicial + ingresos operativos - egresos de CAJA
// desde la apertura. El movimiento de apertura alimenta la tarjeta de CAJA,
// pero se excluye de ingresos aqui para no contar el saldo inicial dos veces.
// ════════════════════════════════════════════════════════════════════════════

// Resumen del arqueo de una sesión (ingresos/egresos de CAJA desde su apertura).
async function calcularArqueo(client: Q, sesion: { fecha_apertura: string; saldo_inicial: string | number }) {
  const cajaId = await cajaCuentaId(client);
  const r = (await client.query(
    `SELECT COALESCE(SUM(CASE WHEN signo = 'entrada' AND naturaleza <> $3 THEN monto ELSE 0 END), 0)::float AS ingresos,
            COALESCE(SUM(CASE WHEN signo = 'salida' THEN monto ELSE 0 END), 0)::float AS egresos
     FROM campo_movimientos WHERE cuenta_id = $1 AND created_at >= $2`,
    [cajaId, sesion.fecha_apertura, NATURALEZA_APERTURA_CAJA]
  )).rows[0];
  const saldoInicial = Number(sesion.saldo_inicial);
  const saldoTeorico = Math.round((saldoInicial + r.ingresos - r.egresos) * 100) / 100;
  return { saldo_inicial: saldoInicial, ingresos: r.ingresos, egresos: r.egresos, saldo_teorico: saldoTeorico };
}

// Estado actual: la sesión abierta (con su arqueo en vivo) + el saldo sugerido
// para la próxima apertura (= saldo_real de la última sesión cerrada).
campoRouter.get("/caja/sesion-activa", asyncRoute(async (_req, res) => {
  const activa = (await pool.query(
    `SELECT ses.*, u.name AS usuario_nombre
     FROM campo_caja_sesiones ses LEFT JOIN users u ON u.id = ses.usuario_id
     WHERE ses.estado = 'ABIERTA' ORDER BY ses.fecha_apertura DESC LIMIT 1`
  )).rows[0] ?? null;
  const sugerido = (await pool.query(
    "SELECT saldo_real FROM campo_caja_sesiones WHERE estado = 'CERRADA' ORDER BY fecha_cierre DESC LIMIT 1"
  )).rows[0]?.saldo_real;
  const resp: Record<string, unknown> = { saldo_sugerido: sugerido != null ? Number(sugerido) : 0 };
  if (activa) {
    await asegurarMovimientoApertura(pool, activa);
    resp.activa = {
      id: activa.id, usuario_nombre: activa.usuario_nombre, fecha_apertura: activa.fecha_apertura,
      saldo_inicial: Number(activa.saldo_inicial), observaciones: activa.observaciones,
      arqueo: await calcularArqueo(pool, activa)
    };
  } else {
    resp.activa = null;
  }
  res.json(resp);
}));

// Abrir caja: crea una sesión ABIERTA (409 si ya hay una).
campoRouter.post("/caja/abrir", asyncRoute(async (req, res) => {
  const body = z.object({
    saldo_inicial: z.number().nonnegative(),
    // Opcional: cuánto hay en el banco al abrir (si difiere del libro se corrige).
    saldo_banco: z.number().nonnegative().optional(),
    observaciones: z.string().max(400).optional()
  }).parse(req.body);
  const row = await inTransaction(async (client) => {
    if (await sesionAbierta(client)) throw new ApiError(409, "Ya hay una caja abierta. Ciérrala antes de abrir otra.");
    const sesion = (await client.query(
      `INSERT INTO campo_caja_sesiones (usuario_id, saldo_inicial, observaciones)
       VALUES ($1, $2, $3) RETURNING *`,
      [userId(req), body.saldo_inicial, body.observaciones?.trim() || null]
    )).rows[0];
    await asegurarMovimientoApertura(client, sesion);
    if (body.saldo_banco !== undefined) await ajustarSaldoBanco(client, body.saldo_banco, userId(req), "Saldo del banco al abrir la caja");
    return sesion;
  });
  res.status(201).json(row);
}));

// ✏️ Editar saldo inicial de la caja abierta (efectivo y, opcional, banco). Solo administrador, como en los socios.
campoRouter.put("/caja/saldo-inicial", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    saldo_inicial: z.number().nonnegative(),
    saldo_banco: z.number().nonnegative().optional()
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const s = (await client.query("SELECT * FROM campo_caja_sesiones WHERE estado = 'ABIERTA' ORDER BY fecha_apertura DESC LIMIT 1 FOR UPDATE")).rows[0];
    if (!s) throw new ApiError(400, "No hay una caja abierta.");
    const nuevo = Math.round(body.saldo_inicial * 100) / 100;
    const sesion = (await client.query("UPDATE campo_caja_sesiones SET saldo_inicial = $2 WHERE id = $1 RETURNING *", [s.id, nuevo])).rows[0];
    // El efectivo inicial vive en el libro como el movimiento de apertura de la sesión: se ajusta a la par.
    const mov = (await client.query(
      "SELECT id FROM campo_movimientos WHERE caja_sesion_id = $1 AND naturaleza = $2 LIMIT 1", [s.id, NATURALEZA_APERTURA_CAJA]
    )).rows[0];
    if (mov && nuevo > 0) await client.query("UPDATE campo_movimientos SET monto = $2 WHERE id = $1", [mov.id, nuevo]);
    else if (mov) await client.query("DELETE FROM campo_movimientos WHERE id = $1", [mov.id]);
    else await asegurarMovimientoApertura(client, sesion);
    if (body.saldo_banco !== undefined) await ajustarSaldoBanco(client, body.saldo_banco, userId(req), "Saldo del banco corregido");
    return { saldo_inicial: nuevo };
  });
  res.json(out);
}));

// Vista previa del arqueo (sin cerrar): saldo inicial, ingresos, egresos y teórico.
campoRouter.get("/caja/cierre-preview", asyncRoute(async (_req, res) => {
  const s = await sesionAbierta();
  if (!s) throw new ApiError(400, "No hay una caja abierta.");
  res.json({ sesion_id: s.id, fecha_apertura: s.fecha_apertura, ...(await calcularArqueo(pool, s)) });
}));

// Cerrar/arquear: compara el efectivo físico con el teórico, registra la
// diferencia y cierra la sesión. Opcional: genera un ajuste en el libro (CAJA)
// por el descuadre (entrada si sobra, salida si falta).
campoRouter.post("/caja/cerrar", asyncRoute(async (req, res) => {
  const body = z.object({
    saldo_real: z.number().nonnegative(),
    observaciones: z.string().max(400).optional(),
    generar_ajuste: z.boolean().optional()
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const s = (await client.query("SELECT * FROM campo_caja_sesiones WHERE estado = 'ABIERTA' ORDER BY fecha_apertura DESC LIMIT 1 FOR UPDATE")).rows[0];
    if (!s) throw new ApiError(400, "No hay una caja abierta.");
    const arq = await calcularArqueo(client, s);
    const diferencia = Math.round((body.saldo_real - arq.saldo_teorico) * 100) / 100; // >0 sobrante, <0 faltante
    const cerrada = (await client.query(
      `UPDATE campo_caja_sesiones
       SET fecha_cierre = now(), saldo_teorico = $2, saldo_real = $3, diferencia = $4, estado = 'CERRADA',
           observaciones = COALESCE($5, observaciones)
       WHERE id = $1 RETURNING *`,
      [s.id, arq.saldo_teorico, body.saldo_real, diferencia, body.observaciones?.trim() || null]
    )).rows[0];

    let ajuste = null;
    if (body.generar_ajuste && Math.abs(diferencia) > 0.005) {
      const cajaId = await cajaCuentaId(client);
      const signo = diferencia > 0 ? "entrada" : "salida";
      const concepto = diferencia > 0 ? "Ajuste por sobrante de arqueo de caja" : "Ajuste por faltante de arqueo de caja";
      // Inserción directa (naturaleza 'ajuste_caja'): reconcilia CAJA con el
      // conteo físico. No pasa por el bloqueo de sesión (la sesión ya cerró).
      ajuste = (await client.query(
        `INSERT INTO campo_movimientos (cuenta_id, signo, monto, concepto, naturaleza, created_by)
         VALUES ($1, $2, $3, $4, 'ajuste_caja', $5) RETURNING *`,
        [cajaId, signo, Math.abs(diferencia), concepto, userId(req)]
      )).rows[0];
    }

    // La apertura inyecta el efectivo inicial en el libro. Al cerrar retiramos
    // el saldo contable de esta jornada para que la siguiente apertura no lo
    // vuelva a sumar. Es un movimiento tecnico, no un gasto operativo.
    const saldoLibroAlCerrar = body.generar_ajuste ? body.saldo_real : arq.saldo_teorico;
    let movimientoCierre = null;
    if (Math.abs(saldoLibroAlCerrar) > 0.005) {
      const cajaId = await cajaCuentaId(client);
      movimientoCierre = (await client.query(
        `INSERT INTO campo_movimientos
           (fecha, cuenta_id, signo, monto, concepto, naturaleza, caja_sesion_id, created_by)
         VALUES (CURRENT_DATE, $1, $2, $3, 'Cierre de caja / traslado de saldo', $4, $5, $6)
         RETURNING *`,
        [cajaId, saldoLibroAlCerrar > 0 ? "salida" : "entrada", Math.abs(saldoLibroAlCerrar),
         NATURALEZA_CIERRE_CAJA, s.id, userId(req)]
      )).rows[0];
    }
    return { sesion: cerrada, arqueo: arq, diferencia, ajuste, movimiento_cierre: movimientoCierre };
  });
  res.status(201).json(result);
}));

// Historial de cierres (auditoría).
campoRouter.get("/caja/sesiones", asyncRoute(async (_req, res) => {
  const rows = (await pool.query(
    `SELECT ses.id, ses.fecha_apertura, ses.fecha_cierre,
            ses.saldo_inicial::float AS saldo_inicial, ses.saldo_teorico::float AS saldo_teorico,
            ses.saldo_real::float AS saldo_real, ses.diferencia::float AS diferencia,
            ses.estado, ses.observaciones, u.name AS usuario_nombre
     FROM campo_caja_sesiones ses LEFT JOIN users u ON u.id = ses.usuario_id
     ORDER BY ses.fecha_apertura DESC LIMIT 200`
  )).rows;
  res.json(rows);
}));

// ════════════════════════════════════════════════════════════════════════════
// 💲 TARIFAS POR CLIENTE y 📄 DOCUMENTOS DE LA FLOTA (pedido del dueño 2026-10-13; migración 20261093)
//  · Cada cliente puede tener su precio por QQ de cosecha y de flete; los que no, usan la tarifa
//    general. «Generar cobro» de un parte trae ese precio ya escrito (se puede cambiar).
//  · Documentos de cada vehículo/máquina con su vencimiento: avisan en Hoy y en las alertas.
// ════════════════════════════════════════════════════════════════════════════
const tarifaSchema = z.union([z.null(), z.number().positive().max(100000)]);
const tarifasBody = z.object({ cosecha: tarifaSchema, flete: tarifaSchema, viaje: tarifaSchema.optional() });
const r2t = (n: number | null | undefined) => (n == null ? null : Math.round(Number(n) * 100) / 100);
const r4 = (n: number | null | undefined) => (n == null ? null : Math.round(Number(n) * 10000) / 10000);

campoRouter.get("/tarifas-cliente", asyncRoute(async (_req, res) => {
  await ensureConfig();
  const g = (await pool.query(
    "SELECT tarifa_cosecha_qq::float AS cosecha, tarifa_flete_qq::float AS flete, tarifa_flete_viaje::float AS viaje FROM campo_config WHERE id = 1"
  )).rows[0] ?? {};
  const clientes = (await pool.query(
    `SELECT id, nombre, tipo, tarifa_cosecha_qq::float AS tarifa_cosecha_qq, tarifa_flete_qq::float AS tarifa_flete_qq,
            tarifa_flete_viaje::float AS tarifa_flete_viaje
       FROM campo_clientes WHERE tarifa_cosecha_qq IS NOT NULL OR tarifa_flete_qq IS NOT NULL OR tarifa_flete_viaje IS NOT NULL ORDER BY nombre`
  )).rows;
  res.json({ general: { cosecha: g.cosecha ?? null, flete: g.flete ?? null, viaje: g.viaje ?? null }, clientes });
}));

campoRouter.put("/tarifas-cliente/general", asyncRoute(async (req, res) => {
  await ensureConfig();
  const body = tarifasBody.parse(req.body);
  // `viaje` sin enviar = no se toca (compatibilidad).
  const r = (await pool.query(
    `UPDATE campo_config SET tarifa_cosecha_qq = $1, tarifa_flete_qq = $2,
            tarifa_flete_viaje = CASE WHEN $4::boolean THEN $3 ELSE tarifa_flete_viaje END, updated_at = now() WHERE id = 1
     RETURNING tarifa_cosecha_qq::float AS cosecha, tarifa_flete_qq::float AS flete, tarifa_flete_viaje::float AS viaje`,
    [r4(body.cosecha), r4(body.flete), r2t(body.viaje), body.viaje !== undefined]
  )).rows[0];
  res.json(r);
}));

campoRouter.put("/tarifas-cliente/:clienteId", asyncRoute(async (req, res) => {
  const body = tarifasBody.parse(req.body);
  const r = (await pool.query(
    `UPDATE campo_clientes SET tarifa_cosecha_qq = $2, tarifa_flete_qq = $3,
            tarifa_flete_viaje = CASE WHEN $5::boolean THEN $4 ELSE tarifa_flete_viaje END WHERE id = $1
     RETURNING id, nombre, tipo, tarifa_cosecha_qq::float AS tarifa_cosecha_qq, tarifa_flete_qq::float AS tarifa_flete_qq,
               tarifa_flete_viaje::float AS tarifa_flete_viaje`,
    [req.params.clienteId, r4(body.cosecha), r4(body.flete), r2t(body.viaje), body.viaje !== undefined]
  )).rows[0];
  if (!r) throw new ApiError(404, "Cliente no encontrado");
  res.json(r);
}));

/** Precio sugerido para cobrar un parte: el del cliente (por tipo de servicio) o el general. */
campoRouter.get("/partes/:id/tarifa-sugerida", asyncRoute(async (req, res) => {
  await ensureConfig();
  const p = (await pool.query(
    `SELECT p.cliente, p.cliente_id, a.tipo AS activo_tipo FROM campo_partes p JOIN campo_activos a ON a.id = p.activo_id WHERE p.id = $1`,
    [req.params.id]
  )).rows[0];
  if (!p) throw new ApiError(404, "Parte no encontrado");
  const tipo = tipoServicioPorActivo(p.activo_tipo);
  const col = tipo === "cosecha" ? "tarifa_cosecha_qq" : "tarifa_flete_qq";
  const cli = (await pool.query(
    `SELECT ${col}::float AS t, tarifa_flete_viaje::float AS v FROM campo_clientes
      WHERE id = $1 OR ($1::uuid IS NULL AND lower(trim(nombre)) = lower(trim($2::text)))
      ORDER BY (id = $1) DESC NULLS LAST LIMIT 1`,
    [p.cliente_id ?? null, p.cliente ?? ""]
  )).rows[0];
  const g = (await pool.query(`SELECT ${col}::float AS t, tarifa_flete_viaje::float AS v FROM campo_config WHERE id = 1`)).rows[0];
  // Flete por viaje (monto fijo del viaje completo): el del cliente o el general; solo en fletes.
  const viaje = tipo === "flete"
    ? (cli?.v ? { valor: cli.v, origen: "cliente" as const } : g?.v ? { valor: g.v, origen: "general" as const } : null)
    : null;
  if (cli?.t) { res.json({ precio: cli.t, origen: "cliente", tipo, viaje }); return; }
  res.json({ precio: g?.t ?? null, origen: g?.t ? "general" : null, tipo, viaje });
}));

// ── Documentos de la flota ───────────────────────────────────────────────────
const TIPOS_DOCUMENTO = ["matricula", "soat", "revision", "seguro", "permiso", "otro"] as const;
const docSchema = z.object({
  activo_id: z.string().uuid(),
  tipo: z.enum(TIPOS_DOCUMENTO),
  descripcion: z.string().trim().max(120).optional().nullable(),
  numero: z.string().trim().max(60).optional().nullable(),
  vence: fechaSchema,
  notas: z.string().trim().max(400).optional().nullable()
});
const SELECT_DOCS = `
  SELECT d.id, d.activo_id, a.nombre AS activo_nombre, a.placa_codigo, a.activo AS activo_vigente, d.tipo, d.descripcion, d.numero,
         to_char(d.vence, 'YYYY-MM-DD') AS vence, d.notas,
         (d.vence - (now() AT TIME ZONE 'America/Guayaquil')::date)::int AS dias
    FROM campo_documentos d JOIN campo_activos a ON a.id = d.activo_id`;

campoRouter.get("/documentos", asyncRoute(async (_req, res) => {
  res.json((await pool.query(`${SELECT_DOCS} ORDER BY d.vence, a.nombre`)).rows);
}));

campoRouter.post("/documentos", asyncRoute(async (req, res) => {
  const body = docSchema.parse(req.body);
  const act = await pool.query("SELECT 1 FROM campo_activos WHERE id = $1", [body.activo_id]);
  if (!act.rowCount) throw new ApiError(404, "Máquina o vehículo no encontrado");
  if (body.tipo === "otro" && !body.descripcion) throw new ApiError(400, "Escribe qué documento es.");
  const id = (await pool.query(
    `INSERT INTO campo_documentos (activo_id, tipo, descripcion, numero, vence, notas, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [body.activo_id, body.tipo, body.descripcion || null, body.numero || null, body.vence, body.notas || null, userId(req)]
  )).rows[0].id;
  res.status(201).json((await pool.query(`${SELECT_DOCS} WHERE d.id = $1`, [id])).rows[0]);
}));

// Editar / RENOVAR (nueva fecha de vencimiento y número).
campoRouter.patch("/documentos/:id", asyncRoute(async (req, res) => {
  const body = docSchema.partial().parse(req.body);
  const fields: string[] = [];
  const values: unknown[] = [];
  let i = 1;
  for (const k of ["activo_id", "tipo", "descripcion", "numero", "vence", "notas"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k] === "" ? null : body[k]); }
  }
  if (!fields.length) throw new ApiError(400, "Sin cambios");
  values.push(req.params.id);
  const r = await pool.query(`UPDATE campo_documentos SET ${fields.join(", ")}, updated_at = now() WHERE id = $${i} RETURNING id`, values);
  if (!r.rowCount) throw new ApiError(404, "Documento no encontrado");
  res.json((await pool.query(`${SELECT_DOCS} WHERE d.id = $1`, [req.params.id])).rows[0]);
}));

campoRouter.delete("/documentos/:id", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = await pool.query("DELETE FROM campo_documentos WHERE id = $1", [req.params.id]);
  if (!r.rowCount) throw new ApiError(404, "Documento no encontrado");
  res.json({ ok: true });
}));

// ── 📎 Nota de venta / factura (dueño 2026-12-11) ─────────────────────────────
// Foto (ya achicada en el navegador) o PDF, OPCIONAL. Se sube después de guardar el gasto con los ids que devolvió
// (hoja de vida, egreso, Cuenta por Pagar, nota). Se sirve con URL firmada, como las fotos de Mantenimiento.
const comprobantesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../uploads/campo");
const TIPOS_COMPROBANTE: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };

campoRouter.post("/comprobantes", asyncRoute(async (req, res) => {
  const body = z.object({
    refs: z.array(z.string().uuid()).min(1).max(40),
    archivo: z.string().min(20).max(2_000_000), // data URL base64
    nombre: z.string().trim().max(160).optional()
  }).parse(req.body);
  const m = body.archivo.match(/^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i);
  const ext = m ? TIPOS_COMPROBANTE[m[1].toLowerCase()] : undefined;
  if (!m || !ext) throw new ApiError(400, "Sube una foto (JPG/PNG) o un PDF.");
  const buffer = Buffer.from(m[2], "base64");
  if (buffer.length > 1_400_000) throw new ApiError(413, "El archivo es muy grande (máximo 1.4 MB). Si es PDF, sube una foto de la nota.");
  const refs = [...new Set(body.refs)];
  // Solo filas de Transporte que existen (hoja de vida, egreso, CxP o nota de varios renglones).
  const ok = (await pool.query(
    `SELECT id FROM campo_mantenimientos WHERE id = ANY($1::uuid[]) OR nota_id = ANY($1::uuid[])
     UNION SELECT id FROM campo_movimientos WHERE id = ANY($1::uuid[])
     UNION SELECT id FROM campo_cxp WHERE id = ANY($1::uuid[])`, [refs]
  )).rowCount ?? 0;
  if (!ok) throw new ApiError(404, "No se encontró el gasto para ponerle la nota.");
  fs.mkdirSync(comprobantesDir, { recursive: true });
  const archivo = `comprobante-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
  fs.writeFileSync(path.join(comprobantesDir, archivo), buffer);
  const url = `/uploads/campo/${archivo}`;
  await inTransaction(async (client) => {
    for (const ref of refs) {
      await client.query("INSERT INTO campo_comprobantes (ref_id, archivo_url, nombre, created_by) VALUES ($1, $2, $3, $4)",
        [ref, url, body.nombre ?? null, userId(req)]);
    }
  });
  res.status(201).json({ url: signUploadUrl(url.replace(/^\/uploads\//, "")) });
}));

/** URL firmada del último comprobante de alguno de esos ids (o null). */
async function comprobantesDe(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const limpios = ids.filter(Boolean);
  if (!limpios.length) return out;
  const rows = (await pool.query(
    "SELECT ref_id, archivo_url FROM campo_comprobantes WHERE ref_id = ANY($1::uuid[]) ORDER BY created_at", [limpios]
  )).rows as Array<{ ref_id: string; archivo_url: string }>;
  for (const r of rows) out.set(r.ref_id, signUploadUrl(r.archivo_url.replace(/^\/uploads\//, "")));
  return out;
}
