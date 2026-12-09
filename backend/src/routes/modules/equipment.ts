import { Router } from "express";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { avisarSobregiro, exigirCajaAbiertaDelAccionista, fecharMovimientosDeCaja, fechaValidaDeCaja } from "../../services/caja.js";
import { etiquetaMaquina, resolverMaquina } from "../../services/maquinas.js";
import { round2 } from "../../utils/rice-formulas.js";
import { hoyEc } from "../../utils/fechas.js";
import { signUploadUrl } from "../../auth/upload-sign.js";
import { consumirRepuestosEnMantenimiento, exigirMatriz, registrarCompraRepuestos } from "./repuestos.js";
import { resolverProveedor } from "../../services/proveedores.js";
import { cuentasMatrizTransporte, registrarGastoTransporte } from "../../services/gasto-transporte.js";
import { registrarPagoConBanco } from "../../services/pagado-con-banco.js";
import { requireAdmin, type AuthenticatedRequest } from "../../auth/require-auth.js";

// Agrega la URL firmada (válida 1 hora) para ver la foto del recibo en un
// <img src> sin exponer el JWT de sesión. receipt_photo_url se guarda como
// "/uploads/equipment/archivo.png"; la firma usa la ruta sin ese prefijo.
function withSignedPhoto<T extends { receipt_photo_url?: string | null }>(row: T) {
  const raw = row.receipt_photo_url ?? null;
  return {
    ...row,
    receipt_photo_signed_url: raw ? signUploadUrl(raw.replace(/^\/uploads\//, "")) : null
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = path.join(__dirname, "../../../uploads/equipment");

// Crear directorio si no existe
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

export const equipmentRouter = Router();

// ── Mantenedores dinámicos del formulario de Mantenimiento ──────────────────
// Áreas, Secciones y Tipos administrables. Los valores se siguen guardando como
// texto en equipment_maintenance, por eso son 100% retrocompatibles.

// GET categorías. Por defecto solo activas (para alimentar los selectores);
// con ?includeInactive=true trae también las desactivadas (para el mantenedor).
equipmentRouter.get("/categories", asyncRoute(async (req, res) => {
  const kind = typeof req.query.kind === "string" ? req.query.kind.toUpperCase() : undefined;
  const includeInactive = req.query.includeInactive === "true" || req.query.includeInactive === "1";
  const params: any[] = [];
  const conds: string[] = [];
  if (!includeInactive) conds.push("activo = true");
  if (kind && ["AREA", "SECTION", "TYPE"].includes(kind)) {
    params.push(kind);
    conds.push(`kind = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const result = await pool.query(
    `SELECT id, kind, nombre, area, activo FROM maintenance_categories
     ${where}
     ORDER BY kind, area NULLS FIRST, nombre`,
    params
  );
  res.json(result.rows);
}));

// PUT renombrar y/o activar-desactivar una categoría.
//  · Renombrar corrige el nombre y lo propaga a TODO el histórico de
//    equipment_maintenance (que guarda area/section/maintenance_type como texto),
//    para que los registros pasados queden consistentes. Todo en una transacción.
//  · activo=false es un soft-delete: deja de aparecer en los selectores del
//    formulario, pero NO borra nada y los reportes antiguos se conservan.
equipmentRouter.put("/categories/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    nombre: z.string().min(1).max(80).optional(),
    activo: z.boolean().optional()
  }).parse(req.body);
  if (body.nombre === undefined && body.activo === undefined) {
    throw new ApiError(400, "Sin cambios.");
  }

  const result = await inTransaction(async (client) => {
    const current = await client.query(
      "SELECT id, kind, nombre, area, activo FROM maintenance_categories WHERE id = $1 FOR UPDATE",
      [req.params.id]
    );
    if (!current.rowCount) throw new ApiError(404, "Categoría no encontrada");
    const cat = current.rows[0] as { kind: "AREA" | "SECTION" | "TYPE"; nombre: string; area: string | null };

    const nuevoNombre = body.nombre?.trim();
    const renombra = nuevoNombre !== undefined && nuevoNombre !== cat.nombre;
    if (nuevoNombre !== undefined && !nuevoNombre) throw new ApiError(400, "El nombre no puede quedar vacío.");

    if (renombra) {
      // Chequear que no choque con otra categoría del mismo tipo (y área).
      const dup = await client.query(
        `SELECT 1 FROM maintenance_categories
         WHERE kind = $1 AND nombre = $2 AND area IS NOT DISTINCT FROM $3 AND id <> $4`,
        [cat.kind, nuevoNombre, cat.area, req.params.id]
      );
      if (dup.rowCount) throw new ApiError(409, `Ya existe una categoría "${nuevoNombre}".`);

      await client.query(
        "UPDATE maintenance_categories SET nombre = $2 WHERE id = $1",
        [req.params.id, nuevoNombre]
      );

      // Propagar el nuevo nombre al histórico de mantenimientos.
      if (cat.kind === "AREA") {
        // Al renombrar un área, también hay que mover sus secciones (columna area)
        // y los registros historicos de esa área.
        await client.query("UPDATE maintenance_categories SET area = $2 WHERE kind = 'SECTION' AND area = $1", [cat.nombre, nuevoNombre]);
        await client.query("UPDATE equipment_maintenance SET area = $2 WHERE area = $1", [cat.nombre, nuevoNombre]);
      } else if (cat.kind === "SECTION") {
        await client.query(
          "UPDATE equipment_maintenance SET section = $2 WHERE section = $1 AND area IS NOT DISTINCT FROM $3",
          [cat.nombre, nuevoNombre, cat.area]
        );
      } else {
        await client.query("UPDATE equipment_maintenance SET maintenance_type = $2 WHERE maintenance_type = $1", [cat.nombre, nuevoNombre]);
      }
    }

    if (body.activo !== undefined) {
      await client.query("UPDATE maintenance_categories SET activo = $2 WHERE id = $1", [req.params.id, body.activo]);
    }

    const updated = await client.query(
      "SELECT id, kind, nombre, area, activo FROM maintenance_categories WHERE id = $1",
      [req.params.id]
    );
    return updated.rows[0];
  });

  res.json(result);
}));

// POST nueva categoría (agregar rápido desde el modal del formulario).
equipmentRouter.post("/categories", asyncRoute(async (req, res) => {
  const body = z.object({
    kind: z.enum(["AREA", "SECTION", "TYPE"]),
    nombre: z.string().min(1).max(80),
    area: z.string().max(40).optional()
  }).parse(req.body);

  const nombre = body.nombre.trim();
  if (!nombre) throw new ApiError(400, "Escribe un nombre.");
  const area = body.kind === "SECTION" ? (body.area?.trim() || "") : null;
  if (body.kind === "SECTION" && !area) {
    throw new ApiError(400, "Para una sección, primero elige el área a la que pertenece.");
  }

  // Insertar si no existe; si ya existe (o estaba inactiva), devolver la fila.
  const inserted = await pool.query(
    `INSERT INTO maintenance_categories (kind, nombre, area)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING id, kind, nombre, area`,
    [body.kind, nombre, area]
  );
  if (inserted.rowCount) { res.status(201).json(inserted.rows[0]); return; }

  // Ya existía: reactivarla por si estaba inactiva y devolverla.
  const existing = await pool.query(
    `UPDATE maintenance_categories SET activo = true
     WHERE kind = $1 AND nombre = $2 AND area IS NOT DISTINCT FROM $3
     RETURNING id, kind, nombre, area`,
    [body.kind, nombre, area]
  );
  res.status(200).json(existing.rows[0] ?? { kind: body.kind, nombre, area });
}));

// DELETE físico (hard delete) de una categoría de mantenimiento. Integridad
// referencial por tipo: se BLOQUEA si ya está en uso en el histórico de
// mantenimientos (equipment_maintenance) o, para un ÁREA, si tiene secciones
// hijas. En ese caso, usar "Desactivar".
equipmentRouter.delete("/categories/:id", requireAdmin, asyncRoute(async (req, res) => {
  const cur = await pool.query(
    "SELECT id, kind, nombre, area FROM maintenance_categories WHERE id = $1",
    [req.params.id]
  );
  if (!cur.rowCount) throw new ApiError(404, "Categoría no encontrada");
  const cat = cur.rows[0] as { kind: "AREA" | "SECTION" | "TYPE"; nombre: string; area: string | null };

  let enUso = false;
  if (cat.kind === "AREA") {
    const usoHist = await pool.query("SELECT 1 FROM equipment_maintenance WHERE area = $1 LIMIT 1", [cat.nombre]);
    const hijos = await pool.query(
      "SELECT 1 FROM maintenance_categories WHERE kind = 'SECTION' AND area = $1 LIMIT 1",
      [cat.nombre]
    );
    enUso = Boolean(usoHist.rowCount || hijos.rowCount);
  } else if (cat.kind === "SECTION") {
    const usoHist = await pool.query(
      "SELECT 1 FROM equipment_maintenance WHERE section = $1 AND area IS NOT DISTINCT FROM $2 LIMIT 1",
      [cat.nombre, cat.area]
    );
    enUso = Boolean(usoHist.rowCount);
  } else {
    const usoHist = await pool.query("SELECT 1 FROM equipment_maintenance WHERE maintenance_type = $1 LIMIT 1", [cat.nombre]);
    enUso = Boolean(usoHist.rowCount);
  }

  if (enUso) {
    throw new ApiError(409, "No se puede eliminar porque ya tiene historiales asociados. Por favor, utilice la opción 'Desactivar'.");
  }
  await pool.query("DELETE FROM maintenance_categories WHERE id = $1", [req.params.id]);
  res.json({ ok: true, id: req.params.id });
}));

// GET todos los equipos (activos o en mantenimiento)
equipmentRouter.get("/", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT * FROM equipment WHERE status != 'FUERA_SERVICIO' ORDER BY type, name`
  );
  res.json(result.rows);
}));

// GET todos los equipos (incluido FUERA_SERVICIO)
equipmentRouter.get("/all", asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT * FROM equipment ORDER BY type, name`
  );
  res.json(result.rows);
}));

// GET detalle de un equipo
equipmentRouter.get("/:id", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT * FROM equipment WHERE id = $1`,
    [req.params.id]
  );
  if (!result.rows[0]) { res.status(404).json({ error: "Equipo no encontrado" }); return; }
  res.json(result.rows[0]);
}));

// POST nuevo equipo
equipmentRouter.post("/", asyncRoute(async (req, res) => {
  const body = z.object({
    name: z.string().min(1),
    type: z.enum(["PILADORA", "SECADORA", "MOTOR", "OTRO"]),
    branch_id: z.string().uuid().optional(),
    status: z.enum(["ACTIVA", "MANTENIMIENTO", "FUERA_SERVICIO"]).default("ACTIVA"),
    code: z.string().optional(),
    brand: z.string().optional(),
    model: z.string().optional(),
    serial: z.string().optional(),
    location: z.string().optional()
  }).parse(req.body);

  const result = await pool.query(
    `INSERT INTO equipment (name, type, branch_id, status, code, brand, model, serial, location)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [body.name, body.type, body.branch_id || null, body.status,
     body.code || null, body.brand || null, body.model || null, body.serial || null, body.location || null]
  );
  res.status(201).json(result.rows[0]);
}));

// PATCH actualizar estado de equipo
equipmentRouter.patch("/:id", asyncRoute(async (req, res) => {
  const body = z.object({
    status: z.enum(["ACTIVA", "MANTENIMIENTO", "FUERA_SERVICIO"]).optional(),
    name: z.string().optional(),
    code: z.string().optional(),
    brand: z.string().optional(),
    model: z.string().optional(),
    serial: z.string().optional(),
    location: z.string().optional()
  }).parse(req.body);

  const updates = [];
  const values: any[] = [];
  let paramCount = 1;

  if (body.status) {
    updates.push(`status = $${paramCount++}`);
    values.push(body.status);
  }
  if (body.name) {
    updates.push(`name = $${paramCount++}`);
    values.push(body.name);
  }
  for (const campo of ["code", "brand", "model", "serial", "location"] as const) {
    if (body[campo] !== undefined) {
      updates.push(`${campo} = $${paramCount++}`);
      values.push(body[campo]);
    }
  }

  if (updates.length === 0) { res.status(400).json({ error: "Sin cambios" }); return; }

  values.push(req.params.id);
  const result = await pool.query(
    `UPDATE equipment SET ${updates.join(", ")} WHERE id = $${paramCount} RETURNING *`,
    values
  );
  res.json(result.rows[0]);
}));

// POST registrar mantenimiento CON foto (base64 en JSON)
equipmentRouter.post("/:id/maintenance", asyncRoute(async (req, res) => {
  const body = z.object({
    // Tipo de mantenimiento dinámico (catálogo maintenance_categories). Se
    // mantiene como texto; los valores clásicos (REPUESTO/PREVENTIVO/…) siguen
    // siendo válidos.
    maintenance_type: z.string().min(1).max(40),
    description: z.string().min(1),
    provider: z.string().optional(),
    invoice_number: z.string().optional(),
    receipt_photo_base64: z.string().optional(), // Base64 encoded image
    amount: z.number().positive(),
    cash_register_id: z.string().uuid().optional(),
    created_by: z.string().uuid().optional(),
    reported_failure: z.string().optional(),
    diagnosis: z.string().optional(),
    work_done: z.string().optional(),
    parts_cost: z.number().nonnegative().optional(),
    labor_cost: z.number().nonnegative().optional(),
    other_cost: z.number().nonnegative().optional(),
    responsible: z.string().optional(),
    next_maintenance_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    status: z.string().optional()
  }).parse(req.body);

  // Aislamiento por accionista: si se va a registrar el gasto en caja, la caja
  // debe pertenecer al accionista ACTIVO y estar abierta. Se valida ANTES de
  // guardar la foto para fallar rapido y no dejar archivos huerfanos en disco.
  // Mismo patron ya validado en sacks.ts (compra de sacos).
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  if (body.cash_register_id) {
    const reg = await pool.query(
      "SELECT id, status FROM cash_registers WHERE id = $1 AND accionista_id = $2",
      [body.cash_register_id, accionistaId]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    await avisarSobregiro(pool, body.cash_register_id, body.amount, req);
  }

  // Guardar foto si se envió
  let photoUrl = null;
  if (body.receipt_photo_base64 && body.receipt_photo_base64.length > 0) {
    try {
      const timestamp = Date.now();
      const filename = `maintenance-${timestamp}.png`;
      const filepath = path.join(uploadsDir, filename);

      // Decodificar base64 a buffer
      const buffer = Buffer.from(body.receipt_photo_base64.split(",")[1] || body.receipt_photo_base64, "base64");

      // Escribir archivo
      fs.writeFileSync(filepath, buffer);
      photoUrl = `/uploads/equipment/${filename}`;
    } catch (e) {
      console.error("Error saving photo:", e);
      // Continuar sin foto si hay error
    }
  }

  const result = await inTransaction(async (client) => {
    // Verificar que equipo existe
    const equip = await client.query(
      "SELECT * FROM equipment WHERE id = $1",
      [req.params.id]
    );
    if (!equip.rows[0]) throw new ApiError(404, "Equipo no encontrado");

    // Crear registro de mantenimiento
    const maintenance = await client.query(
      `INSERT INTO equipment_maintenance
       (equipment_id, maintenance_type, description, provider, invoice_number, receipt_photo_url, amount, created_by,
        reported_failure, diagnosis, work_done, parts_cost, labor_cost, other_cost, responsible, next_maintenance_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, COALESCE($17, 'COMPLETADO'))
       RETURNING *`,
      [
        req.params.id,
        body.maintenance_type,
        body.description,
        body.provider || null,
        body.invoice_number || null,
        photoUrl,
        round2(body.amount),
        body.created_by || null,
        body.reported_failure || null,
        body.diagnosis || null,
        body.work_done || null,
        round2(body.parts_cost ?? 0),
        round2(body.labor_cost ?? 0),
        round2(body.other_cost ?? 0),
        body.responsible || null,
        body.next_maintenance_date || null,
        body.status || null
      ]
    );

    // Si hay caja abierta, registrar movimiento de gasto
    if (body.cash_register_id) {
      await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
         VALUES ($1, 'EXPENSE', 'MANTENIMIENTO_EQUIPO', 'equipment_maintenance', $2, $3, $4, $5)`,
        [
          body.cash_register_id,
          maintenance.rows[0].id,
          round2(body.amount),
          `Mantenimiento ${equip.rows[0].name}: ${body.description}`,
          body.created_by || null
        ]
      );
    }

    return maintenance.rows[0];
  });

  res.status(201).json(withSignedPhoto(result));
}));

// 🚜 Máquinas de Transporte y Cosechadora pagadas con la caja de la Matriz (flujo «Trabajo en un equipo»).
// GET: cuánto le debe hoy la Matriz a Transporte (se descontará del gasto) y cuánto le debe Transporte.
equipmentRouter.get("/transporte/cuentas-matriz", asyncRoute(async (req, res) => {
  await exigirMatriz(req);
  res.json(await cuentasMatrizTransporte(pool, (req as AuthenticatedRequest).accionistaId!));
}));
equipmentRouter.post("/transporte/gasto", asyncRoute(async (req, res) => {
  // La Matriz o un socio (2026-12-08): registrarGastoTransporte valida el tipo y que la caja sea del accionista activo.
  if (!(req as AuthenticatedRequest).accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  const body = z.object({
    cash_register_id: z.string().uuid(),
    // Sin máquina = gasto general de Transporte (diésel, viáticos…) con su `categoria` (pedido del dueño 2026-10-22).
    activo_id: z.string().uuid().optional(),
    categoria: z.string().trim().min(2).max(40).optional(),
    monto: z.number().positive().max(1_000_000).optional(),
    pagado_a: z.string().trim().max(160).optional(),
    maintenance_type: z.enum(["CORRECTIVO", "PREVENTIVO", "REPUESTO"]).default("CORRECTIVO"),
    description: z.string().trim().min(1).max(500),
    provider: z.string().trim().max(160).optional(),
    hecho_por_tipo: z.enum(["PROPIO", "EXTERNO"]).optional(),
    comprado_por: z.string().trim().max(120).optional(),
    invoice_number: z.string().trim().max(80).optional(),
    mano_obra: z.number().nonnegative().max(1_000_000).default(0),
    items: z.array(z.object({
      nombre: z.string().trim().min(1).max(120),
      cantidad: z.number().positive(),
      costo_unitario: z.number().nonnegative(),
      tipo: z.enum(["REPUESTO", "INSUMO"]).optional()
    })).max(40).default([]),
    // 👷 Anticipo a un operador de Transporte (queda como su vale; se descuenta en su nómina).
    anticipo_operador: z.string().trim().min(2).max(120).optional(),
    // 💳 Pagado con el banco / tarjeta de débito de la Matriz (no sale de la gaveta).
    pagado_con_banco: z.boolean().optional(),
    // 🏦 Caja MIXTA (socios): salió del banco de esa caja, no de la gaveta.
    medio_pago: z.enum(["EFECTIVO", "BANCO"]).optional(),
    // Día del gasto, si no es hoy (la hoja de Caja).
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    // 📅 Día en que se hizo el trabajo, si no es el mismo en que se pagó (va a la hoja de vida de la máquina).
    fecha_trabajo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  if (body.fecha_trabajo && body.fecha_trabajo > hoyEc()) throw new ApiError(400, "El trabajo no puede tener fecha futura.");
  const out = await inTransaction(async (client) => {
   const fechaMov = await fechaValidaDeCaja(client, body.cash_register_id, body.fecha);
   const r = await registrarGastoTransporte(client, {
    fecha: fechaMov, fechaTrabajo: body.fecha_trabajo ?? null,
    anticipoOperador: body.anticipo_operador ?? null,
    matrizId: auth.accionistaId!, cashRegisterId: body.cash_register_id, activoId: body.activo_id ?? null, tipo: body.maintenance_type,
    categoria: body.categoria ?? null, monto: body.monto ?? null, pagadoA: body.pagado_a ?? null,
    descripcion: body.description, provider: body.provider, hechoPorTipo: body.hecho_por_tipo ?? null, compradoPor: body.comprado_por,
    manoObra: body.mano_obra, items: body.items, factura: body.invoice_number, userId: auth.user?.id ?? null,
    medio: body.medio_pago ?? null
   });
   if (body.pagado_con_banco) {
     const gasto = (await client.query("SELECT id, description FROM cash_movements WHERE reference_type = 'campo_cxp' AND reference_id = $1", [r.cxp_id])).rows[0];
     if (gasto) await registrarPagoConBanco(client, { cajaId: body.cash_register_id, gastoId: gasto.id, monto: r.total, concepto: String(gasto.description ?? "Gasto de Transporte"), userId: auth.user?.id ?? null });
   }
   if (fechaMov) await fecharMovimientosDeCaja(client, body.cash_register_id, fechaMov);
   return r;
  });
  res.status(201).json(out);
}));

// 🔧 Desde la hoja de Caja (pedido del dueño 2026-11-04): máquina + qué se hizo + monto, sin el formulario completo.
// Sale de la caja y queda en la hoja de vida de esa máquina. Varios repuestos o compra para bodega van por el formulario.
equipmentRouter.post("/planta/gasto", asyncRoute(async (req, res) => {
  await exigirMatriz(req);
  const body = z.object({
    cash_register_id: z.string().uuid(),
    maquina_id: z.string().uuid(),
    clase: z.enum(["REPARACION", "REPUESTO", "MATERIAL"]),
    monto: z.number().positive().max(1_000_000).transform(round2),
    description: z.string().trim().min(2).max(500),
    pagado_con_banco: z.boolean().optional(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    // 📅 Día en que se hizo el trabajo, si no es el mismo en que se pagó (Caja del día).
    fecha_trabajo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).parse(req.body);
  const auth = req as AuthenticatedRequest;
  const accionistaId = auth.accionistaId ?? null;
  const userId = auth.user?.id ?? null;
  const out = await inTransaction(async (client) => {
    await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
    const maquina = await resolverMaquina(client, body.maquina_id);
    const fechaMov = await fechaValidaDeCaja(client, body.cash_register_id, body.fecha);
    if (!body.pagado_con_banco) await avisarSobregiro(client, body.cash_register_id, body.monto, req);
    let movimientoId: string;
    let hojaId: string | null = null;
    if (body.clase === "REPUESTO") {
      const compra = await registrarCompraRepuestos(client, {
        items: [{
          nuevo: { nombre: body.description.slice(0, 120), referencia: null, unidad: "UNIDAD", stock_minimo: 0 },
          cantidad: 1, costo_unitario: body.monto, uso_inmediato: true, maquina_id: maquina.id
        }],
        cashRegisterId: body.cash_register_id, accionistaId, userId, proveedor: null, aCredito: false
      });
      movimientoId = String(compra.cash_movement_id);
    } else {
      const esMaterial = body.clase === "MATERIAL";
      hojaId = (await client.query(
        `INSERT INTO equipment_maintenance (equipment_id, area, section, maintenance_type, description, amount, created_by, labor_cost, parts_cost)
         VALUES (NULL, $1, $2, 'CORRECTIVO', $3, $4, $5, $6, $7) RETURNING id`,
        [maquina.area, maquina.section, body.description, body.monto, userId, esMaterial ? 0 : body.monto, esMaterial ? body.monto : 0]
      )).rows[0].id;
      movimientoId = (await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, maq_activo, area)
         VALUES ($1, 'EXPENSE', 'MANTENIMIENTO_EQUIPO', 'equipment_maintenance', $2, $3, $4, $5, $6, $7) RETURNING id`,
        [body.cash_register_id, hojaId, body.monto, `Mantenimiento ${maquina.area}/${maquina.section}: ${body.description}`.slice(0, 500), userId, maquina.section, maquina.area]
      )).rows[0].id;
    }
    if (body.pagado_con_banco) {
      await registrarPagoConBanco(client, {
        cajaId: body.cash_register_id, gastoId: movimientoId, monto: body.monto, concepto: `${etiquetaMaquina(maquina)}: ${body.description}`, userId
      });
    }
    if (fechaMov) {
      await fecharMovimientosDeCaja(client, body.cash_register_id, fechaMov);
      await client.query(
        `UPDATE equipment_maintenance SET created_at = (SELECT created_at FROM cash_movements WHERE id = $1)
          WHERE id = $2 OR cash_movement_id = $1`,
        [movimientoId, hojaId]
      );
    }
    if (body.fecha_trabajo) {
      if (body.fecha_trabajo > hoyEc()) throw new ApiError(400, "El trabajo no puede tener fecha futura.");
      await client.query("UPDATE equipment_maintenance SET fecha_trabajo = $2 WHERE id = $3 OR cash_movement_id = $1", [movimientoId, body.fecha_trabajo, hojaId]);
    }
    return { maquina: etiquetaMaquina(maquina), total: body.monto, cash_movement_id: movimientoId };
  });
  res.status(201).json(out);
}));

// POST registrar mantenimiento por AREA/SECCION (sin equipo del catalogo)
equipmentRouter.post("/maintenance", asyncRoute(async (req, res) => {
  const body = z.object({
    area: z.string().min(1),
    section: z.string().min(1),
    maintenance_type: z.string().min(1).max(40),
    description: z.string().min(1),
    provider: z.string().optional(),
    invoice_number: z.string().optional(),
    receipt_photo_base64: z.string().optional(),
    // TOTAL que sale de caja: mano de obra + repuestos comprados (los «usados ya»
    // y los «para el inventario»). Sin repuestos comprados = lo pagado por la
    // reparación, como siempre. Puede ser 0 solo con repuestos del stock.
    amount: z.number().nonnegative(),
    cash_register_id: z.string().uuid().optional(),
    created_by: z.string().uuid().optional(),
    maquina: z.string().optional(),
    // Repuestos tomados del inventario de repuestos de planta (Matriz).
    repuestos_usados: z.array(z.object({ repuesto_id: z.string().uuid(), cantidad: z.number().positive() })).optional(),
    // Dinero entregado para rendir cuentas (fondo provisional): el egreso queda
    // «Por Liquidar» y luego se registra el vuelto (💸 Registrar Vuelto).
    es_fondo: z.boolean().optional(),
    responsable: z.string().trim().max(120).optional(),
    // Repuestos COMPRADOS (una factura puede traer piezas para varias máquinas):
    //  · USO: se instalan ya → costo de la reparación, NO entran a bodega. Con
    //    area/section (máquina a la que aplica) su costo va a la hoja de vida de
    //    ESA máquina; sin máquina, a la de esta reparación (general).
    //  · INVENTARIO: se guardan de repuesto → entran al stock como compra de
    //    repuestos (egreso aparte, categoría REPUESTOS). Solo la Matriz.
    repuestos_comprados: z.array(z.object({
      repuesto_id: z.string().uuid().optional(),
      nombre: z.string().trim().min(2).max(120),
      cantidad: z.number().positive(),
      costo_unitario: z.number().nonnegative(),
      destino: z.enum(["USO", "INVENTARIO"]),
      area: z.string().trim().max(80).optional(),
      section: z.string().trim().max(80).optional(),
      // INSUMO = consumible (soldadura, pernos, grasa…): se gasta en este trabajo, nunca entra a bodega.
      tipo: z.enum(["REPUESTO", "INSUMO"]).optional()
    })).max(40).optional(),
    // ── Flujo único «Trabajo en un equipo» (Caja) ──
    // Quién hizo el trabajo: nuestro personal (sin mano de obra; puede haber un pago aparte) o de afuera.
    hecho_por_tipo: z.enum(["PROPIO", "EXTERNO"]).optional(),
    // Quién fue a comprar lo que se compró (informativo, para la hoja de vida).
    comprado_por: z.string().trim().max(120).optional(),
    // Registro del flujo nuevo: se puede guardar con $0 (lo hizo nuestro personal sin comprar nada).
    registro_equipo: z.boolean().optional(),
    // Cómo se pagó: de la caja (por defecto) o a crédito con el proveedor (queda en Por Pagar).
    pago: z.enum(["CAJA", "CREDITO"]).optional(),
    supplier_id: z.string().uuid().optional(),
    proveedor_nombre: z.string().trim().max(160).optional(),
    due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    // Desglose opcional de lo pagado: amount = mano de obra + materiales /
    // consumibles comprados para este trabajo. Queda en la hoja de vida.
    labor_cost: z.number().nonnegative().optional(),
    parts_cost: z.number().nonnegative().optional()
  }).parse(req.body);
  const conDesglose = body.labor_cost !== undefined || body.parts_cost !== undefined;
  const manoObra = round2(body.labor_cost ?? 0);
  const materiales = round2(body.parts_cost ?? 0);
  if (conDesglose && Math.abs(round2(manoObra + materiales) - round2(body.amount)) > 0.01) {
    throw new ApiError(400, "La mano de obra más los materiales debe ser igual al monto total.");
  }
  const esFondo = body.es_fondo === true;
  const comprados = body.repuestos_comprados ?? [];
  const compradosUso = comprados.filter((l) => l.destino === "USO");
  const compradosInv = comprados.filter((l) => l.destino === "INVENTARIO");
  const subtotal = (ls: typeof comprados) => round2(ls.reduce((s, l) => s + l.cantidad * l.costo_unitario, 0));
  const totalUso = subtotal(compradosUso);
  const totalInv = subtotal(compradosInv);
  // Lo de la reparación (mano de obra + usados ya) = total − lo que va a bodega.
  const montoMant = round2(body.amount - totalInv);
  if (totalUso > montoMant + 0.01) throw new ApiError(400, "El total a descontar de caja no cubre los repuestos comprados.");
  // Usados ya en OTRA máquina (no la de esta reparación): su costo va a la hoja de vida de esa máquina.
  const esDeOtraMaquina = (l: (typeof comprados)[number]) =>
    !!(l.area && l.section) && !(l.area === body.area && l.section === body.section);
  const usoOtras = compradosUso.filter(esDeOtraMaquina);
  const usoGeneral = compradosUso.filter((l) => !esDeOtraMaquina(l));
  const totalUsoOtras = subtotal(usoOtras);
  if (compradosInv.length) {
    await exigirMatriz(req);
    if (!body.cash_register_id) throw new ApiError(400, "Los repuestos para el inventario se pagan con la caja abierta.");
    if (compradosInv.some((l) => !(l.costo_unitario > 0))) throw new ApiError(400, "Indica el costo de los repuestos que van al inventario.");
  }
  if (esFondo && !(montoMant > 0)) throw new ApiError(400, "Un fondo a rendir cuentas necesita el monto entregado.");
  if (esFondo && (body.responsable ?? "").trim().length < 2) throw new ApiError(400, "Indica quién recibe el dinero a rendir cuentas.");
  const conRepuestos = (body.repuestos_usados?.length ?? 0) > 0;
  const aCredito = body.pago === "CREDITO";
  if (aCredito && esFondo) throw new ApiError(400, "Un fondo a rendir cuentas no puede ser a crédito.");
  if (aCredito && !(body.supplier_id || (body.proveedor_nombre ?? "").trim().length >= 2)) {
    throw new ApiError(400, "Para dejarlo a crédito escribe o elige el proveedor.");
  }
  // Los insumos se gastan en el trabajo: nunca van a bodega.
  if (comprados.some((l) => l.tipo === "INSUMO" && l.destino === "INVENTARIO")) throw new ApiError(400, "Los insumos se usan en el trabajo: no van a bodega.");
  if (!(montoMant > 0) && !conRepuestos && !(body.registro_equipo && (body.hecho_por_tipo || compradosInv.length))) {
    throw new ApiError(400, compradosInv.length
      ? "Si solo compraste repuestos para guardar (sin reparación), regístralos con la categoría «Repuestos»."
      : "El total a descontar de caja no puede ser $0.00.");
  }
  if (conRepuestos) await exigirMatriz(req);

  // Aislamiento de caja (igual que /:id/maintenance): la caja debe ser del
  // accionista activo y estar abierta. Se valida antes de guardar la foto.
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  if (body.cash_register_id) {
    const reg = await pool.query(
      "SELECT id, status FROM cash_registers WHERE id = $1 AND accionista_id = $2",
      [body.cash_register_id, accionistaId]
    );
    if (!reg.rows[0]) throw new ApiError(404, "Caja no disponible para el accionista activo");
    if (reg.rows[0].status !== "OPEN") throw new ApiError(409, "La caja no esta abierta");
    await avisarSobregiro(pool, body.cash_register_id, body.amount, req);
  }

  let photoUrl = null;
  if (body.receipt_photo_base64 && body.receipt_photo_base64.length > 0) {
    try {
      const timestamp = Date.now();
      const filename = `maintenance-${timestamp}.png`;
      const filepath = path.join(uploadsDir, filename);
      const buffer = Buffer.from(body.receipt_photo_base64.split(",")[1] || body.receipt_photo_base64, "base64");
      fs.writeFileSync(filepath, buffer);
      photoUrl = `/uploads/equipment/${filename}`;
    } catch (e) { console.error("Error saving photo:", e); }
  }

  const result = await inTransaction(async (client) => {
    const maintenance = await client.query(
      `INSERT INTO equipment_maintenance
       (equipment_id, area, section, maquina, maintenance_type, description, provider, invoice_number, receipt_photo_url, amount, created_by, labor_cost, parts_cost)
       VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [body.area, body.section, body.maquina || null, body.maintenance_type, body.description, body.provider || null, body.invoice_number || null, photoUrl,
       round2(Math.max(0, montoMant - totalUsoOtras)), body.created_by || null, manoObra, materiales]
    );
    // Repuestos del inventario: salen del stock y su valor queda en la hoja de
    // vida (repuestos_stock_valor), sin tocar la caja.
    if (conRepuestos) {
      const uso = await consumirRepuestosEnMantenimiento(client, body.repuestos_usados!, {
        maintenanceId: maintenance.rows[0].id,
        motivo: `Mantenimiento ${body.area}/${body.section}${body.maquina ? ` · ${body.maquina}` : ""}`,
        userId: (req as AuthenticatedRequest).user?.id ?? body.created_by ?? null
      });
      const upd = await client.query(
        "UPDATE equipment_maintenance SET repuestos_stock_valor = $2, repuestos_detalle = $3 WHERE id = $1 RETURNING *",
        [maintenance.rows[0].id, uso.valor, uso.detalle]
      );
      maintenance.rows[0] = upd.rows[0];
    }
    // Repuestos comprados: detalle en la hoja de vida y costo separado
    // (parts_cost = los usados ya en ESTA máquina; labor_cost = mano de obra).
    const detalle = (ls: typeof comprados) => ls
      .map((l) => `${Number.isInteger(l.cantidad) ? l.cantidad : l.cantidad.toFixed(2)} ${l.nombre.toUpperCase()} $${round2(l.cantidad * l.costo_unitario).toFixed(2)}`).join(", ");
    const usoRepuestos = usoGeneral.filter((l) => l.tipo !== "INSUMO");
    const usoInsumos = usoGeneral.filter((l) => l.tipo === "INSUMO");
    // Usados ya en otras máquinas, agrupados por máquina (área/sección).
    const porMaquina = new Map<string, { area: string; section: string; lineas: typeof comprados }>();
    for (const l of usoOtras) {
      const k = `${l.area}\u0000${l.section}`;
      const g = porMaquina.get(k) ?? { area: l.area!, section: l.section!, lineas: [] };
      g.lineas.push(l);
      porMaquina.set(k, g);
    }
    if (comprados.length) {
      const texto = [
        usoRepuestos.length ? `Usados ya: ${detalle(usoRepuestos)}` : "",
        usoInsumos.length ? `Insumos: ${detalle(usoInsumos)}` : "",
        ...[...porMaquina.values()].map((g) => `Para ${g.area}/${g.section}: ${detalle(g.lineas)}`),
        compradosInv.length ? `A bodega: ${detalle(compradosInv)}` : ""
      ].filter(Boolean).join(" · ");
      const upd = await client.query(
        "UPDATE equipment_maintenance SET repuestos_comprados = $2, parts_cost = $3, labor_cost = $4 WHERE id = $1 RETURNING *",
        [maintenance.rows[0].id, texto, subtotal(usoGeneral), round2(Math.max(0, montoMant - totalUso))]
      );
      maintenance.rows[0] = upd.rows[0];
    }
    if (body.hecho_por_tipo || body.comprado_por) {
      const upd = await client.query(
        "UPDATE equipment_maintenance SET hecho_por_tipo = $2, comprado_por = $3 WHERE id = $1 RETURNING *",
        [maintenance.rows[0].id, body.hecho_por_tipo ?? null, body.comprado_por?.trim() || null]
      );
      maintenance.rows[0] = upd.rows[0];
    }
    // Hoja de vida de cada máquina con repuestos de esta misma factura: un
    // registro hijo (parent_id) con su parte. Un solo egreso de caja; la suma
    // de los registros = lo pagado. Si se anula el egreso, se anulan todos.
    const hojasDeVida: Array<{ area: string; section: string; monto: number }> = [];
    for (const g of porMaquina.values()) {
      const monto = subtotal(g.lineas);
      await client.query(
        `INSERT INTO equipment_maintenance
           (equipment_id, area, section, maintenance_type, description, provider, invoice_number, receipt_photo_url,
            amount, parts_cost, labor_cost, repuestos_comprados, parent_id, created_by)
         VALUES (NULL, $1, $2, 'REPUESTO', $3, $4, $5, $6, $7, $7, 0, $8, $9, $10)`,
        [g.area, g.section, `Repuestos comprados: ${detalle(g.lineas)} (con mant. ${body.area}/${body.section}: ${body.description})`.slice(0, 1000),
         body.provider || null, body.invoice_number || null, photoUrl, monto, `Usados ya: ${detalle(g.lineas)}`, maintenance.rows[0].id, body.created_by || null]
      );
      hojasDeVida.push({ area: g.area, section: g.section, monto });
    }
    // Repuestos para el inventario: compra de repuestos aparte (entran al stock).
    let compraInventario: { total: number; cash_movement_id: string | null } | null = null;
    if (compradosInv.length) {
      compraInventario = await registrarCompraRepuestos(client, {
        items: compradosInv.map((l) => (l.repuesto_id
          ? { repuesto_id: l.repuesto_id, cantidad: l.cantidad, costo_unitario: l.costo_unitario }
          : { nuevo: { nombre: l.nombre, referencia: null, unidad: "UNIDAD", stock_minimo: 0 }, cantidad: l.cantidad, costo_unitario: l.costo_unitario })),
        cashRegisterId: body.cash_register_id!, accionistaId, userId: (req as AuthenticatedRequest).user?.id ?? body.created_by ?? null,
        proveedor: aCredito ? await resolverProveedor(client, body.supplier_id, body.proveedor_nombre) : null,
        aCredito, dueDate: aCredito ? body.due_date ?? null : null, descripcion: `para bodega · mant. ${body.area}/${body.section}`
      });
    }
    if (body.cash_register_id && montoMant > 0 && aCredito) {
      const proveedor = await resolverProveedor(client, body.supplier_id, body.proveedor_nombre);
      if (!proveedor) throw new ApiError(400, "Para dejarlo a crédito escribe o elige el proveedor.");
      const ap = await client.query(
        `INSERT INTO accounts_payable
           (farmer_id, accionista_id, amount, balance, status, due_date, reference_type, reference_id, description,
            supplier_id, categoria, subcategoria, origen_cash_register_id, created_by)
         VALUES (NULL, $1, $2, $2, 'CONFIRMED', $3, 'gasto_credito', NULL, $4, $5, 'MANTENIMIENTO_EQUIPO', NULL, $6, $7) RETURNING id`,
        [accionistaId, montoMant, body.due_date ?? null,
         `${proveedor.name} — Mantenimiento ${body.area}/${body.section}: ${body.description}`.slice(0, 500), proveedor.id,
         body.cash_register_id, (req as AuthenticatedRequest).user?.id ?? body.created_by ?? null]
      );
      await client.query("UPDATE equipment_maintenance SET payable_id = $2 WHERE id = $1 OR parent_id = $1", [maintenance.rows[0].id, ap.rows[0].id]);
    } else if (body.cash_register_id && montoMant > 0) {
      await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, es_fondo, fondo_estado, responsable)
         VALUES ($1, 'EXPENSE', 'MANTENIMIENTO_EQUIPO', 'equipment_maintenance', $2, $3, $4, $5, $6, $7, $8)`,
        [body.cash_register_id, maintenance.rows[0].id, montoMant,
         `Mantenimiento ${body.area}/${body.section}: ${body.description}${compradosUso.length ? ` · repuestos: ${detalle(compradosUso)}` : ""}${materiales > 0 ? ` · mano de obra $${manoObra.toFixed(2)} + materiales $${materiales.toFixed(2)}` : ""}`.slice(0, 500), body.created_by || null,
         esFondo, esFondo ? "POR_LIQUIDAR" : null, esFondo ? body.responsable!.trim() : null]
      );
    }
    return { ...maintenance.rows[0], compra_inventario: compraInventario, hojas_de_vida: hojasDeVida };
  });

  res.status(201).json(withSignedPhoto(result));
}));

// GET historial de mantenimiento de un equipo
equipmentRouter.get("/:id/maintenance", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT em.*, e.name as equipment_name
     FROM equipment_maintenance em
     JOIN equipment e ON e.id = em.equipment_id
     WHERE em.equipment_id = $1 AND em.status <> 'ANULADO'
     ORDER BY em.created_at DESC
     LIMIT 100`,
    [req.params.id]
  );
  res.json(result.rows.map(withSignedPhoto));
}));

// GET resumen de gastos de mantenimiento (por mes y tipo)
equipmentRouter.get("/:id/maintenance/summary", asyncRoute(async (req, res) => {
  const result = await pool.query(
    `SELECT
       DATE_TRUNC('month', created_at) AS month,
       maintenance_type,
       COUNT(*) AS count,
       SUM(amount) AS total_amount
     FROM equipment_maintenance
     WHERE equipment_id = $1 AND status <> 'ANULADO'
     GROUP BY DATE_TRUNC('month', created_at), maintenance_type
     ORDER BY month DESC, maintenance_type`,
    [req.params.id]
  );

  // Cálculo total
  const totalResult = await pool.query(
    `SELECT COUNT(*) as total_count, SUM(amount) as total_spent
     FROM equipment_maintenance
     WHERE equipment_id = $1 AND status <> 'ANULADO'`,
    [req.params.id]
  );

  res.json({
    by_month_type: result.rows,
    summary: {
      total_maintenance_records: Number(totalResult.rows[0].total_count),
      total_spent: Number(totalResult.rows[0].total_spent || 0)
    }
  });
}));

// GET todos los mantenimientos (vista global)
equipmentRouter.get("/maintenance/all", asyncRoute(async (req, res) => {
  const area = typeof req.query.area === "string" ? req.query.area : undefined;
  const from = typeof req.query.from === "string" ? req.query.from : undefined;
  const to = typeof req.query.to === "string" ? req.query.to : undefined;
  const conds: string[] = ["em.status <> 'ANULADO'"];   // egreso anulado en Caja = fuera de la hoja de vida
  const params: any[] = [];
  if (area) { params.push(area); conds.push(`em.area = $${params.length}`); }
  if (from) { params.push(from); conds.push(`em.created_at >= $${params.length}`); }
  if (to)   { params.push(to);   conds.push(`em.created_at < ($${params.length}::date + 1)`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const result = await pool.query(
    `SELECT em.*, e.name AS equipment_name, e.type AS equipment_type,
            COALESCE(em.area, e.type) AS area_label,
            COALESCE(em.section, e.name) AS section_label
     FROM equipment_maintenance em
     LEFT JOIN equipment e ON e.id = em.equipment_id
     ${where}
     ORDER BY em.created_at DESC
     LIMIT 300`,
    params
  );
  res.json(result.rows.map(withSignedPhoto));
}));

// DELETE equipo (con lógica inteligente)
equipmentRouter.delete("/:id", requireAdmin, asyncRoute(async (req, res) => {
  const equip = await pool.query("SELECT * FROM equipment WHERE id = $1", [req.params.id]);
  if (!equip.rows[0]) { res.status(404).json({ error: "Equipo no encontrado" }); return; }

  const maintenance = await pool.query(
    "SELECT id FROM equipment_maintenance WHERE equipment_id = $1 LIMIT 1",
    [req.params.id]
  );

  if (maintenance.rows.length > 0) {
    // Si hay mantenimiento, cambiar a FUERA_SERVICIO
    const result = await pool.query(
      "UPDATE equipment SET status = 'FUERA_SERVICIO' WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    res.json(result.rows[0]);
  } else {
    // Si no hay mantenimiento, eliminar completamente
    await pool.query("DELETE FROM equipment WHERE id = $1", [req.params.id]);
    res.json({ id: req.params.id, deleted: true });
  }
}));
