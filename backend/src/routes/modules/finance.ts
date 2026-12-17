import { Router } from "express";
import { z } from "zod";
import ExcelJS from "exceljs";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { inTransaction } from "../../db/transaction.js";
import {
  getBalanceGeneral,
  getEstadoResultados,
  getFlujoCaja,
  getIndicadores,
  getDashboardFinanciero,
  getActivosFijos,
  getCostoVentasDetalle
} from "../../services/finance.js";
import { revisarConsistencia } from "../../services/consistencia.js";
import { calcularResultadoMensual } from "../../services/resultado-mensual.js";
import { getMatrizId } from "../../services/matriz.js";
import { vidaUtilPorTipo } from "../../services/activos.js";
import {
  parsearExtracto,
  conciliarAutomatico,
  getConciliacion
} from "../../services/bank-reconciliation.js";

export const financeRouter = Router();

// Fecha de HOY en Ecuador (antes era UTC: después de las 19:00 «hoy» ya era mañana).
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
const inicioAnio = () => `${new Date().getFullYear()}-01-01`;

/** Rango del período: por defecto, el año en curso hasta hoy. */
function rango(req: { query: Record<string, unknown> }) {
  const q = z.object({ desde: z.string().optional(), hasta: z.string().optional() }).parse(req.query);
  return { desde: q.desde ?? inicioAnio(), hasta: q.hasta ?? hoy() };
}

/** Fecha AAAA-MM-DD que existe de verdad (rechaza 2026-13-45 antes de llegar a la base). */
const fechaIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "La fecha debe ser AAAA-MM-DD").refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, "La fecha no existe en el calendario");

function accionista(req: AuthenticatedRequest): string {
  const id = req.accionistaId;
  if (!id) throw new ApiError(400, "Selecciona un accionista");
  return id;
}

financeRouter.get("/dashboard", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  res.json(await getDashboardFinanciero(accionista(req as AuthenticatedRequest), desde, hasta));
}));

financeRouter.get("/balance", asyncRoute(async (req, res) => {
  const { hasta } = rango(req);
  res.json(await getBalanceGeneral(pool, accionista(req as AuthenticatedRequest), hasta));
}));

financeRouter.get("/income-statement", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  res.json(await getEstadoResultados(pool, accionista(req as AuthenticatedRequest), desde, hasta));
}));

financeRouter.get("/cash-flow", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  res.json(await getFlujoCaja(pool, accionista(req as AuthenticatedRequest), desde, hasta));
}));

financeRouter.get("/indicators", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  res.json(await getIndicadores(pool, accionista(req as AuthenticatedRequest), desde, hasta));
}));

financeRouter.get("/fixed-assets", asyncRoute(async (req, res) => {
  const { hasta } = rango(req);
  // La pantalla de carga pide todos (incluidos los que aún no tienen costo).
  const todos = String(req.query.todos ?? "") === "true";
  res.json(await getActivosFijos(pool, accionista(req as AuthenticatedRequest), hasta, todos));
}));

// Datos contables de un equipo (costo, fecha, vida útil): sin esto no se puede
// depreciar. Solo administradores: afecta el balance.
financeRouter.put("/fixed-assets/:id", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    acquisition_cost: z.number().nonnegative(),
    acquisition_date: z.string().optional(),
    useful_life_years: z.number().int().positive().max(50).default(10),
    salvage_value: z.number().nonnegative().default(0),
    is_depreciable: z.boolean().default(true)
  }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);

  const r = await pool.query(
    `UPDATE equipment
     SET acquisition_cost = $2, acquisition_date = $3, useful_life_years = $4,
         salvage_value = $5, is_depreciable = $6,
         accionista_id = COALESCE(accionista_id, $7)
     WHERE id = $1
     RETURNING id, name`,
    [req.params.id, body.acquisition_cost, body.acquisition_date ?? null, body.useful_life_years,
     body.salvage_value, body.is_depreciable, accionistaId]
  );
  if (!r.rowCount) throw new ApiError(404, "Equipo no encontrado");
  res.json(r.rows[0]);
}));

// Registrar un activo fijo manual (vehículos, muebles, equipo de oficina…) que
// no proviene de la maquinaria de planta. Solo admin: entra al balance.
financeRouter.post("/fixed-assets", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    name: z.string().min(1),
    type: z.string().min(1).default("OTRO"),
    acquisition_cost: z.number().nonnegative().default(0),
    acquisition_date: z.string().optional(),
    useful_life_years: z.number().int().positive().max(50).default(10),
    salvage_value: z.number().nonnegative().default(0),
    is_depreciable: z.boolean().default(true)
  }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await pool.query(
    `INSERT INTO equipment
       (name, type, status, accionista_id, acquisition_cost, acquisition_date, useful_life_years, salvage_value, is_depreciable)
     VALUES ($1, $2, 'ACTIVA', $3, $4, $5, $6, $7, $8)
     RETURNING id, name`,
    [body.name.trim().toUpperCase(), body.type.trim().toUpperCase(), accionistaId,
     body.acquisition_cost, body.acquisition_date ?? null, body.useful_life_years,
     body.salvage_value, body.is_depreciable]
  );
  res.status(201).json(r.rows[0]);
}));

// 📥 Importar activos fijos desde el Excel (pedido del dueño 2026-11-12). La pantalla lee el archivo y manda las filas;
// aquí se crean las que no existan (mismo nombre + fecha + costo + descripción = ya está): subir el mismo Excel dos veces
// no duplica. Solo administrador: entra al balance y a la depreciación.
financeRouter.post("/fixed-assets/importar", requireAdmin, asyncRoute(async (req, res) => {
  const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const body = z.object({
    filas: z.array(z.object({
      nombre: z.string().trim().min(1).max(160),
      tipo: z.string().trim().max(60).optional(),
      ubicacion: z.string().trim().max(120).optional(),
      descripcion: z.string().trim().max(300).optional(),
      condicion: z.string().trim().max(20).optional(),
      fecha: fecha.optional(),
      vida: z.number().int().positive().max(50).optional(),
      costo: z.number().nonnegative().default(0),
      residual: z.number().nonnegative().default(0),
      notas: z.string().trim().max(300).optional()
    })).min(1).max(1000)
  }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);
  const out = await inTransaction(async (client) => {
    let creados = 0, repetidos = 0, total = 0;
    for (const f of body.filas) {
      const nombre = f.nombre.replace(/\s+/g, " ").toUpperCase();
      const desc = f.descripcion?.replace(/\s+/g, " ") || null;
      const ya = await client.query(
        `SELECT 1 FROM equipment WHERE (accionista_id = $1 OR accionista_id IS NULL) AND upper(btrim(name)) = $2
            AND acquisition_date IS NOT DISTINCT FROM $3::date AND round(COALESCE(acquisition_cost, 0), 2) = round($4::numeric, 2)
            AND COALESCE(upper(btrim(descripcion)), '') = COALESCE(upper(btrim($5::text)), '') LIMIT 1`,
        [accionistaId, nombre, f.fecha ?? null, f.costo, desc]
      );
      if (ya.rowCount) { repetidos++; continue; }
      await client.query(
        `INSERT INTO equipment (name, type, status, accionista_id, acquisition_cost, acquisition_date, useful_life_years,
                                salvage_value, is_depreciable, location, descripcion, condicion, notas)
         VALUES ($1, $2, 'ACTIVA', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [nombre, (f.tipo || "OTRO").replace(/\s+/g, " ").toUpperCase(), accionistaId, f.costo, f.fecha ?? null,
         f.vida ?? vidaUtilPorTipo(f.tipo), Math.min(f.residual, f.costo), f.costo > 0,
         f.ubicacion?.replace(/\s+/g, " ").toUpperCase() || null, desc, f.condicion?.toUpperCase() || null, f.notas || null]
      );
      creados++; total += f.costo;
    }
    return { creados, repetidos, costo_total: Math.round(total * 100) / 100 };
  });
  res.status(201).json(out);
}));

// Limpieza de duplicados sin costo: elimina de la base los activos fijos con
// costo 0 / NULL cuyo nombre (saneado, sin tildes) se repite, dejando un único
// registro por nombre. Respeta los que tienen costo o historial de mantenimiento.
// Verbo DELETE: es una operación destructiva idempotente sobre el catálogo.
financeRouter.delete("/fixed-assets/duplicados-sin-costo", requireAdmin, asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const resultado = await inTransaction(async (client) => {
    const r = await client.query(
      `SELECT id, name, acquisition_cost FROM equipment
       WHERE (accionista_id = $1 OR accionista_id IS NULL)`,
      [accionistaId]
    );
    const canon = (s: string) =>
      String(s || "")
        .replace(/T�nel/g, "Túnel").replace(/�/g, "ú")
        .normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/[^\w\s]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    const grupos = new Map<string, Array<{ id: string; costo: number }>>();
    for (const e of r.rows) {
      const k = canon(e.name);
      if (!grupos.has(k)) grupos.set(k, []);
      // acquisition_cost es NOT NULL default 0, pero tratamos NULL como 0 por seguridad.
      grupos.get(k)!.push({ id: e.id, costo: Number(e.acquisition_cost ?? 0) });
    }
    const aEliminar: string[] = [];
    for (const arr of grupos.values()) {
      if (arr.length < 2) continue;
      const conCosto = arr.filter((e) => e.costo > 0);
      const conservar = new Set((conCosto.length ? conCosto : [arr[0]]).map((e) => e.id));
      for (const e of arr) if (!conservar.has(e.id) && e.costo === 0) aEliminar.push(e.id);
    }
    let eliminados = 0;
    let protegidos = 0;
    for (const id of aEliminar) {
      const mant = await client.query("SELECT 1 FROM equipment_maintenance WHERE equipment_id = $1 LIMIT 1", [id]);
      if (mant.rowCount) { protegidos++; continue; } // podría ser un equipo real; no lo borres
      await client.query("DELETE FROM equipment WHERE id = $1", [id]);
      eliminados++;
    }
    return { eliminados, protegidos };
  });
  res.json(resultado);
}));

// Drill-down del costo de ventas: los movimientos/registros que componen
// "mercadería vendida" y "combustible de secado" del período.
financeRouter.get("/costo-ventas/detalle", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  res.json(await getCostoVentasDetalle(pool, accionista(req as AuthenticatedRequest), desde, hasta));
}));

// ── Parámetros contables ────────────────────────────────────────────────────
financeRouter.get("/settings", asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await pool.query(
    `INSERT INTO financial_settings (accionista_id) VALUES ($1)
     ON CONFLICT (accionista_id) DO UPDATE SET accionista_id = EXCLUDED.accionista_id
     RETURNING *`,
    [accionistaId]
  );
  res.json(r.rows[0]);
}));

financeRouter.put("/settings", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    capital_social: z.number().nonnegative().default(0),
    resultados_acumulados: z.number().default(0),
    fecha_inicio_contable: z.string().optional(),
    precio_referencia_qq: z.number().nonnegative().default(0)
  }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);

  const r = await pool.query(
    `INSERT INTO financial_settings
       (accionista_id, capital_social, resultados_acumulados, fecha_inicio_contable, precio_referencia_qq, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (accionista_id) DO UPDATE SET
       capital_social = EXCLUDED.capital_social,
       resultados_acumulados = EXCLUDED.resultados_acumulados,
       fecha_inicio_contable = EXCLUDED.fecha_inicio_contable,
       precio_referencia_qq = EXCLUDED.precio_referencia_qq,
       updated_at = now()
     RETURNING *`,
    [accionistaId, body.capital_social, body.resultados_acumulados,
     body.fecha_inicio_contable ?? null, body.precio_referencia_qq]
  );
  res.json(r.rows[0]);
}));

// ── CONCILIACIÓN BANCARIA ───────────────────────────────────────────────────

/** Cuentas de banco del accionista (cajas tipo BANCO). */
financeRouter.get("/bank/accounts", asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await pool.query(
    `SELECT c.id, c.name, c.banco, c.numero_cuenta, c.status, c.opening_balance,
            COALESCE(c.opening_balance + (
              SELECT COALESCE(SUM(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END), 0)
              FROM cash_movements m WHERE m.cash_register_id = c.id
            ), 0) AS saldo_libros,
            (SELECT COUNT(*)::int FROM bank_statements s WHERE s.cash_register_id = c.id) AS extractos
     FROM cash_registers c
     WHERE c.accionista_id = $1 AND c.tipo = 'BANCO'
     ORDER BY c.name`,
    [accionistaId]
  );
  res.json(r.rows);
}));

/** Cuentas de banco de TODOS los accionistas (admin). Para configurar en un solo
 *  lugar los datos bancarios oficiales de cada socio (Configuración → Socios). */
financeRouter.get("/bank/accounts/all", requireAdmin, asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT c.id, c.name, c.banco, c.numero_cuenta, c.accionista_id,
            a.name AS socio, a.tipo AS socio_tipo
     FROM cash_registers c
     JOIN accionistas a ON a.id = c.accionista_id
     WHERE c.tipo = 'BANCO'
     ORDER BY a.name, c.name`
  );
  res.json(r.rows);
}));

/** Registra la ficha permanente de una cuenta bancaria oficial del socio.
 *
 * No abre una jornada de Caja: se crea cerrada y con saldo cero para que la
 * cuenta pueda configurarse y usarse en conciliacion sin interferir con la
 * unica caja operativa que el socio puede tener abierta.
 */
financeRouter.post("/bank/accounts", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    accionista_id: z.string().uuid(),
    name: z.string().trim().min(2).max(100),
    banco: z.string().trim().min(2).max(80),
    numero_cuenta: z.string().trim().min(3).max(40)
  }).parse(req.body);

  const dueno = await pool.query(
    "SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true",
    [body.accionista_id]
  );
  if (!dueno.rowCount) throw new ApiError(404, "El socio seleccionado no existe o esta inactivo");

  const duplicada = await pool.query(
    `SELECT id FROM cash_registers
     WHERE accionista_id = $1 AND tipo = 'BANCO'
       AND regexp_replace(upper(COALESCE(numero_cuenta, '')), '[^A-Z0-9]', '', 'g') =
           regexp_replace(upper($2), '[^A-Z0-9]', '', 'g')
     LIMIT 1`,
    [body.accionista_id, body.numero_cuenta]
  );
  if (duplicada.rowCount) throw new ApiError(409, "Esta cuenta bancaria ya esta registrada para el socio");

  const r = await pool.query(
    `INSERT INTO cash_registers
       (name, tipo, status, opening_balance, opening_balance_cash,
        opening_balance_bank, accionista_id, banco, numero_cuenta, closed_at)
     VALUES ($1, 'BANCO', 'CLOSED', 0, 0, 0, $2, $3, $4, NOW())
     RETURNING id, name, banco, numero_cuenta, accionista_id`,
    [body.name, body.accionista_id, body.banco, body.numero_cuenta]
  );
  res.status(201).json({
    ...r.rows[0],
    socio: dueno.rows[0].name
  });
}));

/** Datos del banco sobre una caja existente (nombre del banco y N.º de cuenta).
 *  Solo admin: puede editar la cuenta de cualquier accionista (por eso NO se
 *  filtra por accionista activo; se identifica por el id de la caja). */
financeRouter.put("/bank/accounts/:id", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    banco: z.string().max(80).optional(),
    numero_cuenta: z.string().max(40).optional()
  }).parse(req.body);
  const r = await pool.query(
    `UPDATE cash_registers SET banco = $2, numero_cuenta = $3
     WHERE id = $1 AND tipo = 'BANCO'
     RETURNING id, name, banco, numero_cuenta`,
    [req.params.id, body.banco ?? null, body.numero_cuenta ?? null]
  );
  if (!r.rowCount) throw new ApiError(404, "Cuenta bancaria no encontrada");
  res.json(r.rows[0]);
}));

financeRouter.get("/bank/statements", asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await pool.query(
    `SELECT s.id, s.periodo_desde, s.periodo_hasta, s.saldo_inicial, s.saldo_final, s.created_at,
            c.name AS caja, c.banco,
            (SELECT COUNT(*)::int FROM bank_statement_lines l WHERE l.statement_id = s.id) AS lineas,
            (SELECT COUNT(*)::int FROM bank_statement_lines l WHERE l.statement_id = s.id AND l.cash_movement_id IS NOT NULL) AS cruzadas
     FROM bank_statements s
     JOIN cash_registers c ON c.id = s.cash_register_id
     WHERE s.accionista_id = $1
     ORDER BY s.periodo_hasta DESC
     LIMIT 50`,
    [accionistaId]
  );
  res.json(r.rows);
}));

/**
 * Carga el extracto: se pega el texto tal como lo entrega el banco (Excel,
 * CSV o PDF copiado) y el sistema lo interpreta. Enseguida cruza en automático
 * lo que coincide en importe y fecha con los movimientos ya registrados.
 */
financeRouter.post("/bank/statements", asyncRoute(async (req, res) => {
  const body = z.object({
    cash_register_id: z.string().uuid(),
    periodo_desde: fechaIso,
    periodo_hasta: fechaIso,
    // Opcional: si se envía, el sistema comprueba que saldo inicial + líneas = saldo final.
    saldo_inicial: z.number().optional(),
    saldo_final: z.number(),
    texto: z.string().min(1),
    notas: z.string().optional(),
    created_by: z.string().uuid().optional()
  }).refine((b) => b.periodo_desde <= b.periodo_hasta, {
    message: "El período es inválido: la fecha «desde» no puede ser posterior a «hasta».",
    path: ["periodo_desde"]
  }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);

  const lineas = parsearExtracto(body.texto);
  if (!lineas.length) {
    throw new ApiError(
      400,
      "No se reconoció ninguna línea. Pega el extracto con una línea por movimiento: fecha, descripción y monto (los egresos con signo menos)."
    );
  }

  const result = await inTransaction(async (client) => {
    const caja = await client.query(
      "SELECT id FROM cash_registers WHERE id = $1 AND accionista_id = $2 AND tipo = 'BANCO'",
      [body.cash_register_id, accionistaId]
    );
    if (!caja.rowCount) throw new ApiError(404, "Esa cuenta bancaria no es del accionista seleccionado");

    // Candado por cuenta: dos envíos a la vez (doble clic) no pueden duplicar el extracto.
    await client.query("SELECT id FROM cash_registers WHERE id = $1 FOR UPDATE", [body.cash_register_id]);
    const solapado = await client.query(
      `SELECT periodo_desde::text AS desde, periodo_hasta::text AS hasta FROM bank_statements
        WHERE cash_register_id = $1 AND periodo_desde <= $3::date AND periodo_hasta >= $2::date
        LIMIT 1`,
      [body.cash_register_id, body.periodo_desde, body.periodo_hasta]
    );
    if (solapado.rowCount) {
      throw new ApiError(
        409,
        `Ya hay un extracto de esta cuenta que cubre ${solapado.rows[0].desde.slice(0, 10)} al ${solapado.rows[0].hasta.slice(0, 10)}. ` +
        "Cargarlo otra vez duplicaría las líneas: elimina el anterior (si estaba mal) o ajusta el período."
      );
    }

    const st = await client.query(
      `INSERT INTO bank_statements
       (cash_register_id, accionista_id, periodo_desde, periodo_hasta, saldo_inicial, saldo_final, notas, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [body.cash_register_id, accionistaId, body.periodo_desde, body.periodo_hasta,
       body.saldo_inicial ?? 0, body.saldo_final, body.notas ?? null, body.created_by ?? null]
    );
    const statementId = st.rows[0].id;

    for (const l of lineas) {
      await client.query(
        `INSERT INTO bank_statement_lines (statement_id, fecha, descripcion, referencia, monto)
         VALUES ($1, $2, $3, $4, $5)`,
        [statementId, l.fecha, l.descripcion, l.referencia, l.monto]
      );
    }

    const cruzadas = await conciliarAutomatico(client, statementId);
    // Control de lectura: el texto pegado puede confundir el monto con una columna de saldo.
    const sumaLineas = Math.round(lineas.reduce((s, l) => s + l.monto, 0) * 100) / 100;
    const diferenciaExtracto = body.saldo_inicial === undefined
      ? null
      : Math.round((body.saldo_inicial + sumaLineas - body.saldo_final) * 100) / 100;
    return {
      statement_id: statementId,
      lineas_leidas: lineas.length,
      cruzadas_automatico: cruzadas,
      suma_lineas: sumaLineas,
      extracto_cuadra: diferenciaExtracto === null ? null : Math.abs(diferenciaExtracto) < 0.01,
      diferencia_extracto: diferenciaExtracto
    };
  });

  res.status(201).json(result);
}));

/** Elimina un extracto cargado por error (sus líneas y cruces); los movimientos de caja no se tocan. */
financeRouter.delete("/bank/statements/:id", requireAdmin, asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await inTransaction(async (client) => {
    const st = await client.query(
      "SELECT id FROM bank_statements WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionistaId]
    );
    if (!st.rowCount) throw new ApiError(404, "Extracto no encontrado para este accionista");
    await client.query("DELETE FROM bank_statement_lines WHERE statement_id = $1", [req.params.id]);
    await client.query("DELETE FROM bank_statements WHERE id = $1", [req.params.id]);
    return { ok: true };
  });
  res.json(r);
}));

financeRouter.get("/bank/statements/:id/reconciliation", asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const dueno = await pool.query(
    "SELECT 1 FROM bank_statements WHERE id = $1 AND accionista_id = $2",
    [req.params.id, accionistaId]
  );
  if (!dueno.rowCount) throw new ApiError(404, "Extracto no encontrado para este accionista");
  res.json(await getConciliacion(pool, String(req.params.id)));
}));

/** Cruce manual: para lo que el automático no pudo emparejar. */
financeRouter.post("/bank/lines/:id/match", asyncRoute(async (req, res) => {
  const body = z.object({ cash_movement_id: z.string().uuid() }).parse(req.body);
  const accionistaId = accionista(req as AuthenticatedRequest);

  const result = await inTransaction(async (client) => {
    const linea = await client.query(
      `SELECT l.id, l.monto, s.cash_register_id
       FROM bank_statement_lines l
       JOIN bank_statements s ON s.id = l.statement_id
       WHERE l.id = $1 AND s.accionista_id = $2
       FOR UPDATE OF l`,
      [req.params.id, accionistaId]
    );
    if (!linea.rowCount) throw new ApiError(404, "Línea del extracto no encontrada");

    const mov = await client.query(
      `SELECT id, (CASE WHEN movement = 'INCOME' THEN amount ELSE -amount END) AS monto
       FROM cash_movements
       WHERE id = $1 AND cash_register_id = $2`,
      [body.cash_movement_id, linea.rows[0].cash_register_id]
    );
    if (!mov.rowCount) throw new ApiError(404, "Ese movimiento no pertenece a esta cuenta bancaria");

    // Cruzar importes distintos escondería un error real en vez de mostrarlo.
    if (Math.abs(Number(mov.rows[0].monto) - Number(linea.rows[0].monto)) > 0.01) {
      throw new ApiError(
        409,
        `Los importes no coinciden: el extracto dice ${Number(linea.rows[0].monto).toFixed(2)} y el movimiento ${Number(mov.rows[0].monto).toFixed(2)}.`
      );
    }

    await client.query(
      "UPDATE bank_statement_lines SET cash_movement_id = $2, match_type = 'MANUAL' WHERE id = $1",
      [req.params.id, body.cash_movement_id]
    );
    return { ok: true };
  });

  res.json(result);
}));

financeRouter.post("/bank/lines/:id/unmatch", asyncRoute(async (req, res) => {
  const accionistaId = accionista(req as AuthenticatedRequest);
  const r = await pool.query(
    `UPDATE bank_statement_lines l
     SET cash_movement_id = NULL, match_type = NULL
     FROM bank_statements s
     WHERE l.statement_id = s.id AND l.id = $1 AND s.accionista_id = $2
     RETURNING l.id`,
    [req.params.id, accionistaId]
  );
  if (!r.rowCount) throw new ApiError(404, "Línea del extracto no encontrada");
  res.json({ ok: true });
}));

// ── EXPORTACIÓN A EXCEL ─────────────────────────────────────────────────────
// Un libro con portada, balance, estado de resultados, flujo e indicadores,
// con el formato de un reporte financiero corporativo.

const AZUL = "FF0F2B46";
const TEAL = "FF0D9488";
const GRIS = "FFF1F5F9";

function tituloHoja(ws: ExcelJS.Worksheet, titulo: string, subtitulo: string, empresa: string) {
  ws.mergeCells("A1:D1");
  const t = ws.getCell("A1");
  t.value = empresa;
  t.font = { name: "Calibri", size: 16, bold: true, color: { argb: "FFFFFFFF" } };
  t.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } };
  t.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  ws.getRow(1).height = 30;

  ws.mergeCells("A2:D2");
  const s = ws.getCell("A2");
  s.value = titulo;
  s.font = { name: "Calibri", size: 12, bold: true, color: { argb: "FFFFFFFF" } };
  s.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL } };
  s.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  ws.getRow(2).height = 22;

  ws.mergeCells("A3:D3");
  const d = ws.getCell("A3");
  d.value = subtitulo;
  d.font = { name: "Calibri", size: 10, italic: true, color: { argb: "FF64748B" } };
  d.alignment = { horizontal: "left", indent: 1 };
  ws.addRow([]);
}

function seccion(ws: ExcelJS.Worksheet, texto: string) {
  const r = ws.addRow([texto]);
  r.font = { bold: true, size: 11, color: { argb: "FFFFFFFF" } };
  r.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } }; });
  ws.mergeCells(`A${r.number}:D${r.number}`);
  r.height = 18;
  return r;
}

function linea(ws: ExcelJS.Worksheet, concepto: string, valor: number, opts: { negrita?: boolean; total?: boolean; sangria?: number } = {}) {
  const r = ws.addRow(["", concepto, "", valor]);
  r.getCell(2).alignment = { indent: opts.sangria ?? 1 };
  r.getCell(4).numFmt = '"$"#,##0.00;[Red]-"$"#,##0.00';
  if (opts.negrita || opts.total) {
    r.getCell(2).font = { bold: true };
    r.getCell(4).font = { bold: true };
  }
  if (opts.total) {
    r.eachCell((c, n) => {
      if (n >= 2) {
        c.border = { top: { style: "thin" }, bottom: { style: "double" } };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: GRIS } };
      }
    });
  }
  return r;
}

function anchos(ws: ExcelJS.Worksheet) {
  ws.getColumn(1).width = 3;
  ws.getColumn(2).width = 46;
  ws.getColumn(3).width = 3;
  ws.getColumn(4).width = 18;
  ws.views = [{ showGridLines: false }];
}

financeRouter.get("/export/excel", asyncRoute(async (req, res) => {
  const { desde, hasta } = rango(req);
  const accionistaId = accionista(req as AuthenticatedRequest);

  const [data, acc, empresa] = await Promise.all([
    getDashboardFinanciero(accionistaId, desde, hasta),
    pool.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId]),
    pool.query("SELECT business_name, ruc FROM app_settings WHERE socio_id IS NULL LIMIT 1")
  ]);
  const nombreAcc = acc.rows[0]?.name ?? "";
  const nombreEmpresa = empresa.rows[0]?.business_name ?? "BASCULA ERP";
  const ruc = empresa.rows[0]?.ruc ? ` · RUC: ${empresa.rows[0].ruc}` : "";
  const pie = `${nombreAcc}${ruc} · Generado ${new Date().toLocaleString("es-EC")}`;

  const activos = await getActivosFijos(pool, accionistaId, hasta);
  const wb = construirExcelEstados({ data, activos, desde, hasta, nombreEmpresa, pie });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="estados-financieros-${nombreAcc}-${hasta}.xlsx"`);
  await wb.xlsx.write(res);
}));

type DatosEstados = Awaited<ReturnType<typeof getDashboardFinanciero>>;
type ActivosFijos = Awaited<ReturnType<typeof getActivosFijos>>;

/** Libro Excel de los estados financieros (en vivo o desde un cierre de mes guardado). */
function construirExcelEstados(opts: { data: DatosEstados; activos: ActivosFijos; desde: string; hasta: string; nombreEmpresa: string; pie: string }): ExcelJS.Workbook {
  const { data, activos, desde, hasta, nombreEmpresa, pie } = opts;
  const wb = new ExcelJS.Workbook();
  wb.creator = nombreEmpresa;
  wb.created = new Date();

  // ── Resumen ejecutivo ──
  const ws0 = wb.addWorksheet("Resumen Ejecutivo", { properties: { tabColor: { argb: AZUL } } });
  anchos(ws0);
  tituloHoja(ws0, "RESUMEN EJECUTIVO", `Período ${desde} al ${hasta} · ${pie}`, nombreEmpresa);
  const k = data.kpis;
  seccion(ws0, "POSICIÓN FINANCIERA");
  linea(ws0, "Total Activos", k.total_activos, { negrita: true });
  linea(ws0, "Total Pasivos", k.total_pasivos);
  linea(ws0, "Patrimonio", k.patrimonio, { total: true });
  ws0.addRow([]);
  seccion(ws0, "RESULTADOS DEL PERÍODO");
  linea(ws0, "Ventas e ingresos", k.ventas);
  linea(ws0, "Compras de materia prima", k.compras);
  linea(ws0, "Utilidad neta", k.utilidad, { total: true });
  ws0.addRow([]);
  seccion(ws0, "LIQUIDEZ Y CAPITAL DE TRABAJO");
  linea(ws0, "Efectivo en caja", k.efectivo);
  linea(ws0, "Bancos", k.bancos);
  linea(ws0, "Inventario valorizado", k.inventario);
  linea(ws0, "Clientes por cobrar", k.por_cobrar);
  linea(ws0, "Proveedores por pagar", k.por_pagar);
  linea(ws0, "Flujo neto del período", k.flujo_neto, { total: true });
  ws0.addRow([]);
  const rl = ws0.addRow(["", "Liquidez corriente", "", k.liquidez]);
  rl.getCell(2).font = { bold: true };
  rl.getCell(4).font = { bold: true };
  rl.getCell(4).numFmt = "0.00";

  // ── Balance General ──
  const ws1 = wb.addWorksheet("Balance General", { properties: { tabColor: { argb: TEAL } } });
  anchos(ws1);
  tituloHoja(ws1, "ESTADO DE SITUACIÓN FINANCIERA", `Al ${hasta} · ${pie}`, nombreEmpresa);
  const b = data.balance;
  seccion(ws1, "ACTIVO");
  linea(ws1, "ACTIVO CORRIENTE", 0, { negrita: true }).getCell(4).value = null;
  linea(ws1, "Efectivo en caja", b.activo.corriente.efectivo, { sangria: 3 });
  linea(ws1, "Bancos", b.activo.corriente.bancos, { sangria: 3 });
  linea(ws1, "Cuentas por cobrar", b.activo.corriente.cuentas_por_cobrar, { sangria: 3 });
  linea(ws1, "Anticipos a agricultores", b.activo.corriente.anticipos_agricultores, { sangria: 3 });
  linea(ws1, "Fomentos por cobrar (capital)", b.activo.corriente.fomentos_por_cobrar, { sangria: 3 });
  linea(ws1, "Inventarios", b.activo.corriente.inventario, { sangria: 3 });
  linea(ws1, "Total activo corriente", b.activo.corriente.total, { negrita: true });
  ws1.addRow([]);
  linea(ws1, "ACTIVO NO CORRIENTE", 0, { negrita: true }).getCell(4).value = null;
  linea(ws1, "Propiedad, planta y equipo", b.activo.no_corriente.activos_fijos, { sangria: 3 });
  linea(ws1, "(-) Depreciación acumulada", b.activo.no_corriente.depreciacion_acumulada, { sangria: 3 });
  linea(ws1, "Total activo no corriente", b.activo.no_corriente.total, { negrita: true });
  linea(ws1, "TOTAL ACTIVO", b.activo.total, { total: true });
  ws1.addRow([]);
  seccion(ws1, "PASIVO");
  linea(ws1, "Cuentas por pagar (agricultores y proveedores)", b.pasivo.corriente.cuentas_por_pagar, { sangria: 3 });
  linea(ws1, "Préstamos bancarios (vencen en los próximos 12 meses)", b.pasivo.corriente.prestamos_bancarios ?? 0, { sangria: 3 });
  linea(ws1, "Préstamos bancarios (largo plazo)", b.pasivo.no_corriente?.prestamos_bancarios ?? 0, { sangria: 3 });
  linea(ws1, "TOTAL PASIVO", b.pasivo.total, { total: true });
  ws1.addRow([]);
  seccion(ws1, "PATRIMONIO");
  linea(ws1, "Capital social", b.patrimonio.capital_social, { sangria: 3 });
  linea(ws1, "Resultados acumulados", b.patrimonio.resultados_acumulados, { sangria: 3 });
  linea(ws1, "Resultado del ejercicio", b.patrimonio.resultado_ejercicio, { sangria: 3 });
  linea(ws1, "Ajuste de apertura", b.patrimonio.ajuste_apertura, { sangria: 3 });
  linea(ws1, "TOTAL PATRIMONIO", b.patrimonio.total, { total: true });
  ws1.addRow([]);
  linea(ws1, "TOTAL PASIVO + PATRIMONIO", b.pasivo.total + b.patrimonio.total, { total: true });
  const cuadre = ws1.addRow(["", b.cuadre === 0 ? "✓ Balance cuadrado" : `⚠ Descuadre: ${b.cuadre}`, "", ""]);
  cuadre.getCell(2).font = { bold: true, color: { argb: b.cuadre === 0 ? "FF15803D" : "FFB91C1C" } };

  // ── Estado de Resultados ──
  const ws2 = wb.addWorksheet("Estado de Resultados", { properties: { tabColor: { argb: TEAL } } });
  anchos(ws2);
  tituloHoja(ws2, "ESTADO DE RESULTADOS", `Del ${desde} al ${hasta} · ${pie}`, nombreEmpresa);
  const e = data.resultados;
  seccion(ws2, "INGRESOS");
  linea(ws2, "Ventas de arroz y subproductos", e.ingresos.ventas, { sangria: 3 });
  linea(ws2, "Servicios (pilado, secado, empaque)", e.ingresos.servicio_pilado, { sangria: 3 });
  linea(ws2, "Otros ingresos (tamo, báscula, varios)", e.ingresos.otros_ingresos, { sangria: 3 });
  linea(ws2, "Interés de fomentos cerrados", e.ingresos.intereses_fomentos, { sangria: 3 });
  linea(ws2, "Total ingresos", e.ingresos.total, { negrita: true });
  ws2.addRow([]);
  seccion(ws2, "COSTO DE VENTAS");
  linea(ws2, "Costo de mercadería vendida", e.costo_ventas.mercaderia_vendida, { sangria: 3 });
  linea(ws2, "Combustible de secado", e.costo_ventas.combustible_secado, { sangria: 3 });
  linea(ws2, "Servicios recibidos (pilado, empaque, selección, fletes)", e.costo_ventas.servicios_recibidos, { sangria: 3 });
  linea(ws2, "Total costo de ventas", e.costo_ventas.total, { negrita: true });
  linea(ws2, "UTILIDAD BRUTA", e.utilidad_bruta, { total: true });
  const mb = ws2.addRow(["", "Margen bruto", "", e.margen_bruto_pct / 100]);
  mb.getCell(4).numFmt = "0.0%";
  ws2.addRow([]);
  seccion(ws2, "GASTOS OPERATIVOS");
  linea(ws2, "Gastos generales", e.gastos_operativos.gastos_generales, { sangria: 3 });
  linea(ws2, "Mano de obra", e.gastos_operativos.mano_obra, { sangria: 3 });
  linea(ws2, "Depreciación", e.gastos_operativos.depreciacion, { sangria: 3 });
  linea(ws2, "Total gastos operativos", e.gastos_operativos.total, { negrita: true });
  if (e.gastos_operativos.a_credito > 0) {
    linea(ws2, "De ese total: registrado a crédito", e.gastos_operativos.a_credito, { sangria: 3 });
    linea(ws2, "De lo registrado a crédito: aún por pagar", e.gastos_operativos.a_credito_por_pagar, { sangria: 3 });
  }
  ws2.addRow([]);
  seccion(ws2, "GASTOS FINANCIEROS");
  linea(ws2, "Intereses de préstamos bancarios", e.gastos_financieros?.intereses_prestamos ?? 0, { sangria: 3 });
  linea(ws2, "Seguros y otros cargos de préstamos", e.gastos_financieros?.otros_cargos_prestamos ?? 0, { sangria: 3 });
  linea(ws2, "Total gastos financieros", e.gastos_financieros?.total ?? 0, { negrita: true });
  linea(ws2, "UTILIDAD NETA", e.utilidad_neta, { total: true });
  const mn = ws2.addRow(["", "Margen neto", "", e.margen_neto_pct / 100]);
  mn.getCell(4).numFmt = "0.0%";

  // ── Flujo de Caja ──
  const ws3 = wb.addWorksheet("Flujo de Caja", { properties: { tabColor: { argb: TEAL } } });
  anchos(ws3);
  tituloHoja(ws3, "FLUJO DE EFECTIVO", `Del ${desde} al ${hasta} · ${pie}`, nombreEmpresa);
  const f = data.flujo;
  seccion(ws3, "ENTRADAS DE EFECTIVO");
  if (!f.entradas.length) linea(ws3, "Sin entradas en el período", 0, { sangria: 3 });
  f.entradas.forEach((x) => linea(ws3, x.concepto, x.valor, { sangria: 3 }));
  linea(ws3, "Total entradas", f.total_entradas, { negrita: true });
  ws3.addRow([]);
  seccion(ws3, "SALIDAS DE EFECTIVO");
  if (!f.salidas.length) linea(ws3, "Sin salidas en el período", 0, { sangria: 3 });
  f.salidas.forEach((x) => linea(ws3, x.concepto, x.valor, { sangria: 3 }));
  linea(ws3, "Total salidas", f.total_salidas, { negrita: true });
  linea(ws3, "FLUJO NETO DEL PERÍODO", f.flujo_neto, { total: true });
  ws3.addRow([]);
  seccion(ws3, "SALDOS ACTUALES");
  linea(ws3, "Efectivo", f.efectivo, { sangria: 3 });
  linea(ws3, "Bancos", f.bancos, { sangria: 3 });
  linea(ws3, "Saldo total disponible", f.saldo_actual, { total: true });

  // ── Indicadores ──
  const ws4 = wb.addWorksheet("Indicadores", { properties: { tabColor: { argb: TEAL } } });
  ws4.getColumn(1).width = 3;
  ws4.getColumn(2).width = 34;
  ws4.getColumn(3).width = 14;
  ws4.getColumn(4).width = 14;
  ws4.getColumn(5).width = 12;
  ws4.views = [{ showGridLines: false }];
  tituloHoja(ws4, "INDICADORES FINANCIEROS", `Al ${hasta} · ${pie}`, nombreEmpresa);
  const enc = ws4.addRow(["", "Indicador", "Valor", "Meta", "Estado"]);
  enc.font = { bold: true, color: { argb: "FFFFFFFF" } };
  enc.eachCell((c, n) => { if (n >= 2) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } }; });
  const ind = data.indicadores as Record<string, { valor: number; meta: string; ok: boolean }>;
  const etiquetas: Record<string, string> = {
    liquidez_corriente: "Liquidez corriente",
    prueba_acida: "Prueba ácida",
    capital_trabajo: "Capital de trabajo",
    endeudamiento_pct: "Endeudamiento",
    margen_bruto_pct: "Margen bruto",
    margen_neto_pct: "Margen neto",
    roa_pct: "Rentabilidad del activo (ROA)",
    roe_pct: "Rentabilidad del patrimonio (ROE)"
  };
  for (const [clave, etiqueta] of Object.entries(etiquetas)) {
    const i = ind[clave];
    if (!i) continue;
    const esPct = clave.endsWith("_pct");
    const esDinero = clave === "capital_trabajo";
    const fila = ws4.addRow(["", etiqueta, i.valor, i.meta, i.ok ? "✓ OK" : "⚠ Revisar"]);
    fila.getCell(3).numFmt = esDinero ? '"$"#,##0.00' : esPct ? '0.0"%"' : "0.00";
    fila.getCell(3).alignment = { horizontal: "right" };
    fila.getCell(5).font = { bold: true, color: { argb: i.ok ? "FF15803D" : "FFB45309" } };
  }

  // ── Activos fijos ──
  const ws5 = wb.addWorksheet("Activos Fijos", { properties: { tabColor: { argb: TEAL } } });
  ws5.getColumn(1).width = 3;
  ws5.getColumn(2).width = 30;
  [3, 4, 5, 6].forEach((n) => (ws5.getColumn(n).width = 16));
  ws5.views = [{ showGridLines: false }];
  tituloHoja(ws5, "PROPIEDAD, PLANTA Y EQUIPO", `Al ${hasta} · Depreciación en línea recta · ${pie}`, nombreEmpresa);
  const enc5 = ws5.addRow(["", "Equipo", "Costo", "Depr. anual", "Depr. acum.", "Valor libros"]);
  enc5.font = { bold: true, color: { argb: "FFFFFFFF" } };
  enc5.eachCell((c, n) => { if (n >= 2) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } }; });
  if (!activos.items.length) {
    ws5.addRow(["", "Sin activos con costo registrado. Cárgalos en Finanzas → Activos Fijos."]);
  }
  activos.items.forEach((a) => {
    const fila = ws5.addRow(["", a.nombre, a.costo, a.depreciacion_anual, a.depreciacion_acumulada, a.valor_libros]);
    [3, 4, 5, 6].forEach((n) => (fila.getCell(n).numFmt = '"$"#,##0.00'));
  });
  const tot5 = ws5.addRow(["", "TOTALES", activos.costo_total, activos.depreciacion_anual, activos.depreciacion_acumulada, activos.valor_libros]);
  tot5.font = { bold: true };
  [3, 4, 5, 6].forEach((n) => {
    tot5.getCell(n).numFmt = '"$"#,##0.00';
    tot5.getCell(n).border = { top: { style: "thin" }, bottom: { style: "double" } };
  });

  return wb;
}

// ═══ 📸 CIERRE DE MES ═══════════════════════════════════════════════════════
// Foto de los estados de CADA accionista al último día del mes. Lo cerrado no cambia aunque después se
// corrija algo; para volver a cerrar se anula el cierre del mes (con motivo).
const ultimoDia = (anio: number, mes: number) => new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);

type CuentaCierre = { id: string; tipo: string | null; descripcion: string | null; nombre: string | null; monto: number; saldo: number; fecha: string };

async function fotoDelAccionista(accionistaId: string, desde: string, hasta: string, anio: number, mes: number, esMatriz: boolean) {
  const [dashboard, activos, cxc, cxp, inventario] = await Promise.all([
    getDashboardFinanciero(accionistaId, desde, hasta),
    getActivosFijos(pool, accionistaId, hasta),
    pool.query(
      `SELECT ar.id, ar.reference_type AS tipo, ar.description AS descripcion, COALESCE(c.full_name, f.full_name) AS nombre,
              ar.amount::float AS monto, ar.balance::float AS saldo, to_char(ar.created_at, 'YYYY-MM-DD') AS fecha
         FROM accounts_receivable ar LEFT JOIN customers c ON c.id = ar.customer_id LEFT JOIN farmers f ON f.id = ar.farmer_id
        WHERE ar.accionista_id = $1 AND ar.status IN ('CONFIRMED','PARTIAL') AND ar.balance > 0.005 ORDER BY ar.created_at`, [accionistaId]),
    pool.query(
      `SELECT ap.id, ap.reference_type AS tipo, ap.description AS descripcion, COALESCE(f.full_name, s.name) AS nombre,
              ap.amount::float AS monto, ap.balance::float AS saldo, to_char(ap.created_at, 'YYYY-MM-DD') AS fecha
         FROM accounts_payable ap LEFT JOIN farmers f ON f.id = ap.farmer_id LEFT JOIN suppliers s ON s.id = ap.supplier_id
        WHERE ap.accionista_id = $1 AND ap.status IN ('CONFIRMED','PARTIAL') AND ap.balance > 0.005 ORDER BY ap.created_at`, [accionistaId]),
    pool.query(
      `SELECT p.name AS producto, w.name AS bodega, SUM(m.quantity)::float AS qq
         FROM inventory_movements m JOIN products p ON p.id = m.product_id JOIN warehouses w ON w.id = m.warehouse_id
        WHERE m.accionista_id = $1 AND m.ownership = 'OWNED' AND m.created_at::date <= $2::date
        GROUP BY p.name, w.name HAVING abs(SUM(m.quantity)) > 0.0005 ORDER BY p.name, w.name`, [accionistaId, hasta])
  ]);
  const resultadoMensual = esMatriz
    ? await calcularResultadoMensual(pool, { year: anio, month: mes, matrizId: accionistaId }).catch(() => null)
    : null;
  return {
    dashboard, activos,
    por_cobrar: cxc.rows as CuentaCierre[],
    por_pagar: cxp.rows as CuentaCierre[],
    inventario: inventario.rows,
    resultado_mensual: resultadoMensual
  };
}

financeRouter.post("/cierres", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    anio: z.number().int().min(2020).max(2100),
    mes: z.number().int().min(1).max(12),
    notas: z.string().max(500).optional(),
    // Cerrar aunque el control de integridad tenga avisos (el usuario los vio).
    confirmar_hallazgos: z.boolean().optional()
  }).parse(req.body);
  const desde = `${body.anio}-${String(body.mes).padStart(2, "0")}-01`;
  const hasta = ultimoDia(body.anio, body.mes);
  const hoyEc = hoy();
  if (hasta > hoyEc) throw new ApiError(409, `El mes aún no termina: se puede cerrar desde el ${hasta.split("-").reverse().join("/")} al terminar la jornada.`);
  const ya = await pool.query("SELECT 1 FROM cierres_mes WHERE anio = $1 AND mes = $2 AND anulado_at IS NULL LIMIT 1", [body.anio, body.mes]);
  if (ya.rowCount) throw new ApiError(409, "Ese mes ya está cerrado. Si hay que corregir algo, anula el cierre y vuelve a cerrarlo.");

  const integridad = await revisarConsistencia();
  const problemas = integridad.hallazgos.filter((h) => !h.error);
  if (problemas.length && !body.confirmar_hallazgos) {
    throw new ApiError(409, `El control de integridad tiene ${problemas.length} aviso(s): ${problemas.map((h) => h.regla).join(" · ")}. Revísalos o confirma para cerrar igual.`, "HALLAZGOS");
  }

  const matrizId = await getMatrizId();
  const accionistas = (await pool.query("SELECT id, name FROM accionistas WHERE is_active = true ORDER BY name")).rows as Array<{ id: string; name: string }>;
  const fotos: Array<{ a: { id: string; name: string }; foto: Awaited<ReturnType<typeof fotoDelAccionista>> }> = [];
  for (const a of accionistas) fotos.push({ a, foto: await fotoDelAccionista(a.id, desde, hasta, body.anio, body.mes, a.id === matrizId) });

  // Las cuentas por cobrar/pagar se toman con su saldo de HOY: si se cierra días después, se avisa en la foto.
  const diasDespues = Math.round((new Date(`${hoyEc}T00:00:00Z`).getTime() - new Date(`${hasta}T00:00:00Z`).getTime()) / 86400000);
  const meta = { tomado_el: hoyEc, dias_despues_del_corte: diasDespues };
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const creados = await inTransaction(async (tx) => {
    const out = [];
    for (const { a, foto } of fotos) {
      const r = await tx.query(
        `INSERT INTO cierres_mes (anio, mes, accionista_id, desde, hasta, datos, integridad, notas, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9) RETURNING id`,
        [body.anio, body.mes, a.id, desde, hasta, JSON.stringify({ ...foto, meta }),
         JSON.stringify({ reglas: integridad.reglas, avisos: problemas.map((h) => h.regla) }), body.notas ?? null, userId]
      );
      out.push({ id: r.rows[0].id, accionista: a.name, kpis: foto.dashboard.kpis });
    }
    return out;
  });
  res.status(201).json({ anio: body.anio, mes: body.mes, desde, hasta, cierres: creados, meta });
}));

// Lista de meses cerrados: el administrador ve todos; los demás, solo los del accionista activo.
financeRouter.get("/cierres", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const esAdmin = r.user?.role_name === "ADMINISTRADOR";
  const rows = await pool.query(
    `SELECT c.id, c.anio, c.mes, c.desde::text, c.hasta::text, a.name AS accionista, c.accionista_id,
            c.datos->'dashboard'->'kpis' AS kpis, c.datos->'meta' AS meta, c.integridad, c.notas,
            c.created_at, u.name AS creado_por, c.anulado_at, c.anulado_motivo, ua.name AS anulado_por
       FROM cierres_mes c JOIN accionistas a ON a.id = c.accionista_id
       LEFT JOIN users u ON u.id = c.created_by LEFT JOIN users ua ON ua.id = c.anulado_by
      WHERE ($1::boolean OR c.accionista_id = $2)
      ORDER BY c.anio DESC, c.mes DESC, c.created_at DESC, a.name`,
    [esAdmin, r.accionistaId ?? null]
  );
  res.json(rows.rows);
}));

async function cierreVisible(req: AuthenticatedRequest, id: string) {
  const c = (await pool.query(
    "SELECT c.*, a.name AS accionista FROM cierres_mes c JOIN accionistas a ON a.id = c.accionista_id WHERE c.id = $1", [id]
  )).rows[0];
  if (!c) throw new ApiError(404, "Cierre no encontrado.");
  if (req.user?.role_name !== "ADMINISTRADOR" && c.accionista_id !== req.accionistaId) throw new ApiError(403, "Ese cierre es de otro accionista.");
  return c;
}

financeRouter.get("/cierres/:id", asyncRoute(async (req, res) => {
  res.json(await cierreVisible(req as AuthenticatedRequest, String(req.params.id)));
}));

// Excel del cierre tal como quedó (mismas hojas que «Exportar» + Por Cobrar, Por Pagar e Inventario).
financeRouter.get("/cierres/:id/excel", asyncRoute(async (req, res) => {
  const c = await cierreVisible(req as AuthenticatedRequest, String(req.params.id));
  const empresa = await pool.query("SELECT business_name, ruc FROM app_settings WHERE socio_id IS NULL LIMIT 1");
  const nombreEmpresa = empresa.rows[0]?.business_name ?? "BASCULA ERP";
  const ruc = empresa.rows[0]?.ruc ? ` · RUC: ${empresa.rows[0].ruc}` : "";
  const desde = String(c.desde instanceof Date ? c.desde.toISOString().slice(0, 10) : c.desde).slice(0, 10);
  const hasta = String(c.hasta instanceof Date ? c.hasta.toISOString().slice(0, 10) : c.hasta).slice(0, 10);
  const pie = `${c.accionista}${ruc} · CIERRE DE ${String(c.mes).padStart(2, "0")}/${c.anio} (guardado el ${new Date(c.created_at).toLocaleString("es-EC")})${c.anulado_at ? " · ANULADO" : ""}`;
  const wb = construirExcelEstados({ data: c.datos.dashboard, activos: c.datos.activos, desde, hasta, nombreEmpresa, pie });
  const hojaCuentas = (titulo: string, filas: CuentaCierre[]) => {
    const ws = wb.addWorksheet(titulo, { properties: { tabColor: { argb: TEAL } } });
    ws.getColumn(1).width = 3; ws.getColumn(2).width = 12; ws.getColumn(3).width = 28; ws.getColumn(4).width = 44;
    [5, 6].forEach((n) => (ws.getColumn(n).width = 14));
    ws.views = [{ showGridLines: false }];
    tituloHoja(ws, titulo.toUpperCase(), `Al ${hasta} · ${pie}`, nombreEmpresa);
    const enc = ws.addRow(["", "Fecha", "Quién", "Concepto", "Monto", "Saldo"]);
    enc.font = { bold: true, color: { argb: "FFFFFFFF" } };
    enc.eachCell((cell, n) => { if (n >= 2) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } }; });
    for (const f of filas) {
      const row = ws.addRow(["", f.fecha, f.nombre ?? "", f.descripcion ?? f.tipo ?? "", f.monto, f.saldo]);
      [5, 6].forEach((n) => (row.getCell(n).numFmt = '"$"#,##0.00'));
    }
    const tot = ws.addRow(["", "", "", "TOTAL", filas.reduce((s, f) => s + f.monto, 0), filas.reduce((s, f) => s + f.saldo, 0)]);
    tot.font = { bold: true };
    [5, 6].forEach((n) => (tot.getCell(n).numFmt = '"$"#,##0.00'));
  };
  hojaCuentas("Por Cobrar", c.datos.por_cobrar ?? []);
  hojaCuentas("Por Pagar", c.datos.por_pagar ?? []);
  const wsI = wb.addWorksheet("Inventario", { properties: { tabColor: { argb: TEAL } } });
  wsI.getColumn(1).width = 3; wsI.getColumn(2).width = 32; wsI.getColumn(3).width = 30; wsI.getColumn(4).width = 14;
  wsI.views = [{ showGridLines: false }];
  tituloHoja(wsI, "INVENTARIO (QQ)", `Al ${hasta} · ${pie}`, nombreEmpresa);
  const encI = wsI.addRow(["", "Producto", "Bodega", "QQ"]);
  encI.font = { bold: true, color: { argb: "FFFFFFFF" } };
  encI.eachCell((cell, n) => { if (n >= 2) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } }; });
  for (const f of (c.datos.inventario ?? []) as Array<{ producto: string; bodega: string; qq: number }>) {
    wsI.addRow(["", f.producto, f.bodega, f.qq]).getCell(4).numFmt = "#,##0.00";
  }
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="cierre-${c.anio}-${String(c.mes).padStart(2, "0")}-${c.accionista}.xlsx"`);
  await wb.xlsx.write(res);
}));

// Anular el cierre de un mes (todos los accionistas): permite volver a cerrarlo. No se borra nada.
financeRouter.post("/cierres/:anio/:mes/anular", requireAdmin, asyncRoute(async (req, res) => {
  const anio = Number(req.params.anio), mes = Number(req.params.mes);
  const { motivo } = z.object({ motivo: z.string().trim().min(5, "Escribe el motivo (mínimo 5 letras)") }).parse(req.body);
  const r = await pool.query(
    "UPDATE cierres_mes SET anulado_at = now(), anulado_motivo = $3, anulado_by = $4 WHERE anio = $1 AND mes = $2 AND anulado_at IS NULL RETURNING id",
    [anio, mes, motivo, (req as AuthenticatedRequest).user?.id ?? null]
  );
  if (!r.rowCount) throw new ApiError(404, "Ese mes no tiene un cierre vigente.");
  res.json({ ok: true, anulados: r.rowCount });
}));
