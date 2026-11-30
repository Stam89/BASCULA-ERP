import fs from "fs";
import { rutaDeFoto } from "../../services/ticket-fotos.js";
import crypto from "crypto";
import { Router } from "express";
import { z } from "zod";
import { inTransaction } from "../../db/transaction.js";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { exigirEscrituraEn, exigirLecturaEn, requireAdmin, requireAuth, resolveAccionista, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { exigirCajaAbiertaDelAccionista } from "../../services/caja.js";
import { dentroDelCorteSql, fechaTicketSql, leerCorteBascula, numeroTicketSql } from "../../services/bascula-corte.js";
import { calculateNetWeight, calculateQuintals, round2 } from "../../utils/rice-formulas.js";
import { nextCode } from "../../utils/codes.js";
import { nextSequentialLotCode } from "../../utils/lot-code.js";
import { createLotProcessReport } from "../../utils/process-reports.js";
import { dispararFleteInternoBascula } from "../../services/campo-flete-bascula.js";
import { regresarTicketABascula } from "../../services/regresar-ticket.js";
import { getMatrizId } from "../../services/matriz.js";
import { env } from "../../config/env.js";
import { basculaTicketStableKey, canonicalBasculaTicketNumber } from "../../utils/bascula-ticket-identity.js";
import { agricultorPorNombre, nombreNormalSql, vincularTicketsPendientesSeguro } from "../../services/agricultor-nombres.js";
import { aplicarCambioBascula, descartarCambioBascula, listarCambiosBascula } from "../../services/cambio-bascula.js";
import { buildManualBasculaPayload, esSerieEmergencia, formatBasculaTicketNumber, SERIE_EMERGENCIA, siguienteEmergencia } from "../../utils/manual-bascula-ticket.js";
import { fechaDeTicket, hoyEc } from "../../utils/fechas.js";
import { vieneDeInternet } from "../../utils/red-local.js";
import { anotarCambioTablet, cambiosTabletDeTicket, cambiosTabletPorRevisar, marcarCambioTabletVisto, versionGuardada, type VersionTicket } from "../../services/tablet-cambios.js";

export const mobileTicketsRouter = Router();

// UUID determinístico (estilo v5) a partir de una clave estable, para que el
// mismo ticket de la app (mismo número) siempre mapee al mismo registro.
function stableUuid(key: string): string {
  const h = crypto.createHash("sha1").update(`bascula:${key}`).digest("hex");
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Homologación de nombres: la app EXTERNA de báscula manda el nombre tal cual lo
// escribió el balancero (con typos: "AIDITA" por "AIDITHA"). NO creamos agricultores
// automáticamente. Resolvemos así:
//   1) coincidencia exacta en farmers.full_name  → ese agricultor
//   2) coincidencia en agricultor_alias          → el agricultor oficial mapeado
//   3) nada                                       → null (ticket "Pendiente de Vincular")
async function resolveFarmerHomologado(
  name: string
): Promise<{ id: string; accionista_id: string | null } | null> {
  const clean = (name ?? "").trim();
  if (clean.length < 2) return null;
  // Primero sin tildes / mayúsculas / espacios dobles («JESÚS GUERRERO» = «JESUS GUERRERO»), si hay UN solo agricultor.
  const normal = await agricultorPorNombre(pool, clean);
  if (normal) return normal;
  const exact = await pool.query(
    "SELECT id, accionista_id FROM farmers WHERE lower(trim(full_name)) = lower(trim($1)) ORDER BY created_at ASC LIMIT 1",
    [clean]
  );
  if (exact.rowCount) return exact.rows[0];
  const alias = await pool.query(
    `SELECT f.id, f.accionista_id
       FROM agricultor_alias a
       JOIN farmers f ON f.id = a.agricultor_id
      WHERE lower(trim(a.alias_nombre)) = lower(trim($1))
      LIMIT 1`,
    [clean]
  );
  if (alias.rowCount) return alias.rows[0];
  return null;
}

// Formato NATIVO de la app de báscula (com.example.bascula).
// passthrough: conserva tal cual cualquier campo extra que mande la app
// (bajadaX, fechaPago, plazo…) para no perder información en raw_payload.
const basculaTicketSchema = z.object({
  numeroTicket: z.union([z.string(), z.number()]).transform((v) => String(v)),
  modo: z.string().optional().default("principal"),
  cliente: z.string().optional().default(""),
  placa: z.string().optional(),
  fecha: z.string().optional(),
  calidad: z.string().optional(), // tipo de arroz: "GRANO 0.11" | "CORRIENTE"
  calificacion: z.coerce.number().nonnegative().default(0),
  pesoBruto: z.coerce.number().nonnegative().default(0),
  pesoTara: z.coerce.number().nonnegative().default(0),
  pesoNeto: z.coerce.number().optional(),
  totalQQ: z.coerce.number().optional(),
  valorPagar: z.union([z.string(), z.number()]).optional(),
  actualizadoEn: z.coerce.number().optional(),
  actualizadoPor: z.string().optional()
}).passthrough();

// La calidad que manda la báscula ("GRANO 0.11" / "CORRIENTE") define el tipo
// de arroz del lote.
export function riceTypeFromCalidad(calidad: string | null | undefined): "0.11" | "CORRIENTE" {
  return (calidad ?? "").includes("0.11") ? "0.11" : "CORRIENTE";
}

const basculaImportSchema = z.object({
  deviceId: z.string().optional().default("bascula-app"),
  tickets: z.array(basculaTicketSchema).min(1)
});

const manualTicketSchema = z.object({
  // «recuperar» = el ticket se hizo en la tablet y no llegó (se escribe su número);
  // «nuevo» = la tablet no se usó: el número sale solo de la serie de emergencia (se ignora ticket_number).
  modo: z.enum(["recuperar", "nuevo"]).optional().default("recuperar"),
  ticket_number: z.coerce.number().int().positive().max(999_999_999).optional(),
  farmer_id: z.string().uuid(),
  operation_type: z.enum(["COMPRA", "SECADO", "SECADO_PILADO", "PILADO"]),
  rice_type: z.enum(["0.11", "CORRIENTE"]),
  bajada_x: z.string().trim().max(100).optional().default(""),
  plate: z.string().trim().min(5, "La placa debe tener al menos 5 caracteres.").max(20),
  term_days: z.coerce.number().int().nonnegative().max(3650).optional(),
  payment_date: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal("")]).optional(),
  gross_weight: z.coerce.number().positive("El peso bruto debe ser mayor que cero."),
  tare_weight: z.coerce.number().positive("La tara debe ser mayor que cero."),
  qualification: z.coerce.number().positive("La calificación debe ser mayor que cero."),
  humidity: z.coerce.number().min(0).max(99.9).optional(),
  impurity: z.coerce.number().min(0).max(99.9).optional()
}).refine((data) => data.gross_weight > data.tare_weight, {
  path: ["tare_weight"],
  message: "La tara debe ser menor que el peso bruto."
});

const ticketSchema = z.object({
  id: z.string().uuid(),
  farmerId: z.string().uuid().optional().nullable(),
  farmerName: z.string().optional(),
  agricultor: z.string().optional(),
  grossWeight: z.number().nonnegative(),
  tareWeight: z.number().nonnegative(),
  netWeight: z.number().optional(),
  qualification: z.number().nonnegative(),
  quintals: z.number().optional(),
  printCount: z.number().int().nonnegative().default(0),
  isLocked: z.boolean().default(false),
  isSynced: z.boolean().optional(),
  pricePerQuintal: z.number().nonnegative().default(0),
  grossPayable: z.number().nonnegative().default(0),
  advancesDiscount: z.number().nonnegative().default(0),
  netPayable: z.number().nonnegative().default(0),
  liquidatedAt: z.number().int().nonnegative().optional().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative()
});

const syncSchema = z.object({
  deviceId: z.string().optional().default(""),
  tickets: z.array(ticketSchema).min(1)
});

const liquidationSchema = z.object({
  precioQQ: z.number().nonnegative(),
  cash_register_id: z.string().uuid().optional(),
  created_by: z.string().uuid().optional()
});

type LiquidationResult = {
  ticketId: string;
  farmerId: string;
  quintals: number;
  pricePerQuintal: number;
  grossPayable: number;
  pendingAdvancesTotal: number;
  advancesDiscount: number;
  netPayable: number;
  appliedAdvances: Array<{ advanceId: string; amountApplied: number; remainingBalance: number }>;
  accountsPayableId: string | null;
  cashMovementId: string | null;
};

// Un ticket de la báscula se paga UNA sola vez y por un solo camino: o se liquida al agricultor, o
// entra como materia prima. Sin esta guardia un doble clic (o dos pantallas a la vez) volvía a
// pagarle al agricultor, y un ticket ya liquidado podía ingresar también al inventario.
export function exigirTicketSinPagar(row: { liquidated_at?: unknown; weighing_ticket_id?: unknown }, para: "liquidar" | "ingresar"): void {
  if (row.liquidated_at) throw new ApiError(409, "Este ticket ya fue liquidado: no se puede volver a " + (para === "liquidar" ? "liquidar" : "ingresar") + ".");
  if (row.weighing_ticket_id) throw new ApiError(409, para === "liquidar" ? "Este ticket ya ingresó como materia prima: no se puede liquidar." : "Este ticket ya ingresó como materia prima.");
}

async function previewLiquidacionTicket(ticketId: string, precioQQ: number): Promise<LiquidationResult> {
  const ticket = await pool.query(
    "SELECT * FROM mobile_synced_tickets WHERE id = $1",
    [ticketId]
  );
  if (!ticket.rowCount) throw new ApiError(404, "Ticket no encontrado");

  const row = ticket.rows[0];
  exigirTicketSinPagar(row, "liquidar");
  if (!row.farmer_id) throw new ApiError(400, "El ticket no tiene agricultor vinculado");

  const quintals = Number(row.quintals);
  if (quintals <= 0) throw new ApiError(400, "El ticket debe tener QQ calculados");

  const grossPayable = round2(quintals * precioQQ);
  const advances = await pool.query(
    `SELECT COALESCE(SUM(balance), 0) AS total
     FROM farmer_advances
     WHERE farmer_id = $1 AND accionista_id = $2 AND status IN ('CONFIRMED', 'PARTIAL') AND balance > 0`,
    [row.farmer_id, row.accionista_id]
  );
  const pendingAdvancesTotal = round2(Number(advances.rows[0].total));
  const advancesDiscount = round2(Math.min(grossPayable, pendingAdvancesTotal));
  const netPayable = round2(grossPayable - advancesDiscount);

  return {
    ticketId,
    farmerId: row.farmer_id,
    quintals,
    pricePerQuintal: precioQQ,
    grossPayable,
    pendingAdvancesTotal,
    advancesDiscount,
    netPayable,
    appliedAdvances: [],
    accountsPayableId: null,
    cashMovementId: null
  };
}

export async function procesarLiquidacionTicket(
  ticketId: string,
  precioQQ: number,
  cashRegisterId?: string,
  createdBy?: string
): Promise<LiquidationResult> {
  return inTransaction(async (client) => {
    const ticket = await client.query(
      "SELECT * FROM mobile_synced_tickets WHERE id = $1 FOR UPDATE",
      [ticketId]
    );
    if (!ticket.rowCount) throw new ApiError(404, "Ticket no encontrado");

    const row = ticket.rows[0];
    exigirTicketSinPagar(row, "liquidar");
    if (!row.farmer_id) throw new ApiError(400, "El ticket no tiene agricultor vinculado");

    const quintals = Number(row.quintals);
    if (quintals <= 0) throw new ApiError(400, "El ticket debe tener QQ calculados");

    const grossPayable = round2(quintals * precioQQ);
    let remainingDiscount = grossPayable;
    let advancesDiscount = 0;
    let pendingAdvancesTotal = 0;
    const appliedAdvances: LiquidationResult["appliedAdvances"] = [];

    const advances = await client.query(
      `SELECT *
       FROM farmer_advances
       WHERE farmer_id = $1 AND accionista_id = $2 AND status IN ('CONFIRMED', 'PARTIAL') AND balance > 0
       ORDER BY issued_at ASC
       FOR UPDATE`,
      [row.farmer_id, row.accionista_id]
    );

    for (const advance of advances.rows) {
      pendingAdvancesTotal = round2(pendingAdvancesTotal + Number(advance.balance));
      if (remainingDiscount <= 0) continue;

      const applied = round2(Math.min(Number(advance.balance), remainingDiscount));
      const newBalance = round2(Number(advance.balance) - applied);
      const newStatus = newBalance <= 0 ? "PAID" : "PARTIAL";

      await client.query(
        "UPDATE farmer_advances SET balance = $2, status = $3 WHERE id = $1",
        [advance.id, newBalance, newStatus]
      );
      await client.query(
        `INSERT INTO mobile_advance_applications (advance_id, ticket_id, amount_applied)
         VALUES ($1, $2, $3)`,
        [advance.id, ticketId, applied]
      );

      advancesDiscount = round2(advancesDiscount + applied);
      remainingDiscount = round2(remainingDiscount - applied);
      appliedAdvances.push({
        advanceId: advance.id,
        amountApplied: applied,
        remainingBalance: newBalance
      });
    }

    const netPayable = round2(grossPayable - advancesDiscount);
    const payable = netPayable > 0
      ? await client.query(
        `INSERT INTO accounts_payable (farmer_id, amount, balance, status, accionista_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [row.farmer_id, netPayable, cashRegisterId ? 0 : netPayable, cashRegisterId ? "PAID" : "CONFIRMED", row.accionista_id]
      )
      : null;

    let cashMovementId: string | null = null;
    if (cashRegisterId && netPayable > 0) {
      await client.query(
        `INSERT INTO payments_made (payable_id, cash_register_id, amount, created_by)
         VALUES ($1, $2, $3, $4)`,
        [payable?.rows[0].id, cashRegisterId, netPayable, createdBy]
      );
      const movement = await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by)
         VALUES ($1, 'EXPENSE', 'LIQUIDACION_AGRICULTOR', 'mobile_synced_tickets', $2, $3, $4, $5)
         RETURNING id`,
        [cashRegisterId, ticketId, netPayable, "Pago neto por liquidacion de ticket", createdBy]
      );
      cashMovementId = movement.rows[0].id;
    }

    await client.query(
      `UPDATE mobile_synced_tickets
       SET price_per_quintal = $2,
           gross_payable = $3,
           advances_discount = $4,
           net_payable = $5,
           is_locked = true,
           liquidated_at = now(),
           synced_at = now()
       WHERE id = $1`,
      [ticketId, precioQQ, grossPayable, advancesDiscount, netPayable]
    );

    return {
      ticketId,
      farmerId: row.farmer_id,
      quintals,
      pricePerQuintal: precioQQ,
      grossPayable,
      pendingAdvancesTotal: round2(pendingAdvancesTotal),
      advancesDiscount,
      netPayable,
      appliedAdvances,
      accountsPayableId: payable?.rows[0].id ?? null,
      cashMovementId
    };
  });
}

// Lista los tickets sincronizados/importados de la báscula (para la vista web).
// La báscula es compartida por los accionistas: un pesaje todavía no es de
// nadie, por eso NO se filtra por accionista. El dueño se decide al crear el
// lote (ahí se elige qué accionista compra). Filtrarlos aquí escondía tickets.
mobileTicketsRouter.get("/", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (req, res) => {
  const q = z.object({ status: z.enum(["pending", "liquidated"]).optional() }).parse(req.query);
  // Antes de listar: los pendientes cuyo nombre ya existe (p. ej. el agricultor se registró después en Fomentos)
  // se enlazan solos. Solo si hay UN agricultor con ese nombre; nunca rompe la lista.
  await vincularTicketsPendientesSeguro();
  // "Pendiente" = todavía por procesar: ni ingresado como materia prima
  // (weighing_ticket_id) ni liquidado (liquidated_at). Así la lista de pendientes
  // solo muestra lo accionable; los ingresados/liquidados quedan en "Todos".
  // Un ticket QUITADO (se borró en la app o era de prueba) no es pendiente; sí sale en «Todos».
  const statusFilter = q.status === "pending" ? "t.liquidated_at IS NULL AND t.weighing_ticket_id IS NULL AND t.quitado_at IS NULL"
    : q.status === "liquidated" ? "t.liquidated_at IS NOT NULL" : "";
  const conditions = [
    // Solo pesajes del modo PRINCIPAL: los "particular" no se usan en el ERP.
    "lower(coalesce(t.raw_payload->>'modo', 'principal')) = 'principal'"
  ];
  if (statusFilter) conditions.push(statusFilter);
  // «Contar tickets desde»: lo anterior al corte no es pendiente (sí sale en Todos).
  const corte = await leerCorteBascula();
  const params: unknown[] = [corte.numero, corte.desde];
  if (q.status === "pending") conditions.push(dentroDelCorteSql("t", "$1", "$2"));
  const result = await pool.query(
    `SELECT t.id, t.farmer_id, t.farmer_name, t.accionista_id, t.lot_id, t.weighing_ticket_id, t.en_espera,
            t.quitado_at, t.quitado_motivo, (wi.lot_id IS NOT NULL) AS ingreso_en_lote,
            NOT ${dentroDelCorteSql("t", "$1", "$2")} AS antes_del_corte,
            t.gross_weight, t.tare_weight, t.net_weight,
            t.qualification, t.quintals, t.price_per_quintal, t.net_payable, t.liquidated_at,
            t.mobile_updated_at,
            t.raw_payload->>'numeroTicket' AS numero,
            t.raw_payload->>'modo' AS modo,
            t.raw_payload->>'fecha' AS fecha_app,
            t.raw_payload->>'placa' AS placa,
            t.raw_payload->>'calidad' AS calidad,
            (SELECT count(*)::int FROM ticket_fotos tf WHERE tf.mobile_ticket_id = t.id) AS fotos,
            (SELECT count(*)::int FROM bascula_ticket_cambios bc WHERE bc.mobile_ticket_id = t.id) AS cambios_tablet,
            EXISTS (SELECT 1 FROM bascula_ticket_cambios bc WHERE bc.mobile_ticket_id = t.id AND bc.grave) AS cambio_grave,
            fv.full_name AS farmer_vinculado
     FROM mobile_synced_tickets t
     LEFT JOIN farmers fv ON fv.id = t.farmer_id
     LEFT JOIN weighing_tickets wi ON wi.id = t.weighing_ticket_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY NULLIF(regexp_replace(coalesce(t.raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '')::bigint DESC NULLS LAST,
              t.mobile_updated_at DESC NULLS LAST
     LIMIT 500`,
    params
  );
  res.json(result.rows);
}));

// 📷 Fotos del camión de un ticket (las toma la tablet) y cada archivo.
mobileTicketsRouter.get("/:id/fotos", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const r = await pool.query("SELECT id, tomada_en, bytes FROM ticket_fotos WHERE mobile_ticket_id = $1 ORDER BY tomada_en", [id]);
  res.json(r.rows);
}));
mobileTicketsRouter.get("/fotos/:fotoId", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.fotoId);
  const f = (await pool.query("SELECT archivo FROM ticket_fotos WHERE id = $1", [id])).rows[0];
  if (!f) throw new ApiError(404, "Foto no encontrada");
  const ruta = rutaDeFoto(f.archivo);
  if (!fs.existsSync(ruta)) throw new ApiError(404, "El archivo de esa foto ya no está (se guardan 6 meses).");
  res.sendFile(ruta, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" }, dotfiles: "allow" });
}));

// Contexto mínimo para que el ingreso manual muestre el mismo número visible
// que la app. Es una sugerencia: el operador puede escribir el número que ya
// aparece en la tablet cuando está recuperando un ticket que no llegó al ERP.
mobileTicketsRouter.get("/manual-context", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula"]), asyncRoute(async (_req, res) => {
  // El último de la TABLET no cuenta la serie de emergencia (900 001…), que lleva su propio conteo.
  const latest = await pool.query<{ last_number: string | null; ultimo_emergencia: string | null }>(
    `SELECT max(${numeroTicketSql("t")}) FILTER (WHERE ${numeroTicketSql("t")} <= $1)::text AS last_number,
            max(${numeroTicketSql("t")}) FILTER (WHERE ${numeroTicketSql("t")} > $1)::text AS ultimo_emergencia
       FROM mobile_synced_tickets t
      WHERE lower(COALESCE(NULLIF(t.raw_payload->>'modo', ''), 'principal')) = 'principal'
        AND COALESCE(NULLIF(t.raw_payload->>'firebaseNegocioId', ''), 'principal') = 'principal'`,
    [SERIE_EMERGENCIA]
  );
  const lastNumber = latest.rows[0]?.last_number != null ? Number(latest.rows[0].last_number) : 0;
  const suggestedNumber = Math.max(1, lastNumber + 1);
  const emergencia = siguienteEmergencia(latest.rows[0]?.ultimo_emergencia != null ? Number(latest.rows[0].ultimo_emergencia) : null);
  res.json({
    last_number: lastNumber || null,
    suggested_number: suggestedNumber,
    formatted_number: formatBasculaTicketNumber(suggestedNumber),
    emergencia_number: emergencia,
    emergencia_formatted: formatBasculaTicketNumber(emergencia)
  });
}));

// 🔎 ¿Ese número de ticket ya está en el ERP? Para avisar AL ESCRIBIRLO en el ingreso manual (antes de guardar).
mobileTicketsRouter.get("/manual-check", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula"]), asyncRoute(async (req, res) => {
  const { numero, farmer_id } = z.object({ numero: z.coerce.number().int().positive(), farmer_id: z.string().uuid().optional() }).parse(req.query);
  const r = (await pool.query(
    `SELECT t.id, t.farmer_id, COALESCE(f.full_name, t.farmer_name) AS cliente, t.raw_payload->>'fecha' AS fecha,
            t.raw_payload->>'placa' AS placa, t.en_espera, t.weighing_ticket_id, t.liquidated_at, t.quitado_at, t.quintals
       FROM mobile_synced_tickets t LEFT JOIN farmers f ON f.id = t.farmer_id
      WHERE COALESCE(NULLIF(t.raw_payload->>'firebaseNegocioId', ''), 'principal') = 'principal'
        AND lower(COALESCE(NULLIF(t.raw_payload->>'modo', ''), 'principal')) = 'principal'
        AND ${numeroTicketSql("t")} = $1::bigint
      ORDER BY t.mobile_updated_at DESC LIMIT 1`,
    [numero]
  )).rows[0];
  if (!r) { res.json({ existe: false, numero: formatBasculaTicketNumber(numero), serie_emergencia: esSerieEmergencia(numero) }); return; }
  const estado = r.liquidated_at ? "liquidado" : r.weighing_ticket_id ? "ingresado" : r.quitado_at ? "quitado" : r.en_espera ? "en_espera" : "pendiente";
  // Bloquea si ya se procesó o es de OTRO agricultor; si es el mismo pendiente / en espera, se completa ese mismo.
  const bloquea = estado === "liquidado" || estado === "ingresado" || Boolean(farmer_id && r.farmer_id && r.farmer_id !== farmer_id);
  res.json({ existe: true, numero: formatBasculaTicketNumber(numero), serie_emergencia: esSerieEmergencia(numero), estado, bloquea,
    cliente: r.cliente, fecha: r.fecha, placa: r.placa, quintals: Number(r.quintals ?? 0) });
}));

// Ingreso de emergencia desde el ERP en el formato NATIVO de BASCULA. Primero
// queda en mobile_synced_tickets y luego el frontend usa /:id/create-lot, el
// mismo camino de los tickets WiFi/Firebase. Repetir la petición con el mismo
// número reutiliza el registro: nunca crea una segunda entrada de inventario.
// Reserva el siguiente número de la serie de emergencia. Lo calculado se recuerda en memoria, así dos ingresos al
// mismo tiempo nunca reciben el mismo número (el cálculo después de leer la base es instantáneo, sin esperas).
let ultimoEmergenciaReservado = 0;
async function reservarNumeroEmergencia(): Promise<number> {
  const r = (await pool.query<{ mayor: string | null }>(
    `SELECT max(${numeroTicketSql("t")})::text AS mayor FROM mobile_synced_tickets t WHERE ${numeroTicketSql("t")} > $1`,
    [SERIE_EMERGENCIA]
  )).rows[0];
  const siguiente = Math.max(siguienteEmergencia(r?.mayor != null ? Number(r.mayor) : null), ultimoEmergenciaReservado + 1);
  ultimoEmergenciaReservado = siguiente;
  return siguiente;
}

mobileTicketsRouter.post("/manual", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const body = manualTicketSchema.parse(req.body);
  const user = (req as AuthenticatedRequest).user;
  const farmer = await pool.query<{ id: string; full_name: string }>(
    "SELECT id, full_name FROM farmers WHERE id = $1",
    [body.farmer_id]
  );
  if (!farmer.rowCount) throw new ApiError(404, "Agricultor no encontrado.");

  // 🔢 Número: el de la tablet (recuperar) o el siguiente de la serie de emergencia (nuevo, no se escribe a mano).
  let ticketNumber: number;
  if (body.modo === "nuevo") {
    ticketNumber = await reservarNumeroEmergencia();
  } else {
    if (!body.ticket_number) throw new ApiError(400, "Escribe el número de ticket que aparece en la tablet.");
    if (esSerieEmergencia(body.ticket_number)) {
      throw new ApiError(400, `El #${formatBasculaTicketNumber(body.ticket_number)} es de la serie de emergencia: para un ticket sin tablet usa «Ticket nuevo sin tablet».`);
    }
    ticketNumber = body.ticket_number;
  }

  const existingQuery = () => pool.query<{
    id: string;
    farmer_id: string | null;
    gross_weight: string;
    tare_weight: string;
    qualification: string;
    en_espera: boolean;
    weighing_ticket_id: string | null;
    liquidated_at: Date | null;
  }>(
    `SELECT id, farmer_id, gross_weight, tare_weight, qualification, en_espera,
            weighing_ticket_id, liquidated_at
       FROM mobile_synced_tickets t
      WHERE COALESCE(NULLIF(t.raw_payload->>'firebaseNegocioId', ''), 'principal') = 'principal'
        AND lower(COALESCE(NULLIF(t.raw_payload->>'modo', ''), 'principal')) = 'principal'
        AND ${numeroTicketSql("t")} = $1::bigint
      ORDER BY t.mobile_updated_at DESC
      LIMIT 1`,
    [ticketNumber]
  );

  let existing = (await existingQuery()).rows[0] ?? null;
  const existedBefore = Boolean(existing);
  if (existing?.weighing_ticket_id || existing?.liquidated_at) {
    throw new ApiError(409, `El ticket #${formatBasculaTicketNumber(ticketNumber)} ya fue procesado en el ERP.`);
  }
  if (existing?.farmer_id && existing.farmer_id !== body.farmer_id) {
    throw new ApiError(409, `El ticket #${formatBasculaTicketNumber(ticketNumber)} ya pertenece a otro agricultor. Revísalo en la lista antes de continuar.`);
  }

  const differsFromCompleteTicket = existing && !existing.en_espera && (
    Math.abs(Number(existing.gross_weight) - body.gross_weight) > 0.01
    || Math.abs(Number(existing.tare_weight) - body.tare_weight) > 0.01
    || Math.abs(Number(existing.qualification) - body.qualification) > 0.001
  );
  if (differsFromCompleteTicket) {
    throw new ApiError(409, `El ticket #${formatBasculaTicketNumber(ticketNumber)} ya existe con otros pesos. Usa el ticket sincronizado o corrígelo desde BASCULA.`);
  }

  // Si no existe, o estaba esperando el segundo pesaje, se publica el registro
  // manual completo. Si ya llegó completo desde la tablet, solo se reutiliza.
  if (!existing || existing.en_espera) {
    const now = Date.now();
    const payload = buildManualBasculaPayload({
      ticketNumber,
      farmerName: farmer.rows[0].full_name,
      bajadaX: body.bajada_x,
      plate: body.plate,
      riceType: body.rice_type,
      operationType: body.operation_type,
      termDays: body.term_days,
      paymentDate: body.payment_date || undefined,
      grossWeight: body.gross_weight,
      tareWeight: body.tare_weight,
      qualification: body.qualification,
      humidity: body.humidity,
      impurity: body.impurity,
      updatedBy: user?.name ?? user?.username ?? "ERP"
    }, now);
    await importBasculaTickets([payload], "erp-manual");
    existing = (await existingQuery()).rows[0] ?? null;
  }

  if (!existing) throw new ApiError(500, "No se pudo registrar el ticket manual.");
  await pool.query(
    `UPDATE mobile_synced_tickets
        SET farmer_id = $2,
            en_espera = false,
            synced_at = now()
      WHERE id = $1`,
    [existing.id, body.farmer_id]
  );

  res.status(existedBefore ? 200 : 201).json({
    ticket: { id: existing.id, numero: formatBasculaTicketNumber(ticketNumber) },
    reused: existedBefore
  });
}));

// ── «Contar tickets desde» (corte de la báscula) ────────────────────────────
// GET: corte vigente (número de ticket; o fecha si no hay número) + cuántos pendientes
// quedan fuera por ser anteriores + la fecha de ese ticket (para mostrarla) y el último número.
// ⚖️ Tickets que la báscula cambió DESPUÉS de ingresarlos: ver, aplicar el peso nuevo o mantener el ingresado.
mobileTicketsRouter.get("/cambios-bascula", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (_req, res) => {
  res.json(await listarCambiosBascula(pool));
}));
mobileTicketsRouter.post("/:id/aplicar-cambio", requireAuth, requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const user = (req as AuthenticatedRequest).user;
  res.json(await inTransaction((client) => aplicarCambioBascula(client, String(req.params.id), user?.name ?? user?.username ?? null)));
}));
mobileTicketsRouter.post("/:id/descartar-cambio", requireAuth, requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const user = (req as AuthenticatedRequest).user;
  await inTransaction((client) => descartarCambioBascula(client, String(req.params.id), user?.name ?? user?.username ?? null));
  res.json({ ok: true });
}));

// ✏️ Lo que la tablet le cambió a los tickets: los graves sin revisar (arriba en Báscula), el historial de uno y «Visto».
mobileTicketsRouter.get("/cambios-tablet", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (_req, res) => {
  res.json(await cambiosTabletPorRevisar(pool));
}));
mobileTicketsRouter.get("/:id/cambios-tablet", requireAuth, resolveAccionista, exigirLecturaEn(["Bascula", "Liquidaciones"]), asyncRoute(async (req, res) => {
  res.json(await cambiosTabletDeTicket(pool, String(req.params.id)));
}));
mobileTicketsRouter.post("/cambios-tablet/:id/visto", requireAuth, requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const user = (req as AuthenticatedRequest).user;
  if (!/^\d+$/.test(String(req.params.id))) throw new ApiError(400, "Cambio no válido");
  const ok = await marcarCambioTabletVisto(pool, String(req.params.id), user?.name ?? user?.username ?? null);
  res.json({ ok });
}));

mobileTicketsRouter.get("/corte", requireAuth, asyncRoute(async (_req, res) => {
  const corte = await leerCorteBascula();
  const r = (await pool.query<{ ocultos: number; fecha_numero: string | null; ultimo: string | null }>(
    `SELECT
       (SELECT count(*)::int FROM mobile_synced_tickets t
         WHERE t.liquidated_at IS NULL AND t.weighing_ticket_id IS NULL AND t.quitado_at IS NULL
           AND lower(coalesce(t.raw_payload->>'modo', 'principal')) = 'principal'
           AND NOT ${dentroDelCorteSql("t", "$1", "$2")}) AS ocultos,
       (SELECT (${fechaTicketSql("t")})::text FROM mobile_synced_tickets t
         WHERE $1::bigint IS NOT NULL AND lower(coalesce(t.raw_payload->>'modo', 'principal')) = 'principal'
           AND ${numeroTicketSql("t")} >= $1::bigint
         ORDER BY ${numeroTicketSql("t")} LIMIT 1) AS fecha_numero,
       (SELECT max(${numeroTicketSql("t")})::text FROM mobile_synced_tickets t
         WHERE lower(coalesce(t.raw_payload->>'modo', 'principal')) = 'principal'
           AND ${numeroTicketSql("t")} <= ${SERIE_EMERGENCIA}) AS ultimo`,
    [corte.numero, corte.desde]
  )).rows[0];
  res.json({ desde: corte.desde, numero: corte.numero, fecha_numero: r?.fecha_numero ?? null, ultimo: r?.ultimo != null ? Number(r.ultimo) : null, ocultos: r?.ocultos ?? 0 });
}));

// PUT: solo el administrador. desde = null quita el corte (se cuentan todos).
// Es solo un filtro de vista: no cambia ni borra ningún ticket.
// Cuántos tickets de la báscula están POR INGRESAR: misma definición que «Pendientes» de la lista
// (sin ingreso ni liquidación, modo principal, desde «Contar tickets desde»). Lo usa el inicio simple.
mobileTicketsRouter.get("/por-ingresar", requireAuth, asyncRoute(async (_req, res) => {
  const corte = await leerCorteBascula();
  const r = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM mobile_synced_tickets t
      WHERE t.liquidated_at IS NULL AND t.weighing_ticket_id IS NULL AND t.quitado_at IS NULL
        AND lower(coalesce(t.raw_payload->>'modo', 'principal')) = 'principal'
        AND ${dentroDelCorteSql("t", "$1", "$2")}`,
    [corte.numero, corte.desde]
  );
  res.json({ n: r.rows[0]?.n ?? 0, desde: corte.desde, numero: corte.numero });
}));

// Se fija por NÚMERO de ticket (`numero`); null quita el corte. `desde` (fecha) se acepta
// por compatibilidad y solo aplica si no se manda número.
mobileTicketsRouter.put("/corte", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const body = z.object({
    numero: z.coerce.number().int().positive().max(999_999_999).nullable().optional(),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
  }).parse(req.body);
  const numero = body.numero ?? null;
  const desde = numero != null ? null : body.desde ?? null;
  const user = (req as AuthenticatedRequest).user;
  await pool.query(
    `INSERT INTO bascula_config (id, desde, desde_numero, updated_at, updated_by) VALUES (1, $1::date, $2::bigint, now(), $3)
     ON CONFLICT (id) DO UPDATE SET desde = EXCLUDED.desde, desde_numero = EXCLUDED.desde_numero, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [desde, numero, user?.id ?? null]
  );
  res.json({ ok: true, desde, numero });
}));

// 🗑️ Quitar un ticket de los pendientes (se borró en la app de báscula, era de prueba o está repetido) y ↩️ restaurarlo.
// No se borra: deja de contar como pendiente y sigue en «Todos». Solo si no se ingresó ni liquidó.
mobileTicketsRouter.post("/:id/quitar", requireAuth, requirePermiso("ANULAR"), resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const { motivo } = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;
  const r = await pool.query(
    `UPDATE mobile_synced_tickets SET quitado_at = now(), quitado_motivo = $2, quitado_por = $3
      WHERE id = $1 AND weighing_ticket_id IS NULL AND liquidated_at IS NULL AND quitado_at IS NULL
      RETURNING raw_payload->>'numeroTicket' AS numero`,
    [req.params.id, motivo, user?.id ?? null]
  );
  if (!r.rowCount) throw new ApiError(409, "Ese ticket ya se ingresó, se liquidó o ya estaba quitado.");
  res.json({ ok: true, numero: r.rows[0].numero });
}));
mobileTicketsRouter.post("/:id/restaurar", requireAuth, requirePermiso("ANULAR"), resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const r = await pool.query(
    "UPDATE mobile_synced_tickets SET quitado_at = NULL, quitado_motivo = NULL, quitado_por = NULL WHERE id = $1 AND quitado_at IS NOT NULL RETURNING id",
    [req.params.id]
  );
  if (!r.rowCount) throw new ApiError(409, "Ese ticket no estaba quitado.");
  res.json({ ok: true });
}));

// ↩️ Regresar a Báscula un ticket ingresado por error: vuelve a pendiente y su cáscara sale del inventario.
mobileTicketsRouter.post("/:id/regresar", requireAuth, requirePermiso("ANULAR"), resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const { motivo } = z.object({ motivo: z.string().trim().min(3).max(200) }).parse(req.body);
  const user = (req as AuthenticatedRequest).user;
  const r = await inTransaction((client) => regresarTicketABascula(client, { ticketId: String(req.params.id), motivo, userId: user?.id ?? null }));
  res.locals.auditResumen = `Ticket #${r.numero ?? ""} regresado a Báscula: ${motivo}`;
  res.json(r);
}));

/**
 * Tickets EN ESPERA que ya no existen en la báscula: si un pesaje esperaba el 2º pesaje y ya no está en
 * «ticketsEnEspera» ni en «tickets», se borró en la app → se quita de pendientes (no se borra).
 * `numerosEnFirebase` = números (sin ceros) de esos pesajes que SÍ siguen en Firebase (en espera o completos).
 */
/** Números (como los escribe la báscula) de los pesajes EN ESPERA que siguen pendientes en el ERP. */
export async function enEsperaPendientes(negocioScope: string): Promise<string[]> {
  const r = await pool.query<{ numero: string }>(
    `SELECT t.raw_payload->>'numeroTicket' AS numero FROM mobile_synced_tickets t
      WHERE t.en_espera AND t.weighing_ticket_id IS NULL AND t.liquidated_at IS NULL AND t.quitado_at IS NULL
        AND COALESCE(NULLIF(t.raw_payload->>'firebaseNegocioId', ''), 'principal') = $1
        AND t.raw_payload->>'numeroTicket' IS NOT NULL`,
    [negocioScope]
  );
  return r.rows.map((x) => x.numero);
}
/**
 * `hastaMs` = lo más nuevo que Firebase ha recibido de la báscula. Un pesaje más nuevo que eso llegó por WiFi y Firebase
 * todavía no lo conoce: que no esté allá NO prueba que se borró (así se quitó por error el #512, al minuto de pesarlo).
 */
export async function quitarEnEsperaBorrados(negocioScope: string, numerosEnFirebase: Set<string>, hastaMs = Number.MAX_SAFE_INTEGER): Promise<number> {
  const r = await pool.query(
    `UPDATE mobile_synced_tickets t
        SET quitado_at = now(), quitado_motivo = 'Se borró en la app de báscula (estaba en espera del 2º pesaje)'
      WHERE t.en_espera AND t.weighing_ticket_id IS NULL AND t.liquidated_at IS NULL AND t.quitado_at IS NULL
        AND t.mobile_updated_at <= $3::bigint
        AND COALESCE(NULLIF(t.raw_payload->>'firebaseNegocioId', ''), 'principal') = $1
        AND NOT (COALESCE(NULLIF(ltrim(regexp_replace(COALESCE(t.raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '0'), ''), '0') = ANY($2::text[]))
      RETURNING t.id`,
    [negocioScope, [...numerosEnFirebase], Math.trunc(hastaMs)]
  );
  return r.rowCount ?? 0;
}

// Vincula un ticket a un agricultor del directorio global. El vínculo no cambia
// el socio del ticket: el dueño operativo se elige al crear el lote.
mobileTicketsRouter.post("/:id/link-farmer", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const body = z.object({
    farmer_id: z.string().uuid().optional(),
    full_name: z.string().optional(),
    // Si es true, el nombre externo del ticket (farmer_name) se guarda como alias
    // del agricultor vinculado, para homologar automáticamente futuros ingresos.
    guardar_alias: z.boolean().optional().default(false)
  }).parse(req.body);

  let farmerId = body.farmer_id;
  if (!farmerId) {
    const name = (body.full_name ?? "").trim();
    if (name.length < 2) throw new ApiError(400, "Elige un agricultor o escribe un nombre para crearlo");
    // Evita duplicados: si ya existe un agricultor con ese nombre, se reutiliza.
    const existing = await pool.query(
      `SELECT id FROM farmers WHERE ${nombreNormalSql("full_name")} = ${nombreNormalSql("$1::text")} ORDER BY created_at ASC LIMIT 1`,
      [name]
    );
    if (existing.rowCount) {
      farmerId = existing.rows[0].id;
    } else {
      // Agricultor nuevo: queda en el directorio global, sin dueño operativo.
      const created = await pool.query(
        "INSERT INTO farmers (full_name, accionista_id) VALUES ($1, NULL) RETURNING id",
        [name]
      );
      farmerId = created.rows[0].id;
    }
  } else {
    const farmer = await pool.query("SELECT id FROM farmers WHERE id = $1", [farmerId]);
    if (!farmer.rowCount) throw new ApiError(404, "Agricultor no encontrado");
  }

  const existing = await pool.query(
    "SELECT liquidated_at FROM mobile_synced_tickets WHERE id = $1",
    [req.params.id]
  );
  if (!existing.rowCount) throw new ApiError(404, "Ticket no encontrado");
  if (existing.rows[0].liquidated_at) {
    throw new ApiError(409, "Este ticket ya fue liquidado y no se puede reasignar.");
  }

  const updated = await pool.query(
    `UPDATE mobile_synced_tickets
     SET farmer_id = $2
     WHERE id = $1
     RETURNING id, farmer_id, farmer_name, accionista_id`,
    [req.params.id, farmerId]
  );

  const externalName = (updated.rows[0]?.farmer_name ?? "").trim();

  // VINCULACIÓN EN CASCADA: la báscula manda los pesajes en lote con el MISMO
  // nombre en crudo (p. ej. "JOSE PIZA" en los tickets 249, 248, 247). Al
  // homologar uno, vinculamos también sus HERMANOS que siguen "Sin vincular"
  // (farmer_id NULL, ni ingresados ni liquidados) con ese mismo nombre, para no
  // repetir la vinculación uno por uno. Se compara normalizado (trim/lower) para
  // tolerar espacios extra. Solo modo principal (los "particular" no se usan).
  let cascada: string[] = [];
  if (externalName.length >= 2) {
    const bulk = await pool.query(
      `UPDATE mobile_synced_tickets
          SET farmer_id = $2
        WHERE id <> $1
          AND farmer_id IS NULL
          AND liquidated_at IS NULL
          AND weighing_ticket_id IS NULL
          AND lower(coalesce(raw_payload->>'modo', 'principal')) = 'principal'
          AND ${nombreNormalSql("farmer_name")} = ${nombreNormalSql("$3::text")}
        RETURNING id`,
      [req.params.id, farmerId, externalName]
    );
    cascada = bulk.rows.map((r) => String(r.id));
  }

  // Homologación: guardar el nombre externo del ticket como alias del agricultor
  // oficial, para que futuros ingresos con ese mismo nombre se vinculen solos.
  let aliasGuardado: string | null = null;
  if (body.guardar_alias && externalName.length >= 2) {
    // No guardar como alias un nombre que YA es el del agricultor (sería redundante).
    const same = await pool.query(
      "SELECT 1 FROM farmers WHERE id = $1 AND lower(trim(full_name)) = lower(trim($2))",
      [farmerId, externalName]
    );
    if (!same.rowCount) {
      // ON CONFLICT sobre el índice único normalizado: si el alias ya existe se
      // reapunta al agricultor recién elegido (corrige un mapeo previo).
      const ins = await pool.query(
        `INSERT INTO agricultor_alias (alias_nombre, agricultor_id, created_by)
         VALUES (trim($1), $2, $3)
         ON CONFLICT (lower(trim(alias_nombre)))
         DO UPDATE SET agricultor_id = EXCLUDED.agricultor_id, created_by = EXCLUDED.created_by
         RETURNING alias_nombre`,
        [externalName, farmerId, userId]
      );
      aliasGuardado = ins.rows[0]?.alias_nombre ?? null;
    }
  }

  res.json({ ...updated.rows[0], alias_guardado: aliasGuardado, cascada, cascada_count: cascada.length });
}));

// Ingresa la materia prima de un ticket de báscula: registra el pesaje y mete
// el arroz a la bodega de materia prima. NO crea lote: el lote se forma después
// en la secadora, agrupando varios de estos ingresos en un túnel.
mobileTicketsRouter.post("/:id/create-lot", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = z.object({
    rice_type: z.enum(["0.11", "CORRIENTE"]).default("0.11"),
    // true = la báscula marcó mal el tipo y se corrige a mano (si no, manda la calidad del ticket).
    corregir_tipo: z.boolean().optional(),
    // Destino / Tipo de operación del lote (4 opciones de Báscula). is_maquila /
    // ownership se derivan de aquí. Si no viene (compat), se infiere de ownership.
    operation_type: z.enum(["COMPRA", "SECADO", "SECADO_PILADO", "PILADO"]).optional(),
    ownership: z.enum(["OWNED", "MAQUILA"]).default("OWNED"),
    accionista_id: z.string().uuid().optional(),
    product_id: z.string().uuid().optional(),
    warehouse_id: z.string().uuid().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);
  const operationType = body.operation_type ?? (body.ownership === "MAQUILA" ? "SECADO_PILADO" : "COMPRA");

  const ticketRow = await pool.query("SELECT * FROM mobile_synced_tickets WHERE id = $1", [req.params.id]);
  if (!ticketRow.rowCount) throw new ApiError(404, "Ticket no encontrado");
  const t = ticketRow.rows[0];
  exigirTicketSinPagar(t, "ingresar");
  if (!t.farmer_id) throw new ApiError(400, "Primero vincula el ticket a un agricultor/cliente.");
  // 🌾 El tipo de arroz es el que puso la báscula (pedido del dueño 2026-11-11: se ingresó un corriente como 0.11).
  const calidadBascula = String(t.raw_payload?.calidad ?? "").trim();
  if (calidadBascula && !body.corregir_tipo) body.rice_type = riceTypeFromCalidad(calidadBascula);
  if (Number(t.quintals) <= 0) throw new ApiError(400, "El ticket no tiene quintales calculados.");
  const isMaquila = operationType !== "COMPRA";

  // Reglas del negocio:
  // - El servicio de pilado siempre es de la matriz (ella presta el servicio).
  // - Una compra es del accionista elegido (o del activo si no se indica).
  let ticketAccionista: string;
  if (isMaquila) {
    ticketAccionista = await getMatrizId();
  } else {
    ticketAccionista = body.accionista_id ?? t.accionista_id ?? accionistaId!;
    const acc = await pool.query("SELECT 1 FROM accionistas WHERE id = $1 AND is_active = true", [ticketAccionista]);
    if (!acc.rowCount) throw new ApiError(404, "Accionista no encontrado");
  }

  // Una compra siempre entra a la bodega de materia prima, con la cáscara que
  // corresponde al tipo de arroz. No hace falta elegirlo a mano.
  let productId = body.product_id ?? null;
  let warehouseId = body.warehouse_id ?? null;
  if (!isMaquila) {
    if (!productId) {
      const code = body.rice_type === "0.11" ? "CASCARA-011" : "CASCARA-CORRIENTE";
      const p = await pool.query("SELECT id FROM products WHERE code = $1 AND is_active = true LIMIT 1", [code]);
      if (!p.rowCount) throw new ApiError(400, `No existe el producto ${code}. Créalo en Inventario.`);
      productId = p.rows[0].id;
    }
    if (!warehouseId) {
      const w = await pool.query("SELECT id FROM warehouses WHERE type = 'RAW_MATERIAL' AND is_active = true ORDER BY name ASC LIMIT 1");
      if (!w.rowCount) throw new ApiError(400, "No existe una bodega de materia prima. Créala en Inventario.");
      warehouseId = w.rows[0].id;
    }
  }

  const result = await inTransaction(async (client) => {
    // Con el ticket bloqueado se vuelve a comprobar: si otra pantalla lo liquidó o ingresó mientras
    // tanto, se rechaza en vez de pagarlo / meterlo al inventario dos veces.
    const fresco = await client.query("SELECT liquidated_at, weighing_ticket_id FROM mobile_synced_tickets WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (fresco.rowCount) exigirTicketSinPagar(fresco.rows[0], "ingresar");
    // El ingreso de materia prima nace sin lote (lot_id = NULL). El lote se le
    // asignará cuando entre a un túnel de secado.
    const ticket = await client.query(
      `INSERT INTO weighing_tickets
       (ticket_number, lot_id, farmer_id, is_maquila, operation_type, rice_type, gross_weight, tare_weight, qualification, quintals,
        weighed_in_at, status, is_locked, created_by, accionista_id, notes)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, now(), 'CONFIRMED', true, $10, $11, $12)
       RETURNING *`,
      [
        nextCode("BAS"), t.farmer_id, isMaquila, operationType, body.rice_type,
        t.gross_weight, t.tare_weight, t.qualification, t.quintals,
        body.created_by ?? null, ticketAccionista,
        `Desde ticket de báscula #${t.raw_payload?.numeroTicket ?? ""}`.trim()
      ]
    );

    // 'Solo Servicio de Pilada' (PILADO): ya viene SECO, salta secadoras. Se le
    // forma el lote de inmediato (status WEIGHED) para que quede disponible en
    // Producción (Desde Stock/Bodega) sin pasar por un túnel.
    if (operationType === "PILADO") {
      const lot = await client.query(
        `INSERT INTO lots (lot_code, print_batch_code, farmer_id, rice_type, ownership, is_maquila, operation_type, status, notes, accionista_id)
         VALUES ($1, $2, $3, $4, 'MAQUILA', true, 'PILADO', 'WEIGHED', $5, $6)
         RETURNING id`,
        [
          await nextSequentialLotCode(client, hoyEc(), "PILADO"),
          nextCode("IMP"), t.farmer_id, body.rice_type,
          "Solo Servicio de Pilada (arroz seco) - directo a Producción",
          ticketAccionista
        ]
      );
      await client.query("UPDATE weighing_tickets SET lot_id = $1 WHERE id = $2", [lot.rows[0].id, ticket.rows[0].id]);
    }

    // Compra: el arroz entra a la bodega de materia prima del accionista (aún
    // sin lote). El servicio de pilado no entra al inventario: es del cliente.
    if (!isMaquila && productId && warehouseId) {
      await client.query(
        `INSERT INTO inventory_movements
         (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id)
         VALUES ($1, $2, NULL, 'IN', $3, 'weighing_tickets', $4, 'OWNED', $5, $6)`,
        [productId, warehouseId, t.quintals, ticket.rows[0].id, body.created_by ?? null, ticketAccionista]
      );
    }

    await client.query("UPDATE mobile_synced_tickets SET weighing_ticket_id = $2 WHERE id = $1", [req.params.id, ticket.rows[0].id]);
    return { ingreso: ticket.rows[0] };
  });

  // Integración Campo (flete interno): si el ingreso usó un vehículo propio de la
  // flota y la materia prima es de un socio, se crea un Parte Diario de flete.
  // NO bloqueante: nunca frena ni falla el ingreso de báscula.
  void dispararFleteInternoBascula({
    placa: t.raw_payload?.placa ?? null,
    accionistaId: ticketAccionista,
    isMaquila,
    quintals: Number(t.quintals),
    ticketNumber: t.raw_payload?.numeroTicket ?? null,
    sourceId: String(result.ingreso.id),
    createdBy: body.created_by ?? null,
    fecha: fechaDeTicket(t.raw_payload?.fecha, t.mobile_created_at)
  });

  res.status(201).json(result);
}));

// La app Android no maneja sesiones, por eso autentica con la clave exclusiva
// DEVICE_SYNC_KEY en X-Device-Key. Si falta la configuración, se rechaza todo.
mobileTicketsRouter.post("/sync", asyncRoute(async (req, res) => {
  const provided = req.headers["x-device-key"];
  if (!env.deviceSyncKey || provided !== env.deviceSyncKey || vieneDeInternet(req)) {
    throw new ApiError(401, "Dispositivo no autorizado para sincronizar tickets.");
  }
  const body = syncSchema.parse(req.body);
  const syncedIds: string[] = [];

  for (const ticket of body.tickets) {
    const farmerName = (ticket.farmerName || ticket.agricultor || "").trim();
    if (ticket.farmerId && farmerName) {
      await pool.query(
        `INSERT INTO farmers (id, full_name)
         VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET
           full_name = EXCLUDED.full_name,
           updated_at = now()`,
        [ticket.farmerId, farmerName]
      );
    }

    const netWeight = calculateNetWeight(ticket.grossWeight, ticket.tareWeight);
    if (netWeight < 0) {
      throw new ApiError(400, `Ticket ${ticket.id}: la tara no puede ser mayor que el bruto`);
    }

    const quintals = ticket.qualification > 0
      ? calculateQuintals(netWeight, ticket.qualification)
      : 0;

    await pool.query(
      `INSERT INTO mobile_synced_tickets (
        id,
        device_id,
        farmer_id,
        farmer_name,
        gross_weight,
        tare_weight,
        net_weight,
        qualification,
        quintals,
        print_count,
        is_locked,
        price_per_quintal,
        gross_payable,
        advances_discount,
        net_payable,
        liquidated_at,
        mobile_created_at,
        mobile_updated_at,
        synced_at,
        raw_payload
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now(), $19)
      ON CONFLICT (id) DO UPDATE SET
        device_id = EXCLUDED.device_id,
        farmer_id = EXCLUDED.farmer_id,
        farmer_name = EXCLUDED.farmer_name,
        gross_weight = EXCLUDED.gross_weight,
        tare_weight = EXCLUDED.tare_weight,
        net_weight = EXCLUDED.net_weight,
        qualification = EXCLUDED.qualification,
        quintals = EXCLUDED.quintals,
        print_count = EXCLUDED.print_count,
        is_locked = EXCLUDED.is_locked,
        price_per_quintal = EXCLUDED.price_per_quintal,
        gross_payable = EXCLUDED.gross_payable,
        advances_discount = EXCLUDED.advances_discount,
        net_payable = EXCLUDED.net_payable,
        liquidated_at = EXCLUDED.liquidated_at,
        mobile_created_at = EXCLUDED.mobile_created_at,
        mobile_updated_at = EXCLUDED.mobile_updated_at,
        synced_at = now(),
        raw_payload = EXCLUDED.raw_payload
      -- Un ticket que el ERP ya ingresó o liquidó NO se pisa desde la tablet (deshacería una liquidación ya pagada).
      WHERE mobile_synced_tickets.weighing_ticket_id IS NULL AND mobile_synced_tickets.liquidated_at IS NULL`,
      [
        ticket.id,
        body.deviceId,
        ticket.farmerId ?? null,
        farmerName,
        ticket.grossWeight,
        ticket.tareWeight,
        netWeight,
        ticket.qualification,
        quintals,
        ticket.printCount,
        ticket.isLocked,
        ticket.pricePerQuintal,
        ticket.grossPayable,
        ticket.advancesDiscount,
        ticket.netPayable,
        ticket.liquidatedAt ? new Date(ticket.liquidatedAt) : null,
        ticket.createdAt,
        ticket.updatedAt,
        JSON.stringify(ticket)
      ]
    );

    syncedIds.push(ticket.id);
  }

  res.status(201).json({
    syncedIds,
    count: syncedIds.length
  });
}));

// Mapea e inserta tickets en el formato NATIVO de la app de báscula. Idempotente
// (mismo numeroTicket = mismo registro). Reutilizable por el endpoint HTTP y por
// la importación automática desde Firebase.
export async function importBasculaTickets(
  rawTickets: unknown[],
  deviceId = "bascula",
  options: { enEspera?: boolean; idScope?: string } = {}
): Promise<{ imported: Array<{ numeroTicket: string; id: string }>; count: number; skipped: number;
  rechazados: Array<{ numeroTicket: string; motivo: string }>; porRevisar: string[] }> {
  const enEspera = options.enEspera ?? false;
  const idScope = options.idScope?.trim();
  const imported: Array<{ numeroTicket: string; id: string }> = [];
  // Para que la tablet le diga al operador CUÁL ticket no entró y por qué, y cuáles ya estaban procesados en el ERP.
  const rechazados: Array<{ numeroTicket: string; motivo: string }> = [];
  const porRevisar: string[] = [];
  let skipped = 0;
  for (const raw of rawTickets) {
    // Tolerancia por ticket: en una sincronización COMPLETA (historial de meses)
    // es probable toparse con algún documento viejo/malformado (sin numeroTicket,
    // calificación no numérica, etc.). Antes `.parse` lanzaba y abortaba TODO el
    // lote → no se bajaba el historial completo. Ahora se valida con safeParse y
    // el documento inválido se SALTA (se cuenta), sin frenar a los demás.
    const parsed = basculaTicketSchema.safeParse(raw);
    if (!parsed.success) {
      skipped++;
      const nro = (raw as { numeroTicket?: unknown })?.numeroTicket;
      const falla = parsed.error.issues[0];
      rechazados.push({ numeroTicket: String(nro ?? ""), motivo: `Dato no válido${falla?.path.length ? ` en ${falla.path.join(".")}` : ""}` });
      console.warn(`[bascula-import] ticket omitido (formato inválido)${nro != null ? ` #${String(nro)}` : ""}: ${parsed.error.issues[0]?.message ?? "sin detalle"}`);
      continue;
    }
    const t = parsed.data;
    // Solo se traen los pesajes del modo PRINCIPAL (los "particular" se ignoran).
    if ((t.modo || "").trim().toLowerCase() !== "principal") continue;

    try {
    const canonicalNumber = canonicalBasculaTicketNumber(t.numeroTicket);
    if (!canonicalNumber) {
      skipped++;
      rechazados.push({ numeroTicket: t.numeroTicket, motivo: "No tiene número de ticket" });
      continue;
    }
    const stableKey = basculaTicketStableKey(t.numeroTicket, t.modo, idScope);
    let id = stableUuid(stableKey);
    // Si en la báscula se borró un ticket y se RENUMERARON los siguientes, el
    // registro que nació como #280 ahora es #279 pero conserva el id de "#280".
    // Un ticket NUEVO #280 chocaría con ese id (llave primaria) y la sincronización
    // lo omitiría siempre. En ese caso se usa un id alterno; el registro se sigue
    // identificando por (negocio, modo, número).
    // Libre = no existe, o ya es este mismo ticket (mismo negocio/modo/número).
    const idLibre = async (candidato: string) => {
      const o = (await pool.query(
        `SELECT raw_payload->>'numeroTicket' AS numero, raw_payload->>'modo' AS modo, raw_payload->>'firebaseNegocioId' AS negocio
           FROM mobile_synced_tickets WHERE id = $1`,
        [candidato]
      )).rows[0];
      return !o || basculaTicketStableKey(o.numero, o.modo, (o.negocio ?? "") || undefined) === stableKey;
    };
    for (let n = 1; !(await idLibre(id)) && n <= 50; n++) {
      id = stableUuid(`${stableKey}#${n}`);
    }
    let netWeight = t.pesoNeto ?? calculateNetWeight(t.pesoBruto, t.pesoTara);
    if (netWeight < 0) netWeight = 0; // no romper el lote por un ticket con tara mayor
    const quintals = t.totalQQ ?? (t.calificacion > 0 ? calculateQuintals(netWeight, t.calificacion) : 0);
    const ts = t.actualizadoEn ?? Date.now();

    // El cliente que viene de la app externa de báscula puede traer typos. Se
    // homologa (exact → alias) SIN crear agricultores: si no se reconoce, el
    // ticket queda con farmer_id = null ("Pendiente de Vincular") para que un
    // operador lo enlace manualmente desde el ERP.
    const clienteName = (t.cliente || "").trim();
    const farmer = await resolveFarmerHomologado(clienteName);
    // ✏️ La versión que ya teníamos, para anotar qué cambió la tablet (otro cliente / placa / peso = posible otro camión).
    const numeroNormal = String(t.numeroTicket).replace(/\D/g, "").replace(/^0+/, "") || "0";
    const previo = await versionGuardada(pool, idScope || "principal", t.modo || "principal", numeroNormal).catch(() => null);
    const nueva: VersionTicket = {
      cliente: clienteName, placa: (t.placa ?? "").trim(), bruto: t.pesoBruto, tara: t.pesoTara, calificacion: t.calificacion,
      calidad: (t.calidad ?? "").trim(), enEspera, fecha: (t.fecha ?? "").trim(),
    };

    const saved = await pool.query(
      `INSERT INTO mobile_synced_tickets (
        id, device_id, farmer_id, farmer_name, accionista_id,
        gross_weight, tare_weight, net_weight, qualification, quintals,
        print_count, is_locked, price_per_quintal, gross_payable, advances_discount, net_payable,
        liquidated_at, mobile_created_at, mobile_updated_at, synced_at, raw_payload, en_espera
      ) VALUES ($1, $2, $11, $3, $12, $4, $5, $6, $7, $8, 0, false, 0, 0, 0, 0, NULL, $9, $9, now(), $10, $13)
      ON CONFLICT (
        (COALESCE(NULLIF(raw_payload->>'firebaseNegocioId', ''), 'principal')),
        (lower(COALESCE(NULLIF(raw_payload->>'modo', ''), 'principal'))),
        (COALESCE(NULLIF(ltrim(regexp_replace(COALESCE(raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '0'), ''), '0'))
      )
      WHERE NULLIF(regexp_replace(COALESCE(raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '') IS NOT NULL
      DO UPDATE SET
        device_id = EXCLUDED.device_id,
        farmer_name = EXCLUDED.farmer_name,
        -- Si en la báscula cambiaron el CLIENTE del ticket (edición o renumeración),
        -- el vínculo anterior ya no vale: se vuelve a homologar con el nombre nuevo
        -- (o queda "Pendiente de Vincular"). Si el nombre no cambió, se respeta el
        -- vínculo manual que ya tenía.
        farmer_id = CASE
          WHEN lower(trim(mobile_synced_tickets.farmer_name)) IS DISTINCT FROM lower(trim(EXCLUDED.farmer_name))
            THEN EXCLUDED.farmer_id
          ELSE COALESCE(mobile_synced_tickets.farmer_id, EXCLUDED.farmer_id) END,
        accionista_id = CASE
          WHEN lower(trim(mobile_synced_tickets.farmer_name)) IS DISTINCT FROM lower(trim(EXCLUDED.farmer_name))
            THEN EXCLUDED.accionista_id
          ELSE COALESCE(mobile_synced_tickets.accionista_id, EXCLUDED.accionista_id) END,
        gross_weight = EXCLUDED.gross_weight,
        tare_weight = EXCLUDED.tare_weight,
        net_weight = EXCLUDED.net_weight,
        qualification = EXCLUDED.qualification,
        quintals = EXCLUDED.quintals,
        mobile_updated_at = EXCLUDED.mobile_updated_at,
        synced_at = now(),
        -- «borradoEnTablet»: la tablet avisó que lo borró. La copia vieja de Firebase (misma versión) no quita esa marca.
        raw_payload = CASE
          WHEN $14::boolean AND EXCLUDED.mobile_updated_at = mobile_synced_tickets.mobile_updated_at AND mobile_synced_tickets.raw_payload ? 'borradoEnTablet'
            THEN EXCLUDED.raw_payload || jsonb_build_object('borradoEnTablet', mobile_synced_tickets.raw_payload->'borradoEnTablet')
          ELSE EXCLUDED.raw_payload END,
        en_espera = EXCLUDED.en_espera,
        -- Quitado de pendientes: si la báscula lo MODIFICA después (p. ej. completa el 2º pesaje), vuelve solo. También si
        -- la misma tablet que avisó que lo borró lo vuelve a mandar (p. ej. restauró un respaldo): lo tiene otra vez.
        quitado_at = CASE WHEN EXCLUDED.mobile_updated_at > mobile_synced_tickets.mobile_updated_at
                            OR (NOT $14::boolean AND mobile_synced_tickets.raw_payload ? 'borradoEnTablet') THEN NULL ELSE mobile_synced_tickets.quitado_at END,
        quitado_motivo = CASE WHEN EXCLUDED.mobile_updated_at > mobile_synced_tickets.mobile_updated_at
                            OR (NOT $14::boolean AND mobile_synced_tickets.raw_payload ? 'borradoEnTablet') THEN NULL ELSE mobile_synced_tickets.quitado_motivo END
      WHERE mobile_synced_tickets.mobile_updated_at <= EXCLUDED.mobile_updated_at
        -- 2026-11-26: la copia de Firebase de la MISMA versión no trae nada nuevo. Antes se volvía a guardar en cada
        -- vuelta (el último ticket de Firebase, p. ej. #561, «llegaba» cada 20 min y movía la hora de sincronización).
        AND NOT ($14::boolean AND EXCLUDED.mobile_updated_at = mobile_synced_tickets.mobile_updated_at
                 AND EXCLUDED.en_espera IS NOT DISTINCT FROM mobile_synced_tickets.en_espera)
        AND mobile_synced_tickets.weighing_ticket_id IS NULL
        AND mobile_synced_tickets.liquidated_at IS NULL
      RETURNING id`,
      [id, deviceId, clienteName, t.pesoBruto, t.pesoTara, netWeight, t.calificacion, quintals, ts, JSON.stringify(idScope ? { ...t, firebaseNegocioId: idScope } : t),
       farmer?.id ?? null, farmer?.accionista_id ?? null, enEspera, deviceId.startsWith("firebase-auto")]
    );
    if (saved.rowCount) {
      imported.push({ numeroTicket: t.numeroTicket, id: String(saved.rows[0].id) });
      if (previo && previo.id === String(saved.rows[0].id)) {
        await anotarCambioTablet(pool, { ticketId: previo.id, numero: t.numeroTicket, deviceId, antes: previo.version, despues: nueva, cambiadoEnMs: t.actualizadoEn })
          .catch((e: Error) => console.warn(`[bascula-import] no se anotó el cambio del #${t.numeroTicket}: ${e.message}`));
      }
    } else {
      // No se actualizó: o llegó un dato más viejo, o el ticket YA se ingresó/liquidó y la báscula lo cambió después.
      // En el segundo caso el ERP conserva lo que ya compró y paga, pero deja MARCADO el cambio para que se revise
      // (el control de integridad lo muestra durante 7 días).
      const numero = String(t.numeroTicket).replace(/\D/g, "").replace(/^0+/, "") || "0";
      const marcado = await pool.query(
        `UPDATE mobile_synced_tickets
            SET raw_payload = jsonb_set(raw_payload, '{cambioPosterior}', $5::jsonb)
          WHERE COALESCE(NULLIF(raw_payload->>'firebaseNegocioId', ''), 'principal') = $1
            AND lower(COALESCE(NULLIF(raw_payload->>'modo', ''), 'principal')) = 'principal'
            AND COALESCE(NULLIF(ltrim(regexp_replace(COALESCE(raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '0'), ''), '0') = $2
            AND (weighing_ticket_id IS NOT NULL OR liquidated_at IS NOT NULL)
            AND mobile_updated_at <= $3
            AND (gross_weight <> $4::numeric OR tare_weight <> $6::numeric OR qualification <> $7::numeric
                 OR upper(btrim(COALESCE(raw_payload->>'cliente', ''))) <> upper(btrim($8::text))
                 OR upper(btrim(COALESCE(raw_payload->>'placa', ''))) <> upper(btrim($9::text)))
            -- «Mantener el ingresado»: el mismo cambio ya descartado no se vuelve a marcar.
            AND NOT (raw_payload ? 'cambioDescartado'
                     AND (raw_payload->'cambioDescartado'->>'pesoBruto')::numeric = $4::numeric
                     AND (raw_payload->'cambioDescartado'->>'pesoTara')::numeric = $6::numeric
                     AND (raw_payload->'cambioDescartado'->>'calificacion')::numeric = $7::numeric
                     AND upper(btrim(COALESCE(raw_payload->'cambioDescartado'->>'cliente', raw_payload->>'cliente', ''))) = upper(btrim($8::text))
                     AND upper(btrim(COALESCE(raw_payload->'cambioDescartado'->>'placa', raw_payload->>'placa', ''))) = upper(btrim($9::text)))
            AND (raw_payload->'cambioPosterior' IS NULL
                 OR (raw_payload->'cambioPosterior'->>'pesoBruto')::numeric <> $4::numeric
                 OR (raw_payload->'cambioPosterior'->>'pesoTara')::numeric <> $6::numeric
                 OR (raw_payload->'cambioPosterior'->>'calificacion')::numeric <> $7::numeric
                 OR upper(btrim(COALESCE(raw_payload->'cambioPosterior'->>'cliente', ''))) <> upper(btrim($8::text))
                 OR upper(btrim(COALESCE(raw_payload->'cambioPosterior'->>'placa', ''))) <> upper(btrim($9::text)))`,
        [idScope || "principal", numero, ts, t.pesoBruto,
         JSON.stringify({ pesoBruto: t.pesoBruto, pesoTara: t.pesoTara, calificacion: t.calificacion, cliente: clienteName, placa: (t.placa ?? "").trim(), en: new Date().toISOString() }),
         t.pesoTara, t.calificacion, clienteName, (t.placa ?? "").trim()]
      );
      if (marcado.rowCount) porRevisar.push(t.numeroTicket);
      // 💲 El PRECIO/QQ que se escribe en la báscula DESPUÉS de ingresar el ticket sí se trae (Liquidaciones lo sugiere).
      // Solo ese campo del ticket: no toca pesos, inventario ni cuentas. Un ticket ya liquidado no cambia.
      await pool.query(
        `UPDATE mobile_synced_tickets
            SET raw_payload = jsonb_set(raw_payload, '{valorPagar}', to_jsonb($4::text))
          WHERE COALESCE(NULLIF(raw_payload->>'firebaseNegocioId', ''), 'principal') = $1
            AND lower(COALESCE(NULLIF(raw_payload->>'modo', ''), 'principal')) = 'principal'
            AND COALESCE(NULLIF(ltrim(regexp_replace(COALESCE(raw_payload->>'numeroTicket', ''), '[^0-9]', '', 'g'), '0'), ''), '0') = $2
            AND weighing_ticket_id IS NOT NULL AND liquidated_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM liquidations l
                             WHERE l.weighing_ticket_id = mobile_synced_tickets.weighing_ticket_id AND l.status <> 'CANCELLED')
            AND mobile_updated_at <= $3
            AND COALESCE(raw_payload->>'valorPagar', '') IS DISTINCT FROM $4::text`,
        [idScope || "principal", numero, ts, String(t.valorPagar ?? "").trim()]
      );
    }
    } catch (err) {
      // Un ticket que falle al guardar (dato raro que pasa el esquema pero no la
      // BD) no debe tumbar toda la sincronización completa: se salta y se sigue.
      skipped++;
      rechazados.push({ numeroTicket: t.numeroTicket, motivo: "El ERP no pudo guardarlo" });
      console.warn(`[bascula-import] ticket omitido (error al guardar) #${String(t.numeroTicket)}: ${(err as Error).message}`);
    }
  }
  return { imported, count: imported.length, skipped, rechazados, porRevisar };
}

// Importa tickets en el formato NATIVO de la app de báscula (por ejemplo desde
// un puente que los lee de Firebase). Solo la web lo usa, así que exige sesión:
// abierto permitía inyectar tickets falsos desde cualquier equipo de la red.
mobileTicketsRouter.post("/import-bascula", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const body = basculaImportSchema.parse(req.body);
  const result = await importBasculaTickets(body.tickets, body.deviceId);
  res.status(201).json(result);
}));

// Trae los tickets desde Firebase ahora mismo (botón "Importar" en la app).
// Con { full: true } ignora la marca incremental y re-lee las colecciones
// completas (recuperación tras borrar datos; la importación es idempotente).
mobileTicketsRouter.post("/refresh-firebase", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Bascula"]), asyncRoute(async (req, res) => {
  const body = z.object({
    full: z.boolean().optional(),
    force: z.boolean().optional(),
    forzar: z.boolean().optional()
  }).parse(req.body ?? {});
  // El flag de "sincronización completa" se acepta por CUERPO o por QUERY, y con
  // varios nombres (full/force/forzar, true/1), para que el botón no dependa de
  // un formato exacto. Cualquiera de ellos en true ⇒ lectura completa sin filtros.
  const truthy = (v: unknown) => v === true || v === "true" || v === "1" || v === 1;
  const full = truthy(body.full) || truthy(body.force) || truthy(body.forzar)
    || truthy(req.query.full) || truthy(req.query.force) || truthy(req.query.forzar);
  const { importFromFirebase } = await import("../../integrations/bascula-firebase.js");
  const result = await importFromFirebase({ full });
  if (!result.ok) throw new ApiError(400, result.reason);
  res.json(result);
}));

// Diagnóstico liviano para ver si el ERP está mirando el negocio Firebase
// correcto y cuántos tickets hay en cada negocio encontrado.
mobileTicketsRouter.get("/firebase-diagnostics", requireAuth, requireAdmin, asyncRoute(async (_req, res) => {
  const { getFirebaseDiagnostics } = await import("../../integrations/bascula-firebase.js");
  res.json(await getFirebaseDiagnostics());
}));

// Nota: un pesaje de báscula no pertenece a ningún accionista (la báscula es
// compartida); el dueño se define al crear el lote. Por eso estas rutas no
// restringen el ticket por accionista.
mobileTicketsRouter.post("/:id/liquidation-preview", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Liquidaciones"]), asyncRoute(async (req, res) => {
  const body = liquidationSchema.parse(req.body);
  res.json(await previewLiquidacionTicket(String(req.params.id), body.precioQQ));
}));

mobileTicketsRouter.post("/:id/liquidate", requireAuth, resolveAccionista, exigirEscrituraEn("tickets", ["Liquidaciones"]), asyncRoute(async (req, res) => {
  const body = liquidationSchema.parse(req.body);
  if (body.cash_register_id) await exigirCajaAbiertaDelAccionista(pool, body.cash_register_id, (req as AuthenticatedRequest).accionistaId);
  const result = await procesarLiquidacionTicket(
    String(req.params.id),
    body.precioQQ,
    body.cash_register_id,
    body.created_by
  );
  res.status(201).json(result);
}));
