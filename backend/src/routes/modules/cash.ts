import { BORRADO } from "../../services/caja-dia.js";
import { anularAbonoPilada } from "../../services/abono-pilada.js";
import { revertCuadrillaDespachoVentaEntry } from "./cuadrilla.js";
import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { requireAdmin, requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { round2 } from "../../utils/rice-formulas.js";
import { reversarEntradaRepuestosDeCaja, reversarEntradaRepuestosDeCredito, devolverRepuestosDeMantenimiento, exigirMatriz, registrarCompraRepuestos } from "./repuestos.js";
import { etiquetaMaquina, resolverMaquina, type Maquina } from "../../services/maquinas.js";
import { resolverProveedor } from "../../services/proveedores.js";
import { anularGastoTransporte } from "../../services/gasto-transporte.js";
import { cruzarGastoPorSocio, cuantoLeDebeAlSocio, validarSocioDelGasto } from "../../services/gasto-por-socio.js";
import { anularDineroEntreSocios, bajarDeudasDe, crearDeudaEntreSocios } from "../../services/entre-socios.js";
import { REF_ANTICIPO_PERSONAL, REF_PRESTAMO_PERSONA, anularPrestamoPersona } from "../../services/prestamo-persona.js";
import { reabrirPagoNomina } from "../../services/nomina-reabrir.js";
import { pagarAcreedorDeTransporte } from "../../services/pago-acreedor-transporte.js";
import { anularDeudaDeCobroPorSocio, anularPagoPorSocio, buscarCuentaHermana, deshacerCrucesYDeuda, espejarAbonoEnContraparte, espejarPagoATransporte, revertirAbonoDeCuentaPorAnulacion } from "../../services/cuentas-vinculadas.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { vidaUtilPorTipo } from "../../services/activos.js";
import ExcelJS from "exceljs";
import { avisarSobregiro, medioParaCaja, saldosDeCaja, fecharMovimientosDeCaja, fechaValidaDeCaja, corrigeSinSacarMas } from "../../services/caja.js";
import { medioPagoDeLaPeticion } from "../../http/medio-pago.js";
import { anularPagoConBanco, registrarPagoConBanco, REF_PAGADO_CON_BANCO } from "../../services/pagado-con-banco.js";
import { revertirMovimientoDePrestamo } from "./prestamos.js";
import { getMatrizId } from "../../services/matriz.js";
import { anularDescuentoPrestamo, consultarPrestamo, descontarPrestamo, exigirFondoSinDescuentos } from "../../services/prestamo-selectora.js";
import { fechaEc, hoyEc } from "../../utils/fechas.js";
import { corregirIngresoDeCaja } from "../../services/corregir-ingreso.js";
import { moverCobroAOtraCaja } from "../../services/cobro-otra-caja.js";
import { cambiarMedioDeMovimiento, cambiarTipoDeEgreso, corregirValorPorAsignar, TIPOS_EGRESO_CORREGIBLES } from "../../services/corregir-mas.js";
import { cambiarFechaDeMovimiento, fecharOperacionActual } from "../../services/fecha-movimiento.js";
import { corregirCobroDeVenta } from "../../services/corregir-venta-caja.js";
import { editarRubrosCuenta, rubrosCuentaSchema } from "../../services/editar-rubros-cuenta.js";
import type { PoolClient } from "pg";
import { comprobantesCaja, conComprobante, filasDesdeMarca, guardarArchivoComprobante, insertarComprobantes, marcaComprobante } from "../../services/comprobantes-caja.js";

export const cashRouter = Router();

// Valida que la caja pertenezca al accionista ACTIVO y este abierta antes de
// registrar un movimiento. Evita imputar un pago a la caja de otro accionista o
// a una caja cerrada (mismo blindaje ya aplicado en sacos, mantenimiento y compras).
async function assertCajaDelAccionista(
  client: PoolClient,
  cashRegisterId: string,
  accionistaId: string | null | undefined
): Promise<void> {
  const reg = await client.query(
    "SELECT id, status FROM cash_registers WHERE id = $1 AND accionista_id = $2",
    [cashRegisterId, accionistaId ?? null]
  );
  if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
  if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
}

async function getMovimientoDelAccionistaForUpdate(
  client: PoolClient,
  movementId: string,
  accionistaId: string | null | undefined
) {
  const result = await client.query(
    `SELECT cm.*
       FROM cash_movements cm
       JOIN cash_registers cr ON cr.id = cm.cash_register_id
      WHERE cm.id = $1 AND cr.accionista_id = $2
      FOR UPDATE OF cm`,
    [movementId, accionistaId ?? null]
  );
  if (!result.rows[0]) throw new ApiError(404, "Movimiento no disponible para el accionista activo");
  return result.rows[0];
}

// Efectivo o banco con que salió un pago de esta caja: el elegido en la petición (solo cuenta en una MIXTA) o el único
// medio de la caja. Lo usa el espejo a Transporte para que una transferencia no entre a su gaveta.
async function medioDelPago(client: PoolClient, cajaId: string): Promise<"EFECTIVO" | "BANCO"> {
  const tipo = (await client.query("SELECT tipo FROM cash_registers WHERE id = $1", [cajaId])).rows[0]?.tipo ?? "EFECTIVO";
  return medioParaCaja(tipo, medioPagoDeLaPeticion());
}

// Guarda una subcategoría escrita a mano para sugerirla luego (memoria). Es
// idempotente (índice único por nombre normalizado) y nunca rompe el registro
// del movimiento: si falla, se ignora.
async function recordarSubcategoria(client: PoolClient, nombre?: string | null, categoria?: string | null): Promise<void> {
  const n = (nombre ?? "").trim();
  if (n.length < 2) return;
  try {
    await client.query(
      `INSERT INTO subcategorias_gastos (nombre, categoria) VALUES ($1, $2)
       ON CONFLICT (lower(btrim(nombre))) DO NOTHING`,
      [n, categoria ?? null]
    );
  } catch { /* la tabla puede no existir aún (migración pendiente): no romper */ }
}

// Categorías que NO se registran a mano: mueven una cuenta y tienen su flujo propio (si se registran como un
// movimiento suelto, sale el dinero pero la deuda queda igual y se podría pagar dos veces).
const CATEGORIAS_CON_FLUJO_PROPIO: Record<string, string> = {
  PAGO_AGRICULTOR: "Para pagar a un agricultor elige su liquidación (o págala en Por Pagar): así baja su deuda.",
  FOMENTOS: "Las entregas de fomento se registran en Fomentos (quedan a nombre del agricultor).",
  PAGO_SERVICIO_PILADO: "El pago del servicio de pilado se registra en Por Pagar (abona la cuenta de la Matriz)."
};

/** Un movimiento MANUAL de caja solo usa categorías del catálogo, activas, del tipo y accionista correctos. */
export async function validarCategoriaManual(
  client: PoolClient,
  category: string,
  movement: "INCOME" | "EXPENSE",
  accionistaId: string | null | undefined
): Promise<void> {
  if (category === "VENTA" && movement === "INCOME") return; // venta al detalle de Caja (por libra/QQ)
  if (CATEGORIAS_CON_FLUJO_PROPIO[category]) throw new ApiError(400, CATEGORIAS_CON_FLUJO_PROPIO[category]);
  const c = (await client.query(
    `SELECT c.tipo, c.activo, c.aplicable_a, a.tipo AS accionista_tipo
       FROM cash_categories c
       JOIN accionistas a ON a.id = $2
      WHERE c.codigo = $1`,
    [category, accionistaId ?? null]
  )).rows[0];
  if (!c) throw new ApiError(400, `La categoría «${category}» no existe en el catálogo de Caja.`);
  if (!c.activo) throw new ApiError(400, `La categoría «${category}» está desactivada.`);
  if ((c.tipo === "INGRESO") !== (movement === "INCOME")) {
    throw new ApiError(400, `La categoría «${category}» es de ${c.tipo === "INGRESO" ? "ingreso" : "egreso"}.`);
  }
  if (c.aplicable_a !== "AMBOS" && c.aplicable_a !== c.accionista_tipo) {
    throw new ApiError(400, `La categoría «${category}» no corresponde a la caja del accionista activo.`);
  }
}

// 🧭 Memoria de la hoja de Caja: la última categoría que se le puso a cada concepto escrito a mano. Si la cajera corrige
// una categoría, la próxima vez que escriba lo mismo sale la corregida.
cashRouter.get("/conceptos-usados", asyncRoute(async (req, res) => {
  const r = await pool.query(
    `SELECT concepto, category FROM (
       SELECT DISTINCT ON (lower(btrim(m.description))) btrim(m.description) AS concepto, m.category, m.created_at
         FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id
        WHERE c.accionista_id = $1 AND m.reference_type IS NULL AND m.reversal_of IS NULL AND m.reversed_at IS NULL
          AND COALESCE(m.es_fondo, false) = false AND btrim(COALESCE(m.description, '')) <> '' AND m.created_at > now() - interval '180 days'
        ORDER BY lower(btrim(m.description)), m.created_at DESC
     ) x ORDER BY created_at DESC LIMIT 1500`,
    [(req as AuthenticatedRequest).accionistaId]
  );
  res.json(r.rows);
}));

// 📐 Reglas de la Caja (Configuración): «si dice esto, es esta categoría». El rubro no se guarda aquí: es el que ya tiene
// la categoría en Costos Operativos, así no hay dos lugares que se contradigan.
cashRouter.get("/reglas", asyncRoute(async (_req, res) => {
  const r = await pool.query(
    `SELECT r.id, r.quien, r.palabra, r.category, c.nombre AS categoria_nombre,
            (SELECT cr.nombre FROM costo_rubros cr WHERE r.category = ANY (cr.categorias) ORDER BY cr.orden LIMIT 1) AS rubro
       FROM caja_reglas r LEFT JOIN cash_categories c ON c.codigo = r.category
      ORDER BY lower(r.quien), lower(r.palabra)`
  );
  res.json(r.rows);
}));

cashRouter.post("/reglas", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    quien: z.string().trim().max(80).default(""),
    palabra: z.string().trim().max(80).default(""),
    category: z.string().min(2).max(40)
  }).parse(req.body);
  if (!body.quien && !body.palabra) throw new ApiError(400, "Escribe quién o qué se hizo.");
  const cat = await pool.query("SELECT 1 FROM cash_categories WHERE codigo = $1", [body.category]);
  if (!cat.rowCount) throw new ApiError(400, "Esa categoría no existe.");
  const r = await pool.query(
    `INSERT INTO caja_reglas (quien, palabra, category, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (lower(quien), lower(palabra)) DO UPDATE SET category = EXCLUDED.category
     RETURNING id, quien, palabra, category`,
    [body.quien, body.palabra, body.category, (req as AuthenticatedRequest).user?.id ?? null]
  );
  res.status(201).json(r.rows[0]);
}));

cashRouter.delete("/reglas/:id", requireAdmin, asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const r = await pool.query("DELETE FROM caja_reglas WHERE id = $1", [id]);
  if (!r.rowCount) throw new ApiError(404, "Esa regla ya no existe.");
  res.json({ ok: true });
}));

// ── Subcategorías de gasto (memoria para el datalist del form de Caja) ───────
cashRouter.get("/subcategorias", asyncRoute(async (req, res) => {
  try {
    const r = await pool.query("SELECT nombre, categoria FROM subcategorias_gastos ORDER BY lower(btrim(nombre)) ASC");
    // ?con_categoria=1 → [{nombre, categoria}] (buscador de Caja); sin él, la lista de nombres de siempre.
    if (req.query.con_categoria === "1") { res.json(r.rows); return; }
    res.json(r.rows.map((x: { nombre: string }) => x.nombre));
  } catch {
    res.json([]); // sin tabla aún → lista vacía (no rompe el form)
  }
}));

// ── Catalogo de categorias de caja (Fase 2) ─────────────────────────────────
// Se leen dinamicamente en el form de Caja, filtradas por tipo de accionista.
cashRouter.get("/categories", asyncRoute(async (req, res) => {
  const q = z.object({
    aplicable_a: z.enum(["MATRIZ", "SOCIO"]).optional(),
    solo_activas: z.enum(["1", "true"]).optional()
  }).parse(req.query);
  const conds: string[] = [];
  const params: any[] = [];
  if (q.aplicable_a) { params.push(q.aplicable_a); conds.push(`(c.aplicable_a = $${params.length} OR c.aplicable_a = 'AMBOS')`); }
  if (q.solo_activas) conds.push("c.activo = true");
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const r = await pool.query(
    `SELECT c.id, c.codigo, c.nombre, c.tipo, c.aplicable_a, c.activo,
            r.id AS rubro_id, r.nombre AS rubro_nombre, r.activo AS rubro_activo
       FROM cash_categories c
       LEFT JOIN LATERAL (
         SELECT cr.id, cr.nombre, cr.activo
           FROM costo_rubros cr
          WHERE c.codigo = ANY (cr.categorias)
          ORDER BY cr.activo DESC, cr.orden, cr.nombre
          LIMIT 1
       ) r ON true
       ${where}
      ORDER BY c.aplicable_a, c.tipo, c.nombre`,
    params
  );
  res.json(r.rows);
}));

cashRouter.post("/categories", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    codigo: z.string().min(2).max(40).regex(/^[A-Z0-9_]+$/, "Solo mayusculas, numeros y guion bajo"),
    nombre: z.string().min(2).max(80),
    tipo: z.enum(["INGRESO", "EGRESO"]),
    aplicable_a: z.enum(["MATRIZ", "SOCIO", "AMBOS"]).default("AMBOS"),
    crear_rubro: z.boolean().default(false)
  }).parse(req.body);
  if (body.crear_rubro && (body.tipo !== "EGRESO" || body.aplicable_a === "SOCIO")) {
    throw new ApiError(400, "Solo los egresos de Matriz o Ambos pueden incluirse en Resultado mensual.");
  }
  const creado = await inTransaction(async (client) => {
    const dup = await client.query("SELECT 1 FROM cash_categories WHERE codigo = $1", [body.codigo]);
    if (dup.rowCount) throw new ApiError(409, "Ya existe una categoria con ese codigo");
    const cat = await client.query(
      `INSERT INTO cash_categories (codigo, nombre, tipo, aplicable_a) VALUES ($1, $2, $3, $4) RETURNING *`,
      [body.codigo, body.nombre, body.tipo, body.aplicable_a]
    );
    let rubro: { id: string; nombre: string; activo: boolean } | null = null;
    if (body.crear_rubro) {
      const orden = Number((await client.query("SELECT COALESCE(MAX(orden), 0) + 1 AS o FROM costo_rubros")).rows[0].o);
      const rr = await client.query(
        `INSERT INTO costo_rubros (nombre, costo_estimado_qq, categorias, orden)
         VALUES ($1, 0, ARRAY[$2]::text[], $3)
         ON CONFLICT (upper(nombre)) DO UPDATE SET
           activo = true,
           categorias = CASE WHEN $2 = ANY (costo_rubros.categorias) THEN costo_rubros.categorias
                              ELSE array_append(costo_rubros.categorias, $2) END
         RETURNING id, nombre, activo`,
        [body.nombre, body.codigo, orden]
      );
      rubro = rr.rows[0];
    }
    return { ...cat.rows[0], rubro_id: rubro?.id ?? null, rubro_nombre: rubro?.nombre ?? null, rubro_activo: rubro?.activo ?? null };
  });
  res.status(201).json(creado);
}));

cashRouter.patch("/categories/:id", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(2).max(80).optional(),
    tipo: z.enum(["INGRESO", "EGRESO"]).optional(),
    aplicable_a: z.enum(["MATRIZ", "SOCIO", "AMBOS"]).optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  const actual = await pool.query("SELECT codigo, tipo, aplicable_a FROM cash_categories WHERE id = $1", [req.params.id]);
  if (!actual.rows[0]) throw new ApiError(404, "Categoria no encontrada");
  const tipoFinal = body.tipo ?? actual.rows[0].tipo;
  const aplicaFinal = body.aplicable_a ?? actual.rows[0].aplicable_a;
  if (tipoFinal !== "EGRESO" || aplicaFinal === "SOCIO") {
    const enlazada = await pool.query("SELECT nombre FROM costo_rubros WHERE $1 = ANY (categorias) LIMIT 1", [actual.rows[0].codigo]);
    if (enlazada.rows[0]) {
      throw new ApiError(409, `La categoría está enlazada al rubro «${enlazada.rows[0].nombre}». Desvincúlala primero en Costos Operativos → Resultado mensual → Mapeo.`);
    }
  }
  const fields: string[] = [];
  const values: any[] = [];
  let i = 1;
  for (const k of ["nombre", "tipo", "aplicable_a", "activo"] as const) {
    if (body[k] !== undefined) { fields.push(`${k} = $${i++}`); values.push(body[k]); }
  }
  if (fields.length === 0) throw new ApiError(400, "Sin cambios");
  values.push(req.params.id);
  const r = await pool.query(`UPDATE cash_categories SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`, values);
  if (!r.rows[0]) throw new ApiError(404, "Categoria no encontrada");
  res.json(r.rows[0]);
}));

// DELETE físico (hard delete) de una categoría de caja. Integridad referencial:
// se BLOQUEA si ya hay movimientos que la usan (cash_movements.category = codigo),
// para no romper el histórico. En ese caso, usar "Desactivar".
cashRouter.delete("/categories/:id", requireAdmin, asyncRoute(async (req, res) => {
  const cat = await pool.query("SELECT id, codigo FROM cash_categories WHERE id = $1", [req.params.id]);
  if (!cat.rows[0]) throw new ApiError(404, "Categoria no encontrada");
  const enUso = await pool.query("SELECT 1 FROM cash_movements WHERE category = $1 LIMIT 1", [cat.rows[0].codigo]);
  if (enUso.rowCount) {
    throw new ApiError(409, "No se puede eliminar porque ya tiene historiales asociados. Por favor, utilice la opción 'Desactivar'.");
  }
  const enlazada = await pool.query("SELECT nombre FROM costo_rubros WHERE $1 = ANY (categorias) LIMIT 1", [cat.rows[0].codigo]);
  if (enlazada.rows[0]) {
    throw new ApiError(409, `No se puede eliminar porque está enlazada al rubro «${enlazada.rows[0].nombre}». Desvincúlala primero en Costos Operativos → Resultado mensual → Mapeo.`);
  }
  await pool.query("DELETE FROM cash_categories WHERE id = $1", [req.params.id]);
  res.json({ ok: true, id: req.params.id });
}));

// Columnas para la anulación de movimientos (contra-asiento). Migración
// automática en instalaciones existentes.
let cashColsReady: Promise<void> | null = null;
export function ensureCashColumns(): Promise<void> {
  if (!cashColsReady) {
    cashColsReady = (async () => {
      await pool.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS reversal_of UUID`);
      await pool.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS reversed_by UUID`);
      await pool.query(`ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS reversed_reason TEXT`);
    })();
  }
  return cashColsReady;
}

// ── Abrir caja ──────────────────────────────────────────────────────────────
cashRouter.post("/registers/open", asyncRoute(async (req, res) => {
  const body = z.object({
    branch_id: z.string().uuid().optional(),
    name: z.string().default("Caja Principal"),
    // Una caja puede manejar efectivo, banco o ambos saldos en una sola apertura.
    tipo: z.enum(["EFECTIVO", "BANCO", "MIXTO"]).default("EFECTIVO"),
    opening_balance_cash: z.number().nonnegative().default(0),
    opening_balance_bank: z.number().nonnegative().default(0),
    opened_by: z.string().uuid().optional()
  }).parse(req.body);

  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  // Ignora cualquier valor residual de un campo que la UI tenga oculto.
  const openingCash = body.tipo === "BANCO" ? 0 : body.opening_balance_cash;
  const openingBank = body.tipo === "EFECTIVO" ? 0 : body.opening_balance_bank;
  const openingTotal = round2(openingCash + openingBank);
  const row = await inTransaction(async (client) => {
    // Un candado por socio hace atomico el "comprobar + abrir" incluso si dos
    // equipos o un doble clic envian la solicitud al mismo tiempo.
    await client.query("SELECT id FROM accionistas WHERE id = $1 FOR UPDATE", [accionistaId]);
    const existing = await client.query(
      "SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' LIMIT 1",
      [accionistaId]
    );
    if (existing.rowCount) throw new ApiError(409, "Este socio ya tiene una caja abierta. Cierrala antes de abrir otra.");
    const result = await client.query(
      `INSERT INTO cash_registers (branch_id, name, tipo, opening_balance, opening_balance_cash, opening_balance_bank, opened_by, accionista_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [body.branch_id, body.name, body.tipo, openingTotal, openingCash, openingBank, body.opened_by, accionistaId]
    );
    return result.rows[0];
  });
  res.status(201).json(row);
}));

// ── Caja actual abierta ──────────────────────────────────────────────────────
cashRouter.get("/registers/current", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(
    "SELECT * FROM cash_registers WHERE status = 'OPEN' AND accionista_id = $1 ORDER BY opened_at DESC LIMIT 1",
    [accionistaId]
  );
  res.json(result.rows[0] ?? null);
}));

// ── Saldo final de la última caja cerrada del accionista (para sugerir apertura) ─
// Antes buscaba la última caja del MISMO tipo: una caja MIXTA (la de CEYRO) nunca la encontraba y sugería $0.
// Ahora toma la última caja cerrada (de cualquier tipo) y da su efectivo y su banco por separado.
cashRouter.get("/registers/previous-balance", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const tipo = String(req.query.tipo ?? "EFECTIVO");
  const last = (await pool.query(
    `SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'CLOSED'
      ORDER BY closed_at DESC NULLS LAST, opened_at DESC LIMIT 1`,
    [accionistaId]
  )).rows[0];
  if (!last) { res.json({ final_balance: 0, final_efectivo: 0, final_banco: 0 }); return; }
  const s = await saldosDeCaja(pool, last.id);
  res.json({
    final_balance: tipo === "EFECTIVO" ? s.efectivo : tipo === "BANCO" ? s.banco : s.total,
    final_efectivo: s.efectivo, final_banco: s.banco, caja_anterior: last.id, tipo_anterior: s.tipo
  });
}));

// ── Resumen de caja (balance) ────────────────────────────────────────────────
cashRouter.get("/registers/:id/summary", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const reg = await pool.query(
    "SELECT * FROM cash_registers WHERE id = $1 AND accionista_id = $2",
    [req.params.id, accionistaId]
  );
  if (!reg.rows[0]) { res.status(404).json({ error: "Caja no encontrada" }); return; }

  const totals = await pool.query(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE movement = 'INCOME'), 0) AS total_income,
       COALESCE(SUM(amount) FILTER (WHERE movement = 'EXPENSE'), 0) AS total_expense
     FROM cash_movements
     WHERE cash_register_id = $1`,
    [req.params.id]
  );

  const openingCash = Number(reg.rows[0].opening_balance_cash ?? 0);
  const openingBank = Number(reg.rows[0].opening_balance_bank ?? 0);
  const opening = Number(reg.rows[0].opening_balance);
  const income = Number(totals.rows[0].total_income);
  const expense = Number(totals.rows[0].total_expense);
  const saldos = await saldosDeCaja(pool, String(req.params.id));
  const fondos = await pool.query(
    `SELECT count(*)::int AS n,
            COALESCE(sum(m.amount - COALESCE((SELECT SUM(d.monto) FROM prestamo_descuentos d WHERE d.fondo_id = m.id AND d.anulado_at IS NULL), 0)), 0)::float AS monto
       FROM cash_movements m
      WHERE m.cash_register_id = $1 AND m.es_fondo AND m.fondo_estado = 'POR_LIQUIDAR' AND m.reversed_at IS NULL AND m.reversal_of IS NULL`,
    [req.params.id]
  );

  res.json({
    ...reg.rows[0],
    opening_balance_cash: openingCash,
    opening_balance_bank: openingBank,
    total_income: income,
    total_expense: expense,
    current_balance: opening + income - expense,
    // Lo que debe haber en la gaveta (efectivo) y en el banco, por separado.
    saldo_efectivo: saldos.efectivo,
    saldo_banco: saldos.banco,
    fondos_por_liquidar: fondos.rows[0]
  });
}));

// ── Cerrar caja ──────────────────────────────────────────────────────────────
// ARQUEO: si se manda lo contado (efectivo y/o banco), la diferencia con el sistema queda como «Faltante de caja»
// (egreso) o «Sobrante de caja» (ingreso) con su motivo, y la caja cierra con el saldo real. Guarda quién cerró y
// con cuánto (antes no se guardaba). Sin contar, cierra como antes.
cashRouter.post("/registers/:id/close", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const body = z.object({
    efectivo_contado: z.number().nonnegative().optional(),
    banco_contado: z.number().nonnegative().optional(),
    notas: z.string().trim().max(300).optional()
  }).parse(req.body ?? {});
  const result = await inTransaction(async (client) => {
    const reg = (await client.query(
      "SELECT * FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId]
    )).rows[0];
    if (!reg || reg.status !== "OPEN") throw new ApiError(400, "Caja no está abierta o no existe");
    const sistema = await saldosDeCaja(client, reg.id);
    const ajustes: Array<{ medio: "EFECTIVO" | "BANCO"; diferencia: number }> = [];
    if (body.efectivo_contado !== undefined) ajustes.push({ medio: "EFECTIVO", diferencia: round2(body.efectivo_contado - sistema.efectivo) });
    if (body.banco_contado !== undefined) ajustes.push({ medio: "BANCO", diferencia: round2(body.banco_contado - sistema.banco) });
    const conDiferencia = ajustes.filter((a) => Math.abs(a.diferencia) > 0.005);
    if (conDiferencia.length && (body.notas ?? "").length < 5) {
      throw new ApiError(400, `El arqueo no cuadra (${conDiferencia.map((a) => `${a.medio === "EFECTIVO" ? "efectivo" : "banco"} ${a.diferencia > 0 ? "+" : "−"}$${Math.abs(a.diferencia).toFixed(2)}`).join(", ")}): escribe el motivo de la diferencia.`);
    }
    for (const a of conDiferencia) {
      await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, reference_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'arqueo', $1, $7)`,
        [reg.id, a.diferencia < 0 ? "EXPENSE" : "INCOME", a.diferencia < 0 ? "FALTANTE_CAJA" : "SOBRANTE_CAJA", Math.abs(a.diferencia),
         `Arqueo al cerrar (${a.medio === "EFECTIVO" ? "efectivo" : "banco"}): ${a.diferencia < 0 ? "faltante" : "sobrante"} · ${body.notas}`, a.medio, userId]
      );
    }
    const final = await saldosDeCaja(client, reg.id);
    const upd = await client.query(
      `UPDATE cash_registers SET status = 'CLOSED', closed_at = NOW(), closed_by = $2, closing_balance = $3,
              closing_cash_counted = $4, closing_bank_counted = $5, closing_diferencia = $6, closing_notas = $7
        WHERE id = $1 RETURNING *`,
      [reg.id, userId, final.total, body.efectivo_contado ?? null, body.banco_contado ?? null,
       ajustes.length ? round2(ajustes.reduce((s, a) => s + a.diferencia, 0)) : null, body.notas || null]
    );
    const fondos = (await client.query(
      `SELECT count(*)::int AS n FROM cash_movements WHERE cash_register_id = $1 AND es_fondo AND fondo_estado = 'POR_LIQUIDAR'
          AND reversed_at IS NULL AND reversal_of IS NULL`, [reg.id]
    )).rows[0].n;
    return { ...upd.rows[0], sistema, final, ajustes: conDiferencia, fondos_por_liquidar: fondos };
  });
  res.json(result);
}));

// 🧮 CUADRE DEL DÍA sin cerrar la caja (mejora 5, 2026-10-28): se cuentan billetes y monedas del EFECTIVO; si no cuadra
// con el sistema, la diferencia queda como faltante/sobrante (categorías del arqueo) con su motivo y la caja queda igual
// a lo contado. Diferencias de más de $1 exigen motivo. Se puede volver a contar: el nuevo cuadre ajusta lo que falte.
const DENOMINACIONES = ["100", "50", "20", "10", "5", "1", "1m", "0.50", "0.25", "0.10", "0.05", "0.01"] as const;
/** Valor de cada denominación ("1m" = moneda de un dólar). */
export const valorDenominacion = (d: string) => (d === "1m" ? 1 : Number(d));
/** Total contado a partir del conteo por denominación (lógica pura). */
export function totalConteo(conteo: Record<string, number>): number {
  return round2(Object.entries(conteo).reduce((s, [d, n]) => s + valorDenominacion(d) * (Number(n) || 0), 0));
}

cashRouter.post("/registers/:id/cuadre", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const body = z.object({
    conteo: z.record(z.enum(DENOMINACIONES), z.number().int().min(0).max(100000)).default({}),
    motivo: z.string().trim().max(300).optional()
  }).parse(req.body ?? {});
  const result = await inTransaction(async (client) => {
    const reg = (await client.query(
      "SELECT id, status, tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId]
    )).rows[0];
    if (!reg || reg.status !== "OPEN") throw new ApiError(400, "Caja no está abierta o no existe");
    if (reg.tipo === "BANCO") throw new ApiError(400, "Una caja de banco no tiene billetes que contar.");
    const contado = totalConteo(body.conteo);
    const sistema = round2((await saldosDeCaja(client, reg.id)).efectivo);
    const diferencia = round2(contado - sistema);
    const motivo = (body.motivo ?? "").trim();
    if (Math.abs(diferencia) > 1 && motivo.length < 5) {
      throw new ApiError(400, `No cuadra: ${diferencia < 0 ? "faltan" : "sobran"} $${Math.abs(diferencia).toFixed(2)}. Escribe el motivo de la diferencia.`);
    }
    const cuadre = (await client.query(
      `INSERT INTO cash_cuadres (cash_register_id, conteo, contado, sistema, diferencia, motivo, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [reg.id, JSON.stringify(body.conteo), contado, sistema, diferencia, motivo || null, userId]
    )).rows[0];
    if (Math.abs(diferencia) > 0.005) {
      const mov = (await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, reference_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'EFECTIVO', 'arqueo', $6, $7) RETURNING id`,
        [reg.id, diferencia < 0 ? "EXPENSE" : "INCOME", diferencia < 0 ? "FALTANTE_CAJA" : "SOBRANTE_CAJA", Math.abs(diferencia),
         `Cuadre del día: ${diferencia < 0 ? "faltante" : "sobrante"}${motivo ? ` · ${motivo}` : " de centavos"}`, cuadre.id, userId]
      )).rows[0];
      await client.query("UPDATE cash_cuadres SET cash_movement_id = $2 WHERE id = $1", [cuadre.id, mov.id]);
      cuadre.cash_movement_id = mov.id;
    }
    return { ...cuadre, contado, sistema, diferencia };
  });
  res.status(201).json(result);
}));

cashRouter.get("/registers/:id/cuadres", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const rows = await pool.query(
    `SELECT c.id, c.fecha::text, c.conteo, c.contado::float, c.sistema::float, c.diferencia::float, c.motivo, c.created_at,
            u.name AS usuario
       FROM cash_cuadres c
       JOIN cash_registers r ON r.id = c.cash_register_id
       LEFT JOIN users u ON u.id = c.created_by
      WHERE c.cash_register_id = $1 AND r.accionista_id = $2
      ORDER BY c.created_at DESC LIMIT 60`,
    [req.params.id, accionistaId]
  );
  res.json(rows.rows);
}));

// ── Traspaso entre EFECTIVO y BANCO de una caja mixta (depositar el efectivo / retirar del banco) ──
// Dos líneas enlazadas (sale de un medio, entra al otro): el saldo total no cambia. Anular una anula las dos.
cashRouter.post("/registers/:id/traspaso", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = z.object({
    direccion: z.enum(["DEPOSITO", "RETIRO"]),
    monto: z.number().positive().transform(round2),
    descripcion: z.string().trim().max(200).optional(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
    const reg = (await client.query(
      "SELECT id, status, tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId]
    )).rows[0];
    if (!reg) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    if (reg.tipo !== "MIXTO") throw new ApiError(400, "El traspaso entre efectivo y banco es para una caja mixta.");
    const origen = body.direccion === "DEPOSITO" ? "EFECTIVO" : "BANCO";
    const destino = origen === "EFECTIVO" ? "BANCO" : "EFECTIVO";
    const s = await saldosDeCaja(client, reg.id);
    const disponible = origen === "EFECTIVO" ? s.efectivo : s.banco;
    if (body.monto > disponible + 0.005 && !corrigeSinSacarMas(reg.id, body.monto)) {
      throw new ApiError(409, `No alcanza: hay $${disponible.toFixed(2)} en ${origen === "EFECTIVO" ? "efectivo" : "el banco"}.`);
    }
    const txt = body.direccion === "DEPOSITO" ? "Depósito del efectivo al banco" : "Retiro del banco a efectivo";
    const sale = (await client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, created_by)
       VALUES ($1, 'EXPENSE', 'TRASPASO_INTERNO', $2, $3, $4, 'traspaso_interno', $5) RETURNING *`,
      [reg.id, body.monto, `${txt}${body.descripcion ? ` · ${body.descripcion}` : ""}`, origen, (req as AuthenticatedRequest).user?.id ?? null]
    )).rows[0];
    const entra = (await client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, reference_id, created_by)
       VALUES ($1, 'INCOME', 'TRASPASO_INTERNO', $2, $3, $4, 'traspaso_interno', $5, $6) RETURNING *`,
      [reg.id, body.monto, `${txt}${body.descripcion ? ` · ${body.descripcion}` : ""}`, destino, sale.id, (req as AuthenticatedRequest).user?.id ?? null]
    )).rows[0];
    await fecharOperacionActual(client, body.fecha, hoyEc());
    return { sale, entra, saldos: await saldosDeCaja(client, reg.id) };
  });
  res.status(201).json(result);
}));

// ── Convertir la caja ABIERTA en MIXTA (efectivo + banco) ─────────────────────
// Pedido del dueño 2026-10-15: CEYRO también paga con su tarjeta de débito. Lo registrado sigue igual (era efectivo o
// banco según la caja); desde ahora cada movimiento pregunta si fue en efectivo o por el banco. Solo administrador.
cashRouter.post("/registers/:id/a-mixta", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({ opening_balance_bank: z.number().nonnegative().default(0), opening_balance_cash: z.number().nonnegative().optional() }).parse(req.body);
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const out = await inTransaction(async (client) => {
    const reg = (await client.query("SELECT * FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [req.params.id, accionistaId])).rows[0];
    if (!reg) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    if (reg.tipo === "MIXTO") throw new ApiError(409, "La caja ya es mixta (efectivo + banco).");
    // Los movimientos que ya tiene quedan con su medio (el de la caja de antes).
    await client.query("UPDATE cash_movements SET medio = $2 WHERE cash_register_id = $1 AND medio IS NULL", [reg.id, reg.tipo === "BANCO" ? "BANCO" : "EFECTIVO"]);
    const cash = reg.tipo === "BANCO" ? round2(body.opening_balance_cash ?? 0) : round2(Number(reg.opening_balance_cash ?? reg.opening_balance ?? 0));
    const bank = reg.tipo === "BANCO" ? round2(Number(reg.opening_balance_bank ?? reg.opening_balance ?? 0)) : round2(body.opening_balance_bank);
    return (await client.query(
      `UPDATE cash_registers SET tipo = 'MIXTO', opening_balance_cash = $2, opening_balance_bank = $3, opening_balance = $4
        WHERE id = $1 RETURNING *`,
      [reg.id, cash, bank, round2(cash + bank)]
    )).rows[0];
  });
  res.json(out);
}));

// ── Editar saldo inicial de una caja abierta (para corregir aperturas con saldo 0) ─
cashRouter.put("/registers/:id/opening-balance", requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    opening_balance_cash: z.number().nonnegative().default(0),
    opening_balance_bank: z.number().nonnegative().default(0)
  }).parse(req.body);

  const openingTotal = round2(body.opening_balance_cash + body.opening_balance_bank);
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const fila = await inTransaction(async (client) => {
    const reg = (await client.query(
      "SELECT tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2 AND status = 'OPEN' FOR UPDATE", [req.params.id, accionistaId]
    )).rows[0];
    if (!reg) throw new ApiError(400, "Caja no encontrada o ya está cerrada");
    // Saldo en los dos lados = caja mixta (pedido del dueño 2026-11-06): si no, la pantalla no separa gaveta y banco.
    const pasaAMixta = (reg.tipo === "EFECTIVO" && body.opening_balance_bank > 0) || (reg.tipo === "BANCO" && body.opening_balance_cash > 0);
    if (pasaAMixta) {
      await client.query("UPDATE cash_movements SET medio = $2 WHERE cash_register_id = $1 AND medio IS NULL", [req.params.id, reg.tipo]);
    }
    return (await client.query(
      `UPDATE cash_registers
       SET opening_balance = $2, opening_balance_cash = $3, opening_balance_bank = $4, tipo = $5
       WHERE id = $1
       RETURNING *`,
      [req.params.id, openingTotal, body.opening_balance_cash, body.opening_balance_bank, pasaAMixta ? "MIXTO" : reg.tipo]
    )).rows[0];
  });
  res.json(fila);
}));

// ── Movimientos de una caja ──────────────────────────────────────────────────
cashRouter.get("/registers/:id/movements", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const reg = await pool.query(
    "SELECT id FROM cash_registers WHERE id = $1 AND accionista_id = $2",
    [req.params.id, accionistaId]
  );
  if (!reg.rowCount) throw new ApiError(404, "Caja no disponible para el accionista activo");
  const result = await pool.query(
    `SELECT cm.*, sup.name AS proveedor_nombre
       FROM cash_movements cm
       LEFT JOIN suppliers sup ON sup.id = cm.supplier_id
      WHERE cm.cash_register_id = $1 ORDER BY cm.created_at DESC, cm.registro DESC`,
    [req.params.id]
  );
  res.json(await conComprobante(pool, result.rows));
}));

// Egresos A CRÉDITO registrados en esta sesión de caja (son Cuentas por Pagar:
// no restan del saldo). Se muestran en el historial con la etiqueta «A crédito».
cashRouter.get("/registers/:id/creditos", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const r = await pool.query(
    `SELECT ap.id, ap.amount::float AS amount, ap.balance::float AS balance, ap.status, ap.due_date, ap.created_at,
            ap.description, ap.categoria, ap.subcategoria, ap.supplier_id, sup.name AS proveedor_nombre
       FROM accounts_payable ap
       LEFT JOIN suppliers sup ON sup.id = ap.supplier_id
      WHERE ap.origen_cash_register_id = $1 AND ap.accionista_id = $2 AND ap.reference_type = 'gasto_credito'
      ORDER BY ap.created_at DESC`,
    [req.params.id, accionistaId]
  );
  res.json(await conComprobante(pool, r.rows));
}));

// 🌱📝 Ventas detalle hechas desde esta caja cuya plata no entra (toda) a ella: a cuenta (fomento / agricultor), FIADAS
// (lo que quedó debiendo; lo que pagó al llevarla ya es otra fila) o las que cobró el dueño del arroz en su caja; y las
// «Decidir después» fiadas que aún no tienen dueño. No mueven el saldo, solo se muestran en la hoja.
cashRouter.get("/registers/:id/sin-caja", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const r = await pool.query(
    `SELECT * FROM (
       SELECT s.id, s.sale_number, s.total_amount::float AS total,
              (CASE WHEN s.venta_a_cuenta IN ('FIADO', 'SOCIO') THEN GREATEST(0, s.total_amount - COALESCE(s.pagado_al_vender, 0)) ELSE s.total_amount END)::float AS amount,
              COALESCE(s.pagado_al_vender, 0)::float AS pagado,
              (SELECT COALESCE(sum(ar.balance), 0) FROM accounts_receivable ar WHERE ar.status <> 'CANCELLED'
                  AND (ar.sale_id = s.id OR (s.venta_a_cuenta = 'SOCIO' AND ar.reference_type = 'compra_producto_socio' AND ar.reference_id = s.id)))::float AS saldo,
              EXISTS (SELECT 1 FROM accounts_receivable ar WHERE ar.sale_id = s.id AND ar.por_confirmar IS NOT NULL AND ar.status IN ('CONFIRMED', 'PARTIAL')) AS sin_confirmar,
              s.created_at, a.name AS dueno, c.full_name AS cliente,
              (SELECT string_agg(DISTINCT COALESCE(p.name, ''), ' + ') FROM sale_items si LEFT JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id) AS productos,
              COALESCE(s.venta_a_cuenta, 'FOMENTO') AS a_cuenta,
              (SELECT fo.farmer_name || ' con ' || sa.name FROM fomento_entregas fe
                 JOIN fomentos fo ON fo.id = fe.fomento_id JOIN accionistas sa ON sa.id = fo.accionista_id
                WHERE fe.concepto LIKE '%(venta ' || s.sale_number || ')%' LIMIT 1) AS fomento_de
         FROM sales s
         JOIN cash_registers cr ON cr.id = s.caja_origen_id AND cr.accionista_id = $2
         JOIN accionistas a ON a.id = s.accionista_id
         LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.caja_origen_id = $1 AND s.sale_status <> 'CANCELLED'
       UNION ALL
       SELECT v.id, NULL, v.total::float,
              (CASE WHEN v.cash_movement_id IS NULL THEN v.total ELSE GREATEST(0, v.total - COALESCE(v.pagado, 0)) END)::float, COALESCE(v.pagado, 0)::float,
              GREATEST(0, v.total - COALESCE(v.pagado, 0))::float, v.cash_movement_id IS NULL AND COALESCE(v.pagado, v.total) > 0.005,
              v.created_at, NULL, v.customer_name, v.product_name,
              CASE WHEN v.fomento_entrega_id IS NOT NULL THEN 'POR_ASIGNAR_FO' WHEN v.cash_movement_id IS NULL AND COALESCE(v.pagado, v.total) > 0.005 THEN 'POR_ASIGNAR_PC' ELSE 'POR_ASIGNAR' END, NULL
         FROM ventas_detalle_por_asignar v
         JOIN cash_registers cr ON cr.id = v.cash_register_id AND cr.accionista_id = $2
         LEFT JOIN cash_movements m ON m.id = v.cash_movement_id
        WHERE v.cash_register_id = $1 AND v.asignado_at IS NULL AND v.anulado_at IS NULL AND (m.id IS NULL OR m.reversed_at IS NULL)
          AND (v.cash_movement_id IS NULL OR (v.pagado IS NOT NULL AND v.pagado < v.total - 0.005))
     ) x
     WHERE x.amount > 0.005
     ORDER BY x.created_at DESC`,
    [req.params.id, accionistaId]
  );
  res.json(r.rows);
}));

// Anular un egreso A CRÉDITO (solo admin): se cancela su Cuenta por Pagar. Si ya
// tiene abonos, primero hay que anular esos pagos en Caja.
export async function anularGastoACredito(client: PoolClient, o: { id: string; accionistaId: string | null | undefined; reason: string }) {
  const ap = await client.query(
    `SELECT * FROM accounts_payable WHERE id = $1 AND accionista_id = $2 AND reference_type = 'gasto_credito' FOR UPDATE`,
    [o.id, o.accionistaId ?? null]
  );
  if (!ap.rows[0]) throw new ApiError(404, "Egreso a crédito no encontrado para el accionista activo");
  const a = ap.rows[0];
  if (a.status === "CANCELLED") throw new ApiError(409, "Ese egreso a crédito ya está anulado.");
  if (Number(a.balance) < Number(a.amount) - 0.005) {
    throw new ApiError(409, `Ya tiene abonos por $${(Number(a.amount) - Number(a.balance)).toFixed(2)}: anula primero esos pagos en Caja.`);
  }
  const upd = await client.query(
    `UPDATE accounts_payable SET status = 'CANCELLED', balance = 0, description = description || $2 WHERE id = $1 RETURNING *`,
    [a.id, ` · ANULADO: ${o.reason}`]
  );
  // Si era una compra de repuestos a crédito, lo que entró al stock se retira.
  const repuestosRevertidos = await reversarEntradaRepuestosDeCredito(client, a.id);
  // Y lo cargado a la hoja de vida de una máquina (uso inmediato, materiales) sale.
  await client.query("UPDATE equipment_maintenance SET status = 'ANULADO' WHERE payable_id = $1", [a.id]);
  return { ...upd.rows[0], repuestos_revertidos: repuestosRevertidos };
}
cashRouter.post("/creditos/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ reason: z.string().trim().min(3) }).parse(req.body);
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  res.json(await inTransaction((client) => anularGastoACredito(client, { id: String(req.params.id), accionistaId, reason: body.reason })));
}));

// ── Anular un movimiento (contra-asiento, solo administradores) ──────────────
// Detalle de sacos comprados en un egreso de Caja (categoría "Compra de sacos").
const sacosCompraSchema = z
  .array(z.object({ sack_id: z.string().uuid(), cantidad: z.number().int().positive() }))
  .optional();

// Conecta Caja ↔ Inventario de Sacos: por cada tipo comprado suma stock en el
// inventario ÚNICO de la matriz (sack_inventory no tiene accionista_id → siempre
// es de la matriz) y registra la ENTRADA en el kardex, enlazada al movimiento de
// caja (ref_batch) para poder revertirla si la compra se anula.
async function registrarEntradaSacosDesdeCaja(
  client: PoolClient,
  cashMovementId: string,
  sacos: Array<{ sack_id: string; cantidad: number }>,
  accionistaId: string | null
): Promise<number> {
  // El saco debe ser del catálogo de quien paga: la Matriz (accionista_id NULL)
  // o el socio con catálogo propio (envejecido).
  const esMatriz = (await client.query("SELECT tipo FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.tipo === "MATRIZ";
  let total = 0;
  for (const s of sacos) {
    if (!(s.cantidad > 0)) continue;
    const sack = await client.query(
      `SELECT id FROM sack_inventory WHERE id = $1 AND ${esMatriz ? "accionista_id IS NULL" : "accionista_id = $2"} FOR UPDATE`,
      esMatriz ? [s.sack_id] : [s.sack_id, accionistaId]
    );
    if (!sack.rowCount) throw new ApiError(404, "Ese saco no pertenece al catálogo de sacos de esta caja.");
    await client.query(
      `INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_cash_movement)
       VALUES ($1, 'ENTRADA', $2, $3, $4)`,
      [s.sack_id, s.cantidad, "Ingreso automático por compra registrada en Caja", cashMovementId]
    );
    await client.query(
      "UPDATE sack_inventory SET stock = stock + $2, updated_at = NOW() WHERE id = $1",
      [s.sack_id, s.cantidad]
    );
    total += s.cantidad;
  }
  return total;
}

// Reverso automático del inventario cuando se ANULA un egreso de compra de sacos:
// descuenta lo que había entrado (neto por tipo), para mantener el cuadre. Es
// idempotente: si ya se revirtió, el neto por tipo es 0 y no hace nada.
async function reversarEntradaSacosDeCaja(client: PoolClient, cashMovementId: string): Promise<number> {
  const netos = await client.query(
    `SELECT sack_id, SUM(CASE WHEN movement = 'ENTRADA' THEN cantidad ELSE -cantidad END)::numeric AS neto
     FROM sack_movements
     WHERE ref_cash_movement = $1
     GROUP BY sack_id
     HAVING SUM(CASE WHEN movement = 'ENTRADA' THEN cantidad ELSE -cantidad END) > 0`,
    [cashMovementId]
  );
  let count = 0;
  for (const row of netos.rows) {
    const qty = Number(row.neto);
    if (!(qty > 0)) continue;
    await client.query("SELECT id FROM sack_inventory WHERE id = $1 FOR UPDATE", [row.sack_id]);
    await client.query(
      `INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_cash_movement)
       VALUES ($1, 'SALIDA', $2, $3, $4)`,
      [row.sack_id, qty, "Reverso automático por anulación de compra en Caja", cashMovementId]
    );
    await client.query(
      "UPDATE sack_inventory SET stock = stock - $2, updated_at = NOW() WHERE id = $1",
      [row.sack_id, qty]
    );
    count += 1;
  }
  return count;
}

// Anular el movimiento de una entrega o devolución de fomento la quita de la cuenta del agricultor. Si a ese fomento ya se
// le hizo la cuenta, no se deja: su interés ya está cerrado.
export async function quitarDeFomento(client: PoolClient, m: { reference_type: string; reference_id: string }): Promise<void> {
  const tabla = m.reference_type === "fomento_entregas" ? "fomento_entregas" : "fomento_pagos";
  const fila = (await client.query(
    `SELECT x.id, f.id AS fomento_id, f.farmer_name, f.status, f.liquidado_at FROM ${tabla} x JOIN fomentos f ON f.id = x.fomento_id WHERE x.id = $1 FOR UPDATE OF f`,
    [m.reference_id]
  )).rows[0];
  if (!fila) return;
  if (fila.liquidado_at || fila.status === "CERRADO_LIQUIDACION") {
    throw new ApiError(409, `A ${fila.farmer_name} ya se le hizo la cuenta de ese fomento: reábrela primero en Fomentos para anular este movimiento.`);
  }
  if (tabla === "fomento_entregas") {
    const t = (await client.query(
      `SELECT COALESCE((SELECT sum(valor) FROM fomento_entregas WHERE fomento_id = $1 AND id <> $2), 0)::float AS quedan,
              COALESCE((SELECT sum(valor) FROM fomento_pagos WHERE fomento_id = $1), 0)::float AS pagado`,
      [fila.fomento_id, fila.id]
    )).rows[0];
    if (t.pagado > 0.005 && t.quedan < t.pagado - 0.005) throw new ApiError(409, `No se puede anular: ${fila.farmer_name} ya devolvió más de lo que quedaría entregado.`);
  }
  await client.query(`DELETE FROM ${tabla} WHERE id = $1`, [fila.id]);
}

/** Cancela un anticipo a un agricultor y devuelve lo que había pagado de sus cuentas. Si ya se descontó en una liquidación, no se deja. */
export async function cancelarAnticipoAgricultor(client: PoolClient, advanceId: string): Promise<void> {
  const adv = (await client.query("SELECT id, status FROM farmer_advances WHERE id = $1 FOR UPDATE", [advanceId])).rows[0];
  if (adv && adv.status !== "CANCELLED") {
    const apps = (await client.query(
      "SELECT id, liquidation_id, payable_id, amount_applied::float AS monto FROM advance_applications WHERE advance_id = $1", [adv.id]
    )).rows as Array<{ id: string; liquidation_id: string | null; payable_id: string | null; monto: number }>;
    if (apps.some((a) => !a.payable_id)) {
      throw new ApiError(409, "Este anticipo ya se descontó en una liquidación: anula primero esa liquidación.");
    }
    for (const a of apps) {
      await client.query(
        `UPDATE accounts_payable SET balance = LEAST(amount, balance + $2),
                status = CASE WHEN LEAST(amount, balance + $2) >= amount - 0.005 THEN 'CONFIRMED'::document_status ELSE 'PARTIAL'::document_status END
          WHERE id = $1`,
        [a.payable_id, a.monto]
      );
      if (a.liquidation_id) {
        await client.query(
          "UPDATE liquidations SET advances_discount = GREATEST(0, advances_discount - $2), net_amount = net_amount + $2 WHERE id = $1",
          [a.liquidation_id, a.monto]
        );
      }
      await client.query("DELETE FROM advance_applications WHERE id = $1", [a.id]);
    }
    await client.query("UPDATE farmer_advances SET status = 'CANCELLED', balance = 0 WHERE id = $1", [adv.id]);
  }
}

/**
 * Anula un movimiento de caja y deshace lo que hizo (cuenta, venta, anticipo, fomento, hoja de vida…). Va DENTRO de una
 * transacción. `mismoDia`: el contra-asiento queda en el día del original (Caja del día), no en el de hoy.
 */
export async function anularMovimientoDeCaja(
  client: PoolClient,
  o: { id: string; accionistaId: string | null | undefined; user: AuthenticatedRequest["user"] | undefined; reason: string; mismoDia?: boolean }
) {
  const { user, accionistaId } = o;
  const body = { reason: o.reason };
  const m = await getMovimientoDelAccionistaForUpdate(client, o.id, accionistaId ?? undefined);
  if (m.reversal_of) throw new ApiError(400, "No se puede anular un contra-asiento.");
  if (m.reversed_at) throw new ApiError(400, "Este movimiento ya fue anulado.");
  if (m.reference_type === REF_PAGADO_CON_BANCO) throw new ApiError(409, "Esta línea es la del banco: anula el movimiento al que acompaña y esta se anula sola.");
  if (m.reference_type === "arqueo") throw new ApiError(409, "El faltante/sobrante del arqueo es parte del cuadre o del cierre de la caja: no se anula. Si se contó mal, haz otro cuadre del día.");
  // El pago de una COMPRA a contado no se anula suelto (pedido del dueño 2026-11-12): la compra quedaba «pagada» sin
  // dinero y sin deuda con el proveedor. Se anula la compra, o se pasa a crédito y queda en Por Pagar.
  if (m.reference_type === "purchase" && m.category === "COMPRA_GENERAL") {
    throw new ApiError(409, "Este es el pago de una compra: anúlala en Compras o, si fue a crédito, usa «Pasar a crédito» en esa compra (queda en Por Pagar).");
  }
  // Préstamos del banco: anular el pago de una cuota la deja pendiente; la entrada del dinero se anula desde el préstamo.
  await revertirMovimientoDePrestamo(client, m);

  // El contra-asiento va a la caja donde está el dinero HOY: si la caja del movimiento ya se cerró, a la abierta
  // del mismo accionista (antes caía en la caja cerrada y cambiaba su saldo después del cierre).
  const cajaMov = (await client.query("SELECT status FROM cash_registers WHERE id = $1", [m.cash_register_id])).rows[0];
  let cajaDestino = m.cash_register_id;
  if (cajaMov?.status !== "OPEN") {
    const abierta = (await client.query(
      "SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [accionistaId ?? null]
    )).rows[0];
    if (!abierta) throw new ApiError(409, "La caja de ese movimiento ya se cerró: abre la caja de hoy para registrar la anulación ahí.");
    cajaDestino = abierta.id;
  }

  // Movimiento opuesto que neutraliza el efecto en el saldo.
  const opposite = m.movement === "INCOME" ? "EXPENSE" : "INCOME";
  const reversal = await client.query(
    `INSERT INTO cash_movements
       (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by, medio)
     VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7, $8)
     RETURNING *`,
    [cajaDestino, opposite, m.category, m.amount,
     `Anulación: ${body.reason} (mov. ${String(m.id).slice(0, 8)}${cajaDestino !== m.cash_register_id ? ", de una caja ya cerrada" : ""})`, m.id, user?.id ?? null, m.medio ?? null]
  );

  await client.query(
    `UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1`,
    [m.id, user?.id ?? null, body.reason]
  );

  // Traspaso efectivo↔banco: sus dos líneas se anulan juntas.
  if (m.reference_type === "traspaso_interno") {
    const par = (await client.query(
      `SELECT * FROM cash_movements WHERE reference_type = 'traspaso_interno' AND reversed_at IS NULL AND reversal_of IS NULL
          AND id <> $1 AND (id = $2 OR reference_id = $1) FOR UPDATE`,
      [m.id, m.reference_id]
    )).rows[0];
    if (par) {
      await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by, medio)
         VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7, $8)`,
        [cajaDestino, par.movement === "INCOME" ? "EXPENSE" : "INCOME", par.category, par.amount,
         `Anulación: ${body.reason} (otra línea del traspaso)`, par.id, user?.id ?? null, par.medio]
      );
      await client.query("UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1", [par.id, user?.id ?? null, body.reason]);
    }
  }

  // 💸 Préstamo a una persona: se anula su Por Cobrar (si no tiene abonos) y lo que hizo entre socios.
  if ((m.reference_type === REF_PRESTAMO_PERSONA || m.reference_type === REF_ANTICIPO_PERSONAL) && m.reference_id) {
    await anularPrestamoPersona(client, m.id, String(m.reference_id));
  }
  // 💳 Gasto que pagó OTRO socio (su tarjeta o su dinero): se anula la otra línea y vuelve lo cruzado.
  if (m.reference_type === "pagado_por_socio" && m.reference_id) {
    const par = (await client.query(
      "SELECT * FROM cash_movements WHERE id = $1 AND reversed_at IS NULL AND reversal_of IS NULL FOR UPDATE", [m.reference_id]
    )).rows[0];
    if (par) {
      await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by, medio)
         VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7, $8)`,
        [cajaDestino, par.movement === "INCOME" ? "EXPENSE" : "INCOME", par.category, par.amount,
         `Anulación: ${body.reason} (lo que pagó el socio)`, par.id, user?.id ?? null, par.medio]
      );
      await client.query("UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1", [par.id, user?.id ?? null, body.reason]);
    }
    await deshacerCrucesYDeuda(client, m.movement === "EXPENSE" ? m.id : String(m.reference_id));
  }
  // 💈 Abono adelantado por pilada: se anula el saldo a favor (si no se usó) y la otra línea (la caja del otro).
  if (m.reference_type === "anticipo_pilado") {
    const otraId = await anularAbonoPilada(client, { id: m.id, movement: m.movement, reference_id: m.reference_id ? String(m.reference_id) : null });
    const otra = otraId ? (await client.query("SELECT * FROM cash_movements WHERE id = $1 AND reversed_at IS NULL AND reversal_of IS NULL FOR UPDATE", [otraId])).rows[0] : null;
    if (otra) {
      await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by, medio)
         VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7, $8)`,
        [otra.cash_register_id, otra.movement === "INCOME" ? "EXPENSE" : "INCOME", otra.category, otra.amount,
         `Anulación: ${body.reason} (abono por pilada)`, otra.id, user?.id ?? null, otra.medio]
      );
      await client.query("UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1", [otra.id, user?.id ?? null, body.reason]);
    }
  }
  // Cobro que recibió este accionista POR OTRO socio: se anula también la deuda entre los dos.
  if (m.category === "COBRO_POR_SOCIO") await anularDeudaDeCobroPorSocio(client, m.id, body.reason);
  // Venta detalle de arroz de OTRO socio cobrada en esta caja: la venta se anula y el arroz vuelve a su dueño.
  if (m.category === "COBRO_POR_SOCIO" && m.reference_type === "sales" && m.reference_id) {
    await client.query("DELETE FROM inventory_movements WHERE reference_type = 'sales' AND reference_id = $1 AND movement = 'OUT'", [m.reference_id]);
    await client.query("UPDATE sales SET sale_status = 'CANCELLED' WHERE id = $1", [m.reference_id]);
    await revertCuadrillaDespachoVentaEntry(client, String(m.reference_id)); // estibada de la venta detalle
  }
  // Pago que hizo este accionista POR OTRO socio: vuelve lo descontado y se anula la deuda nueva.
  if (m.category === "PAGO_POR_SOCIO" || m.category === "GASTO_POR_SOCIO") await anularPagoPorSocio(client, m.id, body.reason);
  // Venta detalle POR ASIGNAR (aún sin dueño ni inventario descontado): solo queda anulada.
  if (m.reference_type === "venta_detalle_por_asignar" && m.reference_id) {
    await client.query("UPDATE ventas_detalle_por_asignar SET anulado_at = now() WHERE id = $1 AND asignado_at IS NULL", [m.reference_id]);
  }
  // 🌾 Anticipo al agricultor (Caja › Arroz en cáscara): se cancela el anticipo y, si al entregarlo pagó lo que se le
  // debía, esa deuda (y el neto de su liquidación) vuelve. Si ya se descontó en una liquidación, no se deja (2026-10-28:
  // antes el dinero volvía a la caja pero el anticipo seguía pendiente y se le descontaba igual).
  if (m.reference_type === "farmer_advances" && m.reference_id) {
    await cancelarAnticipoAgricultor(client, String(m.reference_id));
  }
  // 🌾 Entrega o devolución de fomento: sale también de la cuenta del agricultor (2026-11-23: antes el dinero volvía a la
  // caja y el fomento seguía cargado).
  if ((m.reference_type === "fomento_entregas" || m.reference_type === "fomento_pagos") && m.reference_id) await quitarDeFomento(client, m);
  // Dinero entre socios (sale de una caja y entra a la otra): se anulan las dos líneas, lo descontado y el préstamo.
  if (m.reference_type === "dinero_entre_socios" && m.reference_id) {
    await anularDineroEntreSocios(client, { id: m.reference_id, motivo: body.reason, userId: user?.id ?? null });
  }
  // Si cobró/pagó una CUENTA, esa cuenta (y su hermana entre accionistas) vuelve a deber lo anulado.
  const cuentaRevertida = await revertirAbonoDeCuentaPorAnulacion(client, m, { userId: user?.id ?? null, motivo: body.reason });
  // 🧾 Cobro de una VENTA (pedido despachado y cobrado, o venta de contado) anulado (pedido del dueño 2026-11-12: «anulé
  // el cobro de una venta y no volvió a Por Cobrar»): el ingreso apunta a la venta, no a la cuenta. La venta sigue
  // hecha, así que el cliente vuelve a deber lo anulado: su cuenta de la venta sube; si fue de contado sin cuenta y el
  // cliente tiene nombre, nace su Por Cobrar. (Consumidor final: no hay a quién cobrarle, queda solo la anulación.)
  let ventaVuelveADeber: { cuenta: string; monto: number; nueva: boolean } | null = null;
  if (!cuentaRevertida && m.movement === "INCOME" && m.category === "VENTA" && m.reference_type === "sales" && m.reference_id) {
    const monto = round2(Number(m.amount));
    const venta = (await client.query(
      `SELECT s.id, s.sale_number, s.customer_id, s.accionista_id, c.full_name FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.id = $1 FOR UPDATE OF s`, [m.reference_id]
    )).rows[0];
    if (venta) {
      const ar = (await client.query(
        `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
          WHERE sale_id = $1 AND status <> 'CANCELLED' ORDER BY created_at LIMIT 1 FOR UPDATE`, [venta.id]
      )).rows[0];
      if (ar) {
        const nuevo = round2(Math.min(ar.amount, ar.balance + monto));
        await client.query(
          `UPDATE accounts_receivable SET balance = $2, status = $3, description = description || $4 WHERE id = $1`,
          [ar.id, nuevo, nuevo + 0.005 >= ar.amount ? "CONFIRMED" : nuevo < 0.01 ? "PAID" : "PARTIAL",
           ` · cobro de ${dinero(monto)} anulado: vuelve a deber (${body.reason})`]
        );
        ventaVuelveADeber = { cuenta: ar.id, monto: round2(nuevo - ar.balance), nueva: false };
      } else if (venta.customer_id && !/consumidor\s*final/i.test(String(venta.full_name ?? ""))) {
        const nueva = (await client.query(
          `INSERT INTO accounts_receivable (customer_id, sale_id, reference_type, reference_id, description, amount, balance, status, accionista_id)
           VALUES ($1, $2, 'cobro_anulado', $2, $3, $4, $4, 'CONFIRMED', $5) RETURNING id`,
          [venta.customer_id, venta.id, `Venta ${venta.sale_number} — ${venta.full_name}: cobro anulado (${body.reason})`, monto, venta.accionista_id]
        )).rows[0].id as string;
        ventaVuelveADeber = { cuenta: nueva, monto, nueva: true };
      }
    }
  }

  // Fondos a rendir cuentas: sin estados colgados.
  //  · Anular el FONDO anula también su vuelto/faltante registrado aparte (si
  //    lo hubo): la caja vuelve exactamente a como estaba antes de entregarlo.
  //    (Si el vuelto se registró en la misma línea, el contra-asiento ya es
  //    por el gasto real y no hay nada más que revertir.)
  //  · Anular SOLO el vuelto/faltante devuelve el fondo a «Por Liquidar».
  const ajustesAnulados: string[] = [];
  if (m.es_fondo) {
    await exigirFondoSinDescuentos(client, m.id);
    const ajustes = await client.query(
      `SELECT * FROM cash_movements
        WHERE reference_type = 'fondo_liquidacion' AND reference_id = $1 AND reversed_at IS NULL
        FOR UPDATE`,
      [m.id]
    );
    for (const a of ajustes.rows) {
      await client.query(
        `INSERT INTO cash_movements
           (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by)
         VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7)`,
        [a.cash_register_id, a.movement === "INCOME" ? "EXPENSE" : "INCOME", a.category, a.amount,
         `Anulación: ${body.reason} (ajuste del fondo ${String(m.id).slice(0, 8)})`, a.id, user?.id ?? null]
      );
      await client.query(
        `UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1`,
        [a.id, user?.id ?? null, `Fondo anulado: ${body.reason}`]
      );
      ajustesAnulados.push(a.id);
    }
  } else if (m.reference_type === "fondo_liquidacion" && m.reference_id) {
    const quedan = await client.query(
      `SELECT 1 FROM cash_movements
        WHERE reference_type = 'fondo_liquidacion' AND reference_id = $1 AND reversed_at IS NULL LIMIT 1`,
      [m.reference_id]
    );
    if (!quedan.rowCount) {
      await client.query(
        `UPDATE cash_movements
            SET fondo_estado = 'POR_LIQUIDAR',
                description = NULLIF(btrim(regexp_replace(COALESCE(description, ''), '\\s*·\\s*(Liquidado: gasto real|Gasto real: \\$).*$', '')), '')
          WHERE id = $1 AND es_fondo AND reversed_at IS NULL AND monto_entregado IS NULL`,
        [m.reference_id]
      );
    }
  }

  // Si el egreso anulado fue una compra de sacos, descuenta del inventario lo
  // que había ingresado (reverso automático para mantener el cuadre).
  const sacosRevertidos = await reversarEntradaSacosDeCaja(client, m.id);
  // Si pagó una compra de REPUESTOS, se retira del stock lo que entró.
  const repuestosRevertidos = await reversarEntradaRepuestosDeCaja(client, m.id);
  // Gasto de Transporte pagado por la Matriz: se deshace el cruce, la Por Cobrar y el gasto en Transporte.
  if (m.reference_type === "campo_cxp" && m.reference_id) {
    await anularGastoTransporte(client, String(m.reference_id), body.reason);
  }
  // 💳 Gasto pagado con el banco / tarjeta: su «Retiro del banco» se anula con él.
  const bancoAnulado = await anularPagoConBanco(client, { gastoId: m.id, cajaDestino, motivo: body.reason, userId: user?.id ?? null });
  // Si pagó un MANTENIMIENTO que usó repuestos del inventario, vuelven al stock.
  if (m.reference_type === "equipment_maintenance" && m.reference_id) {
    await devolverRepuestosDeMantenimiento(client, String(m.reference_id));
    // Sale de la hoja de vida: la reparación y lo repartido a otras máquinas.
    await client.query("UPDATE equipment_maintenance SET status = 'ANULADO' WHERE id = $1 OR parent_id = $1", [m.reference_id]);
  }
  // Hojas de vida nacidas de este egreso (repuestos de uso inmediato, materiales).
  await client.query("UPDATE equipment_maintenance SET status = 'ANULADO' WHERE cash_movement_id = $1", [m.id]);
  // Si fue un pago de NÓMINA, vuelve a quedar pendiente en Nómina.
  const nominaReabierta = await reabrirPagoNomina(client, m);

  // Si el egreso anulado registró un ACTIVO FIJO, se retira de Activos fijos:
  // se borra si no tiene historial; con mantenimientos, sale del balance
  // (costo 0, no depreciable) y queda FUERA DE SERVICIO para no perder su historia.
  const activos = await client.query("SELECT id, name FROM equipment WHERE cash_movement_id = $1", [m.id]);
  const activosRetirados: string[] = [];
  for (const a of activos.rows) {
    const conHistorial = await client.query("SELECT 1 FROM equipment_maintenance WHERE equipment_id = $1 LIMIT 1", [a.id]);
    if (conHistorial.rowCount) {
      await client.query(
        "UPDATE equipment SET acquisition_cost = 0, is_depreciable = false, status = 'FUERA_SERVICIO' WHERE id = $1",
        [a.id]
      );
    } else {
      await client.query("DELETE FROM equipment WHERE id = $1", [a.id]);
    }
    activosRetirados.push(a.name);
  }

  // 📒 Caja del día: se anula en el mismo día del movimiento (si ese mes no está cerrado), así esa hoja queda como si no
  // se hubiera escrito y la de hoy no cambia.
  if (o.mismoDia && cajaDestino === m.cash_register_id) {
    const dia = fechaEc(new Date(m.created_at));
    const abierto = await fechaValidaDeCaja(client, m.cash_register_id, dia).then(() => true, () => false);
    if (abierto) {
      await client.query(
        `UPDATE cash_movements r SET created_at = x.created_at + interval '1 millisecond'
           FROM cash_movements x
          WHERE r.reversal_of = x.id AND r.created_at = now() AND r.cash_register_id = x.cash_register_id`
      );
    }
  }

  return { ...reversal.rows[0], sacos_revertidos: sacosRevertidos, activos_retirados: activosRetirados, ajustes_anulados: ajustesAnulados, repuestos_revertidos: repuestosRevertidos, nomina_reabierta: nominaReabierta, cuenta_revertida: cuentaRevertida, banco_anulado: bancoAnulado, venta_vuelve_a_deber: ventaVuelveADeber };
}

cashRouter.post("/movements/:id/reverse", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  await ensureCashColumns();
  const body = z.object({ reason: z.string().min(3), mismo_dia: z.boolean().optional() }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const result = await inTransaction((client) => anularMovimientoDeCaja(client, {
    id: String(req.params.id), accionistaId: auth.accionistaId, user: auth.user, reason: body.reason, mismoDia: body.mismo_dia
  }));

  res.status(201).json(result);
}));

// ✏️ Corregir un ingreso mal hecho sin anularlo (dueño 2026-12-07): su detalle y, si es suelto y la caja sigue abierta,
// su monto. Con la clave para corregir, como anular. El cliente de una venta se cambia en /sales/:id/cambiar-cliente.
cashRouter.post("/movements/:id/corregir", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    descripcion: z.string().trim().min(2).max(300).optional(),
    monto: z.number().positive().max(100000000).optional()
  }).refine((b) => b.descripcion !== undefined || b.monto !== undefined, "No cambiaste nada.").parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => corregirIngresoDeCaja(client, {
    id: String(req.params.id), accionistaId: auth.accionistaId, descripcion: body.descripcion, monto: body.monto, hoy: hoyEc()
  }));
  res.locals.auditResumen = `Corrigió un ingreso de caja: «${out.antes.descripcion ?? ""}» ${dinero(out.antes.monto)}` +
    ` → «${out.ahora.descripcion}» ${dinero(out.ahora.monto)}`;
  res.json(out);
}));

// 💵 La plata de una venta de contado la recibió OTRA caja (dueño 2026-12-10): el ingreso pasa a esa caja y queda la
// deuda entre los dos socios. Ver services/cobro-otra-caja.ts.
cashRouter.post("/movements/:id/la-cobro-otra-caja", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ accionista_id: z.string().uuid() }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => moverCobroAOtraCaja(client, {
    movId: String(req.params.id), accionistaId: auth.accionistaId, destinoAccionistaId: body.accionista_id, userId: auth.user?.id ?? null
  }));
  res.locals.auditResumen = `💵 La venta ${out.venta ?? ""} (${out.descripcion}) por ${dinero(out.monto)} la cobró ${out.a}: pasó de la caja de ${out.de} a la de ${out.a} y ${out.a} se lo debe`;
  res.json(out);
}));

// ✏️ Más correcciones sin anular (dueño 2026-12-10). Ver services/corregir-mas.ts.
cashRouter.post("/movements/:id/medio", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ medio: z.enum(["EFECTIVO", "BANCO"]) }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => cambiarMedioDeMovimiento(client, { id: String(req.params.id), accionistaId: auth.accionistaId, medio: body.medio }));
  const n = (x: string) => (x === "BANCO" ? "🏦 banco" : "💵 efectivo");
  res.locals.auditResumen = `✏️ «${out.descripcion ?? ""}» ${dinero(out.monto)}: ${n(out.antes)} → ${n(out.ahora)}`;
  res.json(out);
}));

cashRouter.post("/movements/:id/tipo", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    categoria: z.enum(TIPOS_EGRESO_CORREGIBLES),
    subcategoria: z.string().trim().max(120).nullable().optional()
  }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => cambiarTipoDeEgreso(client, { id: String(req.params.id), accionistaId: auth.accionistaId, categoria: body.categoria, subcategoria: body.subcategoria }));
  res.locals.auditResumen = `✏️ Tipo de egreso ${dinero(out.monto)}: ${out.antes}${out.sub_antes ? ` (${out.sub_antes})` : ""} → ${out.ahora}${out.sub_ahora ? ` (${out.sub_ahora})` : ""}`;
  res.json(out);
}));

cashRouter.post("/movements/:id/valor-por-asignar", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ monto: z.number().positive().max(100000000) }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => corregirValorPorAsignar(client, { id: String(req.params.id), accionistaId: auth.accionistaId, monto: body.monto }));
  res.locals.auditResumen = `✏️ Valor de venta «decidir después»: ${dinero(out.antes)} → ${dinero(out.ahora)}`;
  res.json(out);
}));

// 📅 Fecha de cualquier movimiento (dueño 2026-12-08): pasa al día nuevo todo lo que nació en la misma operación.
cashRouter.post("/movements/:id/fecha", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => cambiarFechaDeMovimiento(client, { id: String(req.params.id), accionistaId: auth.accionistaId, fecha: body.fecha, hoy: hoyEc() }));
  const f = (x: string) => x.split("-").reverse().join("/");
  res.locals.auditResumen = `📅 Cambió la fecha de «${out.descripcion ?? ""}» ${dinero(out.monto)}: ${f(out.antes)} → ${f(out.ahora)}` +
    (out.otras_cajas.length ? ` (también en la caja de ${out.otras_cajas.join(", ")})` : "");
  res.json(out);
}));

// ✏️ Valor y 💵/🏦 del cobro de una venta detalle de contado (dueño 2026-12-08). Con la clave para corregir.
cashRouter.post("/movements/:id/corregir-venta", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    monto: z.number().positive().max(100000000).optional(),
    medio: z.enum(["EFECTIVO", "BANCO", "FIADO"]).optional()
  }).refine((b) => b.monto !== undefined || b.medio !== undefined, "No cambiaste nada.").parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction((client) => corregirCobroDeVenta(client, { id: String(req.params.id), accionistaId: auth.accionistaId, userId: auth.user?.id ?? null, ...body }));
  res.locals.auditResumen = `Corrigió el cobro «${out.descripcion}»: ${out.resumen}`;
  res.json(out);
}));

// ── Registrar movimiento manual (ingreso o egreso) ───────────────────────────
cashRouter.post("/movements", asyncRoute(async (req, res) => {
  const body = z.object({
    cash_register_id: z.string().uuid(),
    movement: z.enum(["INCOME", "EXPENSE"]),
    category: z.string().min(1).max(80),
    amount: z.number().positive().transform(round2), // 2 decimales exactos (evita 219.999…)
    description: z.string().optional(),
    medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const result = await inTransaction(async (client) => {
    const reg = await client.query(
      "SELECT id, status, tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [body.cash_register_id, accionistaId]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    await validarCategoriaManual(client, body.category, body.movement, accionistaId);
    if (body.movement === "EXPENSE") await avisarSobregiro(client, body.cash_register_id, body.amount, req);
    return client.query(
      `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, created_by, medio)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [body.cash_register_id, body.movement, body.category, body.amount, body.description, body.created_by,
       medioParaCaja(reg.rows[0].tipo, body.medio)]
    );
  });
  res.status(201).json(result.rows[0]);
}));

// 📊 Resumen global de la caja del accionista activo (todas sus cajas, abiertas y cerradas), por día en hora de
// Ecuador: entradas, salidas, neto y saldo al cierre del día. El saldo en un instante = saldo inicial de la caja que
// estaba vigente (la última abierta hasta ese momento) + sus movimientos hasta ahí. ?detalle=AAAA-MM-DD trae además
// los movimientos de ese día.
cashRouter.get("/resumen", asyncRoute(async (req, res) => {
  const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const q = z.object({ desde: fecha, hasta: fecha, detalle: fecha.optional() }).parse(req.query);
  if (q.desde > q.hasta) throw new ApiError(400, "«Desde» no puede ser después de «Hasta».");
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  // Saldo con que arranca el período (00:00 de «desde» en Ecuador).
  const saldoSql = `
    SELECT COALESCE((
      SELECT cr.opening_balance + COALESCE((SELECT SUM(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END)
                                              FROM cash_movements m
                                             WHERE m.cash_register_id = cr.id AND m.created_at < t.lim AND NOT ${BORRADO}), 0)
        FROM cash_registers cr
       WHERE cr.accionista_id = $1 AND cr.opened_at < t.lim
       ORDER BY cr.opened_at DESC LIMIT 1), 0)::float AS saldo
      FROM (SELECT ($2::date::timestamp AT TIME ZONE 'America/Guayaquil') AS lim) t`;
  const dias = (await pool.query(
    `WITH d AS (SELECT generate_series($2::date, $3::date, interval '1 day')::date AS dia),
          mov AS (
            SELECT (m.created_at AT TIME ZONE 'America/Guayaquil')::date AS dia,
                   SUM(m.amount) FILTER (WHERE m.movement = 'INCOME') AS entradas,
                   SUM(m.amount) FILTER (WHERE m.movement = 'EXPENSE') AS salidas,
                   count(*) AS n
              FROM cash_movements m
              JOIN cash_registers cr ON cr.id = m.cash_register_id
             WHERE cr.accionista_id = $1
               AND m.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Guayaquil')
               AND m.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Guayaquil')
               AND NOT ${BORRADO}
             GROUP BY 1)
     SELECT d.dia::text AS fecha, COALESCE(mov.entradas, 0)::float AS entradas, COALESCE(mov.salidas, 0)::float AS salidas,
            COALESCE(mov.n, 0)::int AS movimientos,
            (SELECT COALESCE((
               SELECT cr.opening_balance + COALESCE((SELECT SUM(CASE WHEN m.movement = 'INCOME' THEN m.amount ELSE -m.amount END)
                                                       FROM cash_movements m
                                                      WHERE m.cash_register_id = cr.id
                                                        AND m.created_at < ((d.dia + 1)::timestamp AT TIME ZONE 'America/Guayaquil') AND NOT ${BORRADO}), 0)
                 FROM cash_registers cr
                WHERE cr.accionista_id = $1 AND cr.opened_at < ((d.dia + 1)::timestamp AT TIME ZONE 'America/Guayaquil')
                ORDER BY cr.opened_at DESC LIMIT 1), 0))::float AS saldo_final
       FROM d LEFT JOIN mov ON mov.dia = d.dia
      ORDER BY d.dia`,
    [accionistaId, q.desde, q.hasta]
  )).rows.map((r) => ({ ...r, entradas: round2(r.entradas), salidas: round2(r.salidas), neto: round2(r.entradas - r.salidas), saldo_final: round2(r.saldo_final) }));
  const anterior = (await pool.query(saldoSql, [accionistaId, q.desde])).rows[0].saldo as number;
  const entradas = round2(dias.reduce((s, d) => s + d.entradas, 0));
  const salidas = round2(dias.reduce((s, d) => s + d.salidas, 0));
  let detalle: unknown[] | undefined;
  if (q.detalle) {
    detalle = (await pool.query(
      `SELECT m.id, m.created_at, m.movement, m.category, c.nombre AS categoria_nombre, m.description, m.subcategoria,
              m.amount::float AS amount, m.codigo, m.reversal_of, m.reversed_at, cr.name AS caja
         FROM cash_movements m
         JOIN cash_registers cr ON cr.id = m.cash_register_id
         LEFT JOIN cash_categories c ON c.codigo = m.category
        WHERE cr.accionista_id = $1
          AND m.created_at >= ($2::date::timestamp AT TIME ZONE 'America/Guayaquil')
          AND m.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'America/Guayaquil')
          AND NOT ${BORRADO}
        ORDER BY m.created_at`,
      [accionistaId, q.detalle]
    )).rows;
  }
  res.json({
    desde: q.desde, hasta: q.hasta, saldo_inicial: round2(anterior), entradas, salidas, neto: round2(entradas - salidas),
    saldo_final: dias.length ? dias[dias.length - 1].saldo_final : round2(anterior), dias, detalle
  });
}));

// «¿De quién es este gasto?»: cuánto le debe hoy la Matriz a ese socio (se descontará del gasto).
cashRouter.get("/gasto-por-socio/:socioId", asyncRoute(async (req, res) => {
  await exigirMatriz(req);
  const accionistaId = (req as AuthenticatedRequest).accionistaId!;
  res.json({ le_debe: await cuantoLeDebeAlSocio(pool, accionistaId, String(req.params.socioId)) });
}));

// ── Registrar movimiento en una caja específica ─────────────────────────────────
// «Materiales consumibles» (pernos, soldadura…): compra directa que se aplica ya
// a una máquina, sin pasar por bodega. Exige el equipo / máquina.
const CATEGORIA_MATERIALES = "MATERIALES_CONSUMIBLES";

/**
 * Hoja de vida de la máquina para un egreso cargado a ella: todo es material,
 * sin mano de obra (tipo MATERIALES; REPUESTO si es una compra de repuestos de
 * uso inmediato sin lista). Enlazada al egreso o a su Cuenta por Pagar para
 * anularse con ellos.
 */
async function hojaDeVidaDelEgreso(
  client: PoolClient,
  maquina: Maquina,
  o: { monto: number; descripcion?: string; codigo: string; categoria: string; proveedor: string | null; userId: string | null; cashMovementId?: string; payableId?: string }
): Promise<{ id: string; maquina: string }> {
  const detalle = o.descripcion?.trim() || o.categoria;
  const tipo = o.codigo === "REPUESTOS" ? "REPUESTO" : "MATERIALES";
  const r = await client.query(
    `INSERT INTO equipment_maintenance
       (equipment_id, area, section, maintenance_type, description, provider, amount, parts_cost, labor_cost,
        created_by, cash_movement_id, payable_id)
     VALUES (NULL, $1, $2, $9, $3, $4, $5, $5, 0, $6, $7, $8) RETURNING id`,
    [maquina.area, maquina.section, `${o.categoria}: ${detalle}`.slice(0, 1000), o.proveedor, round2(o.monto),
     o.userId, o.cashMovementId ?? null, o.payableId ?? null, tipo]
  );
  return { id: r.rows[0].id, maquina: etiquetaMaquina(maquina) };
}

cashRouter.post("/:id/movements", asyncRoute(async (req, res) => {
  const body = z.object({
    // Día del movimiento, si no es hoy (la hoja de Caja).
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    movement: z.enum(["INCOME", "EXPENSE"]),
    category: z.string().min(1).max(80),
    amount: z.number().positive().transform(round2), // 2 decimales exactos (evita 219.999…)
    description: z.string().optional(),
    reference_type: z.string().optional(),
    reference_id: z.string().optional(),
    // Subcategoría (texto libre con memoria) + asociación de mantenimiento.
    subcategoria: z.string().max(120).optional(),
    maq_activo: z.string().max(120).optional(),
    area: z.string().max(120).optional(),
    // "Dinero a Rendir Cuentas": fondo provisional que queda POR_LIQUIDAR.
    es_fondo: z.boolean().optional(),
    responsable: z.string().max(120).optional(),
    // Compra de sacos: detalle de tipos/cantidades para conectar con el inventario.
    sacos: sacosCompraSchema,
    // Compra de un ACTIVO FIJO: se registra en Activos fijos en el mismo paso
    // (costo = monto del egreso, fecha = hoy) y queda enlazado a este egreso.
    // La vida útil NO la escribe el usuario: la asigna el sistema por tipo (SRI).
    activo_fijo: z.object({
      nombre: z.string().trim().min(2).max(160),
      tipo: z.string().trim().min(2).max(60).default("OTRO"),
      valor_residual: z.number().nonnegative().default(0)
    }).optional(),
    // Proveedor del egreso (del catálogo, o escrito → se crea rápido) y la
    // modalidad: CONTADO (descuenta caja, lo de siempre) o CREDITO (Cuenta por
    // Pagar al proveedor; no toca la caja). Sin dato = CONTADO sin proveedor.
    supplier_id: z.string().uuid().optional(),
    proveedor_nombre: z.string().trim().max(160).optional(),
    modalidad_pago: z.enum(["CONTADO", "CREDITO"]).optional().default("CONTADO"),
    due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    created_by: z.string().uuid().optional(),
    // Equipo / máquina en que se gastó (sección del catálogo de mantenimiento):
    // el egreso queda en su hoja de vida. Obligatorio en «Materiales consumibles».
    maquina_id: z.string().uuid().optional(),
    // Efectivo o banco (solo cuenta en una caja MIXTA; las otras tienen un solo medio).
    medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
    // «¿De quién es este gasto?»: la caja de la Matriz paga un gasto de un SOCIO (sale en los gastos del socio,
    // se descuenta de lo que la Matriz le debía y el resto se lo debe el socio).
    por_cuenta_de: z.string().uuid().optional(),
    // 💳 «No es efectivo · lo pagó un socio» (pedido del dueño 2026-10-28, su columna FOMENTO): el gasto es de esta
    // caja pero lo pagó OTRO accionista con su tarjeta o su dinero. No sale efectivo: entra y sale lo mismo, y primero
    // baja lo que ese socio le debía a esta caja; el resto queda como deuda de esta caja con él.
    pagado_por: z.string().uuid().optional(),
    // 💳 Pagado con el banco / tarjeta de débito de ESTA empresa (no sale de la gaveta): entra lo mismo como Retiro del banco.
    pagado_con_banco: z.boolean().optional(),
    // Columna «CÓDIGO» de la caja tipo hoja (por defecto 001; NULL se muestra como 001).
    codigo: z.string().trim().max(20).optional()
  }).parse(req.body);
  if (body.pagado_por) {
    if (body.movement !== "EXPENSE") throw new ApiError(400, "Solo un EGRESO puede pagarlo otro socio.");
    if (body.modalidad_pago === "CREDITO" || body.es_fondo || body.activo_fijo || (body.sacos?.length ?? 0) > 0 || body.maquina_id || body.por_cuenta_de) {
      throw new ApiError(400, "Lo que pagó otro socio se registra sin crédito, fondo, activo fijo, sacos, máquina ni gasto de socio.");
    }
    if (body.pagado_por === (req as AuthenticatedRequest).accionistaId) throw new ApiError(400, "Elige el socio que lo pagó (no esta misma caja).");
  }
  if (body.pagado_con_banco) {
    if (body.movement !== "EXPENSE") throw new ApiError(400, "Solo un EGRESO se paga con el banco.");
    if (body.modalidad_pago === "CREDITO" || body.es_fondo || body.pagado_por) {
      throw new ApiError(400, "Lo pagado con el banco no es a crédito, ni fondo, ni lo pagó otro socio.");
    }
  }
  if (body.por_cuenta_de) {
    if (body.movement !== "EXPENSE") throw new ApiError(400, "Solo un EGRESO puede ser gasto de otro socio.");
    if (body.modalidad_pago === "CREDITO" || body.es_fondo || body.activo_fijo || (body.sacos?.length ?? 0) > 0 || body.maquina_id) {
      throw new ApiError(400, "El gasto de un socio se registra de contado y sin fondo, activo fijo, sacos ni máquina.");
    }
  }
  // Un movimiento manual no se enlaza a mano a cuentas, ventas, nómina…: cada uno tiene su flujo (si no, al anularlo
  // devolvería saldo a una cuenta que nunca se pagó).
  if (body.reference_type || body.reference_id) throw new ApiError(400, "Un movimiento manual no se enlaza a otro registro: usa el flujo de ese módulo.");
  if (body.activo_fijo && (body.movement !== "EXPENSE" || body.category !== "COMPRA_ACTIVO_FIJO")) {
    throw new ApiError(400, "El activo fijo se registra con un EGRESO de categoría «Compra de activo fijo».");
  }
  if (body.maquina_id && body.movement !== "EXPENSE") throw new ApiError(400, "Solo un EGRESO se carga a un equipo / máquina.");
  if (body.category === CATEGORIA_MATERIALES && body.movement === "EXPENSE" && !body.maquina_id) {
    throw new ApiError(400, "Elige el equipo / máquina en que se usaron los materiales.");
  }

  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const conSacos = (body.sacos?.length ?? 0) > 0;
  // Solo un EGRESO puede ser fondo a rendir cuentas.
  const esFondo = body.es_fondo === true && body.movement === "EXPENSE";
  const fondoEstado = esFondo ? "POR_LIQUIDAR" : null;
  const aCredito = body.modalidad_pago === "CREDITO";
  if (aCredito) {
    if (body.movement !== "EXPENSE") throw new ApiError(400, "Solo un EGRESO puede registrarse a crédito.");
    if (esFondo) throw new ApiError(400, "Un fondo a rendir cuentas sale de la caja: no puede ser a crédito.");
    if (conSacos || body.activo_fijo) throw new ApiError(400, "La compra de sacos o de un activo fijo se registra de contado.");
  }

  // ── A CRÉDITO: Cuenta por Pagar al proveedor. No es un movimiento de caja
  //    (el dinero no sale de esta sesión), pero queda enlazada a ella para
  //    verla en su historial con la etiqueta «A crédito / CxP».
  if (aCredito) {
    const cxp = await inTransaction(async (client) => {
      const reg = await client.query(
        "SELECT id, status FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
        [req.params.id, accionistaId]
      );
      if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
      if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
      await validarCategoriaManual(client, body.category, body.movement, accionistaId);
      const proveedor = await resolverProveedor(client, body.supplier_id, body.proveedor_nombre);
      if (!proveedor) throw new ApiError(400, "Para registrar un egreso a crédito elige o escribe el proveedor.");
      const cat = await client.query("SELECT nombre FROM cash_categories WHERE codigo = $1", [body.category]);
      const concepto = [cat.rows[0]?.nombre ?? body.category, body.subcategoria?.trim(), body.description?.trim()].filter(Boolean).join(" · ");
      const ap = await client.query(
        `INSERT INTO accounts_payable
           (farmer_id, accionista_id, amount, balance, status, due_date, reference_type, reference_id, description,
            supplier_id, categoria, subcategoria, origen_cash_register_id, created_by)
         VALUES (NULL, $1, $2, $2, 'CONFIRMED', $3, 'gasto_credito', NULL, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [accionistaId, body.amount, body.due_date ?? null, `${proveedor.name} — ${concepto}`, proveedor.id,
         body.category, body.subcategoria?.trim() || null, req.params.id, body.created_by ?? (req as AuthenticatedRequest).user?.id ?? null]
      );
      await recordarSubcategoria(client, body.subcategoria, body.category);
      const hoja = body.maquina_id
        ? await hojaDeVidaDelEgreso(client, await resolverMaquina(client, body.maquina_id), {
          monto: body.amount, descripcion: body.description, codigo: body.category, categoria: cat.rows[0]?.nombre ?? body.category, proveedor: proveedor.name,
          userId: body.created_by ?? (req as AuthenticatedRequest).user?.id ?? null, payableId: ap.rows[0].id
        })
        : null;
      return { ...ap.rows[0], proveedor: proveedor.name, maquina: hoja?.maquina ?? null };
    });
    res.status(201).json({ credito: true, cuenta_por_pagar: cxp });
    return;
  }

  const row = await inTransaction(async (client) => {
    const reg = await client.query(
      "SELECT id, status, tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, accionistaId]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    const fechaMov = await fechaValidaDeCaja(client, String(req.params.id), body.fecha);
    const socio = body.por_cuenta_de ? await validarSocioDelGasto(client, accionistaId!, body.por_cuenta_de) : null;
    // Gasto de un socio: vale una categoría de esta caja o una del socio (p. ej. Fomentos de ROVINSON que entregó la
    // caja de CEYRO: el fomento del agricultor se anota en Fomentos de ROVINSON, sin caja).
    if (socio) {
      const deCaja = await validarCategoriaManual(client, body.category, body.movement, accionistaId).then(() => true, () => false);
      if (!deCaja && body.category !== "FOMENTOS") await validarCategoriaManual(client, body.category, body.movement, socio.id);
    } else {
      await validarCategoriaManual(client, body.category, body.movement, accionistaId);
    }
    const pagador = body.pagado_por
      ? (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [body.pagado_por])).rows[0] as { id: string; name: string } | undefined
      : undefined;
    if (body.pagado_por && !pagador) throw new ApiError(404, "El socio que lo pagó no existe o está inactivo.");
    // Lo que pagó otro socio no saca efectivo de esta caja: no hay sobregiro que avisar.
    if (body.movement === "EXPENSE" && !pagador && !body.pagado_con_banco) await avisarSobregiro(client, req.params.id as string, body.amount, req);
    // Proveedor (opcional) del egreso de contado.
    const proveedor = body.movement === "EXPENSE" ? await resolverProveedor(client, body.supplier_id, body.proveedor_nombre) : null;
    const catNombre = socio ? (await client.query("SELECT nombre FROM cash_categories WHERE codigo = $1", [body.category])).rows[0]?.nombre ?? body.category : null;
    const conceptoSocio = socio ? [catNombre, body.subcategoria?.trim(), body.description?.trim()].filter(Boolean).join(" · ") : "";
    const mov = await client.query(
      `INSERT INTO cash_movements
        (cash_register_id, movement, category, amount, description, reference_type, reference_id, created_by,
         subcategoria, maq_activo, area, es_fondo, responsable, fondo_estado, supplier_id, medio, por_cuenta_de, categoria_por_cuenta, codigo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING *`,
      [req.params.id, body.movement, socio ? "GASTO_POR_SOCIO" : body.category, body.amount,
       socio ? `Gasto de ${socio.name}: ${conceptoSocio}` : body.description, null, null, body.created_by,
       body.subcategoria?.trim() || null, body.maq_activo?.trim() || null, body.area?.trim() || null, esFondo, esFondo ? (body.responsable?.trim() || null) : null, fondoEstado,
       proveedor?.id ?? null, medioParaCaja(reg.rows[0].tipo, body.medio), socio?.id ?? null, socio ? body.category : null,
       body.codigo && body.codigo !== "001" ? body.codigo : null]
    );
    await recordarSubcategoria(client, body.subcategoria, body.category);
    if (body.pagado_con_banco) {
      await registrarPagoConBanco(client, {
        cajaId: req.params.id as string, gastoId: mov.rows[0].id, monto: body.amount,
        concepto: socio ? `Gasto de ${socio.name}: ${conceptoSocio}` : (body.description?.trim() || body.category),
        userId: body.created_by ?? (req as AuthenticatedRequest).user?.id ?? null
      });
    }
    if (pagador) {
      // El gasto queda con su categoría (sale en el resultado); al lado entra lo mismo «de» ese socio, así la gaveta
      // no cambia. Las dos líneas se enlazan para anularse juntas.
      const gastoId = mov.rows[0].id as string;
      const cat = (await client.query("SELECT nombre FROM cash_categories WHERE codigo = $1", [body.category])).rows[0]?.nombre ?? body.category;
      const concepto = [cat, body.subcategoria?.trim(), body.description?.trim()].filter(Boolean).join(" · ");
      const yo = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "esta caja";
      const entra = await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, medio)
         VALUES ($1, 'INCOME', 'COBRO_ENTRE_SOCIOS', 'pagado_por_socio', $2, $3, $4, $5, $6) RETURNING id`,
        [req.params.id, gastoId, body.amount, `💳 Lo pagó ${pagador.name} (no entró efectivo): ${concepto}`, body.created_by ?? null, mov.rows[0].medio]
      );
      const upd = await client.query(
        `UPDATE cash_movements SET reference_type = 'pagado_por_socio', reference_id = $2,
                description = concat_ws(' · ', NULLIF(description, ''), $3::text)
          WHERE id = $1 RETURNING *`,
        [gastoId, entra.rows[0].id, `💳 lo pagó ${pagador.name}`]
      );
      const { descontado, resto } = await bajarDeudasDe(client, { movimientoId: gastoId, deudorId: pagador.id, acreedorId: accionistaId!, monto: body.amount });
      await crearDeudaEntreSocios(client, {
        movimientoId: gastoId, deudorId: accionistaId!, acreedorId: pagador.id, monto: resto,
        descDeudor: `Lo pagó ${pagador.name} por ti: ${concepto}`,
        descAcreedor: `Pagaste un gasto de ${yo}: ${concepto}`
      });
      await notificar(client, {
        accionistaId: pagador.id, tipo: "PAGO",
        titulo: `Pagaste un gasto de ${yo}`,
        mensaje: `${concepto}: ${dinero(body.amount)}.` + (descontado > 0 ? ` Bajó ${dinero(descontado)} de lo que le debías a ${yo}.` : "")
          + (resto > 0.005 ? ` ${yo} te debe ${dinero(resto)} (Por Cobrar).` : ""),
        monto: body.amount, referenciaTipo: "cash_movements", referenciaId: gastoId
      });
      return { ...upd.rows[0], pagado_por: { socio: pagador.name, descontado, le_debes: round2(resto) } };
    }
    if (socio) {
      const cruce = await cruzarGastoPorSocio(client, { movimientoId: mov.rows[0].id, pagadorId: accionistaId!, socio, monto: body.amount, concepto: conceptoSocio });
      if (fechaMov) await fecharMovimientosDeCaja(client, String(req.params.id), fechaMov);
      return { ...mov.rows[0], gasto_por_socio: { socio: socio.name, ...cruce } };
    }
    // Equipo / máquina: el egreso entra a su hoja de vida (Materiales consumibles…).
    // Queda enlazado como un mantenimiento: si se anula, sale de la hoja de vida;
    // si es un fondo, al liquidarlo la hoja de vida toma el gasto real.
    if (body.maquina_id) {
      const maquina = await resolverMaquina(client, body.maquina_id);
      const cat = await client.query("SELECT nombre FROM cash_categories WHERE codigo = $1", [body.category]);
      const hoja = await hojaDeVidaDelEgreso(client, maquina, {
        monto: body.amount, descripcion: body.description, codigo: body.category, categoria: cat.rows[0]?.nombre ?? body.category, proveedor: proveedor?.name ?? null,
        userId: body.created_by ?? (req as AuthenticatedRequest).user?.id ?? null, cashMovementId: mov.rows[0].id
      });
      const upd = await client.query(
        `UPDATE cash_movements SET reference_type = 'equipment_maintenance', reference_id = $2,
                area = COALESCE(area, $3), maq_activo = COALESCE(maq_activo, $4)
          WHERE id = $1 RETURNING *`,
        [mov.rows[0].id, hoja.id, maquina.area, maquina.section]
      );
      mov.rows[0] = upd.rows[0];
    }
    // Compra de ACTIVO FIJO → alta en Activos fijos (balance y depreciación) del
    // accionista de esta caja, con el costo y la fecha de este egreso.
    let activoFijo: { id: string; name: string } | null = null;
    if (body.activo_fijo) {
      const af = body.activo_fijo;
      const eq = await client.query(
        `INSERT INTO equipment
           (name, type, status, accionista_id, acquisition_cost, acquisition_date, useful_life_years,
            salvage_value, is_depreciable, cash_movement_id)
         VALUES ($1, $2, 'ACTIVA', $3, $4, (now() AT TIME ZONE 'America/Guayaquil')::date, $5, $6, true, $7)
         RETURNING id, name`,
        [af.nombre.toUpperCase(), af.tipo.toUpperCase(), accionistaId, body.amount,
         vidaUtilPorTipo(af.tipo), Math.min(af.valor_residual, body.amount), mov.rows[0].id]
      );
      activoFijo = eq.rows[0];
    }
    // Egreso de compra de sacos con detalle → ENTRADA automática al inventario
    // de la matriz (kardex), enlazada a este movimiento para poder revertirla.
    if (conSacos) {
      const sacos = await registrarEntradaSacosDesdeCaja(client, mov.rows[0].id, body.sacos!, accionistaId);
      if (fechaMov) await fecharMovimientosDeCaja(client, String(req.params.id), fechaMov);
      return { ...mov.rows[0], sacos_ingresados: sacos, activo_fijo: activoFijo };
    }
    if (fechaMov) await fecharMovimientosDeCaja(client, String(req.params.id), fechaMov);
    return { ...mov.rows[0], activo_fijo: activoFijo };
  });
  res.status(201).json(row);
}));

// ── Liquidar un "Dinero a Rendir Cuentas" (fondo provisional) ────────────────
// El egreso original ya restó de caja (entregado). Al liquidar, según el gasto
// REAL comprobado se ajusta la caja con UN movimiento normal:
//   · gasto real < entregado → INGRESO por el vuelto que regresa a caja.
//   · gasto real > entregado → EGRESO por el faltante que se pagó de más.
//   · gasto real = entregado → sin movimiento, solo se marca LIQUIDADO.
// Todo queda en cash_movements (saldos/cierre/export intactos). Idempotente: un
// fondo ya LIQUIDADO no se puede volver a liquidar.
cashRouter.post("/movements/:id/liquidar", asyncRoute(async (req, res) => {
  const body = z.object({
    cash_register_id: z.string().uuid(),
    gasto_real: z.number().nonnegative(),
    description: z.string().optional(),
    created_by: z.string().uuid().optional(),
    // ✏️ «Gasto real» (dueño 2026-12-04): un egreso normal se corrige a lo que de
    // verdad se gastó sin pasar por «rendir después» ni crear otro gasto: se
    // vuelve fondo y se liquida aquí mismo, en la misma transacción.
    corregir: z.boolean().optional(),
    // Repuestos comprados con el fondo (opcional): entran a BODEGA enlazados a
    // este egreso (si se anula, salen). No aplica a Mantenimiento Planta.
    repuestos: z.array(z.object({
      repuesto_id: z.string().uuid().optional(),
      nombre: z.string().trim().min(2).max(120),
      cantidad: z.number().positive(),
      costo_unitario: z.number().positive(),
      compatibilidad: z.string().trim().max(40).optional().nullable(),
      area: z.string().trim().max(80).optional(),
      section: z.string().trim().max(80).optional()
    })).max(40).optional(),
    // 🧺 Sacos comprados con el fondo (dueño 2026-12-10: se da plata para comprar sacos sin saber cuáles): entran al
    // inventario enlazados a este egreso (si se anula, salen).
    sacos: z.array(z.object({
      sack_id: z.string().uuid(),
      cantidad: z.number().int().positive(),
      precio: z.number().nonnegative()
    })).max(40).optional()
  }).parse(req.body);
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const repuestosFondo = body.repuestos ?? [];
  const sacosFondo = body.sacos ?? [];
  const userIdFondo = (req as AuthenticatedRequest).user?.id ?? body.created_by ?? null;

  const result = await inTransaction(async (client) => {
    const orig = await getMovimientoDelAccionistaForUpdate(client, req.params.id as string, accionistaId);
    const corrige = Boolean(body.corregir) && !orig.es_fondo;
    if (corrige) {
      if (orig.movement !== "EXPENSE") throw new ApiError(409, "Solo un egreso se puede corregir al gasto real.");
      if (orig.reference_type && orig.reference_type !== "equipment_maintenance") throw new ApiError(409, "Ese egreso viene de otra pantalla (pago, compra, nómina…): corrígelo desde allá.");
      if (orig.reversed_at || orig.reversal_of) throw new ApiError(409, "Ese movimiento está anulado: no se puede corregir.");
      await client.query("UPDATE cash_movements SET es_fondo = true, fondo_estado = 'POR_LIQUIDAR' WHERE id = $1", [orig.id]);
      orig.es_fondo = true;
      orig.fondo_estado = "POR_LIQUIDAR";
    }
    if (!orig.es_fondo) throw new ApiError(409, "Ese movimiento no es un fondo a rendir cuentas.");
    if (orig.reversed_at || orig.reversal_of) throw new ApiError(409, "Ese movimiento está anulado: no se puede registrar su vuelto.");
    if (orig.fondo_estado === "LIQUIDADO") throw new ApiError(409, "Ese fondo ya fue liquidado.");
    await exigirFondoSinDescuentos(client, orig.id);

    await assertCajaDelAccionista(client, body.cash_register_id, accionistaId);

    const entregado = round2(Number(orig.amount));
    const gastoReal = round2(body.gasto_real);
    // Repuestos comprados con el fondo: no pueden sumar más que el gasto real.
    const totalRepFondo = round2(repuestosFondo.reduce((s, l) => s + l.cantidad * l.costo_unitario, 0));
    if (totalRepFondo > gastoReal + 0.01) throw new ApiError(400, "Los repuestos comprados suman más que el gasto real.");
    const textoRep = (ls: typeof repuestosFondo) => ls
      .map((l) => `${Number.isInteger(l.cantidad) ? l.cantidad : l.cantidad.toFixed(2)} ${l.nombre.toUpperCase()} $${round2(l.cantidad * l.costo_unitario).toFixed(2)}`).join(", ");
    // Mantenimiento Planta solo registra dinero: sus repuestos se compran con
    // la categoría «Repuestos» y las bajas de bodega se hacen en Inventario.
    if (repuestosFondo.length && orig.reference_type === "equipment_maintenance") {
      throw new ApiError(400, "Un fondo de Mantenimiento Planta no registra repuestos: cómpralos con la categoría «Repuestos».");
    }
    if (repuestosFondo.length) {
      // Bodega: las piezas entran al stock enlazadas a ESTE egreso (sin crear otro).
      await exigirMatriz(req);
      await registrarCompraRepuestos(client, {
        items: repuestosFondo.map((l) => (l.repuesto_id
          ? { repuesto_id: l.repuesto_id, cantidad: l.cantidad, costo_unitario: l.costo_unitario, compatibilidad: l.compatibilidad ?? undefined }
          : { nuevo: { nombre: l.nombre, referencia: null, unidad: "UNIDAD", stock_minimo: 0 }, cantidad: l.cantidad, costo_unitario: l.costo_unitario, compatibilidad: l.compatibilidad ?? undefined })),
        cashRegisterId: orig.cash_register_id, accionistaId, userId: userIdFondo, proveedor: null, aCredito: false,
        cashMovementIdExistente: orig.id
      });
    }
    let textoSacos = "";
    if (sacosFondo.length) {
      const totalSacos = round2(sacosFondo.reduce((s, l) => s + round2(l.cantidad * l.precio), 0));
      if (totalSacos > gastoReal + 0.01) throw new ApiError(400, "Los sacos comprados suman más que el gasto real.");
      const ya = Number((await client.query("SELECT count(*)::int AS n FROM sack_movements WHERE ref_cash_movement = $1", [orig.id])).rows[0].n);
      if (ya > 0) throw new ApiError(409, "Este fondo ya tiene sacos cargados.");
      await registrarEntradaSacosDesdeCaja(client, orig.id, sacosFondo.map((l) => ({ sack_id: l.sack_id, cantidad: l.cantidad })), accionistaId);
      await client.query(
        "UPDATE sack_movements SET concepto = 'Compra con fondo a rendir' WHERE ref_cash_movement = $1 AND movement = 'ENTRADA'", [orig.id]);
      const tipos = new Map<string, string>((await client.query("SELECT id, tipo FROM sack_inventory WHERE id = ANY($1::uuid[])", [sacosFondo.map((l) => l.sack_id)])).rows
        .map((r: { id: string; tipo: string }) => [r.id, r.tipo] as [string, string]));
      textoSacos = ` · Sacos: ${sacosFondo.map((l) => `${tipos.get(l.sack_id) ?? "saco"} x${l.cantidad} @ $${l.precio}`).join(", ")}`;
    }
    const diff = round2(entregado - gastoReal); // + = vuelto a caja; - = faltante
    const resp = orig.responsable ? ` · ${orig.responsable}` : "";
    const usd = (n: number) => `$${n.toFixed(2)}`;
    const base = String(orig.description ?? "").trim() || String(orig.category ?? "Fondo");
    const detalle = corrige && diff > 0.005 ? `volvió a caja ${usd(diff)}` : corrige && diff < -0.005 ? `salió de caja ${usd(Math.abs(diff))} más`
      : diff > 0.005 ? `Vuelto devuelto a caja: ${usd(diff)}`
      : diff < -0.005 ? `Faltante pagado de caja: ${usd(Math.abs(diff))}` : "Sin vuelto";
    const comprobante = (body.description?.trim() ? ` · ${body.description.trim()}` : "") + (repuestosFondo.length ? ` · Repuestos: ${textoRep(repuestosFondo)}` : "") + textoSacos;
    const descLiquidada = corrige
      ? `${base} · Corregido al gasto real: ${usd(gastoReal)} (antes ${usd(entregado)} | ${detalle})${comprobante}`
      : `${base} · Gasto real: ${usd(gastoReal)} (Entregado: ${usd(entregado)} | ${detalle})${comprobante}`;

    // UNA SOLA LÍNEA: si el fondo es de la sesión abierta, el egreso pasa al
    // gasto real (el vuelto vuelve al saldo al bajar el egreso) y el entregado
    // queda en monto_entregado. Un fondo de una sesión anterior (ya cerrada) no
    // se puede cambiar: su vuelto/faltante entra como ajuste en la caja abierta.
    // Gasto real 0 (devolvió todo) tampoco cabe en la línea (monto > 0).
    // Si el fondo pagó un MANTENIMIENTO, su hoja de vida queda con el gasto real.
    if (orig.reference_type === "equipment_maintenance" && orig.reference_id) {
      const otras = Number((await client.query(
        "SELECT COALESCE(SUM(amount), 0)::float AS s FROM equipment_maintenance WHERE parent_id = $1", [orig.reference_id]
      )).rows[0].s);
      const propio = round2(Math.max(0, gastoReal - otras));
      await client.query(
        `UPDATE equipment_maintenance
            SET amount = $2,
                parts_cost = CASE WHEN maintenance_type = 'MATERIALES' THEN $2 ELSE parts_cost END,
                labor_cost = CASE WHEN maintenance_type = 'MATERIALES' THEN 0
                                  WHEN COALESCE(parts_cost, 0) > 0 OR $3 > 0 THEN GREATEST($2 - COALESCE(parts_cost, 0), 0)
                                  ELSE labor_cost END
          WHERE id = $1`,
        [orig.reference_id, propio, otras]
      );
    }
    if (orig.cash_register_id === body.cash_register_id && gastoReal > 0) {
      await client.query(
        `UPDATE cash_movements
            SET amount = $2, monto_entregado = $3, fondo_estado = 'LIQUIDADO', description = $4
          WHERE id = $1`,
        [orig.id, gastoReal, entregado, descLiquidada]
      );
      const ajusteLinea = Math.abs(diff) > 0.005 ? { movement: diff > 0 ? "INCOME" : "EXPENSE", amount: Math.abs(diff) } : null;
      return { ok: true, entregado, gasto_real: gastoReal, diferencia: diff, ajuste: ajusteLinea, en_linea: true };
    }

    let ajuste: { movement: string; amount: number } | null = null;

    if (diff > 0.005) {
      // Vuelto: entra a caja como INGRESO.
      await client.query(
        `INSERT INTO cash_movements
          (cash_register_id, movement, category, amount, description, reference_type, reference_id, created_by, subcategoria)
         VALUES ($1, 'INCOME', $2, $3, $4, 'fondo_liquidacion', $5, $6, $7)`,
        [body.cash_register_id, orig.category, diff,
         `${corrige ? "Corrección de gasto (sobró)" : "Vuelto de fondo"} · ${base}${resp} (Entregado: ${usd(entregado)} | Gasto real: ${usd(gastoReal)})`,
         orig.id, body.created_by ?? null, orig.subcategoria ?? null]
      );
      ajuste = { movement: "INCOME", amount: diff };
    } else if (diff < -0.005) {
      // Faltante: se pagó más de lo entregado → EGRESO adicional.
      await client.query(
        `INSERT INTO cash_movements
          (cash_register_id, movement, category, amount, description, reference_type, reference_id, created_by, subcategoria)
         VALUES ($1, 'EXPENSE', $2, $3, $4, 'fondo_liquidacion', $5, $6, $7)`,
        [body.cash_register_id, orig.category, Math.abs(diff),
         `${corrige ? "Corrección de gasto (faltó)" : "Faltante de fondo"} · ${base}${resp} (Entregado: ${usd(entregado)} | Gasto real: ${usd(gastoReal)})`,
         orig.id, body.created_by ?? null, orig.subcategoria ?? null]
      );
      ajuste = { movement: "EXPENSE", amount: Math.abs(diff) };
    }

    await client.query(
      "UPDATE cash_movements SET fondo_estado = 'LIQUIDADO', description = $2 WHERE id = $1",
      [orig.id, descLiquidada]
    );
    return { ok: true, entregado, gasto_real: gastoReal, diferencia: diff, ajuste, en_linea: false };
  });
  res.json(result);
}));

// ── Convertir un EGRESO existente en "Fondo a Rendir Cuentas" ─────────────────
// Permite liquidar un egreso que se guardó como gasto directo (sin marcar el
// fondo) sin tener que anularlo: lo marca es_fondo + POR_LIQUIDAR. Luego se usa
// /liquidar normalmente. Solo EGRESOS activos (no anulados, no ya-fondo).
cashRouter.post("/movements/:id/convertir-fondo", asyncRoute(async (req, res) => {
  const body = z.object({ responsable: z.string().max(120).optional() }).parse(req.body ?? {});
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const result = await inTransaction(async (client) => {
    const orig = await getMovimientoDelAccionistaForUpdate(client, req.params.id as string, accionistaId);
    if (orig.movement !== "EXPENSE") throw new ApiError(409, "Solo un egreso puede convertirse en fondo a rendir cuentas.");
    if (orig.es_fondo) throw new ApiError(409, "Ese movimiento ya es un fondo a rendir cuentas.");
    if (orig.reversed_at || orig.reversal_of) throw new ApiError(409, "No se puede convertir un movimiento anulado.");
    const upd = await client.query(
      `UPDATE cash_movements
          SET es_fondo = true, fondo_estado = 'POR_LIQUIDAR',
              responsable = COALESCE(NULLIF(btrim($2), ''), responsable)
        WHERE id = $1
        RETURNING *`,
      [orig.id, body.responsable ?? null]
    );
    return upd.rows[0];
  });
  res.json(result);
}));

// Categoría del egreso al pagar una cuenta por pagar: depende de QUÉ se paga (no todo es a un agricultor).
export function categoriaDePagoCxP(ap: { reference_type: string | null; categoria?: string | null; farmer_id?: string | null }): string {
  const t = ap.reference_type;
  if (t === "pilado_service") return "PAGO_SERVICIO_PILADO";
  // Deudas entre socios / Matriz / Transporte (incluye el saldo inicial entre socios).
  if (t && ["lot_transfer", "campo_servicio", "fomento_cruce", "retencion_matriz", "packaging_charge", "service_charge",
    "saldo_inicial_socio", "compra_producto_socio", "cobro_por_socio", "pago_por_socio", "anticipo_pilado"].includes(t)) return "PAGO_ENTRE_SOCIOS";
  // Selección/envejecido y sus fletes con carro externo (ida o regreso): ya son costo al nacer la deuda.
  if (t === "selection_batch" || t === "selectora_servicio" || t === "flete_envejecido_tercero") return "PAGO_SELECCION";
  if (t === "purchase") return "PAGO_PROVEEDOR";
  // 🌱 Insumos fiados para un fomento: pagarle al proveedor es la salida real del fomento (no es gasto del mes).
  if (t === "fomento_credito" || t === "fomento_insumo_compra") return "FOMENTO_ENTREGA";
  // Gasto a crédito: el egreso lleva la categoría del gasto original (el Resultado mensual lo cuenta en su rubro).
  if (t === "gasto_credito") return ap.categoria || "PAGO_PROVEEDOR";
  // Deuda del saldo inicial (anterior al arranque): no es costo del mes en que se paga.
  // Con rubro (dueño 2026-12-04: el sueldo acumulado de CECILIA = PAGO_MANO_OBRA): cada abono es gasto de ese rubro.
  if (t === "saldo_inicial" && !ap.farmer_id) return ap.categoria || "PAGO_SALDO_INICIAL";
  // Deuda manual (préstamo o deuda antigua): pagarla no es gasto del mes, igual que un saldo inicial.
  // Con rubro (p. ej. el sueldo acumulado de una administrativa = PAGO_MANO_OBRA): cada abono es gasto de ese rubro.
  if (t === "deuda_manual") return ap.categoria || "PAGO_SALDO_INICIAL";
  return "PAGO_AGRICULTOR";
}

// ── Cuentas por pagar pendientes ─────────────────────────────────────────────
/** Por Pagar vigentes de un accionista, con el nombre del acreedor (también las usa la Caja del día). */
export async function listarPorPagar(db: { query: typeof pool.query }, accionistaId: string | null | undefined, opts: { todas?: boolean } = {}) {
  // LEFT JOIN a farmers: una cuenta por pagar NO siempre es a un agricultor.
  // El servicio de pilado a CEYRO no tiene agricultor, y con el JOIN interno
  // quedaba oculta (se veía en Por Cobrar pero no aquí). Cuando no hay
  // agricultor, se muestra el concepto para saber a quién y por qué se paga.
  const result = await db.query(
    `SELECT ap.*,
            -- Nombre del ACREEDOR / proveedor / entidad a quien se le debe:
            --  · liquidación   -> el agricultor (farmers)
            --  · pilado        -> el proveedor del servicio (CEYRO)
            --  · maquila/sacos -> el proveedor (matriz, CEYRO)
            --  · traspaso lote -> el accionista que entregó el lote
            --  · selección     -> el proveedor externo
            -- Antes las de socio caían al texto de la descripción y no agrupaban.
            COALESCE(
              -- Deudas entre socios/Matriz/Transporte: el nombre del OTRO lado.
              CASE WHEN ap.reference_type = 'campo_servicio' THEN 'Transporte y Cosechadora' END,
              ap_sup.name,
              par.name,
              f.full_name,
              ps_prov.name,
              msc_prov.name,
              mpc_prov.name,
              lt_from.name,
              sp.name,
              sel_prov.name,
              -- Crédito a favor por compra (formato "<NOMBRE> - Crédito a favor…"):
              -- se expone el nombre del beneficiario LIMPIO, no la descripción larga.
              CASE WHEN ap.reference_type = 'credito_producto'
                        AND ap.description LIKE '% - Crédito a favor%'
                   THEN NULLIF(split_part(ap.description, ' - Crédito a favor', 1), '') END,
              NULLIF(ap.description, ''),
              'Cuenta por pagar'
            ) AS farmer_name,
            -- Deuda entre socios / Matriz / Transporte (se espeja con la otra cara).
            (ap.reference_type IN ('campo_servicio', 'fomento_cruce', 'retencion_matriz', 'packaging_charge', 'pilado_service', 'lot_transfer', 'service_charge', 'saldo_inicial_socio', 'compra_producto_socio', 'cobro_por_socio', 'pago_por_socio', 'anticipo_pilado')
              OR ps.id IS NOT NULL OR msc.id IS NOT NULL OR mpc.id IS NOT NULL OR lt.id IS NOT NULL) AS entre_socios,
            -- Texto operativo para el estado de cuenta. Se deriva también para
            -- registros históricos, sin reescribir ni migrar movimientos reales.
            CASE
              WHEN ap.reference_type = 'fomento_cruce' THEN concat(
                'Devolución de fomento entregado a ', COALESCE(f.full_name, 'agricultor'),
                CASE WHEN par.name IS NOT NULL THEN concat(' · Acreedor: ', par.name) ELSE '' END
              )
              WHEN ap.reference_type = 'campo_servicio' THEN concat(
                CASE WHEN cs.tipo = 'cosecha' THEN 'Servicio de cosechadora de ' ELSE 'Servicio de flete de ' END,
                COALESCE(
                  NULLIF(btrim(split_part(split_part(COALESCE(cs.notas, ''), 'Agricultor:', 2), '·', 1)), ''),
                  'agricultor'
                ),
                CASE
                  WHEN position('Equipo:' in COALESCE(cs.notas, '')) > 0
                    THEN concat(' · Prestador/equipo: ', btrim(split_part(cs.notas, 'Equipo:', 2)))
                  WHEN ca.nombre IS NOT NULL THEN concat(' · Equipo: ', ca.nombre)
                  ELSE ''
                END
              )
              WHEN ap.reference_type IN ('flete_tercero', 'cosechadora_tercero') THEN concat(
                CASE WHEN ap.reference_type = 'cosechadora_tercero' THEN 'Servicio de cosechadora de ' ELSE 'Servicio de flete de ' END,
                COALESCE(lf.full_name, 'agricultor'),
                ' · Prestador: ', COALESCE(NULLIF(btrim(split_part(COALESCE(ap.description, ''), ' - ', 2)), ''), 'tercero')
              )
              WHEN ap.reference_type IS NULL AND ap.liquidation_id IS NOT NULL
                THEN concat('Pago por compra de arroz a ', COALESCE(lf.full_name, f.full_name, 'agricultor'))
              ELSE NULLIF(ap.description, '')
            END AS detalle_humano,
            l.liquidation_number, l.batch_id, sel.provider_id AS selectora_provider_id
     FROM accounts_payable ap
     LEFT JOIN farmers f ON f.id = ap.farmer_id
     LEFT JOIN suppliers ap_sup ON ap_sup.id = ap.supplier_id
     LEFT JOIN liquidations l ON l.id = ap.liquidation_id
     LEFT JOIN farmers lf ON lf.id = l.farmer_id
     LEFT JOIN campo_servicios cs ON cs.id = ap.reference_id AND ap.reference_type = 'campo_servicio'
     LEFT JOIN campo_activos ca ON ca.id = cs.activo_id
     LEFT JOIN selection_batches sb ON sb.id = ap.reference_id AND ap.reference_type = 'selection_batch'
     LEFT JOIN external_providers sp ON sp.id = sb.provider_id
     LEFT JOIN selectora_cargos sel ON sel.payable_id = ap.id
     LEFT JOIN external_providers sel_prov ON sel_prov.id = sel.provider_id
     LEFT JOIN pilado_services ps ON ps.payable_id = ap.id
     LEFT JOIN accionistas ps_prov ON ps_prov.id = ps.provider_accionista_id
     LEFT JOIN matriz_service_charges msc ON msc.payable_id = ap.id
     LEFT JOIN accionistas msc_prov ON msc_prov.id = msc.provider_accionista_id
     LEFT JOIN matriz_packaging_charges mpc ON mpc.payable_id = ap.id
     LEFT JOIN accionistas mpc_prov ON mpc_prov.id = mpc.provider_accionista_id
     LEFT JOIN lot_transfers lt ON lt.payable_id = ap.id
     LEFT JOIN accionistas lt_from ON lt_from.id = lt.from_accionista_id
     LEFT JOIN LATERAL (
       SELECT a.name FROM accounts_receivable h JOIN accionistas a ON a.id = h.accionista_id
        WHERE ap.reference_type IN ('fomento_cruce', 'retencion_matriz', 'saldo_inicial_socio', 'compra_producto_socio', 'cobro_por_socio', 'pago_por_socio', 'anticipo_pilado')
          AND h.reference_type = ap.reference_type AND h.reference_id = ap.reference_id
          AND h.accionista_id IS DISTINCT FROM ap.accionista_id
        LIMIT 1
     ) par ON true
     WHERE ${opts.todas ? "TRUE" : "ap.status IN ('CONFIRMED', 'PARTIAL')"} AND ap.accionista_id = $1
     ORDER BY ap.created_at DESC`,
    [accionistaId]
  );
  return result.rows;
}

cashRouter.get("/payables", asyncRoute(async (req, res) => {
  const lista = await listarPorPagar(pool, (req as AuthenticatedRequest).accionistaId) as unknown;
  res.json(Array.isArray(lista) ? await conComprobante(pool, lista as Array<{ id: string }>) : lista);
}));

// ── 📎 Nota de venta / factura de Compra / Gasto (dueño 2026-12-11), OPCIONAL ──────────────────────────────────
// 1) antes de guardar el gasto: GET marca · 2) guardar como siempre · 3) POST con la marca y la foto (ya achicada).
cashRouter.get("/comprobantes/marca", asyncRoute(async (_req, res) => {
  res.json({ marca: await marcaComprobante(pool) });
}));

cashRouter.post("/registers/:id/comprobante", asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const body = z.object({
    marca: z.number().int().nonnegative(),
    archivo: z.string().min(20).max(2_000_000),
    nombre: z.string().trim().max(160).optional()
  }).parse(req.body);
  const reg = await pool.query("SELECT id FROM cash_registers WHERE id = $1 AND accionista_id = $2", [req.params.id, auth.accionistaId]);
  if (!reg.rowCount) throw new ApiError(404, "Caja no disponible para el accionista activo");
  const userId = auth.user?.id ?? null;
  const refs = await filasDesdeMarca(pool, String(req.params.id), userId, body.marca);
  if (!refs.length) throw new ApiError(404, "No encontré el gasto recién guardado para ponerle la nota.");
  const url = guardarArchivoComprobante(body.archivo);
  await inTransaction((client) => insertarComprobantes(client, refs, url, body.nombre ?? null, userId));
  const firmadas = await comprobantesCaja(pool, refs);
  res.status(201).json({ url: firmadas.get(refs[0]) ?? null, filas: refs.length });
}));

// ── Exportar movimientos del día en Excel ────────────────────────────────────
cashRouter.get("/registers/:id/export-excel", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const reg = await pool.query(
    "SELECT * FROM cash_registers WHERE id = $1 AND accionista_id = $2",
    [req.params.id, accionistaId]
  );
  if (!reg.rows[0]) { res.status(404).json({ error: "No encontrada" }); return; }

  const movs = await pool.query(
    `SELECT cm.*, sup.name AS proveedor_nombre,
            CASE WHEN cm.movement = 'INCOME' THEN cm.amount ELSE 0 END AS ingreso,
            CASE WHEN cm.movement = 'EXPENSE' THEN cm.amount ELSE 0 END AS egreso
     FROM cash_movements cm
     LEFT JOIN suppliers sup ON sup.id = cm.supplier_id
     WHERE cm.cash_register_id = $1
     ORDER BY cm.created_at ASC`,
    [req.params.id]
  );
  // Egresos A CRÉDITO de la sesión: van aparte (son Cuentas por Pagar, no caja).
  const creditos = await pool.query(
    `SELECT ap.created_at, ap.categoria, ap.description, ap.amount, ap.balance, ap.status, sup.name AS proveedor_nombre
       FROM accounts_payable ap LEFT JOIN suppliers sup ON sup.id = ap.supplier_id
      WHERE ap.origen_cash_register_id = $1 AND ap.reference_type = 'gasto_credito'
      ORDER BY ap.created_at ASC`,
    [req.params.id]
  );

  const opening = Number(reg.rows[0].opening_balance);
  const openingCash = Number(reg.rows[0].opening_balance_cash ?? 0);
  const openingBank = Number(reg.rows[0].opening_balance_bank ?? 0);
  const totalIncome  = movs.rows.reduce((a: number, r: { ingreso: string }) => a + Number(r.ingreso), 0);
  const totalExpense = movs.rows.reduce((a: number, r: { egreso: string }) => a + Number(r.egreso), 0);
  const balance = opening + totalIncome - totalExpense;

  const wb = new ExcelJS.Workbook();
  wb.creator = "BASCULA-ERP";
  const ws = wb.addWorksheet("Movimientos");

  // Title
  ws.mergeCells("A1:H1");
  ws.getCell("A1").value = `CIERRE DE CAJA — ${reg.rows[0].name}`;
  ws.getCell("A1").font = { bold: true, size: 14 };
  ws.getCell("A1").alignment = { horizontal: "center" };

  const openedDate = new Date(reg.rows[0].opened_at).toLocaleDateString("es-EC");
  const saldoLinea = openingCash > 0 && openingBank > 0
    ? `Efectivo: $${openingCash.toFixed(2)} · Banco: $${openingBank.toFixed(2)} · Total: $${opening.toFixed(2)}`
    : `Saldo inicial: $${opening.toFixed(2)}`;
  ws.mergeCells("A2:H2");
  ws.getCell("A2").value = `Fecha: ${openedDate}   ${saldoLinea}`;
  ws.getCell("A2").alignment = { horizontal: "center" };

  ws.addRow([]);

  // Headers
  const headers = ["#", "Fecha/Hora", "Categoría", "Descripción", "Proveedor", "Pago", "Ingreso", "Egreso"];
  const headerRow = ws.addRow(headers);
  headerRow.font = { bold: true };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } };
  headerRow.getCell(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.border = { bottom: { style: "thin" } };
  });

  movs.rows.forEach((m: { created_at: string; category: string; description: string; ingreso: string; egreso: string; proveedor_nombre: string | null; movement: string }, i: number) => {
    const row = ws.addRow([
      i + 1,
      new Date(m.created_at).toLocaleString("es-EC"),
      m.category,
      m.description ?? "",
      m.proveedor_nombre ?? "",
      m.movement === "EXPENSE" ? "Contado" : "",
      Number(m.ingreso) || null,
      Number(m.egreso) || null
    ]);
    row.getCell(7).numFmt = '"$"#,##0.00';
    row.getCell(8).numFmt = '"$"#,##0.00';
    if (i % 2 === 1) {
      row.eachCell(c => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0FDF4" } }; });
    }
  });

  ws.addRow([]);
  const totRow = ws.addRow(["", "", "", "", "", "TOTALES", totalIncome, totalExpense]);
  totRow.font = { bold: true };
  totRow.getCell(7).numFmt = '"$"#,##0.00';
  totRow.getCell(8).numFmt = '"$"#,##0.00';

  const balRow = ws.addRow(["", "", "", "", "", "SALDO FINAL", balance, ""]);
  balRow.font = { bold: true };
  balRow.getCell(7).numFmt = '"$"#,##0.00';
  balRow.getCell(7).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF08A" } };

  // Egresos A CRÉDITO: informativos (Cuentas por Pagar), NO suman ni restan al saldo.
  if (creditos.rows.length) {
    ws.addRow([]);
    const t = ws.addRow(["", "EGRESOS A CRÉDITO (Cuentas por Pagar · no afectan el saldo de caja)"]);
    t.font = { bold: true, color: { argb: "FF7C3AED" } };
    const h = ws.addRow(["#", "Fecha/Hora", "Categoría", "Concepto", "Proveedor", "Pago", "Monto", "Saldo por pagar"]);
    h.font = { bold: true };
    let totalCredito = 0;
    creditos.rows.forEach((c: { created_at: string; categoria: string | null; description: string | null; amount: string; balance: string; status: string; proveedor_nombre: string | null }, i: number) => {
      const anulado = c.status === "CANCELLED";
      if (!anulado) totalCredito += Number(c.amount);
      const r = ws.addRow([
        i + 1, new Date(c.created_at).toLocaleString("es-EC"), c.categoria ?? "", c.description ?? "",
        c.proveedor_nombre ?? "", anulado ? "A crédito (ANULADO)" : "A crédito", Number(c.amount), anulado ? 0 : Number(c.balance)
      ]);
      r.getCell(7).numFmt = '"$"#,##0.00';
      r.getCell(8).numFmt = '"$"#,##0.00';
    });
    const tc = ws.addRow(["", "", "", "", "", "TOTAL A CRÉDITO", totalCredito, ""]);
    tc.font = { bold: true };
    tc.getCell(7).numFmt = '"$"#,##0.00';
  }

  ws.columns = [
    { width: 5 }, { width: 22 }, { width: 22 }, { width: 35 }, { width: 22 }, { width: 12 }, { width: 14 }, { width: 14 }
  ];

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="cierre-caja-${openedDate}.xlsx"`);
  await wb.xlsx.write(res);
}));

// ── 📊 Matriz mensual de Cuentas por Pagar a Agricultores (pedido del dueño 2026-11-12: «como mi Excel, mes a mes») ──
// 📅 Fecha de la fila (pedido del dueño 2026-12-03: «fue una cáscara del mes pasado pero me aparece en diciembre»): si
// la liquidación salió de un ticket de báscula, el día en que se PESÓ (el ticket del 30/11 ingresado el 01/12 es de
// noviembre); si no, el día en que nació la cuenta. Nunca después de ese día.
const FECHA_FILA_CXP = `LEFT JOIN LATERAL (
         SELECT LEAST((ap.created_at AT TIME ZONE 'America/Guayaquil')::date, (
                  SELECT to_date(split_part(ms.raw_payload->>'fecha', ' ', 1), 'DD/MM/YYYY')
                    FROM mobile_synced_tickets ms
                   WHERE l.weighing_ticket_id IS NOT NULL AND ms.weighing_ticket_id = l.weighing_ticket_id
                     AND ms.raw_payload->>'fecha' ~ '^\\d{1,2}/\\d{1,2}/\\d{4}'
                   LIMIT 1)) AS dia
       ) fl ON true`;
// Las pestañas de la matriz (como las hojas del Excel): cada mes con cuentas de agricultores, más el mes en curso.
cashRouter.get("/payables/matriz-meses", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const r = await pool.query(
    `SELECT to_char(fl.dia, 'YYYY-MM') AS mes, count(*)::int AS filas,
            COALESCE(SUM(ap.balance), 0)::float AS saldo
       FROM accounts_payable ap
       LEFT JOIN liquidations l ON l.id = ap.liquidation_id
       ${FECHA_FILA_CXP}
      WHERE ap.accionista_id = $1 AND ap.farmer_id IS NOT NULL AND ap.status::text <> 'CANCELLED'
        AND COALESCE(ap.reference_type, '') NOT IN ('retencion_matriz', 'campo_servicio', 'fomento_cruce')
        AND (l.id IS NULL OR l.cancelled_at IS NULL)
      GROUP BY 1 ORDER BY 1`,
    [accionistaId]
  );
  const actual = new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }).slice(0, 7);
  const meses = r.rows as Array<{ mes: string; filas: number; saldo: number }>;
  if (!meses.some((m) => m.mes === actual)) meses.push({ mes: actual, filas: 0, saldo: 0 });
  res.json(meses.sort((a, b) => a.mes.localeCompare(b.mes)));
}));

// Una fila por liquidación (o deuda cargada como saldo inicial / compra) del mes del accionista activo, con sus descuentos
// y cada abono que salió de caja o banco. Lo que bajó sin caja (anticipos aplicados, cruces) sale en «otros_abonos».
cashRouter.get("/payables/matriz-mensual", asyncRoute(async (req, res) => {
  const q = z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/) }).parse(req.query);
  res.json(await filasPorPagarAgricultores((req as AuthenticatedRequest).accionistaId, { mes: q.mes }));
}));

// 🧾 UNA SOLA LIQUIDACIÓN POR AGRICULTOR (pedido del dueño 2026-12-03, «como la hoja de JONNY ORTEGA»): todos los lotes
// que todavía se le deben (de cualquier mes), con las mismas columnas del mes a mes. `todas=1` trae también los pagados.
cashRouter.get("/payables/matriz-agricultor", asyncRoute(async (req, res) => {
  const q = z.object({ farmer_id: z.string().uuid(), todas: z.enum(["0", "1"]).optional() }).parse(req.query);
  res.json(await filasPorPagarAgricultores((req as AuthenticatedRequest).accionistaId, { farmerId: q.farmer_id, todas: q.todas === "1" }));
}));

// ✏️ Descuentos puestos a mano en una deuda del Excel (flete, cosechadora, báscula, fomento y otros), cada uno con su cruce
// (pedido del dueño 2026-12-03, «en caso que se me haya pasado por alto»). Solo con la clave para corregir.
cashRouter.put("/payables/:id/rubros", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const datos = rubrosCuentaSchema.parse(req.body);
  const r = req as AuthenticatedRequest;
  const payableId = z.string().uuid().parse(req.params.id);
  const out = await inTransaction((client) => editarRubrosCuenta(client, { payableId, accionistaId: r.accionistaId, datos, usuario: r.user?.id ?? null }));
  res.locals.auditCorreccion = `✏️ Corrigió la deuda del Excel de ${out.agricultor} · ${out.cambios.join(" · ") || "sin cambios"}`.slice(0, 900);
  res.json(out);
}));

// Lo cargado del Excel como saldo inicial trae en el detalle «15.19 QQ × $46.00 = $698.74 · abonado $563.48»
// (lo escribió la carga del 01/12): se muestra como QQ, precio y bruto, y lo «abonado» del Excel va en «otros abonos».
const DETALLE_EXCEL = /(\d+(?:\.\d+)?) QQ × \$(\d+(?:\.\d+)?) = \$(\d+(?:\.\d+)?)(?: · abonado \$(\d+(?:\.\d+)?))?/;

async function filasPorPagarAgricultores(accionistaId: string | undefined, filtro: { mes: string } | { farmerId: string; todas: boolean }) {
  const mes = "mes" in filtro ? filtro.mes : null;
  const agricultor = "farmerId" in filtro ? filtro.farmerId : null;
  const soloPendientes = "farmerId" in filtro ? !filtro.todas : false;
  const filas = (await pool.query(
    `SELECT ap.id, to_char(fl.dia, 'YYYY-MM-DD') AS fecha,
            ap.farmer_id, f.full_name AS agricultor, ap.reference_type, ap.description,
            ap.amount::float AS monto, ap.balance::float AS saldo, ap.status::text AS estado,
            l.liquidation_number, COALESCE(w.rice_type, lo.rice_type) AS tipo_cascara, lo.lot_code,
            lo.operation_type, l.id AS liquidation_id,
            tr.flete_tr, tr.flete_tr_saldo, tr.cosecha_tr, tr.cosecha_tr_saldo,
            tc.flete_3, tc.flete_3_saldo, tc.cosecha_3, tc.cosecha_3_saldo, tc.bascula_mz, tc.bascula_mz_saldo,
            l.quintals::float AS qq, l.price_per_quintal::float AS precio_qq, l.gross_amount::float AS bruto,
            -- De la liquidación o, en una deuda del Excel, lo descontado a mano en Por Pagar (cxp_rubros).
            COALESCE((l.discount_breakdown->>'flete')::float, rb.flete::float, 0) AS flete,
            COALESCE((l.discount_breakdown->>'cosechadora')::float, rb.cosecha::float, 0) AS cosecha,
            COALESCE((l.discount_breakdown->>'bascula')::float, rb.bascula::float, 0) AS bascula,
            COALESCE((l.discount_breakdown->>'fomento')::float, rb.fomento::float, 0) AS fomento,
            COALESCE(l.advances_discount, 0)::float AS anticipos,
            COALESCE(l.other_discounts, rb.flete + rb.cosecha + rb.bascula + rb.fomento + rb.otros, 0)::float AS otros_descuentos,
            COALESCE(l.net_amount, ap.amount)::float AS neto,
            COALESCE((
              SELECT json_agg(json_build_object('fecha', x.fecha, 'monto', x.monto, 'medio', x.medio, 'detalle', x.detalle,
                                                'movimiento_id', x.mov_id, 'solo', x.solo) ORDER BY x.creado)
                FROM (
                  SELECT m.created_at AS creado, to_char(m.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha,
                         c.monto::float AS monto, COALESCE(m.medio, 'EFECTIVO') AS medio, m.description AS detalle, m.id AS mov_id,
                         ((SELECT count(*) FROM cash_movement_cuentas c2 WHERE c2.cash_movement_id = m.id) = 1) AS solo
                    FROM cash_movement_cuentas c JOIN cash_movements m ON m.id = c.cash_movement_id
                   WHERE c.tabla = 'accounts_payable' AND c.cuenta_id = ap.id AND m.reversed_at IS NULL AND m.reversal_of IS NULL
                  UNION ALL
                  SELECT m.created_at, to_char(m.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD'),
                         m.amount::float, COALESCE(m.medio, 'EFECTIVO'), m.description, m.id, true
                    FROM cash_movements m
                   WHERE m.reference_type = 'accounts_payable' AND m.reference_id = ap.id AND m.movement = 'EXPENSE'
                     AND m.reversed_at IS NULL AND m.reversal_of IS NULL
                     AND NOT EXISTS (SELECT 1 FROM cash_movement_cuentas c WHERE c.cash_movement_id = m.id)
                ) x
            ), '[]'::json) AS abonos
       FROM accounts_payable ap
       JOIN farmers f ON f.id = ap.farmer_id
       LEFT JOIN liquidations l ON l.id = ap.liquidation_id
       LEFT JOIN lots lo ON lo.id = l.lot_id
       LEFT JOIN weighing_tickets w ON w.id = l.weighing_ticket_id
       LEFT JOIN cxp_rubros rb ON rb.payable_id = ap.id
       ${FECHA_FILA_CXP}
       -- Flete y cosechadora de Transporte (campo_servicios nacidos de la liquidación o, en una deuda del Excel, de los
       -- descuentos puestos a mano): cuánto y cuánto le falta cobrar.
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(v.valor) FILTER (WHERE s.origen_tipo IN ('liquidacion_flete', 'cuenta_flete')), 0)::float AS flete_tr,
                COALESCE(SUM(v.saldo_pendiente) FILTER (WHERE s.origen_tipo IN ('liquidacion_flete', 'cuenta_flete')), 0)::float AS flete_tr_saldo,
                COALESCE(SUM(v.valor) FILTER (WHERE s.origen_tipo IN ('liquidacion_cosechadora', 'cuenta_cosechadora')), 0)::float AS cosecha_tr,
                COALESCE(SUM(v.saldo_pendiente) FILTER (WHERE s.origen_tipo IN ('liquidacion_cosechadora', 'cuenta_cosechadora')), 0)::float AS cosecha_tr_saldo
           FROM campo_servicios s JOIN campo_servicios_saldo v ON v.id = s.id
          WHERE (l.id IS NOT NULL
            AND ((s.origen_tipo = 'liquidacion_flete' AND s.origen_id = l.id)
              OR (s.origen_tipo = 'liquidacion_cosechadora'
                  AND (s.origen_id = l.id OR s.origen_id IN (SELECT d.id FROM liquidation_harvest_details d WHERE d.liquidation_id = l.id)))))
             OR (l.id IS NULL AND s.origen_tipo IN ('cuenta_flete', 'cuenta_cosechadora') AND s.origen_id = ap.id)
       ) tr ON true
       -- Flete y cosechadora de terceros y la báscula que el socio le debe a la Matriz (cuentas por pagar de la liquidación).
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(x.amount) FILTER (WHERE x.reference_type = 'flete_tercero'), 0)::float AS flete_3,
                COALESCE(SUM(x.balance) FILTER (WHERE x.reference_type = 'flete_tercero'), 0)::float AS flete_3_saldo,
                COALESCE(SUM(x.amount) FILTER (WHERE x.reference_type = 'cosechadora_tercero'), 0)::float AS cosecha_3,
                COALESCE(SUM(x.balance) FILTER (WHERE x.reference_type = 'cosechadora_tercero'), 0)::float AS cosecha_3_saldo,
                COALESCE(SUM(x.amount) FILTER (WHERE x.reference_type = 'retencion_matriz'), 0)::float AS bascula_mz,
                COALESCE(SUM(x.balance) FILTER (WHERE x.reference_type = 'retencion_matriz'), 0)::float AS bascula_mz_saldo
           FROM accounts_payable x
          WHERE x.status::text <> 'CANCELLED' AND x.reference_type IN ('flete_tercero', 'cosechadora_tercero', 'retencion_matriz')
            AND ((l.id IS NOT NULL AND x.liquidation_id = l.id)
              OR (l.id IS NULL AND x.liquidation_id IS NULL AND x.reference_id = ap.id))
       ) tc ON true
      WHERE ap.accionista_id = $1 AND ap.status::text <> 'CANCELLED'
        AND COALESCE(ap.reference_type, '') NOT IN ('retencion_matriz', 'campo_servicio', 'fomento_cruce')
        AND (l.id IS NULL OR l.cancelled_at IS NULL)
        AND ($2::text IS NULL OR (fl.dia >= ($2 || '-01')::date AND fl.dia < (($2 || '-01')::date + interval '1 month')::date))
        AND ($3::uuid IS NULL OR ap.farmer_id = $3::uuid)
        AND (NOT $4::boolean OR ap.balance > 0.005)
      -- Por mes: por lote (como el Excel). De un agricultor: por fecha, del lote más viejo al más nuevo.
      ORDER BY (CASE WHEN $3::uuid IS NULL THEN NULL ELSE fl.dia END) NULLS FIRST,
               (lo.lot_code IS NULL), NULLIF(regexp_replace(split_part(COALESCE(lo.lot_code, ''), '-', 1), '\\D', '', 'g'), '')::int NULLS LAST,
               lo.lot_code, ap.created_at, f.full_name, ap.id`,
    [accionistaId, mes, agricultor, soloPendientes]
  )).rows as Array<Record<string, unknown> & {
    monto: number; saldo: number; abonos: Array<{ monto: number }>; liquidation_id: string | null; reference_type: string | null;
    description: string | null; qq: number | null; precio_qq: number | null; bruto: number | null; neto: number;
  }>;
  return filas.map((f) => {
    const enCaja = round2(f.abonos.reduce((s, a) => s + Number(a.monto), 0));
    const sinCaja = Math.max(0, round2(f.monto - f.saldo - enCaja));
    const excel = !f.liquidation_id && f.reference_type === "saldo_inicial" ? (f.description ?? "").match(DETALLE_EXCEL) : null;
    if (excel) {
      // Neto = bruto del Excel; lo abonado allá + lo que bajó sin caja aquí = otros abonos. Saldo igual que la cuenta.
      const bruto = round2(Number(excel[3]));
      const abonadoAntes = round2(Number(excel[4] ?? 0));
      return { ...f, qq: Number(excel[1]), precio_qq: Number(excel[2]), bruto, neto: round2(f.monto + abonadoAntes),
        abonado_caja: enCaja, otros_abonos: round2(abonadoAntes + sinCaja), abonado_excel: abonadoAntes };
    }
    return { ...f, abonado_caja: enCaja, otros_abonos: sinCaja, abonado_excel: 0 };
  });
}

// ── 💵 Préstamo al dueño de la selectora: se descuenta de a poco de lo que la Matriz le debe ──────────────────────────
cashRouter.get("/payables/prestamo-selectora", asyncRoute(async (req, res) => {
  const q = z.object({ provider_id: z.string().uuid() }).parse(req.query);
  const matrizId = await getMatrizId();
  if ((req as AuthenticatedRequest).accionistaId !== matrizId) { res.json(null); return; }
  res.json(await consultarPrestamo(pool, matrizId, q.provider_id));
}));

cashRouter.post("/payables/prestamo-selectora/descontar", asyncRoute(async (req, res) => {
  const body = z.object({ payable_ids: z.array(z.string().uuid()).min(1), monto: z.number().positive() }).parse(req.body);
  const r = req as AuthenticatedRequest;
  const matrizId = await getMatrizId();
  if (r.accionistaId !== matrizId) throw new ApiError(409, "El préstamo es de la Matriz: se descuenta solo de lo que ella debe.");
  res.status(201).json(await inTransaction((client) => descontarPrestamo(client, {
    matrizId, payableIds: body.payable_ids, monto: body.monto, userId: r.user?.id ?? null
  })));
}));

cashRouter.post("/payables/prestamo-selectora/:lote/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const lote = z.string().uuid().parse(req.params.lote);
  res.json(await inTransaction((client) => anularDescuentoPrestamo(client, lote, (req as AuthenticatedRequest).user?.id ?? null)));
}));

// ── Pagar cuenta por pagar ───────────────────────────────────────────────────
cashRouter.post("/payables/:id/pay", asyncRoute(async (req, res) => {
  const body = z.object({
    cash_register_id: z.string().uuid(),
    amount: z.number().positive()
  }).parse(req.body);

  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await inTransaction(async (client) => {
    await assertCajaDelAccionista(client, body.cash_register_id, accionistaId);
    await avisarSobregiro(client, body.cash_register_id, body.amount, req);
    // Solo se pagan cuentas del accionista activo: cada socio con su plata.
    // FOR UPDATE OF ap: el candado va sobre la cuenta, no sobre el agricultor.
    const ap = await client.query(
      `SELECT ap.*, f.full_name AS farmer_name
       FROM accounts_payable ap
       LEFT JOIN farmers f ON f.id = ap.farmer_id
       WHERE ap.id = $1 AND ap.accionista_id = $2
       FOR UPDATE OF ap`,
      [req.params.id, accionistaId]
    );
    if (!ap.rows[0]) throw new ApiError(404, "Cuenta por pagar no encontrada para el accionista seleccionado");

    const current = Number(ap.rows[0].balance);
    if (body.amount > current + 0.001) throw new ApiError(409, `El monto supera el saldo pendiente ($${current.toFixed(2)})`);

    const newBalance = Math.max(0, round2(current - body.amount));
    const newStatus = newBalance < 0.01 ? "PAID" : "PARTIAL";

    await client.query(
      "UPDATE accounts_payable SET balance = $2, status = $3 WHERE id = $1",
      [req.params.id, newBalance, newStatus]
    );

    // La categoría del movimiento depende de QUÉ se paga: no todo es a un
    // agricultor. Un servicio de pilado o un traspaso son entre socios.
    const refType = ap.rows[0].reference_type;
    const categoria = categoriaDePagoCxP(ap.rows[0]);
    // La descripción dice a quién se paga, sin repetir "Pago a" si ya lo trae.
    const aQuien = ap.rows[0].farmer_name
      ? `Pago a ${ap.rows[0].farmer_name}`
      : (refType === "pilado_service" ? `Pago servicio de pilado a la matriz — ${ap.rows[0].description ?? ""}`
        : `Pago — ${ap.rows[0].description ?? "cuenta por pagar"}`);

    await client.query(
      `INSERT INTO cash_movements
       (cash_register_id, movement, category, reference_type, reference_id, amount, description, subcategoria, supplier_id)
       VALUES ($1, 'EXPENSE', $2, 'accounts_payable', $3, $4, $5, $6, $7)`,
      [body.cash_register_id, categoria, req.params.id, body.amount,
       (refType === "gasto_credito" ? `Pago a crédito — ${ap.rows[0].description ?? ""}` : aQuien).trim(),
       refType === "gasto_credito" ? ap.rows[0].subcategoria ?? null : null, ap.rows[0].supplier_id ?? null]
    );

    // Si es una deuda entre socios (pilado/traspaso), el abono baja también la
    // POR COBRAR del que cobra y entra a su caja.
    const espejo = await espejarAbonoEnContraparte(client, {
      desde: "payable",
      cuentaId: String(req.params.id),
      monto: body.amount,
      descripcion: `Abono recibido de ${ap.rows[0].farmer_name ?? "accionista"}`,
      medio: await medioDelPago(client, body.cash_register_id)
    });

    return { paid: body.amount, remaining: newBalance, status: newStatus, espejo };
  });

  res.json(result);
}));

// ── Pagar una liquidación completa (varias cuentas de una vez) ───────────────
// Una liquidación con varios pesos genera varias cuentas por pagar. En la
// pantalla se muestran como UNA deuda con su total; aquí un solo pago se
// reparte entre ellas (de la más vieja a la más nueva) y en caja queda UN solo
// movimiento, porque físicamente fue un solo pago.
//
// PAGO HECHO POR OTRO SOCIO (`pagado_por`): p. ej. la Matriz paga a los cosechadores que debe STALYN. La deuda baja
// aquí, el dinero sale de la caja ABIERTA del que pagó (categoría PAGO_POR_SOCIO: no es gasto suyo) y:
//  1) primero se DESCUENTA de lo que el que pagó le debía a este socio por cobros que recibió por él
//     ('cobro_por_socio'): «con esa misma plata» — sin mover más caja; queda en cruces_entre_socios;
//  2) lo que pase de eso queda como deuda nueva de este socio con el que pagó ('pago_por_socio').
// Solo para deudas con terceros (cosechadores, agricultores, proveedores), no entre socios.
// Pago de varias cuentas (también el que hizo OTRO socio): función reutilizable por /payables/pay-group y por el
// cobro con pagos por socio. Va DENTRO de una transacción.
export const pagoGrupoSchema = z.object({
    payable_ids: z.array(z.string().uuid()).min(1),
    cash_register_id: z.string().uuid().optional(),
    amount: z.number().positive().transform(round2),
    pagado_por: z.string().uuid().optional(),
    medio_pago: z.enum(["EFECTIVO", "BANCO"]).optional(),
    // 💬 Comentario de qué se está pagando (pedido del dueño 2026-11-10): queda en la caja y en el aviso al otro socio.
    comentario: z.string().trim().max(200).optional(),
    // 💸 Deuda con Transporte pagada DIRECTO a un acreedor de Transporte (p. ej. REPUESTO LOZANO): no entra a la caja de
    // Transporte; baja lo que Transporte le debe a ese acreedor (dueño 2026-12-04).
    a_acreedor_transporte: z.string().trim().min(1).max(160).optional()
  });
export type PagoGrupo = z.infer<typeof pagoGrupoSchema>;
export async function pagarCuentasEnGrupo(client: PoolClient, req: AuthenticatedRequest, body: PagoGrupo) {

  const auth = req;
  const accionistaId = auth.accionistaId;
  const otroSocio = body.pagado_por && body.pagado_por !== accionistaId ? body.pagado_por : null;
  const coment = body.comentario ? ` · 💬 ${body.comentario}` : "";
    let cajaId: string;
    let pagador: { id: string; name: string; caja_tipo: string } | null = null;
    if (otroSocio) {
      const acc = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [otroSocio])).rows[0];
      if (!acc) throw new ApiError(404, "El socio que pagó no existe o está inactivo.");
      if (auth.user?.role_name !== "ADMINISTRADOR") {
        const acceso = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [auth.user?.id ?? null, otroSocio]);
        if (!acceso.rowCount) throw new ApiError(403, `No tienes acceso a la caja de ${acc.name}: pide al administrador que registre este pago.`);
      }
      const caja = (await client.query(
        "SELECT id, tipo FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [otroSocio]
      )).rows[0];
      if (!caja) throw new ApiError(409, `${acc.name} no tiene la caja abierta: ábrela para registrar el dinero que pagó.`);
      cajaId = caja.id;
      pagador = { id: acc.id, name: acc.name, caja_tipo: caja.tipo };
    } else {
      if (!body.cash_register_id) throw new ApiError(400, "Abre una caja para registrar el pago.");
      await assertCajaDelAccionista(client, body.cash_register_id, accionistaId);
      cajaId = body.cash_register_id;
    }
    // 🏦 El otro socio lo pagó por transferencia y su caja es solo de efectivo: no sale de su gaveta (pagado con banco).
    const pagadorConBanco = !!pagador && pagador.caja_tipo === "EFECTIVO" && body.medio_pago === "BANCO";
    if (!pagadorConBanco) await avisarSobregiro(client, cajaId, body.amount, req);
    const cuentas = await client.query(
      `SELECT ap.*, f.full_name AS farmer_name
       FROM accounts_payable ap
       LEFT JOIN farmers f ON f.id = ap.farmer_id
       WHERE ap.id = ANY($1) AND ap.accionista_id = $2
       ORDER BY ap.created_at ASC
       FOR UPDATE OF ap`,
      [body.payable_ids, accionistaId]
    );
    if (cuentas.rowCount !== body.payable_ids.length) {
      throw new ApiError(404, "Alguna cuenta no existe o es de otro accionista. Refresca la pantalla.");
    }

    const directo = body.a_acreedor_transporte ?? null;
    if (directo && cuentas.rows.some((ap) => ap.reference_type !== "campo_servicio")) {
      throw new ApiError(400, "Pagar directo a un acreedor de Transporte solo vale para lo que se le debe a Transporte y Cosechadora.");
    }
    const pendiente = cuentas.rows.reduce((s, ap) => s + Number(ap.balance), 0);
    if (body.amount > pendiente + 0.001) {
      throw new ApiError(409, `El monto supera el saldo pendiente ($${pendiente.toFixed(2)})`);
    }
    if (pagador) {
      // Deudas con terceros y con Transporte y Cosechadora (el cobro se registra en la caja de Transporte).
      // Las deudas con OTRO socio se pagan desde la caja de quien la debe (o con «Cruzar cuentas»).
      for (const ap of cuentas.rows) {
        if (ap.reference_type !== "campo_servicio" && await buscarCuentaHermana(client, "payable", ap.id)) {
          throw new ApiError(409, "Esa deuda es con otro socio: págala desde la caja de quien la debe o usa «Cruzar cuentas».");
        }
      }
    }

    let restante = body.amount;
    const desglose: Array<{ id: string; monto: number }> = [];
    const espejos: Array<Awaited<ReturnType<typeof espejarAbonoEnContraparte>>> = [];
    for (const ap of cuentas.rows) {
      if (restante <= 0) break;
      const abono = round2(Math.min(restante, Number(ap.balance)));
      const nuevoSaldo = round2(Number(ap.balance) - abono);
      await client.query(
        "UPDATE accounts_payable SET balance = $2, status = $3 WHERE id = $1",
        [ap.id, nuevoSaldo, nuevoSaldo < 0.01 ? "PAID" : "PARTIAL"]
      );
      // Deuda entre socios/Matriz/Transporte: el abono baja también la POR COBRAR
      // del que cobra, entra a su caja y le avisa (antes el pago en grupo no espejaba).
      // (Un pago hecho por otro socio solo cubre deudas con terceros: no hay espejo.)
      if (abono > 0 && directo) {
        desglose.push({ id: ap.id, monto: abono }); // los dos lados en Transporte se registran después (pagarAcreedorDeTransporte)
      } else if (abono > 0 && pagador) {
        desglose.push({ id: ap.id, monto: abono });
        // Deuda con Transporte pagada por otro socio: entra como cobro a la caja de Transporte.
        if (ap.reference_type === "campo_servicio") await espejarPagoATransporte(client, String(ap.id), abono, await medioDelPago(client, cajaId));
      } else if (abono > 0) {
        desglose.push({ id: ap.id, monto: abono });
        espejos.push(await espejarAbonoEnContraparte(client, {
          desde: "payable",
          cuentaId: String(ap.id),
          monto: abono,
          descripcion: `Abono recibido — ${ap.description ?? "cuenta entre accionistas"}${coment}`,
          medio: await medioDelPago(client, cajaId)
        }));
      }
      restante = round2(restante - abono);
    }

    const primera = cuentas.rows[0];
    const aQuien = directo ? `${directo} (por Transporte)` : primera.farmer_name ?? primera.description ?? "proveedor";
    const socio = pagador ? (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "el socio" : null;
    const mov = pagador
      ? await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio)
         VALUES ($1, 'EXPENSE', 'PAGO_POR_SOCIO', 'accounts_payable', $2, $3, $4, $5) RETURNING id`,
        [cajaId, primera.id, body.amount, `Pago por ${socio}: ${aQuien}${coment}`, medioParaCaja(pagador.caja_tipo, body.medio_pago ?? "EFECTIVO")])
      : await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description)
         VALUES ($1, 'EXPENSE', $2, 'accounts_payable', $3, $4, $5) RETURNING id`,
        [cajaId, categoriaDePagoCxP(primera), primera.id, body.amount, `Pago a ${aQuien}${coment}`]);
    if (pagadorConBanco) {
      await registrarPagoConBanco(client, { cajaId, gastoId: String(mov.rows[0].id), monto: body.amount, concepto: `Pago por ${socio}: ${aQuien}${coment}`, userId: req.user?.id ?? null });
    }
    // Desglose: cuánto se abonó a cada cuenta (al anular el pago, TODAS vuelven a deber lo suyo).
    for (const d of desglose) {
      await client.query(
        "INSERT INTO cash_movement_cuentas (cash_movement_id, tabla, cuenta_id, monto) VALUES ($1, 'accounts_payable', $2, $3)",
        [mov.rows[0].id, d.id, d.monto]
      );
    }

    let pagoDirecto: Awaited<ReturnType<typeof pagarAcreedorDeTransporte>> | null = null;
    if (directo) {
      const quien = pagador?.name ?? (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "El socio";
      pagoDirecto = await pagarAcreedorDeTransporte(client, {
        abonos: desglose.map((d) => ({ payableId: d.id, monto: d.monto })), acreedor: directo,
        movimientoId: String(mov.rows[0].id), socio: quien, userId: req.user?.id ?? null
      });
    }

    // Pago hecho por otro socio: primero se descuenta de lo que el que pagó le debía (cobros que recibió por él);
    // lo que pase queda como deuda de este socio con el que pagó.
    let porSocio: { pagador: string; descontado: number; deuda_nueva: number } | null = null;
    if (pagador) {
      const movId = mov.rows[0].id;
      // Primero baja lo que el que pagó le debía a este socio (cualquier deuda entre los dos, la más vieja primero;
      // antes solo los cobros recibidos por él); lo que pase queda como deuda de este socio con el que pagó.
      const { descontado, resto: falta } = await bajarDeudasDe(client, { movimientoId: movId, deudorId: pagador.id, acreedorId: accionistaId!, monto: body.amount });
      await crearDeudaEntreSocios(client, {
        movimientoId: movId, deudorId: accionistaId!, acreedorId: pagador.id, monto: falta,
        descDeudor: `${pagador.name} pagó por ti a ${aQuien}`,
        descAcreedor: `Pagaste por ${socio} a ${aQuien}`
      });
      const detalle = `${descontado > 0 ? ` Se descontaron ${dinero(descontado)} de lo que ${pagador.name} te debía.` : ""}` +
        `${falta > 0.005 ? ` Le debes ${dinero(falta)} a ${pagador.name} (Por Pagar).` : ""}`;
      await notificar(client, {
        accionistaId, tipo: "PAGO",
        titulo: `${pagador.name} pagó por ti`,
        mensaje: `${pagador.name} le pagó ${dinero(body.amount)} a ${aQuien}.${detalle}${coment}`,
        monto: body.amount, referenciaTipo: "cash_movements", referenciaId: movId
      });
      await notificar(client, {
        accionistaId: pagador.id,
        titulo: `Pagaste por ${socio}`,
        mensaje: `Salieron ${dinero(body.amount)} de tu caja para pagarle a ${aQuien} por ${socio}.` +
          `${descontado > 0 ? ` ${dinero(descontado)} se descontaron de lo que le debías a ${socio}.` : ""}` +
          `${falta > 0.005 ? ` ${socio} te debe ${dinero(falta)} (Por Cobrar).` : ""}${coment}`,
        monto: body.amount, referenciaTipo: "cash_movements", referenciaId: movId
      });
      porSocio = { pagador: pagador.name, descontado, deuda_nueva: round2(Math.max(0, falta)) };
    }

    return { paid: body.amount, remaining: round2(pendiente - body.amount), espejos: espejos.filter(Boolean), pago_por_socio: porSocio, pago_directo: pagoDirecto };
}

// ✏️ Corregir el monto de UN abono ya hecho desde «Por pagar · mes a mes» (pedido del dueño 2026-12-02, con la clave
// para corregir): se anula ese pago (la cuenta vuelve a deber) y se registra de nuevo por el monto correcto, con el
// mismo medio y, si su caja sigue abierta, en el mismo día. 0 = solo se anula. Un pago que cubrió varias cuentas a la
// vez no se toca aquí: se corrige en Caja.
cashRouter.post("/payables/:id/corregir-abono", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ movimiento_id: z.string().uuid(), monto: z.number().nonnegative().transform(round2) }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const out = await inTransaction(async (client) => {
    const ap = (await client.query("SELECT id FROM accounts_payable WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [req.params.id, auth.accionistaId])).rows[0];
    if (!ap) throw new ApiError(404, "Esa cuenta por pagar no existe en esta cuenta.");
    const m = (await client.query(
      `SELECT m.id, m.cash_register_id, m.created_at, m.medio, m.amount::float AS amount, m.reversed_at, m.reversal_of
         FROM cash_movements m JOIN cash_registers r ON r.id = m.cash_register_id
        WHERE m.id = $1 AND r.accionista_id = $2`, [body.movimiento_id, auth.accionistaId])).rows[0];
    if (!m) throw new ApiError(404, "Ese abono no está en una caja de esta cuenta (lo pagó otro socio): corrígelo desde su caja.");
    if (m.reversed_at || m.reversal_of) throw new ApiError(409, "Ese abono ya fue anulado. Refresca la pantalla.");
    const cuentas = (await client.query("SELECT tabla, cuenta_id, monto::float AS monto FROM cash_movement_cuentas WHERE cash_movement_id = $1", [m.id])).rows;
    let antes: number;
    if (cuentas.length) {
      if (cuentas.length !== 1 || cuentas[0].tabla !== "accounts_payable" || cuentas[0].cuenta_id !== ap.id) {
        throw new ApiError(409, "Ese pago cubrió varias cuentas a la vez: corrígelo en Caja (anular y volver a pagar).");
      }
      antes = round2(cuentas[0].monto);
    } else {
      const ref = (await client.query("SELECT 1 FROM cash_movements WHERE id = $1 AND reference_type = 'accounts_payable' AND reference_id = $2", [m.id, ap.id])).rowCount;
      if (!ref) throw new ApiError(409, "Ese movimiento no es un abono de esta cuenta.");
      antes = round2(m.amount);
    }
    if (Math.abs(body.monto - antes) < 0.005) return { sin_cambio: true, antes, ahora: antes };
    await anularMovimientoDeCaja(client, { id: m.id, accionistaId: auth.accionistaId, user: auth.user, reason: "Corrección del abono desde Por pagar · mes a mes", mismoDia: true });
    if (body.monto > 0) {
      const saldo = Number((await client.query("SELECT balance FROM accounts_payable WHERE id = $1", [ap.id])).rows[0].balance);
      if (body.monto > saldo + 0.005) throw new ApiError(409, `El abono ($${body.monto.toFixed(2)}) pasa de lo que se le debe ($${saldo.toFixed(2)}).`);
      const caja = (await client.query("SELECT id, status FROM cash_registers WHERE id = $1", [m.cash_register_id])).rows[0];
      const cajaId: string | undefined = caja?.status === "OPEN" ? caja.id
        : (await client.query("SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [auth.accionistaId])).rows[0]?.id;
      if (!cajaId) throw new ApiError(409, "Abre la caja para registrar el abono corregido.");
      if (m.medio) await client.query("SELECT set_config('app.medio_pago', $1, true)", [m.medio]);
      await pagarCuentasEnGrupo(client, auth, {
        payable_ids: [ap.id], cash_register_id: cajaId, amount: body.monto, medio_pago: m.medio === "BANCO" ? "BANCO" : "EFECTIVO",
        comentario: `abono corregido (antes $${antes.toFixed(2)})`
      });
      // Misma caja y su día sigue abierto: el abono corregido queda en el día del original.
      if (cajaId === m.cash_register_id) {
        const dia = new Date(m.created_at).toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
        const abierto = await fechaValidaDeCaja(client, cajaId, dia).then(() => true, () => false);
        if (abierto) {
          await client.query(
            `UPDATE cash_movements SET created_at = $2::timestamptz + interval '2 milliseconds'
              WHERE cash_register_id = $1 AND created_at = now() AND reversal_of IS NULL`, [cajaId, m.created_at]);
        }
      }
    }
    return { sin_cambio: false, antes, ahora: body.monto };
  });
  res.json(out);
}));

// 🤝 Pago EN DOS PARTES (pedido del dueño 2026-12-03: «2015 le transfirió CEYRO y 1000 STALYN»): una parte sale de esta
// caja y la otra la pagó otro socio (`otra_parte`), todo en una sola operación. Cada parte queda como su propio pago.
cashRouter.post("/payables/pay-group", asyncRoute(async (req, res) => {
  const body = pagoGrupoSchema.extend({
    amount: z.number().nonnegative().transform(round2),
    otra_parte: z.object({
      pagado_por: z.string().uuid(),
      amount: z.number().positive().transform(round2),
      medio_pago: z.enum(["EFECTIVO", "BANCO"]).optional()
    }).optional(),
    // 📅 Si el pago fue otro día (dueño 2026-12-10, abono desde «Compra / Gasto»).
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.body);
  const { otra_parte: otra, fecha, ...propia } = body;
  if (!otra && !(propia.amount > 0)) throw new ApiError(400, "Escribe cuánto se paga.");
  if (otra && (otra.pagado_por === (req as AuthenticatedRequest).accionistaId || propia.pagado_por)) {
    throw new ApiError(400, "La otra parte tiene que pagarla OTRO socio.");
  }
  res.json(await inTransaction(async (client) => {
    const fechaMov = propia.cash_register_id ? await fechaValidaDeCaja(client, propia.cash_register_id, fecha) : null;
    // Todo lo que nació en este pago (caja, abono, espejo) pasa al día elegido.
    const fechar = async () => {
      // Lo pagó otro socio (sin caja propia): se fecha lo que salió de SU caja.
      if (!propia.cash_register_id) { await fecharOperacionActual(client, fecha, hoyEc()); return; }
      if (!fechaMov) return;
      const mid = (await client.query(
        "SELECT id FROM cash_movements WHERE cash_register_id = $1 AND created_at = now() AND reversal_of IS NULL ORDER BY id LIMIT 1", [propia.cash_register_id]
      )).rows[0]?.id as string | undefined;
      if (mid) await cambiarFechaDeMovimiento(client, { id: mid, accionistaId: (req as AuthenticatedRequest).accionistaId, fecha: fechaMov, hoy: hoyEc() });
    };
    const r1 = propia.amount > 0 ? await pagarCuentasEnGrupo(client, req as AuthenticatedRequest, propia) : null;
    if (!otra) { await fechar(); return r1; }
    // Cada parte con su medio (el disparador de la caja lo lee de la transacción).
    if (otra.medio_pago) await client.query("SELECT set_config('app.medio_pago', $1, true)", [otra.medio_pago]);
    const r2 = await pagarCuentasEnGrupo(client, req as AuthenticatedRequest, {
      payable_ids: propia.payable_ids, amount: otra.amount, pagado_por: otra.pagado_por, medio_pago: otra.medio_pago, comentario: propia.comentario
    });
    await fechar();
    return { ...r2, paid: round2((r1?.paid ?? 0) + r2.paid), propia: r1, otra_parte: r2 };
  }));
}));

// 🧾 YA ESTABA PAGADO (pedido del dueño 2026-12-03: «fue un pago anterior que aún no se había registrado, no debe bajarse
// de la caja»): la deuda baja sin mover ninguna caja; queda anotado en la cuenta (y en su bitácora). Solo con la clave
// para corregir y solo deudas con terceros (con otro socio se usa «Cruzar cuentas»).
export async function saldarSinCaja(client: PoolClient, o: { accionistaId: string | undefined; payableIds: string[]; monto: number; comentario: string }) {
  const cuentas = (await client.query(
    `SELECT ap.id, ap.balance::float AS balance, ap.reference_type FROM accounts_payable ap
      WHERE ap.id = ANY($1) AND ap.accionista_id = $2 AND ap.status::text <> 'CANCELLED'
      ORDER BY ap.created_at ASC FOR UPDATE`, [o.payableIds, o.accionistaId ?? null]
  )).rows as Array<{ id: string; balance: number; reference_type: string | null }>;
  if (cuentas.length !== o.payableIds.length) throw new ApiError(404, "Alguna cuenta no existe o es de otro accionista. Refresca la pantalla.");
  for (const ap of cuentas) {
    if (await buscarCuentaHermana(client, "payable", ap.id)) throw new ApiError(409, "Esa deuda es con otro socio: usa «Cruzar cuentas».");
  }
  const pendiente = round2(cuentas.reduce((s, ap) => s + ap.balance, 0));
  if (o.monto > pendiente + 0.001) throw new ApiError(409, `El monto supera el saldo pendiente (${dinero(pendiente)})`);
  let resta = o.monto;
  const hechas: Array<{ id: string; monto: number }> = [];
  for (const ap of cuentas) {
    if (resta <= 0.004) break;
    const x = round2(Math.min(resta, ap.balance));
    if (x <= 0) continue;
    const nuevo = round2(ap.balance - x);
    await client.query(
      `UPDATE accounts_payable SET balance = $2, status = $3, description = COALESCE(description, '') || $4 WHERE id = $1`,
      [ap.id, nuevo, nuevo < 0.01 ? "PAID" : "PARTIAL", ` · 🧾 Ya estaba pagado (sin caja) ${dinero(x)}: ${o.comentario}`]
    );
    hechas.push({ id: ap.id, monto: x });
    resta = round2(resta - x);
  }
  return { saldado: o.monto, cuentas: hechas, queda: round2(pendiente - o.monto) };
}
cashRouter.post("/payables/ya-pagado", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({
    payable_ids: z.array(z.string().uuid()).min(1),
    amount: z.number().positive().transform(round2),
    comentario: z.string().trim().min(3, "Escribe cuándo o cómo se pagó (p. ej. «transferencia del 28/11»).").max(200)
  }).parse(req.body);
  res.json(await inTransaction((client) => saldarSinCaja(client, {
    accionistaId: (req as AuthenticatedRequest).accionistaId, payableIds: body.payable_ids, monto: body.amount, comentario: body.comentario
  })));
}));
