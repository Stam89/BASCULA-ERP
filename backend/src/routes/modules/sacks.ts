import { revisarMinimoSaco } from "../../services/sacos-alerta.js";
import { Router } from "express";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { avisarSobregiro, fechaValidaDeCaja, medioParaCaja } from "../../services/caja.js";
import { cambiarFechaDeMovimiento } from "../../services/fecha-movimiento.js";
import { hoyEc } from "../../utils/fechas.js";
import { inTransaction } from "../../db/transaction.js";
import { round2 } from "../../utils/rice-formulas.js";
import { requireAdmin, requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { consumeInventoryFIFO } from "../../services/inventory-consume.js";
import { sacosPorComprar } from "../../services/sacos.js";
import { marcasDelArrozBase } from "../../services/empacado.js";
import { PESO_SACO_GRANDE } from "../../services/reensacado.js";
import {
  altaMarcaOGenerico, desactivarMarcaSinSacos, reactivarMarcaDeSaco, renombrarProducto, tipoRenombrado
} from "../../services/catalogo-productos.js";

export const sacksRouter = Router();

// REGLA DE NEGOCIO: cada catálogo de sacos tiene DUEÑO.
//  · MATRIZ / Planta: su catálogo (accionista_id NULL: marcas, genéricos y
//    subproductos). Es el que usan ventas y producción.
//  · Un SOCIO con proceso propio (envejecido: STALYN) tiene SU catálogo
//    (accionista_id = el socio): lo compra en su Caja y lo consume en su
//    Envejecido. Un socio sin proceso propio (ROVINSON) no maneja sacos.
// Toda ESCRITURA exige que los sacos sean del accionista ACTIVO.
type AmbitoSacos = { accionistaId: string; esMatriz: boolean };

async function ambitoSacos(req: AuthenticatedRequest, opts: { exigirManejo?: boolean } = {}): Promise<AmbitoSacos> {
  const accionistaId = req.accionistaId ?? null;
  if (!accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  const r = await pool.query(
    "SELECT tipo, COALESCE(modulo_envejecido_habilitado, puede_envejecer, false) AS envejece FROM accionistas WHERE id = $1",
    [accionistaId]
  );
  const esMatriz = r.rows[0]?.tipo === "MATRIZ";
  if (opts.exigirManejo !== false && !esMatriz && !r.rows[0]?.envejece) {
    throw new ApiError(403, "Este socio no maneja sacos propios. Los sacos de la planta se registran desde la Matriz.");
  }
  return { accionistaId, esMatriz };
}

/** Condición SQL del catálogo del ámbito (parámetro $n = accionista del socio). */
function condAmbito(a: AmbitoSacos, n: number): { sql: string; params: unknown[] } {
  return a.esMatriz ? { sql: "accionista_id IS NULL", params: [] } : { sql: `accionista_id = $${n}`, params: [a.accionistaId] };
}

/** Rechaza si algún saco no pertenece al catálogo del accionista activo. */
async function assertSacosDelAmbito(client: { query: typeof pool.query }, a: AmbitoSacos, ids: string[]): Promise<void> {
  const unicos = [...new Set(ids)];
  if (!unicos.length) return;
  const c = condAmbito(a, 2);
  const r = await client.query(`SELECT count(*)::int AS n FROM sack_inventory WHERE id = ANY($1::uuid[]) AND ${c.sql}`, [unicos, ...c.params]);
  if (Number(r.rows[0].n) !== unicos.length) {
    throw new ApiError(403, a.esMatriz
      ? "Ese saco no pertenece al inventario de la Matriz."
      : "Ese saco no pertenece a tu catálogo propio de sacos.");
  }
}

// GET tipos de saco con stock. Por defecto: catálogo de la MATRIZ (lo usan
// ventas, producción y el indicador de stock). Con ?propio=1: el catálogo del
// accionista ACTIVO (la Matriz ve el suyo; un socio, solo sus sacos propios).
sacksRouter.get("/", asyncRoute(async (req, res) => {
  const propio = req.query.propio === "1";
  let cond = "accionista_id IS NULL";
  const params: unknown[] = [];
  if (propio) {
    const a = await ambitoSacos(req as AuthenticatedRequest, { exigirManejo: false });
    const c = condAmbito(a, 1);
    cond = c.sql; params.push(...c.params);
  }
  // Orden de catálogo: marcas (por nombre y peso de mayor a menor), luego
  // subproductos y genéricos. `bajo_minimo` alimenta las alertas del Dashboard.
  const result = await pool.query(
    `SELECT *, (stock_minimo > 0 AND stock <= stock_minimo) AS bajo_minimo
     FROM sack_inventory
     WHERE ${cond}
     ORDER BY CASE categoria WHEN 'MARCA' THEN 0 WHEN 'SUBPRODUCTO' THEN 1 ELSE 2 END,
              COALESCE(marca, tipo), peso_lb DESC NULLS LAST, tipo`,
    params
  );
  res.json(result.rows);
}));

// ── CATÁLOGO DE SACOS (Configuración) ──────────────────────────────────────
// Alta de sacos de una MARCA en uno o varios pesos (100/50/25/10 LB) o de un
// saco GENÉRICO "Saco N LB". Una marca nueva se crea también como producto
// empacado (con sus presentaciones) para poder venderla y descontar su saco.
const PESOS_VALIDOS = z.number().positive().max(1000);
sacksRouter.post("/", requireAdmin, asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  const body = z.object({
    categoria: z.enum(["MARCA", "GENERICO", "PROPIO"]).default("MARCA"),
    marca: z.string().trim().max(60).optional(),
    calidad: z.enum(["0.11", "CORRIENTE"]).nullable().optional(),
    pesos: z.array(PESOS_VALIDOS).min(1),
    stock_minimo: z.number().int().nonnegative().default(0),
    precio_compra_default: z.number().nonnegative().default(0),
    precio_venta_cliente: z.number().nonnegative().default(0)
  }).parse(req.body);
  if (body.categoria === "MARCA" && !body.marca) throw new ApiError(400, "Escribe el nombre de la marca.");

  // SOCIO con proceso propio (envejecido): sus sacos NO son marcas de venta ni
  // genéricos de la planta; quedan en SU catálogo con el nombre que les ponga.
  if (!ambito.esMatriz) {
    const nombre = (body.marca ?? "").replace(/\s+/g, " ").trim();
    if (!nombre) throw new ApiError(400, "Escribe el nombre del saco (ej: Saco envejecido).");
    const out = await inTransaction(async (client) => {
      const creados: string[] = [];
      const existentes: string[] = [];
      for (const peso of [...new Set(body.pesos)]) {
        const tipo = `${nombre} ${peso} LB`;
        const prev = await client.query(
          "SELECT id, activo FROM sack_inventory WHERE accionista_id = $1 AND upper(marca) = upper($2) AND peso_lb = $3",
          [ambito.accionistaId, nombre, peso]
        );
        if (prev.rowCount) {
          if (prev.rows[0].activo) { existentes.push(tipo); continue; }
          await client.query(
            `UPDATE sack_inventory SET activo = true, stock_minimo = $2, precio_compra_default = $3, updated_at = now() WHERE id = $1`,
            [prev.rows[0].id, body.stock_minimo, body.precio_compra_default]
          );
          creados.push(`${tipo} (reactivado)`);
          continue;
        }
        await client.query(
          `INSERT INTO sack_inventory (tipo, stock, categoria, marca, peso_lb, stock_minimo, precio_compra_default, accionista_id)
           VALUES ($1, 0, 'PROPIO', $2, $3, $4, $5, $6)`,
          [tipo, nombre, peso, body.stock_minimo, body.precio_compra_default, ambito.accionistaId]
        );
        creados.push(tipo);
      }
      return { creados, existentes };
    });
    res.status(201).json(out);
    return;
  }
  if (body.categoria === "PROPIO") throw new ApiError(400, "La Matriz registra sacos de marca o genéricos.");

  const result = await inTransaction(async (client) => {
    const alta = await altaMarcaOGenerico(client, {
      categoria: body.categoria === "MARCA" ? "MARCA" : "GENERICO",
      marca: body.marca ?? null,
      calidad: body.calidad ?? null,
      pesos: body.pesos,
      stock_minimo: body.stock_minimo,
      precio_compra_default: body.precio_compra_default,
      precio_venta_cliente: body.precio_venta_cliente
    });
    return { creados: alta.creados, existentes: alta.existentes };
  });
  res.status(201).json(result);
}));

// Edita los datos de control de un saco (no su stock: el stock solo cambia con
// compras, ventas y movimientos, para que el kárdex siempre cuadre).
sacksRouter.patch("/:id", requireAdmin, asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  await assertSacosDelAmbito(pool, ambito, [String(req.params.id)]);
  const body = z.object({
    stock_minimo: z.number().int().nonnegative().optional(),
    precio_compra_default: z.number().nonnegative().optional(),
    precio_venta_cliente: z.number().nonnegative().optional(),
    calidad: z.enum(["0.11", "CORRIENTE"]).nullable().optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  const result = await inTransaction(async (client) => {
  const r = await client.query(
    `UPDATE sack_inventory
        SET stock_minimo = COALESCE($2, stock_minimo),
            precio_compra_default = COALESCE($3, precio_compra_default),
            precio_venta_cliente = COALESCE($4, precio_venta_cliente),
            calidad = CASE WHEN $5::boolean THEN $6 ELSE calidad END,
            activo = COALESCE($7, activo),
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [req.params.id, body.stock_minimo ?? null, body.precio_compra_default ?? null, body.precio_venta_cliente ?? null,
     body.calidad !== undefined, body.calidad ?? null, body.activo ?? null]
  );
  if (!r.rowCount) throw new ApiError(404, "Saco no encontrado");
  // Reactivar el saco de una marca la vuelve a activar; desactivar el último la desactiva.
  if (body.activo === true) await reactivarMarcaDeSaco(client, String(req.params.id));
  if (body.activo === false && r.rows[0].categoria === "MARCA" && !r.rows[0].accionista_id) {
    // Solo desactivar: el saco sigue en el catálogo (desactivado) y se puede reactivar.
    const m = await desactivarMarcaSinSacos(client, r.rows[0].product_id ?? null, { permitirBorrar: false });
    return { ...r.rows[0], marca_desactivada: m.desactivada, aviso_marca: m.motivo ?? null };
  }
  return r.rows[0];
  });
  res.json(result);
}));

// Corrige el NOMBRE de un saco. Saco de MARCA (planta): renombra la marca entera
// (producto + todos sus pesos), porque Ventas e Inventario la muestran con ese
// nombre. Saco PROPIO del socio: renombra ese saco en todos sus pesos. Los
// genéricos, de subproducto y usados tienen nombre fijo del sistema (se buscan por él).
sacksRouter.patch("/:id/nombre", requireAdmin, asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  await assertSacosDelAmbito(pool, ambito, [String(req.params.id)]);
  const { nombre } = z.object({ nombre: z.string().trim().min(2).max(60) }).parse(req.body);
  const limpio = nombre.replace(/\s+/g, " ").trim();
  const out = await inTransaction(async (client) => {
    const s = (await client.query("SELECT id, categoria, marca, product_id, accionista_id FROM sack_inventory WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!s) throw new ApiError(404, "Saco no encontrado");
    if (s.categoria === "MARCA" && s.product_id) {
      return await renombrarProducto(client, s.product_id, limpio);
    }
    if (s.categoria === "PROPIO" && s.accionista_id && s.marca) {
      const antes = String(s.marca);
      if (antes === limpio) return { antes, despues: limpio, sacos: 0 };
      const dup = await client.query(
        "SELECT 1 FROM sack_inventory WHERE accionista_id = $1 AND lower(marca) = lower($2) AND lower(marca) <> lower($3) LIMIT 1",
        [s.accionista_id, limpio, antes]
      );
      if (dup.rowCount) throw new ApiError(409, `Ya tienes un saco llamado «${limpio}».`);
      const filas = (await client.query(
        "SELECT id, tipo, peso_lb::float AS peso_lb FROM sack_inventory WHERE accionista_id = $1 AND lower(marca) = lower($2) FOR UPDATE",
        [s.accionista_id, antes]
      )).rows;
      for (const f of filas) {
        await client.query("UPDATE sack_inventory SET marca = $2, tipo = $3, updated_at = now() WHERE id = $1",
          [f.id, limpio, tipoRenombrado(f.tipo, antes, limpio, f.peso_lb)]);
      }
      return { antes, despues: limpio, sacos: filas.length };
    }
    throw new ApiError(400, "Este saco tiene un nombre fijo del sistema (genérico, de subproducto o usado); no se puede renombrar.");
  });
  res.json(out);
}));

// Eliminar: si el saco nunca tuvo movimientos se borra; si tiene historial se
// DESACTIVA (conserva su kárdex y deja de aparecer en compras/ventas).
sacksRouter.delete("/:id", requireAdmin, asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  await assertSacosDelAmbito(pool, ambito, [String(req.params.id)]);
  const result = await inTransaction(async (client) => {
    const s = await client.query("SELECT id, tipo, stock, categoria, product_id, accionista_id FROM sack_inventory WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!s.rowCount) throw new ApiError(404, "Saco no encontrado");
    const movs = await client.query("SELECT 1 FROM sack_movements WHERE sack_id = $1 LIMIT 1", [req.params.id]);
    let resultado: "ELIMINADO" | "DESACTIVADO";
    if (!movs.rowCount && Number(s.rows[0].stock) === 0) {
      await client.query("DELETE FROM sack_inventory WHERE id = $1", [req.params.id]);
      resultado = "ELIMINADO";
    } else {
      await client.query("UPDATE sack_inventory SET activo = false, updated_at = now() WHERE id = $1", [req.params.id]);
      resultado = "DESACTIVADO";
    }
    // Si era el último saco de una marca de la planta, la marca deja de ofrecerse (Ventas, Inventario…).
    const m = s.rows[0].categoria === "MARCA" && !s.rows[0].accionista_id
      ? await desactivarMarcaSinSacos(client, s.rows[0].product_id ?? null)
      : { desactivada: false, marca: undefined, motivo: undefined };
    return { tipo: s.rows[0].tipo, resultado, marca_desactivada: m.desactivada, marca_eliminada: "eliminada" in m ? !!m.eliminada : false, marca: m.marca ?? null, aviso_marca: m.motivo ?? null };
  });
  res.json(result);
}));

// GET movimientos de un tipo de saco
sacksRouter.get("/:id/movements", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT sm.*, si.tipo
     FROM sack_movements sm
     JOIN sack_inventory si ON si.id = sm.sack_id
     WHERE sm.sack_id = $1
     ORDER BY sm.created_at DESC
     LIMIT 50`,
    [req.params.id]
  );
  res.json(result.rows);
}));

// GET sacos por comprar: los que piden los pedidos pendientes (aún sin preparar)
// contra el stock de la Matriz, más los que ya están en negativo. Alerta del
// Dashboard: el vendedor nunca queda bloqueado por falta de sacos.
sacksRouter.get("/por-comprar", asyncRoute(async (_req, res) => {
  const client = await pool.connect();
  try {
    res.json(await sacosPorComprar(client));
  } finally {
    client.release();
  }
}));

// GET todos los movimientos recientes
sacksRouter.get("/movements/recent", asyncRoute(async (req, res) => {
  // Por defecto el kárdex de la Matriz; con ?propio=1 el del accionista activo.
  let cond = "si.accionista_id IS NULL";
  const params: unknown[] = [];
  if (req.query.propio === "1") {
    const a = await ambitoSacos(req as AuthenticatedRequest, { exigirManejo: false });
    if (!a.esMatriz) { cond = "si.accionista_id = $1"; params.push(a.accionistaId); }
  }
  const result = await pool.query(
    `SELECT sm.*, si.tipo
     FROM sack_movements sm
     JOIN sack_inventory si ON si.id = sm.sack_id
     WHERE ${cond}
     ORDER BY sm.created_at DESC
     LIMIT 100`,
    params
  );
  res.json(result.rows);
}));

// POST registrar movimiento (entrada o salida)
sacksRouter.post("/movements", asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  const body = z.object({
    sack_id:  z.string().uuid(),
    movement: z.enum(["ENTRADA", "SALIDA"]),
    cantidad: z.number().int().positive(),
    concepto: z.string().optional(),
    ref_batch: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    await assertSacosDelAmbito(client, ambito, [body.sack_id]);
    // Verificar stock suficiente para salidas
    if (body.movement === "SALIDA") {
      const stock = await client.query(
        "SELECT stock FROM sack_inventory WHERE id = $1 FOR UPDATE",
        [body.sack_id]
      );
      if (Number(stock.rows[0]?.stock ?? 0) < body.cantidad) {
        throw new ApiError(409, `Stock insuficiente. Disponible: ${stock.rows[0]?.stock ?? 0}`);
      }
    }

    // Registrar movimiento
    const mov = await client.query(
      `INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_batch)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [body.sack_id, body.movement, body.cantidad,
       body.concepto ?? null, body.ref_batch ?? null]
    );

    // Actualizar stock
    const delta = body.movement === "ENTRADA" ? body.cantidad : -body.cantidad;
    await client.query(
      "UPDATE sack_inventory SET stock = stock + $2, updated_at = NOW() WHERE id = $1",
      [body.sack_id, delta]
    );
    if (body.movement === "SALIDA") await revisarMinimoSaco(client, body.sack_id, body.cantidad);

    return mov.rows[0];
  });

  res.status(201).json(result);
}));

// PATCH ajuste manual de stock
sacksRouter.patch("/:id/adjust", asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  await assertSacosDelAmbito(pool, ambito, [String(req.params.id)]);
  const body = z.object({ stock: z.number().int().nonnegative(), motivo: z.string().trim().max(200).optional() }).parse(req.body);
  // El ajuste también deja su movimiento en el kárdex (ENTRADA/SALIDA por la diferencia): sin eso, el stock y el kárdex
  // dejaban de cuadrar y no se podía saber quién cambió el stock ni por cuánto.
  const result = await inTransaction(async (client) => {
    const actual = await client.query("SELECT stock FROM sack_inventory WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!actual.rowCount) throw new ApiError(404, "Saco no encontrado");
    const antes = Number(actual.rows[0].stock);
    const delta = body.stock - antes;
    if (delta !== 0) {
      await client.query(
        "INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, $2, $3, $4)",
        [req.params.id, delta > 0 ? "ENTRADA" : "SALIDA", Math.abs(delta), `Ajuste manual: de ${antes} a ${body.stock}${body.motivo ? ` · ${body.motivo}` : ""}`]
      );
    }
    return (await client.query(
      "UPDATE sack_inventory SET stock = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id, body.stock]
    )).rows[0];
  });
  res.json(result);
}));

// PATCH precio de compra por defecto (tarifa de referencia editable). Exclusivo de
// la matriz (los sacos son inventario de la planta). Solo autocompleta la compra;
// el valor sigue siendo editable línea por línea al comprar.
sacksRouter.patch("/:id/precio", requireAdmin, asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  await assertSacosDelAmbito(pool, ambito, [String(req.params.id)]);
  const body = z.object({ precio_compra_default: z.number().nonnegative() }).parse(req.body);
  const result = await pool.query(
    "UPDATE sack_inventory SET precio_compra_default = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
    [req.params.id, body.precio_compra_default]
  );
  if (!result.rowCount) throw new ApiError(404, "Tipo de saco no encontrado");
  res.json(result.rows[0]);
}));

// ── Compra de sacos ATOMICA (inventario + kardex + caja en UNA transaccion) ──
// Reemplaza las dos llamadas separadas del frontend (que ademas usaban una
// categoria invalida). NO modifica /sacks/movements ni /cash/:id/movements.
sacksRouter.post("/purchases", asyncRoute(async (req, res) => {
  // Compra MÚLTIPLE: recibe un array de ítems (varios tipos de saco). Genera UN
  // solo egreso consolidado en caja por el total y actualiza el stock iterando
  // cada ítem. Se acepta el formato antiguo de un solo saco por compatibilidad.
  const raw = req.body ?? {};
  const single = raw.sack_id
    ? [{ sack_id: raw.sack_id, cantidad: raw.cantidad, precio: raw.precio }]
    : undefined;
  const body = z.object({
    items: z.array(z.object({
      sack_id: z.string().uuid(),
      cantidad: z.number().int().positive(),
      precio: z.number().nonnegative()
    })).min(1),
    cash_register_id: z.string().uuid(),
    concepto: z.string().optional(),
    medio_pago: z.enum(["EFECTIVO", "BANCO"]).optional(),
    created_by: z.string().uuid().optional(),
    // 📅 Compra de otro día que recién se reporta (dueño 2026-12-10).
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse({ ...raw, items: raw.items ?? single });

  // Permisos: la compra mueve inventario Y genera egreso de dinero, por eso
  // exige Caja ADEMAS de Inventario/Produccion. El administrador no tiene limite.
  const authReq = req as AuthenticatedRequest;
  const ambito = await ambitoSacos(authReq);
  const user = authReq.user;
  if (!user) throw new ApiError(401, "Sesion requerida");
  const perm = await pool.query(
    `SELECT r.name AS role_name, COALESCE(ua.allowed_modules, '{}') AS mods
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
       LEFT JOIN user_accionistas ua ON ua.user_id = u.id AND ua.accionista_id = $2
      WHERE u.id = $1`,
    [user.id, authReq.accionistaId ?? null]
  );
  const role = perm.rows[0]?.role_name;
  if (role !== "ADMINISTRADOR") {
    const mods: string[] = perm.rows[0]?.mods ?? [];
    const tieneCaja = mods.includes("Caja");
    const tieneInv = mods.includes("Inventario") || mods.includes("Produccion");
    if (!tieneCaja || !tieneInv) {
      throw new ApiError(403, "La compra de sacos requiere permiso de Caja y de Inventario/Produccion en este accionista.");
    }
  }

  const result = await inTransaction(async (client) => {
    // Aislamiento por accionista: la caja debe pertenecer al accionista ACTIVO
    // del usuario (mismo patron que /cash/payables/:id/pay). Sin esto, un usuario
    // podria cargar el egreso a la caja de otro socio.
    const reg = await client.query(
      "SELECT id, status, tipo FROM cash_registers WHERE id = $1 AND accionista_id = $2",
      [body.cash_register_id, authReq.accionistaId ?? null]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    const fechaMov = await fechaValidaDeCaja(client, body.cash_register_id, body.fecha);

    // Solo se compran sacos del catálogo del accionista activo (Matriz o socio).
    await assertSacosDelAmbito(client, ambito, body.items.map((i) => i.sack_id));
    // Paso 1: validar + bloquear cada tipo de saco y calcular el total.
    let total = 0;
    const detalle: string[] = [];
    for (const item of body.items) {
      const sack = await client.query("SELECT id, tipo FROM sack_inventory WHERE id = $1 FOR UPDATE", [item.sack_id]);
      if (!sack.rows[0]) throw new ApiError(404, "Tipo de saco no encontrado");
      total = round2(total + round2(item.cantidad * item.precio));
      detalle.push(`${sack.rows[0].tipo} x${item.cantidad} @ $${item.precio}`);
    }

    // Si el egreso deja la caja en negativo, se avisa antes de escribir nada.
    await avisarSobregiro(client, body.cash_register_id, total, req);

    // Paso 2: UN solo egreso consolidado por el total general. Se crea ANTES de
    // los movimientos de kardex para enlazarlos por ref_batch = id del egreso, de
    // modo que anular esta compra en Caja revierta también el inventario.
    const concepto = body.concepto?.trim()
      || (body.items.length > 1 ? "Compra de múltiples sacos" : `Compra de sacos ${detalle[0]}`);
    const cash = await client.query(
      `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, medio)
       VALUES ($1, 'EXPENSE', 'COMPRA_SACOS', 'sack_purchase', NULL, $2, $3, $4, $5)
       RETURNING id`,
      [body.cash_register_id, total, `${concepto} — ${detalle.join(", ")}`, body.created_by ?? null,
       medioParaCaja(reg.rows[0].tipo, body.medio_pago)]
    );
    const cashId = cash.rows[0].id as string;

    // Paso 3: kardex de ENTRADA (enlazado al egreso) + suma de stock por ítem.
    for (const item of body.items) {
      await client.query(
        `INSERT INTO sack_movements (sack_id, movement, cantidad, concepto, ref_cash_movement)
         VALUES ($1, 'ENTRADA', $2, $3, $4)`,
        [item.sack_id, item.cantidad, `Compra a $${item.precio}/unidad`, cashId]
      );
      await client.query(
        "UPDATE sack_inventory SET stock = stock + $2, updated_at = NOW() WHERE id = $1",
        [item.sack_id, item.cantidad]
      );
    }

    // El egreso y la entrada de sacos pasan juntos al día de la compra.
    if (fechaMov) await cambiarFechaDeMovimiento(client, { id: cashId, accionistaId: authReq.accionistaId, fecha: fechaMov, hoy: hoyEc() });
    return { monto: total, items: body.items.length, detalle, fecha: fechaMov };
  });

  res.status(201).json(result);
}));

// ════════════════════════════════════════════════════════════════════════════
// 📋 CONTEO DE SACOS (pedido del dueño 2026-12-02): se escribe lo que se contó en bodega y cada saco queda en ese
// número, con su movimiento en el kárdex por la diferencia. Devuelve las diferencias (los que se fueron sin anotar).
// ════════════════════════════════════════════════════════════════════════════
sacksRouter.post("/conteo", asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest);
  const body = z.object({
    items: z.array(z.object({ sack_id: z.string().uuid(), contado: z.number().int().nonnegative().max(10000000) })).min(1).max(200),
    nota: z.string().trim().max(200).optional()
  }).parse(req.body);
  const hoy = new Date().toLocaleDateString("es-EC", { timeZone: "America/Guayaquil", day: "2-digit", month: "2-digit", year: "numeric" });
  const result = await inTransaction(async (client) => {
    await assertSacosDelAmbito(client, ambito, body.items.map((i) => i.sack_id));
    const out: Array<{ id: string; tipo: string; antes: number; contado: number; diferencia: number }> = [];
    for (const it of body.items) {
      const s = (await client.query("SELECT id, tipo, stock FROM sack_inventory WHERE id = $1 FOR UPDATE", [it.sack_id])).rows[0];
      if (!s) continue;
      const antes = Number(s.stock);
      const d = round2(it.contado - antes);
      if (d !== 0) {
        await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, $2, $3, $4)",
          [s.id, d > 0 ? "ENTRADA" : "SALIDA", Math.abs(d), `📋 Conteo ${hoy}: había ${antes}, se contaron ${it.contado}${body.nota ? ` · ${body.nota}` : ""}`]);
        await client.query("UPDATE sack_inventory SET stock = $2, updated_at = now() WHERE id = $1", [s.id, it.contado]);
      }
      out.push({ id: s.id, tipo: s.tipo, antes, contado: it.contado, diferencia: d });
    }
    return out;
  });
  res.json({ items: result, cambiados: result.filter((r) => r.diferencia !== 0).length });
}));

// ════════════════════════════════════════════════════════════════════════════
// 📦 EMPACAR ADELANTADO (pedido del dueño 2026-12-02): producción llena bultos de una marca SIN pedido.
//  · Bajan YA los sacos vacíos de esa marca y peso (pueden quedar en negativo: se avisa, no se bloquea).
//  · El arroz base (0.11 / Corriente) del dueño pasa a «bultos llenos» de la marca (sack_weight_lb).
//  · Al preparar el pedido de esa marca y peso, esos bultos salen primero y NO se vuelven a gastar sacos.
// Solo la Matriz (sus sacos de marca); el arroz puede ser de la Matriz o de un socio.
// ════════════════════════════════════════════════════════════════════════════
const CODIGO_BASE: Record<string, string> = { "0.11": "ARROZ-PILADO-011", "CORRIENTE": "ARROZ-PILADO-CORRIENTE" };

sacksRouter.get("/empacados", asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest, { exigirManejo: false });
  const r = await pool.query(
    `SELECT e.id, e.created_at, e.bultos, e.peso_lb::float AS peso_lb, e.qq::float AS qq, e.nota, e.anulado_at, e.sin_sacos,
            s.tipo AS saco, p.name AS marca, a.name AS dueno, u.name AS registrado_por
       FROM empacados_adelantados e
       JOIN sack_inventory s ON s.id = e.sack_id JOIN products p ON p.id = e.product_id
       JOIN accionistas a ON a.id = e.accionista_id LEFT JOIN users u ON u.id = e.created_by
      WHERE ($1::boolean OR e.accionista_id = $2::uuid)
      ORDER BY e.created_at DESC LIMIT 40`,
    [ambito.esMatriz, ambito.accionistaId]
  );
  res.json(r.rows);
}));

sacksRouter.post("/empacar", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const ambito = await ambitoSacos(r);
  if (!ambito.esMatriz) throw new ApiError(403, "El empacado adelantado se anota desde la Matriz (son sus sacos de marca).");
  const body = z.object({
    sack_id: z.string().uuid(),
    bultos: z.number().int().positive().max(100000),
    dueno_id: z.string().uuid().optional(),
    nota: z.string().trim().max(200).optional(),
    // «Ya estaban llenos» (antes del conteo de sacos): pasan a bultos llenos SIN bajar sacos (ya no estaban en el conteo).
    sin_sacos: z.boolean().optional()
  }).parse(req.body);
  const dueno = body.dueno_id ?? ambito.accionistaId;
  const sinSacos = body.sin_sacos === true;
  const result = await inTransaction(async (client) => {
    await assertSacosDelAmbito(client, ambito, [body.sack_id]);
    const s = (await client.query("SELECT * FROM sack_inventory WHERE id = $1 FOR UPDATE", [body.sack_id])).rows[0];
    if (!s) throw new ApiError(404, "Saco no encontrado.");
    if (s.categoria !== "MARCA" || !s.product_id || !CODIGO_BASE[String(s.calidad)]) {
      throw new ApiError(400, `«${s.tipo}» no es un saco de marca con arroz base (0.11 o Corriente): no se puede empacar adelantado.`);
    }
    const peso = Number(s.peso_lb);
    if (!(peso > 0)) throw new ApiError(400, `«${s.tipo}» no tiene peso.`);
    const acc = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [dueno])).rows[0];
    if (!acc) throw new ApiError(404, "El dueño del arroz no existe o está inactivo.");
    const base = (await client.query("SELECT id, name FROM products WHERE code = $1", [CODIGO_BASE[String(s.calidad)]])).rows[0];
    if (!base) throw new ApiError(409, "No encuentro el arroz base de esa marca.");
    const marca = (await client.query("SELECT id, name FROM products WHERE id = $1", [s.product_id])).rows[0];
    const bodega = (await client.query("SELECT id FROM warehouses WHERE type = 'FINISHED_GOODS' ORDER BY name LIMIT 1")).rows[0];
    if (!bodega) throw new ApiError(409, "No está configurada la bodega de producto terminado.");
    const qq = Math.round(body.bultos * peso / 100 * 1000) / 1000;
    const tenia = Number((await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
        WHERE product_id = $1 AND warehouse_id = $2 AND accionista_id = $3 AND ownership = 'OWNED'`,
      [base.id, bodega.id, dueno])).rows[0].q);
    const e = (await client.query(
      `INSERT INTO empacados_adelantados (accionista_id, sack_id, product_id, base_product_id, warehouse_id, bultos, peso_lb, qq, nota, created_by, sin_sacos)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [dueno, s.id, marca.id, base.id, bodega.id, body.bultos, peso, qq, body.nota || null, r.user?.id ?? null, sinSacos])).rows[0];
    const texto = sinSacos
      ? `📦 Ya estaban llenos: ${body.bultos} bultos ${s.tipo} (${acc.name})`
      : `📦 Empacado adelantado: ${body.bultos} bultos ${s.tipo} (${acc.name})`;
    await consumeInventoryFIFO(client, {
      productId: base.id, warehouseId: bodega.id, accionistaId: dueno, quantity: qq,
      referenceType: "empacado_adelantado", referenceId: e.id, createdBy: r.user?.id ?? null, notes: texto, permitirNegativo: true
    });
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id, sack_weight_lb)
       VALUES ($1, $2, 'IN', $3, 'empacado_adelantado', $4, 'OWNED', $5, $6, $7, $8)`,
      [marca.id, bodega.id, qq, e.id, texto, r.user?.id ?? null, dueno, peso]);
    const nuevoStock = sinSacos ? round2(Number(s.stock)) : round2(Number(s.stock) - body.bultos);
    if (!sinSacos) {
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'SALIDA', $2, $3)",
        [s.id, body.bultos, `${texto}${body.nota ? ` · ${body.nota}` : ""} [empacado:${e.id}]`]);
      await client.query("UPDATE sack_inventory SET stock = $2, updated_at = now() WHERE id = $1", [s.id, nuevoStock]);
      await revisarMinimoSaco(client, s.id, body.bultos);
    }
    return {
      id: e.id, saco: s.tipo, marca: marca.name, base: base.name, dueno: acc.name, bultos: body.bultos, qq, sin_sacos: sinSacos,
      sacos_quedan: nuevoStock, base_quedan: Math.round((tenia - qq) * 1000) / 1000
    };
  });
  res.status(201).json(result);
}));

// Anular (se equivocaron): vuelven los sacos y el arroz base, si esos bultos todavía no se vendieron.
sacksRouter.post("/empacar/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const ambito = await ambitoSacos(r);
  if (!ambito.esMatriz) throw new ApiError(403, "Se anula desde la Matriz.");
  const id = z.string().uuid().parse(req.params.id);
  await inTransaction(async (client) => {
    const e = (await client.query("SELECT * FROM empacados_adelantados WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!e) throw new ApiError(404, "Ese empacado no existe.");
    if (e.anulado_at) throw new ApiError(409, "Ese empacado ya estaba anulado.");
    const llenos = Number((await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
        WHERE product_id = $1 AND warehouse_id = $2 AND accionista_id = $3 AND ownership = 'OWNED' AND sack_weight_lb = $4::numeric`,
      [e.product_id, e.warehouse_id, e.accionista_id, e.peso_lb])).rows[0].q);
    if (llenos + 0.0005 < Number(e.qq)) {
      throw new ApiError(409, `Ya no están todos esos bultos llenos (quedan ${llenos.toFixed(2)} QQ de ${Number(e.qq).toFixed(2)}): ya salieron en un pedido.`);
    }
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id,
                                        ownership, notes, created_by, accionista_id, sack_weight_lb)
       SELECT product_id, warehouse_id, lot_id, 'REVERSAL', -quantity, 'empacado_adelantado', reference_id, ownership,
              'Anulado el empacado adelantado', $2, accionista_id, sack_weight_lb
         FROM inventory_movements WHERE reference_type = 'empacado_adelantado' AND reference_id = $1 AND movement <> 'REVERSAL'`,
      [id, r.user?.id ?? null]);
    if (!e.sin_sacos) { // «ya estaban llenos» no bajó sacos: no hay nada que devolver
      const s = (await client.query("SELECT id, tipo, stock FROM sack_inventory WHERE id = $1 FOR UPDATE", [e.sack_id])).rows[0];
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'ENTRADA', $2, $3)",
        [s.id, e.bultos, `Anulado el empacado adelantado de ${e.bultos} bultos ${s.tipo} [empacado:${id}]`]);
      await client.query("UPDATE sack_inventory SET stock = stock + $2, updated_at = now() WHERE id = $1", [s.id, e.bultos]);
    }
    await client.query("UPDATE empacados_adelantados SET anulado_at = now(), anulado_por = $2 WHERE id = $1", [id, r.user?.id ?? null]);
  });
  res.json({ ok: true });
}));

// ════════════════════════════════════════════════════════════════════════════
// 🔁 VOLVER A ENSACAR A MANO (paso 3 del arreglo de pedidos, dueño 2026-12-08: «cuando está en otro saco y se necesita
// armar un pedido se reensaca»). Al preparar un pedido esto pasa solo (services/reensacado.ts); aquí es para hacerlo
// antes, sin pedido: se abren N bultos llenos de una marca y peso del dueño (en la piladora) y ese arroz se llena en otra
// marca o peso del MISMO arroz base, o queda suelto.
//  · Movimientos directos: salen los bultos abiertos, entran los bultos nuevos (con su peso) y lo que sobra entra suelto
//    al arroz base. El total del dueño no cambia.
//  · Bajan los sacos vacíos de la marca nueva (pueden quedar en negativo: se avisa, no se bloquea).
//  · Los sacos abiertos de 50 lb o más vuelven como «Saco Usado (Arrocillo)»; los chicos quedan para la venta por libra.
// Solo la Matriz (sus sacos de marca); el arroz puede ser de la Matriz o de un socio.
// ════════════════════════════════════════════════════════════════════════════
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const CALIDAD_DE_BASE: Record<string, string> = { "ARROZ-PILADO-011": "0.11", "ARROZ-PILADO-CORRIENTE": "CORRIENTE" };
const etiquetaReensacado = (id: string) => `[reensacado-manual:${id}]`;
const bultosTxt = (n: number) => `${n} ${n === 1 ? "bulto" : "bultos"}`;

sacksRouter.get("/reensacados", asyncRoute(async (req, res) => {
  const ambito = await ambitoSacos(req as AuthenticatedRequest, { exigirManejo: false });
  const r = await pool.query(
    `SELECT e.id, e.created_at, e.bultos, e.peso_lb::float AS peso_lb, e.qq::float AS qq, e.nota, e.anulado_at, e.sacos_usados,
            e.destino_bultos, e.destino_peso_lb::float AS destino_peso_lb, e.destino_qq::float AS destino_qq,
            p.name AS marca, dp.name AS destino_marca, b.name AS base, a.name AS dueno
       FROM reensacados_manuales e
       JOIN products p ON p.id = e.product_id
       JOIN products b ON b.id = e.base_product_id
       LEFT JOIN products dp ON dp.id = e.destino_product_id
       JOIN accionistas a ON a.id = e.accionista_id
      WHERE ($1::boolean OR e.accionista_id = $2::uuid)
      ORDER BY e.created_at DESC LIMIT 40`,
    [ambito.esMatriz, ambito.accionistaId]
  );
  res.json(r.rows);
}));

sacksRouter.post("/reensacar", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const ambito = await ambitoSacos(r);
  if (!ambito.esMatriz) throw new ApiError(403, "Se vuelve a ensacar desde la Matriz (son sus sacos de marca).");
  const body = z.object({
    product_id: z.string().uuid(),                 // la marca que se abre
    peso_lb: z.number().positive().max(1000),      // su peso de saco
    bultos: z.number().int().positive().max(100000),
    dueno_id: z.string().uuid().optional(),
    destino_sack_id: z.string().uuid().optional(), // saco de la marca que se llena; sin él, el arroz queda suelto
    nota: z.string().trim().max(200).optional()
  }).parse(req.body);
  const dueno = body.dueno_id ?? ambito.accionistaId;
  const result = await inTransaction(async (client) => {
    const acc = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [dueno])).rows[0];
    if (!acc) throw new ApiError(404, "El dueño del arroz no existe o está inactivo.");
    const marca = (await client.query("SELECT id, name, product_type FROM products WHERE id = $1", [body.product_id])).rows[0];
    if (!marca || marca.product_type !== "PACKAGED_GOOD") throw new ApiError(400, "Elija la marca de los bultos que se abren.");
    let base: { id: string; name: string; code: string } | undefined;
    for (const code of Object.keys(CALIDAD_DE_BASE)) {
      if ((await marcasDelArrozBase(client, code)).includes(String(marca.id))) {
        base = (await client.query("SELECT id, name, code FROM products WHERE code = $1", [code])).rows[0];
        break;
      }
    }
    if (!base) throw new ApiError(400, `«${marca.name}» no es una marca de 0.11 ni de Corriente.`);
    const bodega = (await client.query("SELECT id FROM warehouses WHERE type = 'FINISHED_GOODS' ORDER BY name LIMIT 1")).rows[0];
    if (!bodega) throw new ApiError(409, "No está configurada la bodega de producto terminado.");
    const peso = Number(body.peso_lb);
    const qq = round3((body.bultos * peso) / 100);
    const hay = Number((await client.query(
      `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
        WHERE product_id = $1 AND warehouse_id = $2 AND accionista_id = $3 AND ownership = 'OWNED' AND sack_weight_lb = $4::numeric`,
      [marca.id, bodega.id, dueno, peso])).rows[0].q);
    if (hay + 0.0005 < qq) {
      throw new ApiError(409, `${acc.name} tiene ${Math.max(0, Math.floor((hay * 100) / peso + 1e-6))} bultos de ${marca.name} ${peso} lb en la piladora (${hay.toFixed(2)} QQ): no alcanzan para abrir ${body.bultos}.`);
    }
    // La marca que se llena (opcional): un saco de marca del MISMO arroz.
    let destino: { sackId: string; tipo: string; stock: number; productId: string; marca: string; peso: number; bultos: number; qq: number } | null = null;
    if (body.destino_sack_id) {
      await assertSacosDelAmbito(client, ambito, [body.destino_sack_id]);
      const s = (await client.query("SELECT * FROM sack_inventory WHERE id = $1 FOR UPDATE", [body.destino_sack_id])).rows[0];
      if (!s) throw new ApiError(404, "Saco no encontrado.");
      if (s.categoria !== "MARCA" || !s.product_id || String(s.calidad) !== CALIDAD_DE_BASE[base.code]) {
        throw new ApiError(400, `«${s.tipo}» no es un saco de marca de ${base.name}: no se puede llenar con este arroz.`);
      }
      const pesoD = Number(s.peso_lb);
      if (!(pesoD > 0)) throw new ApiError(400, `«${s.tipo}» no tiene peso.`);
      if (String(s.product_id) === String(marca.id) && pesoD === peso) throw new ApiError(400, "Es la misma marca y el mismo peso: no hay nada que reensacar.");
      const bultosD = Math.floor((qq * 100) / pesoD + 1e-6);
      if (bultosD < 1) throw new ApiError(400, `Con ${qq.toFixed(2)} QQ no se llena ni un saco de ${pesoD} lb.`);
      const m2 = (await client.query("SELECT id, name FROM products WHERE id = $1", [s.product_id])).rows[0];
      destino = { sackId: s.id, tipo: s.tipo, stock: Number(s.stock), productId: String(m2.id), marca: m2.name, peso: pesoD, bultos: bultosD, qq: round3((bultosD * pesoD) / 100) };
    }
    const suelto = round3(qq - (destino?.qq ?? 0));
    const usado = peso >= PESO_SACO_GRANDE ? (await client.query(
      `SELECT id FROM sack_inventory WHERE accionista_id IS NULL AND categoria = 'SUBPRODUCTO' AND tipo ILIKE 'Saco Usado%' AND activo IS NOT FALSE
        ORDER BY tipo LIMIT 1 FOR UPDATE`)).rows[0] : undefined;
    const sacosUsados = usado ? body.bultos : 0;
    const e = (await client.query(
      `INSERT INTO reensacados_manuales (accionista_id, product_id, peso_lb, bultos, qq, base_product_id, warehouse_id, destino_sack_id,
                                         destino_product_id, destino_peso_lb, destino_bultos, destino_qq, sacos_usados, nota, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [dueno, marca.id, peso, body.bultos, qq, base.id, bodega.id, destino?.sackId ?? null, destino?.productId ?? null,
       destino?.peso ?? null, destino?.bultos ?? null, destino?.qq ?? null, sacosUsados, body.nota || null, r.user?.id ?? null])).rows[0];
    const texto = `🔁 Reensacado a mano: ${bultosTxt(body.bultos)} de ${marca.name} ${peso} lb abiertos`
      + (destino ? ` → ${bultosTxt(destino.bultos)} de ${destino.marca} ${destino.peso} lb` : "")
      + (suelto > 0.0005 ? ` · ${suelto.toFixed(2)} QQ quedan sueltos` : "") + ` (${acc.name})${body.nota ? ` · ${body.nota}` : ""}`;
    // 1) Salen los bultos abiertos (con su peso de saco).
    await consumeInventoryFIFO(client, {
      productId: marca.id, warehouseId: bodega.id, accionistaId: dueno, quantity: qq, sackWeightLb: peso,
      referenceType: "reensacado_manual", referenceId: e.id, createdBy: r.user?.id ?? null, notes: texto
    });
    // 2) Entran los bultos nuevos y lo que sobra, suelto.
    if (destino) {
      await client.query(
        `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id, sack_weight_lb)
         VALUES ($1, $2, 'IN', $3, 'reensacado_manual', $4, 'OWNED', $5, $6, $7, $8)`,
        [destino.productId, bodega.id, destino.qq, e.id, texto, r.user?.id ?? null, dueno, destino.peso]);
    }
    if (suelto > 0.0005) {
      await client.query(
        `INSERT INTO inventory_movements (product_id, warehouse_id, movement, quantity, reference_type, reference_id, ownership, notes, created_by, accionista_id)
         VALUES ($1, $2, 'IN', $3, 'reensacado_manual', $4, 'OWNED', $5, $6, $7)`,
        [base.id, bodega.id, suelto, e.id, texto, r.user?.id ?? null, dueno]);
    }
    // 3) Sacos: bajan los vacíos de la marca nueva; los grandes abiertos vuelven como «Saco Usado (Arrocillo)».
    let sacosQuedan: number | null = null;
    if (destino) {
      sacosQuedan = round2(destino.stock - destino.bultos);
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'SALIDA', $2, $3)",
        [destino.sackId, destino.bultos, `${texto} ${etiquetaReensacado(e.id)}`]);
      await client.query("UPDATE sack_inventory SET stock = $2, updated_at = now() WHERE id = $1", [destino.sackId, sacosQuedan]);
      await revisarMinimoSaco(client, destino.sackId, destino.bultos);
    }
    if (usado && sacosUsados > 0) {
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, 'ENTRADA', $2, $3)",
        [usado.id, sacosUsados, `Sacos abiertos · ${texto} ${etiquetaReensacado(e.id)}`]);
      await client.query("UPDATE sack_inventory SET stock = stock + $2, updated_at = now() WHERE id = $1", [usado.id, sacosUsados]);
    }
    return {
      id: e.id, dueno: acc.name, marca: marca.name, peso, bultos: body.bultos, qq, base: base.name, suelto, sacos_usados: sacosUsados,
      destino: destino ? { marca: destino.marca, tipo: destino.tipo, peso: destino.peso, bultos: destino.bultos, qq: destino.qq, sacos_quedan: sacosQuedan } : null
    };
  });
  res.status(201).json(result);
}));

// Anular (se equivocaron): vuelven los bultos abiertos, salen los nuevos y lo suelto, y los sacos quedan como estaban.
// Solo si los bultos nuevos y lo que quedó suelto siguen ahí (si ya salieron en un pedido, no se puede).
sacksRouter.post("/reensacar/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const ambito = await ambitoSacos(r);
  if (!ambito.esMatriz) throw new ApiError(403, "Se anula desde la Matriz.");
  const id = z.string().uuid().parse(req.params.id);
  await inTransaction(async (client) => {
    const e = (await client.query("SELECT * FROM reensacados_manuales WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!e) throw new ApiError(404, "Ese reensacado no existe.");
    if (e.anulado_at) throw new ApiError(409, "Ese reensacado ya estaba anulado.");
    if (e.destino_product_id) {
      const llenos = Number((await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
          WHERE product_id = $1 AND warehouse_id = $2 AND accionista_id = $3 AND ownership = 'OWNED' AND sack_weight_lb = $4::numeric`,
        [e.destino_product_id, e.warehouse_id, e.accionista_id, e.destino_peso_lb])).rows[0].q);
      if (llenos + 0.0005 < Number(e.destino_qq)) {
        throw new ApiError(409, `Ya no están todos los bultos nuevos (quedan ${llenos.toFixed(2)} QQ de ${Number(e.destino_qq).toFixed(2)}): ya salieron en un pedido.`);
      }
    }
    const suelto = round3(Number(e.qq) - Number(e.destino_qq ?? 0));
    if (suelto > 0.0005) {
      const base = Number((await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::float AS q FROM inventory_movements
          WHERE product_id = $1 AND warehouse_id = $2 AND accionista_id = $3 AND ownership = 'OWNED'`,
        [e.base_product_id, e.warehouse_id, e.accionista_id])).rows[0].q);
      if (base + 0.0005 < suelto) {
        throw new ApiError(409, `El arroz que quedó suelto ya se usó (hay ${base.toFixed(2)} QQ y quedaron ${suelto.toFixed(2)} QQ): no se puede anular.`);
      }
    }
    await client.query(
      `INSERT INTO inventory_movements (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id,
                                        ownership, notes, created_by, accionista_id, sack_weight_lb)
       SELECT product_id, warehouse_id, lot_id, 'REVERSAL', -quantity, 'reensacado_manual', reference_id, ownership,
              'Anulado el reensacado a mano', $2, accionista_id, sack_weight_lb
         FROM inventory_movements WHERE reference_type = 'reensacado_manual' AND reference_id = $1 AND movement <> 'REVERSAL'`,
      [id, r.user?.id ?? null]);
    const netos = await client.query(
      `SELECT sack_id, SUM(CASE WHEN movement = 'ENTRADA' THEN cantidad ELSE -cantidad END)::float AS neto
         FROM sack_movements WHERE concepto LIKE $1 GROUP BY sack_id`,
      [`%${etiquetaReensacado(id)}%`]);
    for (const n of netos.rows) {
      const neto = Number(n.neto);
      if (Math.abs(neto) < 0.0005) continue;
      await client.query("INSERT INTO sack_movements (sack_id, movement, cantidad, concepto) VALUES ($1, $2, $3, $4)",
        [n.sack_id, neto > 0 ? "SALIDA" : "ENTRADA", Math.abs(neto), `Anulado el reensacado a mano ${etiquetaReensacado(id)}`]);
      await client.query("UPDATE sack_inventory SET stock = stock - $2, updated_at = now() WHERE id = $1", [n.sack_id, neto]);
    }
    await client.query("UPDATE reensacados_manuales SET anulado_at = now(), anulado_por = $2 WHERE id = $1", [id, r.user?.id ?? null]);
  });
  res.json({ ok: true });
}));
