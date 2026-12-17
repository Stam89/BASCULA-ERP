import { anotarCambio } from "../services/cambios.js";
import type { NextFunction, Request, Response } from "express";
import { pool } from "../db/pool.js";
import type { AuthenticatedRequest } from "../auth/require-auth.js";

// Las columnas extra de auditoría (username, method, path, status_code,
// summary) las crea la migración 20260730_indices_fks_sync_y_auditoria.sql.
// Antes se aseguraban con ALTER TABLE en runtime desde aquí: el DDL pertenece
// a las migraciones, no al middleware.

// Nombre legible de cada recurso (primer segmento de la ruta).
const RESOURCE_LABELS: Record<string, string> = {
  "weighing-tickets": "Ticket de báscula",
  "process-flow": "Secado",
  "processing-batches": "Producción",
  inventory: "Inventario",
  sacks: "Sacos",
  sales: "Venta",
  customers: "Cliente",
  products: "Producto",
  receivable: "Cobro",
  cash: "Caja",
  expenses: "Gasto",
  equipment: "Equipo / Mantenimiento",
  advances: "Anticipo",
  liquidations: "Liquidación",
  fomentos: "Fomento",
  farmers: "Agricultor",
  settings: "Configuración",
  auth: "Usuarios",
  orders: "Pedido",
  "guias-remision": "Guía de remisión",
  purchases: "Compra",
  suppliers: "Proveedor",
  labor: "Nómina",
  "nomina-semanal": "Nómina semanal",
  "admin-payroll": "Sueldo administrativo",
  cuadrilla: "Cuadrilla",
  selection: "Selección",
  campo: "Transporte y Cosechadora",
  prestamos: "Préstamo",
  repuestos: "Repuesto",
  tickets: "Ticket de báscula",
  "saldos-iniciales": "Saldo inicial",
  notificaciones: "Aviso",
  "caja-dia": "Caja del día",
  "entre-socios": "Cuenta entre socios",
  lots: "Lote",
  pilado: "Servicio de pilada",
  cobros: "Cobro de servicio",
  costos: "Costo operativo",
  finance: "Contabilidad",
  reports: "Reporte",
  catalogs: "Catálogo",
  documents: "Documento",
  impresion: "Impresión",
  "resultado-mensual": "Resultado mensual",
  "resumen-diario": "Resumen diario"
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Copia el cuerpo de la petición para la auditoría, quitando lo que no debe
// guardarse: claves y secretos (seguridad) y fotos en base64 (peso). Antes
// new_data quedaba vacío y al investigar un problema no había forma de saber
// QUÉ montos se enviaron (nos pasó con un cierre de producción perdido).
const SENSITIVE_KEY = /password|clave|llave|secret|token|base64/i;
const MAX_STRING = 500;

function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[…]";
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeForAudit(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[oculto]" : sanitizeForAudit(val, depth + 1);
    }
    return out;
  }
  return value;
}

// Registra automáticamente cada escritura exitosa (POST/PUT/DELETE) con el
// usuario que la realizó. Es "fire and forget": auditar nunca debe romper la
// operación ni ralentizar la respuesta.
export function auditMiddleware(req: Request, res: Response, next: NextFunction) {
  const method = req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    next();
    return;
  }

  // Capturar la ruta AQUÍ: dentro de los routers anidados req.path cambia a "/"
  // para cuando dispara el evento finish, así que se calcula al entrar.
  const segment = (req.path.split("/")[1] || "").toLowerCase();
  const originalUrl = req.originalUrl;
  const requestBody = sanitizeForAudit(req.body);

  // Capturar el id del registro creado desde la respuesta JSON (si lo hay).
  let capturedId: string | undefined;
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    try {
      if (body && typeof body === "object") {
        const b = body as Record<string, unknown> & { ticket?: { id?: unknown } };
        const cand = b.id ?? b.ticket?.id;
        if (typeof cand === "string") capturedId = cand;
      }
    } catch (err) {
      // No romper la respuesta por no poder capturar el id para auditoría; se
      // deja un aviso de bajo nivel para no perder el rastro por completo.
      console.warn("[audit] No se pudo capturar el id de la entidad:", err instanceof Error ? err.message : err);
    }
    return originalJson(body);
  };

  res.on("finish", () => {
    const user = (req as AuthenticatedRequest).user;
    if (!user) return; // sin usuario identificado (p.ej. sync de la app Android)
    const denegado = res.statusCode === 403; // intentó algo sin permiso: es justo lo que hay que poder revisar
    if (res.statusCode >= 400 && !denegado) return; // solo acciones exitosas
    if (!segment || segment === "audit") return;
    // Renovar la sesión no es una acción de nadie: pasa sola y tapaba lo demás (180 de 248 filas en un día).
    if (segment === "auth" && originalUrl.split("?")[0].endsWith("/refresh")) return;
    if (res.locals.envioRepetido) return; // reintento de algo ya guardado: no pasó nada nuevo

    // 🔄 Los demás equipos se enteran de que algo cambió (leer avisos o ver una vista previa no cambia nada).
    if (!denegado && segment !== "notificaciones" && !/preview|simular/.test(originalUrl)) anotarCambio(req.get("x-equipo"));

    const label = RESOURCE_LABELS[segment] || segment;
    const verb = method === "POST" ? "Creó" : method === "PUT" ? "Actualizó" : method === "DELETE" ? "Eliminó" : "Modificó";
    const summary = denegado ? `Sin permiso · ${label}` : (typeof res.locals.auditCorreccion === "string" && res.locals.auditCorreccion) || (typeof res.locals.auditResumen === "string" && res.locals.auditResumen) || `${verb} · ${label}`;
    const action = denegado ? "DENEGADO" : method === "POST" ? "CREAR" : method === "PUT" ? "ACTUALIZAR" : method === "DELETE" ? "ELIMINAR" : "MODIFICAR";
    const recordId = capturedId && UUID_RE.test(capturedId) ? capturedId : null;

    pool.query(
      `INSERT INTO audit_logs (user_id, username, action, table_name, record_id, method, path, status_code, summary, new_data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [user.id, user.name || user.username, action, segment, recordId, method, originalUrl, res.statusCode, summary, JSON.stringify(requestBody ?? null)]
    ).catch(() => {
      // Nunca propagar errores de auditoría.
    });
  });

  next();
}
