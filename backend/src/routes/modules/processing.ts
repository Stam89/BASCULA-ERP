import { aplicarSaldoAFavorPilada } from "../../services/abono-pilada.js";
import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { aplicarMinimoServicio, KG_POR_QQ_100LB, parametrosServicioPilada, selectoraVigente, tarifaPiladoSocio } from "../../services/servicio-pilada.js";
import { pool } from "../../db/pool.js";
import { inTransaction } from "../../db/transaction.js";
import { requireAdmin, requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { anularProcesoProduccion } from "../../services/anular-produccion.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { nextCode } from "../../utils/codes.js";
import { createLotProcessReport } from "../../utils/process-reports.js";
import { descontarSacosServicio } from "../../services/sacos.js";
import { bultosDe, moverSacosMarca, sacosMarcaDelPilado, type SacoMarca } from "../../services/marca-produccion.js";
import { getMatrizId } from "../../services/matriz.js";
import { round2 } from "../../utils/rice-formulas.js";
import { createProductionWorkerPayments, ensureLaborTables, sincronizarNominaBorrador } from "./labor.js";
import { loteAfectaInventarioPropio } from "../../services/patrimonial-inventory.js";
import { loteEsMaquila, tipoOperacionFijado } from "../../utils/maquila.js";
import { KG_PER_QUINTAL, kilogramsToQuintals } from "../../utils/production-units.js";
import { REF_BORRADOR_CASCARA, sincronizarCascaraBorrador, sincronizarInventarioBorrador, tunelesDelBorrador } from "../../services/borrador-pilado-inventario.js";
import { fechaPiladoValida, fecharProcesoEn } from "../../services/fecha-pilado.js";
import { leerCorteArranque } from "../../utils/corte-mes.js";
import { hoyEc } from "../../utils/fechas.js";

export const processingRouter = Router();

// ── Borradores de pilado ────────────────────────────────────────────────────
// "Guardar Proceso" deja el pilado a medias guardado en el servidor (por túnel),
// para poder seguirlo desde cualquier equipo. Al finalizar el lote se borra.

const draftSchema = z.object({
  report: z.record(z.unknown()).default({}),
  pilado_entries: z.array(z.object({
    id: z.string(),
    presentation: z.string(),
    quantityQq: z.number().nonnegative(),
    // MIX Tula/Saco por línea (opcionales por retrocompatibilidad del borrador).
    destino: z.enum(["TULA", "SACO"]).optional(),
    tulas: z.number().nonnegative().optional(),
    // 🏷️ Saco de marca con que se llenó el renglón SACO (entra como bultos llenos de la marca y bajan sus sacos).
    sackId: z.string().uuid().nullable().optional()
  })).default([]),
  saved_by: z.string().uuid().optional(),
  // Bodega de producto terminado donde ya cuenta lo guardado (si no llega, la de producto terminado).
  warehouse_id: z.string().uuid().optional()
});

/** Al cerrar un proceso, lo que su borrador había puesto en inventario se retira (entran las salidas reales). */
async function retirarInventarioDeBorradores(client: PoolClient, processingBatchId: string, dryingReportId: string | null, createdBy?: string | null) {
  const ids = new Set<string>(dryingReportId ? [dryingReportId] : []);
  const r = await client.query(
    "SELECT DISTINCT drying_report_id FROM processing_batch_drying_lots WHERE processing_batch_id = $1 AND drying_report_id IS NOT NULL",
    [processingBatchId]
  );
  for (const x of r.rows) ids.add(String(x.drying_report_id));
  // Un lote sin secado guarda su proceso con el id del lote.
  const lote = await client.query("SELECT lot_id FROM processing_batches WHERE id = $1", [processingBatchId]);
  if (lote.rows[0]?.lot_id) ids.add(String(lote.rows[0].lot_id));
  // 📦 Y los lotes guardados que se pilaron junto con él (también pueden tener su cáscara apartada o ser la clave del borrador).
  const extra = await client.query(
    "SELECT DISTINCT lot_id FROM processing_batch_drying_lots WHERE processing_batch_id = $1 AND drying_report_id IS NULL AND lot_id IS NOT NULL",
    [processingBatchId]
  );
  for (const x of extra.rows) ids.add(String(x.lot_id));
  // El borrador de cualquiera de ellos queda cerrado con esta pilada.
  await client.query("DELETE FROM milling_drafts WHERE drying_report_id = ANY($1::uuid[]) OR lot_id = ANY($1::uuid[])", [[...ids]]);
  for (const id of ids) {
    await sincronizarInventarioBorrador(client, id, null, createdBy);
    await sincronizarCascaraBorrador(client, id, createdBy);
  }
}

// Procesos de pilado guardados (en curso) del accionista activo. Se sigue
// mostrando aunque exista un processing_batch ABIERTO (sin finished_at), así
// se puede recuperar un lote que quedó a medio cerrar por un error de red o de
// validación.
processingRouter.get("/drafts", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(
    `SELECT COALESCE(d.drying_report_id, d.lot_id) AS drying_report_id, d.lot_id IS NOT NULL AS es_lote, d.lot_id AS lote_id,
            d.report, d.pilado_entries, d.saved_at,
            t.tunnel_number, COALESCE(t.rice_type::text, l.rice_type::text) AS rice_type,
            -- 🔗 Pilar juntos: el borrador guarda en report.juntos las otras secadoras; se suman sus QQ y túneles.
            (COALESCE(t.total_quintals, (SELECT SUM(m.quantity) FROM inventory_movements m WHERE m.lot_id = d.lot_id AND m.reference_type = 'saldo_inicial'),
                      (SELECT SUM(wt.quintals) FROM weighing_tickets wt WHERE wt.lot_id = d.lot_id), 0) + COALESCE(j.qq, 0) + COALESCE(jl.qq, 0)) AS total_quintals,
            COALESCE(j.tuneles, ARRAY[]::int[]) AS tuneles_juntos,
            COALESCE(j.lotes, ARRAY[]::text[]) || COALESCE(jl.lotes, ARRAY[]::text[]) AS lotes_juntos,
            COALESCE(jl.n, 0)::int AS lotes_stock_juntos,
            l.lot_code,
            EXISTS (
              SELECT 1 FROM processing_batches b
              WHERE (b.drying_report_id = d.drying_report_id OR b.lot_id = d.lot_id) AND b.finished_at IS NULL AND b.status <> 'CANCELLED'
            ) AS has_open_batch
     FROM milling_drafts d
     LEFT JOIN drying_tunnel_reports t ON t.id = d.drying_report_id
     JOIN lots l ON l.id = COALESCE(t.lot_id, d.lot_id)
     LEFT JOIN LATERAL (
       SELECT SUM(x.total_quintals) AS qq, array_agg(x.tunnel_number ORDER BY x.tunnel_number) AS tuneles,
              array_agg(xl.lot_code::text ORDER BY x.tunnel_number) AS lotes
         FROM drying_tunnel_reports x JOIN lots xl ON xl.id = x.lot_id
        WHERE jsonb_typeof(d.report->'juntos') = 'array'
          AND x.id::text IN (SELECT jsonb_array_elements_text(d.report->'juntos'))
          AND x.id IS DISTINCT FROM d.drying_report_id
     ) j ON true
     -- 📦 Lotes guardados sin secado (report.juntos_lotes): saldo inicial o «Solo pilada».
     LEFT JOIN LATERAL (
       SELECT count(*) AS n, array_agg(y.lot_code::text ORDER BY y.lot_code) AS lotes,
              SUM(CASE WHEN y.saldo_inicial
                   THEN (SELECT SUM(m.quantity) FROM inventory_movements m WHERE m.lot_id = y.id AND m.reference_type = 'saldo_inicial')
                   ELSE (SELECT SUM(wt.quintals) FROM weighing_tickets wt WHERE wt.lot_id = y.id) END) AS qq
         FROM lots y
        WHERE jsonb_typeof(d.report->'juntos_lotes') = 'array'
          AND y.id::text IN (SELECT jsonb_array_elements_text(d.report->'juntos_lotes'))
          AND y.id IS DISTINCT FROM d.lot_id
     ) jl ON true
     WHERE l.accionista_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM processing_batches b
         WHERE (b.drying_report_id = d.drying_report_id OR b.lot_id = d.lot_id) AND b.finished_at IS NOT NULL
       )
     ORDER BY d.saved_at DESC`,
    [accionistaId]
  );
  res.json(result.rows);
}));

// Historial de pilados ya cerrados del accionista activo, con su rendimiento y
// el desglose por presentacion. Es el respaldo para revisar que salio de cada
// lote sin tener que abrir la base de datos.
// Además incluye los SERVICIOS DE PILADO que CEYRO presta a otros accionistas o
// clientes externos, para que todo quede en la misma vista de producción.
processingRouter.get("/history", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;

  const [batches, services] = await Promise.all([
    pool.query(
      `SELECT b.id,
              b.batch_number,
              b.finished_at,
              b.pilador_name,
              b.estibador_name,
              b.polvillo_worker_name,
              l.lot_code,
              t.tunnel_number,
              t.rice_type,
              y.input_paddy_kg,
              y.white_rice_qty,
              y.broken_rice_qty,
              y.fine_broken_rice_qty,
              y.bran_qty,
              y.total_output_kg,
              y.process_loss_kg,
              y.yield_percent,
              y.qq_de_tulas,
              y.rendimiento_snapshot,
              y.precio_venta_blanco,
              y.precio_venta_broken,
              y.precio_venta_fine,
              y.precio_venta_bran,
              y.precio_cascara_manual,
              COALESCE(y.compartido_whatsapp, false) AS compartido_whatsapp,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'presentation', po.presentation,
                         'sack_weight_lb', po.sack_weight_lb,
                         'quantity', po.quantity,
                         'unit', po.unit
                       ) ORDER BY po.sack_weight_lb DESC NULLS LAST)
                FROM processing_outputs po
                WHERE po.processing_batch_id = b.id
                  AND po.is_byproduct = false
              ), '[]'::json) AS presentaciones,
              -- Partidas de cáscara que formaron el lote (cada secadora/ticket) con
              -- su QQ CALIFICADO (el real que entró) y el PRECIO DE COMPRA cruzado
              -- desde su liquidación (module Liquidaciones). Corrige el total de
              -- cáscara (suma de partidas, no un peso arrastrado).
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', dl.id,
                         'weighing_ticket_id', dl.weighing_ticket_id,
                         'farmer_name', dl.farmer_name,
                         'lot_code', dl.lot_code,
                         'quintals', dl.quintals,
                         'numero_bascula', m.raw_payload->>'numeroTicket',
                         'ticket_number', w.ticket_number,
                         'price_per_quintal', liq.price_per_quintal,
                         'precio_manual', dl.precio_cascara_manual
                       ) ORDER BY dl.created_at ASC)
                FROM processing_batch_drying_lots dl
                LEFT JOIN weighing_tickets w ON w.id = dl.weighing_ticket_id
                LEFT JOIN mobile_synced_tickets m ON m.weighing_ticket_id = dl.weighing_ticket_id
                LEFT JOIN LATERAL (
                  SELECT price_per_quintal FROM liquidations lq
                  WHERE lq.weighing_ticket_id = dl.weighing_ticket_id AND lq.status <> 'CANCELLED'
                  ORDER BY lq.created_at DESC LIMIT 1
                ) liq ON true
                WHERE dl.processing_batch_id = b.id
              ), '[]'::json) AS entradas,
              FALSE AS is_service,
              NULL::numeric AS service_rate,
              NULL::numeric AS service_total,
              NULL::varchar AS client_name,
              -- Tarifa de SERVICIO DE PILADO CONGELADA al finalizar el lote
              -- (inmutabilidad histórica). Fallback a la vigente del socio solo si el
              -- lote no tiene valor congelado (lotes muy viejos). Alimenta COSTO PROD.
              COALESCE(y.tarifa_pilada_aplicada, (
                SELECT ts.precio_por_qq FROM tarifario_servicio ts
                 WHERE ts.socio_id = l.accionista_id AND ts.servicio = 'PILADO' AND ts.is_active = true
                   AND ts.fecha_vigencia <= CURRENT_DATE
                 ORDER BY ts.fecha_vigencia DESC, ts.created_at DESC LIMIT 1
              )) AS pilada_rate_per_qq,
              -- Propiedad del lote: OWNED (propio → Gana rendimiento) vs MAQUILA
              -- (servicio → pestaña «Serv. Pilada»). Lo usa el frontend para separar.
              COALESCE(y.ownership, b.ownership) AS ownership,
              l.operation_type AS operation_type
       FROM processing_batches b
       JOIN lots l ON l.id = b.lot_id
       LEFT JOIN drying_tunnel_reports t ON t.id = b.drying_report_id
       LEFT JOIN production_yields y ON y.processing_batch_id = b.id
       WHERE b.finished_at IS NOT NULL
         AND l.accionista_id = $1`,
      [accionistaId]
    ),
    pool.query(
      `SELECT s.id,
              s.processing_batch_id,
              NULL::varchar AS batch_number,
              s.service_date::timestamptz AS finished_at,
              NULL::varchar AS pilador_name,
              NULL::varchar AS estibador_name,
              COALESCE(a.name, s.client_name, 'Cliente') AS lot_code,
              NULL::int AS tunnel_number,
              NULL::varchar AS rice_type,
              NULL::numeric AS input_paddy_kg,
              s.quintals AS white_rice_qty,
              NULL::numeric AS broken_rice_qty,
              NULL::numeric AS fine_broken_rice_qty,
              NULL::numeric AS bran_qty,
              NULL::numeric AS total_output_kg,
              NULL::numeric AS process_loss_kg,
              NULL::numeric AS yield_percent,
              NULL::numeric AS qq_de_tulas,
              '[]'::json AS presentaciones,
              TRUE AS is_service,
              s.rate_per_qq AS service_rate,
              s.total AS service_total,
              COALESCE(a.name, s.client_name, 'Cliente') AS client_name,
              NULL::numeric AS pilada_rate_per_qq
       FROM pilado_services s
       LEFT JOIN accionistas a ON a.id = s.client_accionista_id
       WHERE s.provider_accionista_id = $1`,
      [accionistaId]
    )
  ]);

  const rows = [...batches.rows, ...services.rows]
    .sort((a, b) => new Date(b.finished_at).getTime() - new Date(a.finished_at).getTime())
    .slice(0, 100);

  res.json(rows);
}));

// Marca el cuadro «Gana» de un lote como compartido por WhatsApp (tarjeta verde).
// Valida que el lote pertenezca al accionista activo.
processingRouter.patch("/:id/gana-whatsapp", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const batchId = String(req.params.id);
  const owner = await pool.query(
    `SELECT l.accionista_id FROM processing_batches b JOIN lots l ON l.id = b.lot_id WHERE b.id = $1`,
    [batchId]
  );
  if (!owner.rowCount) throw new ApiError(404, "Lote no encontrado");
  if (accionistaId && owner.rows[0].accionista_id !== accionistaId) {
    throw new ApiError(403, "Este lote no pertenece al accionista activo");
  }
  const shared = req.body?.compartido === false ? false : true;
  const r = await pool.query(
    `UPDATE production_yields SET compartido_whatsapp = $2 WHERE processing_batch_id = $1 RETURNING compartido_whatsapp`,
    [batchId, shared]
  );
  if (!r.rowCount) throw new ApiError(404, "Este lote aún no tiene cuadro de rendimiento");
  res.json({ ok: true, compartido_whatsapp: r.rows[0].compartido_whatsapp });
}));

// 🏷️ Sacos de marca para el renglón SACO del pilado: los de la Matriz y los propios del dueño del arroz (ej. ISABELA de un socio).
processingRouter.get("/marcas-saco", asyncRoute(async (req, res) => {
  const dueno = typeof req.query.dueno === "string" && /^[0-9a-f-]{36}$/i.test(req.query.dueno) ? req.query.dueno : null;
  const r = await pool.query(
    `SELECT id, tipo, marca, calidad, peso_lb::float AS peso_lb, product_id, stock::float AS stock, accionista_id
       FROM sack_inventory
      WHERE categoria = 'MARCA' AND activo AND product_id IS NOT NULL AND peso_lb > 0
        AND (accionista_id IS NULL OR accionista_id = $1::uuid)
      ORDER BY COALESCE(marca, tipo), peso_lb DESC, tipo`,
    [dueno]
  );
  res.json(r.rows);
}));

processingRouter.get("/drafts/:dryingId", asyncRoute(async (req, res) => {
  const result = await pool.query(
    "SELECT COALESCE(drying_report_id, lot_id) AS drying_report_id, report, pilado_entries, saved_at FROM milling_drafts WHERE drying_report_id = $1 OR lot_id = $1",
    [req.params.dryingId]
  );
  res.json(result.rows[0] ?? null);
}));

processingRouter.put("/drafts/:dryingId", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = draftSchema.parse(req.body);

  // La clave es el túnel o, en un lote sin secado (saldo inicial, solo pilada), el lote.
  const drying = await pool.query("SELECT 1 FROM drying_tunnel_reports WHERE id = $1", [req.params.dryingId]);
  const esLote = !drying.rowCount;
  await assertSinRecalentar(pool, esLote ? [] : [String(req.params.dryingId)], esLote ? [String(req.params.dryingId)] : []);
  if (esLote) {
    const lote = await pool.query(
      "SELECT 1 FROM lots WHERE id = $1 AND accionista_id = $2 AND status = 'WEIGHED' AND (saldo_inicial OR operation_type = 'PILADO')",
      [req.params.dryingId, accionistaId]
    );
    if (!lote.rowCount) throw new ApiError(404, "Secado no encontrado");
  }

  const dryingId = String(req.params.dryingId);
  const cerrado = await pool.query(
    "SELECT 1 FROM processing_batches WHERE (drying_report_id = $1 OR lot_id = $1) AND finished_at IS NOT NULL AND status <> 'CANCELLED' LIMIT 1",
    [dryingId]
  );
  if (cerrado.rowCount) throw new ApiError(409, "Este túnel ya se piló y se cerró: no se puede guardar otra vez su proceso.");

  // 🔗 Lo que se pila junto (otras secadoras y lotes guardados de Stock): del mismo socio y que no esté en otro proceso guardado.
  const lista = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))].filter((x) => x !== dryingId && /^[0-9a-f-]{36}$/i.test(x)) : []);
  const juntos = lista(body.report.juntos), juntosLotes = lista(body.report.juntos_lotes);

  await ensureLaborTables();
  const result = await inTransaction(async (client) => {
    if (juntosLotes.length) {
      const libres = await client.query(
        "SELECT id FROM lots WHERE id = ANY($1::uuid[]) AND accionista_id = $2 AND status IN ('WEIGHED', 'IN_PROCESS') AND (saldo_inicial OR operation_type = 'PILADO')",
        [juntosLotes, accionistaId]
      );
      if (libres.rowCount !== juntosLotes.length) throw new ApiError(409, "Uno de los lotes de Stock ya no está disponible para pilar. Actualiza y vuelve a elegirlo.");
    }
    if (juntos.length || juntosLotes.length) {
      const otro = await client.query(
        `SELECT 1 FROM milling_drafts md
          WHERE COALESCE(md.drying_report_id, md.lot_id) <> $1
            AND (md.drying_report_id = ANY($2::uuid[]) OR md.lot_id = ANY($3::uuid[])
              OR (jsonb_typeof(md.report->'juntos') = 'array' AND md.report->'juntos' ?| $4::text[])
              OR (jsonb_typeof(md.report->'juntos_lotes') = 'array' AND md.report->'juntos_lotes' ?| $5::text[]))
          LIMIT 1`,
        [dryingId, juntos, juntosLotes, juntos, juntosLotes]
      );
      if (otro.rowCount) throw new ApiError(409, "Una de las secadoras o lotes elegidos ya está en otro proceso guardado.");
    }
    const antes = await tunelesDelBorrador(client, dryingId);
    const r = await client.query(
      `INSERT INTO milling_drafts (${esLote ? "lot_id" : "drying_report_id"}, accionista_id, report, pilado_entries, saved_by)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
       ON CONFLICT ${esLote ? "(lot_id) WHERE lot_id IS NOT NULL" : "(drying_report_id)"} DO UPDATE SET
         report = EXCLUDED.report,
         pilado_entries = EXCLUDED.pilado_entries,
         saved_by = EXCLUDED.saved_by,
         saved_at = now()
       RETURNING COALESCE(drying_report_id, lot_id) AS drying_report_id, report, pilado_entries, saved_at`,
      [dryingId, accionistaId, JSON.stringify(body.report), JSON.stringify(body.pilado_entries), body.saved_by ?? null]
    );
    // Lo ya pilado y guardado cuenta en inventario desde ahora.
    await sincronizarInventarioBorrador(client, dryingId, { entradas: body.pilado_entries, reporte: body.report, warehouseId: body.warehouse_id }, body.saved_by);
    // 💼 Y ya aparece en Nómina › Pagos (pilador, estibador y polvillo): cada guardado actualiza, no suma otro pago.
    await sincronizarNominaBorrador(client, dryingId, { entradas: body.pilado_entries, reporte: body.report }, body.saved_by);
    // 🌾 La cáscara de sus secadoras (la principal y las juntadas) ya entró a la piladora: sale de bodega.
    for (const id of new Set([...antes, ...(await tunelesDelBorrador(client, dryingId))])) await sincronizarCascaraBorrador(client, id, body.saved_by);
    return r.rows[0];
  });
  res.json(result);
}));

processingRouter.delete("/drafts/:dryingId", asyncRoute(async (req, res) => {
  await ensureLaborTables();
  await inTransaction(async (client) => {
    await sincronizarNominaBorrador(client, String(req.params.dryingId), null);
    const tuneles = await tunelesDelBorrador(client, String(req.params.dryingId));
    await client.query("DELETE FROM milling_drafts WHERE drying_report_id = $1 OR lot_id = $1", [req.params.dryingId]);
    // Descartado: lo que había puesto en inventario se retira y la cáscara vuelve a bodega.
    await sincronizarInventarioBorrador(client, String(req.params.dryingId), null);
    for (const id of tuneles) await sincronizarCascaraBorrador(client, id);
  });
  res.status(204).end();
}));

const QQ_TO_KG = KG_PER_QUINTAL;

const productionUnitSchema = z.enum(["QQ", "KG", "SACK"]);

const productionOutputSchema = z.object({
  product_id: z.string().uuid(),
  warehouse_id: z.string().uuid(),
  quantity: z.number().positive(),
  unit: productionUnitSchema.default("QQ"),
  kg_per_unit: z.number().positive().optional(),
  presentation: z.string().optional(),
  sack_weight_lb: z.number().positive().optional()
});

// El arroz blanco puede ser 0 cuando el cierre real del lote solo reporta
// subproductos. Las salidas que sí se insertan en inventario continúan siendo
// estrictamente positivas para respetar el CHECK de processing_outputs.
const whiteRiceOutputSchema = productionOutputSchema.extend({
  quantity: z.number().nonnegative(),
  unit: productionUnitSchema.default("QQ")
});

// 🔁 Lo abonado al cobro de «Solo secado» de los lotes de esta pilada que pasaron a servicio completo ya secos
// (POST /process-flow/lots/:id/servicio-completo deja ese cobro en lo abonado). Se descuenta del cobro de la pilada.
async function creditoSecadoDelLote(client: PoolClient, lotId: string, batchId: string): Promise<number> {
  const r = await client.query(
    `SELECT COALESCE(SUM(a.amount), 0)::float AS credito
       FROM accounts_receivable a
       JOIN lots l ON l.id = a.reference_id
      WHERE a.reference_type = 'secado_service' AND a.status <> 'CANCELLED'
        AND upper(COALESCE(l.operation_type, '')) = 'SECADO_PILADO'
        AND a.reference_id IN (SELECT $1::uuid UNION SELECT lot_id FROM processing_batch_drying_lots WHERE processing_batch_id = $2)`,
    [lotId, batchId]
  );
  return Math.round(Number(r.rows[0]?.credito ?? 0) * 100) / 100;
}

const finishProductionSchema = z.object({
  lot_id: z.string().uuid(),
  drying_report_id: z.string().uuid().optional(),
  is_maquila: z.boolean().default(false),
  farmer_id: z.string().uuid().optional(),
  input_paddy_kg: z.number().positive().optional(),
  // Destino del arroz pilado. SELECCION = va en tulas reutilizables al módulo de
  // selección → NO se descuentan sacos de empaque. EMPAQUE = se empaca en sacos
  // físicos → se descuentan del inventario de la matriz. Por compatibilidad, si
  // no se envía se infiere: con presentaciones = EMPAQUE, sin ellas = SELECCION.
  destino: z.enum(["SELECCION", "EMPAQUE"]).optional(),
  white_rice: whiteRiceOutputSchema,
  // Desglose del pilado por presentacion (100 LB, 25 LB...). Antes solo se
  // guardaba el total y se perdia en cuantos sacos de cada tipo salio, que es
  // justo lo que hace falta para vender y para revisar el historial.
  white_rice_presentations: z.array(z.object({
    presentation: z.string().min(1),
    sack_weight_lb: z.number().positive().optional(),
    quantity: z.number().positive(),
    // MIX por línea: TULA (va a Selección, no descuenta sacos) o SACO (comercial,
    // descuenta sacos). Sin destino explícito se trata como SACO (retrocompat).
    // `tulas` = N.º de tulas de esa línea (base del estibador), solo si TULA.
    destino: z.enum(["TULA", "SACO"]).optional(),
    tulas: z.number().nonnegative().optional(),
    // 🏷️ Saco de marca (renglón SACO): el arroz entra como bultos llenos de la marca y los sacos bajan aquí, una vez.
    sack_id: z.string().uuid().nullable().optional()
  })).optional(),
  broken_rice: productionOutputSchema.extend({
    unit: productionUnitSchema.default("QQ")
  }).optional(),
  fine_broken_rice: productionOutputSchema.extend({
    unit: productionUnitSchema.default("QQ")
  }).optional(),
  bran: productionOutputSchema.extend({
    unit: productionUnitSchema.default("QQ")
  }).optional(),
  // ♻️ Rechazo de la selectora (grano que la selectora saca): subproducto RECHAZO.
  rechazo: productionOutputSchema.extend({
    unit: productionUnitSchema.default("QQ")
  }).optional(),
  packaging_supply_id: z.string().uuid().optional(),
  sacks_used: z.number().nonnegative().optional(),
  service_rate_per_qq: z.number().nonnegative().optional(),
  pilador_name: z.string().optional(),
  estibador_name: z.string().optional(),
  polvillo_worker_name: z.string().optional(),
  tulas: z.number().nonnegative().optional(),
  // QQ totales de las tulas: base INDEPENDIENTE del arroz pilado para pagar al pilador.
  qq_de_tulas: z.number().nonnegative().optional(),
  // SERVICIO DE PILADA: el cliente pide su arroz en sacos de la planta (marca +
  // peso). Se descuentan del inventario de sacos y se le cobran aparte.
  sacos_servicio: z.array(z.object({
    sack_id: z.string().uuid(),
    cantidad: z.number().int().positive()
  })).optional(),
  // 📅 Día en que de verdad se piló (producción de días anteriores registrada después). Sin dato = hoy.
  fecha_pilado: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  created_by: z.string().uuid().optional()
});

type FinishProductionInput = z.infer<typeof finishProductionSchema>;

function outputToKg(output: z.infer<typeof productionOutputSchema>): number {
  if (output.unit === "KG") return round3(output.quantity);
  if (output.unit === "QQ") return round3(output.quantity * QQ_TO_KG);
  if (!output.kg_per_unit) {
    throw new ApiError(400, "Debe indicar kg_per_unit para salidas medidas en sacos");
  }
  return round3(output.quantity * output.kg_per_unit);
}

function outputToQq(output: z.infer<typeof productionOutputSchema>): number {
  if (output.unit === "QQ") return round3(output.quantity);
  return round3(outputToKg(output) / QQ_TO_KG);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Cobro del servicio de pilado. CEYRO es la piladora: cuando pila arroz que no
 * es suyo, cobra por quintal SEGÚN EL REPORTE DE PILADO. La presentación
 * encarece el trabajo (ensacar en arrobas o en 10 lb da muchos más sacos por
 * quintal), así que suma un recargo. Los precios salen de Configuración.
 */
async function calcularServicioPilado(
  client: PoolClient,
  presentaciones: Array<{ presentation: string; quantity: number }>,
  totalQq: number
) {
  const r = await client.query(
    `SELECT COALESCE(pilado_precio_qq, 0) base,
            COALESCE(pilado_recargo_arroba, 0) arroba,
            COALESCE(pilado_recargo_10lb, 0) diez
     FROM labor_rates WHERE socio_id IS NULL LIMIT 1`
  );
  const base = Number(r.rows[0]?.base ?? 0);
  const recargoArroba = Number(r.rows[0]?.arroba ?? 0);
  const recargo10 = Number(r.rows[0]?.diez ?? 0);

  // Una arroba son 25 libras; el saco de 10 lb tiene su propio recargo.
  const recargoDe = (presentacion: string): { valor: number; etiqueta: string } => {
    const p = String(presentacion ?? "").toUpperCase().replace(/\s/g, "");
    if (p.includes("10LB")) return { valor: recargo10, etiqueta: "10 lb" };
    if (p.includes("@") || p.includes("ARROBA") || p.includes("25LB")) return { valor: recargoArroba, etiqueta: "arroba" };
    return { valor: 0, etiqueta: "saco normal" };
  };

  // Sin desglose se cobra todo a precio base sobre el total del reporte.
  const lineas = presentaciones.length
    ? presentaciones
    : [{ presentation: "", quantity: totalQq }];

  const detalle = lineas.map((l) => {
    const qq = round2(Number(l.quantity));
    const rec = recargoDe(l.presentation);
    const precioQq = round2(base + rec.valor);
    return {
      presentacion: l.presentation || "sin desglose",
      quintales: qq,
      precio_base_qq: base,
      recargo_qq: rec.valor,
      concepto_recargo: rec.etiqueta,
      precio_total_qq: precioQq,
      subtotal: round2(qq * precioQq)
    };
  });

  const total = round2(detalle.reduce((s, d) => s + d.subtotal, 0));
  const qq = round2(detalle.reduce((s, d) => s + d.quintales, 0));
  // adicional = recargos por sacos < 100 lb (arroba / 10 lb), sumados directo del
  // desglose (no como total-base, para no arrastrar redondeos de $0.01).
  const adicional_sacos = round2(detalle.reduce((s, d) => s + d.quintales * d.recargo_qq, 0));
  return { detalle, total, quintales: qq, precio_base_qq: base, adicional_sacos, tarifa_promedio_qq: qq > 0 ? round2(total / qq) : base };
}

function buildOutputRows(body: FinishProductionInput) {
  const presentaciones = body.white_rice_presentations ?? [];

  // El desglose no puede contradecir al total: si no cuadran, algo se quedo
  // sin cargar y el stock saldria mal.
  if (presentaciones.length) {
    const suma = round3(presentaciones.reduce((total, p) => total + p.quantity, 0));
    const totalPilado = round3(body.white_rice.quantity);
    if (Math.abs(suma - totalPilado) > 0.01) {
      throw new ApiError(
        400,
        `El desglose por presentacion suma ${suma} y el total de pilado es ${totalPilado}. Revisa las cantidades.`
      );
    }
  }

  // Una fila por presentacion, para que quede registrado cuanto salio en sacos
  // de 100 LB, de 25 LB, etc. Sin desglose se guarda el total, como siempre.
  const rows = presentaciones.length
    ? presentaciones.map((p) => {
        const output = {
          ...body.white_rice,
          quantity: p.quantity,
          presentation: p.presentation,
          sack_weight_lb: p.sack_weight_lb
        };
        return { label: "ARROZ_BLANCO", isByproduct: false, output, kg: outputToKg(output) };
      })
    : body.white_rice.quantity > 0 ? [
        {
          label: "ARROZ_BLANCO",
          isByproduct: false,
          output: body.white_rice,
          kg: outputToKg(body.white_rice)
        }
      ] : [];

  if (body.broken_rice) {
    rows.push({
      label: "ARROCILLO_34",
      isByproduct: true,
      output: body.broken_rice,
      kg: outputToKg(body.broken_rice)
    });
  }

  if (body.fine_broken_rice) {
    rows.push({
      label: "ARROCILLO_FINO",
      isByproduct: true,
      output: body.fine_broken_rice,
      kg: outputToKg(body.fine_broken_rice)
    });
  }

  if (body.bran) {
    rows.push({
      label: "POLVILLO_AFRECHO",
      isByproduct: true,
      output: body.bran,
      kg: outputToKg(body.bran)
    });
  }

  if (body.rechazo) {
    rows.push({
      label: "RECHAZO",
      isByproduct: true,
      output: body.rechazo,
      kg: outputToKg(body.rechazo)
    });
  }

  if (!rows.length) {
    throw new ApiError(400, "Debe registrar al menos una salida real de produccion");
  }

  return rows;
}

/** El lote que llega al cerrar debe ser el del proceso (o uno de los lotes de su secado): si no, las salidas irían al lote equivocado. */
async function exigirLoteDelProceso(client: PoolClient, processingBatchId: string, batchLotId: string, loteIndicado: string): Promise<void> {
  if (loteIndicado === batchLotId) return;
  const vinculado = await client.query(
    "SELECT 1 FROM processing_batch_drying_lots WHERE processing_batch_id = $1 AND lot_id = $2 LIMIT 1",
    [processingBatchId, loteIndicado]
  );
  if (!vinculado.rowCount) throw new ApiError(409, "El lote indicado no pertenece a este proceso de producción.");
}

export async function cerrarProcesoProduccion(processingBatchId: string, body: FinishProductionInput) {
  const fechaPilado = fechaPiladoValida(body.fecha_pilado, await leerCorteArranque(pool));
  return inTransaction(async (client) => {
    const batchResult = await client.query(
      `SELECT b.*, l.farmer_id AS lot_farmer_id, l.is_maquila AS lot_is_maquila,
              l.operation_type AS lot_operation_type,
              l.accionista_id AS lot_accionista_id, l.lot_code AS lot_code,
              (SELECT name FROM accionistas WHERE id = l.accionista_id) AS lot_accionista_name
       FROM processing_batches b
       JOIN lots l ON l.id = b.lot_id
       WHERE b.id = $1
       FOR UPDATE OF b, l`,
      [processingBatchId]
    );
    if (!batchResult.rowCount) throw new ApiError(404, "Proceso no encontrado");

    const batch = batchResult.rows[0];
    if (batch.finished_at) throw new ApiError(409, "El proceso ya fue cerrado");
    await exigirLoteDelProceso(client, processingBatchId, String(batch.lot_id), body.lot_id);
    // Lo que el «Proceso guardado» ya tenía en inventario se retira: ahora entran las salidas reales del lote.
    await retirarInventarioDeBorradores(client, processingBatchId, batch.drying_report_id ?? null, body.created_by);

    // El arroz procesado pertenece al accionista dueño del lote, sin importar
    // qué accionista tenga seleccionado el usuario que cierra la pilada.
    const accionistaId = batch.lot_accionista_id;

    // HERENCIA DESDE BÁSCULA: si el lote tiene tipo de operación, ÉL decide si es
    // Servicio de Pilada (maquila) — el operador ya no puede cambiarlo a mano (ni
    // marcar como maquila arroz PROPIO, ni al revés). Solo los lotes antiguos sin
    // tipo conservan la regla anterior (checkbox / ownership / bandera del lote).
    const isMaquila = tipoOperacionFijado({ operation_type: batch.lot_operation_type })
      ? loteEsMaquila({ operation_type: batch.lot_operation_type, is_maquila: batch.lot_is_maquila })
      : Boolean(body.is_maquila || batch.ownership === "MAQUILA" || batch.lot_is_maquila);
    const farmerId = body.farmer_id ?? batch.lot_farmer_id;
    if (isMaquila && !farmerId) {
      throw new ApiError(400, "La maquila requiere agricultor/cliente tercero");
    }

    const inputPaddyKg = round3(body.input_paddy_kg ?? Number(batch.input_quantity));
    const outputs = buildOutputRows(body);
    const totalOutputKg = round3(outputs.reduce((sum, item) => sum + item.kg, 0));

    // Merma = ingreso - salida. En el negocio arrocero un rendimiento MAYOR al
    // peso de ingreso es un beneficio real (grano que rinde más), NO un error: NO
    // se bloquea el guardado. Cuando la salida supera al ingreso no hay merma (se
    // registra 0; la ganancia de rendimiento queda reflejada en yield_percent, que
    // supera el 100%). El clamp a 0 respeta además los CHECK de la BD
    // (processing_losses.quantity >= 0 y production_yields.process_loss_kg >= 0).
    const processLossKg = round3(Math.max(0, inputPaddyKg - totalOutputKg));

    const processedQq = outputToQq(body.white_rice);
    const sacksUsed = round3(body.sacks_used ?? 0);

    // 🏷️ Marca del saco por renglón (no en maquila: ese arroz no es de la empresa). buildOutputRows pone primero una fila
    // de ARROZ_BLANCO por presentación y en el mismo orden, así que la fila i es la presentación i.
    const presBody = body.white_rice_presentations ?? [];
    const baseCode = String((await client.query("SELECT code FROM products WHERE id = $1", [body.white_rice.product_id])).rows[0]?.code ?? "");
    const sacosMarca = isMaquila
      ? new Map<string, SacoMarca>()
      : await sacosMarcaDelPilado(client, presBody.filter((p) => p.destino !== "TULA").map((p) => p.sack_id), { baseCode, accionistaId: accionistaId ?? null, estricto: true });
    const sacoDeFila = (i: number, label: string): SacoMarca | null => {
      const p = label === "ARROZ_BLANCO" && i < presBody.length ? presBody[i] : null;
      if (!p || p.destino === "TULA" || !p.sack_id) return null;
      const s = sacosMarca.get(p.sack_id) ?? null;
      if (s && p.sack_weight_lb && Math.abs(Number(p.sack_weight_lb) - s.peso_lb) > 0.001) {
        throw new ApiError(400, `El saco «${s.tipo}» es de ${s.peso_lb} LB y el renglón dice ${p.sack_weight_lb} LB. Revisa la marca de ese renglón.`);
      }
      return s;
    };
    const bultosMarca = new Map<string, { saco: SacoMarca; bultos: number }>();
    let packagingAlert: null | {
      insumoId: string;
      nombre: string;
      stockActual: number;
      nivelCritico: number;
      isCritical: boolean;
    } = null;

    for (const [i, item] of outputs.entries()) {
      const saco = sacoDeFila(i, item.label);
      await client.query(
        `INSERT INTO processing_outputs
         (processing_batch_id, product_id, warehouse_id, quantity, unit, presentation, sack_weight_lb, is_byproduct, sack_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          processingBatchId,
          item.output.product_id,
          item.output.warehouse_id,
          item.output.quantity,
          item.output.unit,
          item.output.presentation ?? null,
          item.output.sack_weight_lb ?? null,
          item.isByproduct,
          saco?.id ?? null
        ]
      );

      if (isMaquila) {
        await client.query(
          `INSERT INTO third_party_custody
           (processing_batch_id, lot_id, farmer_id, product_id, product_label, quantity, unit, presentation, sack_weight_lb, kg_equivalent)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            processingBatchId,
            body.lot_id,
            farmerId,
            item.output.product_id,
            item.label,
            item.output.quantity,
            item.output.unit,
            item.output.presentation ?? null,
            item.output.sack_weight_lb ?? null,
            item.kg
          ]
        );
      } else {
        // Con marca: bultos llenos de la marca (producto de la marca + libras del saco); sin marca: arroz suelto como siempre.
        const qqFila = outputToQq(item.output);
        await client.query(
          `INSERT INTO inventory_movements
           (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id, sack_weight_lb, notes)
           VALUES ($1, $2, $3, 'PROCESS_OUTPUT', $4, 'processing_batches', $5, 'OWNED', $6, $7, $8, $9)`,
          [
            saco ? saco.product_id : item.output.product_id,
            item.output.warehouse_id,
            body.lot_id,
            item.output.quantity,
            processingBatchId,
            body.created_by,
            accionistaId,
            saco ? saco.peso_lb : null,
            saco ? `🏷️ ${bultosDe(qqFila, saco.peso_lb)} bultos llenos ${saco.tipo}` : null
          ]
        );
        if (saco) {
          const b = bultosMarca.get(saco.id) ?? { saco, bultos: 0 };
          b.bultos += bultosDe(qqFila, saco.peso_lb);
          bultosMarca.set(saco.id, b);
        }
      }
    }

    // ── MIX Tula/Saco por línea: inventario y descuento de sacos diferenciado ──
    // Las tulas suelen agotarse a mitad del proceso, así que un mismo lote puede
    // salir parte en TULAS (van a Selección, tula reutilizable → NO descuenta
    // sacos comerciales) y parte en SACOS (producto terminado comercial → SÍ
    // descuenta sacos de la matriz). Cada presentación trae su `destino`; sin él
    // se trata como SACO (retrocompat: el empaque de siempre). El arroz blanco
    // completo (tula + saco) igual entra al stock de producto terminado, de donde
    // Selección jala su parte. NO se tocan pesos ni tickets.
    const presLines = body.white_rice_presentations ?? [];
    const anyLineDestino = presLines.some((p) => p.destino);
    // QQ en tulas: de las líneas marcadas, o del campo antiguo qq_de_tulas.
    const tulaQq = anyLineDestino
      ? round3(presLines.filter((p) => p.destino === "TULA").reduce((s, p) => s + Number(p.quantity), 0))
      : round3(body.qq_de_tulas ?? 0);
    // QQ en sacos = total del arroz blanco − lo que fue en tulas.
    const sacoQq = round3(Math.max(0, processedQq - tulaQq));
    // N.º de tulas (base del estibador): de las líneas, o del campo antiguo `tulas`.
    const tulasCount = anyLineDestino
      ? presLines.filter((p) => p.destino === "TULA").reduce((s, p) => s + (Number(p.tulas) || 0), 0)
      : Number(body.tulas ?? 0);

    // SACOS: desde 2026-09 los sacos se descuentan al VENDER (Confirmar
    // Preparación del pedido, por marca y peso), NO al pilar. Aquí solo se CUENTAN
    // las sacas de arroz blanco en saco: son la base del pago del estibador.
    // Excepción: Servicio de Pilada con sacos de la planta (más abajo).
    const lotCode = (batch.lot_code as string | null) ?? body.lot_id;
    const socioNombre = (batch.lot_accionista_name as string | null) ?? "Matriz";

    let sacosMatriz: Array<{ tipo: string; sacos: number; nuevo_stock: number }> = [];
    for (const { saco, bultos } of bultosMarca.values()) {
      if (!(bultos > 0)) continue;
      const nuevo = await moverSacosMarca(client, saco.id, bultos, `🏷️ Producción · Lote ${lotCode} · ${socioNombre}: ${bultos} bultos llenos`, { refBatch: processingBatchId });
      sacosMatriz.push({ tipo: saco.tipo, sacos: bultos, nuevo_stock: nuevo });
    }
    const sacosPorPeso = new Map<number, number>();
    for (const p of presLines) {
      if (p.destino === "TULA") continue; // tula reutilizable: no es saca
      if (!p.sack_weight_lb || p.sack_weight_lb <= 0) continue;
      const nSacos = Math.round((Number(p.quantity) * 100) / p.sack_weight_lb);
      if (nSacos > 0) sacosPorPeso.set(p.sack_weight_lb, (sacosPorPeso.get(p.sack_weight_lb) ?? 0) + nSacos);
    }
    const sacasArrozBlanco = [...sacosPorPeso.values()].reduce((a, b) => a + b, 0);
    // 🧺 QQ en ARROBAS (sacos de 25 y 10 LB): el estibador los cobra a la tarifa «$ por saca (@)».
    const qqArroba = round3(presLines.filter((p) => p.destino !== "TULA" && Number(p.sack_weight_lb) > 0 && Number(p.sack_weight_lb) <= 25)
      .reduce((s, p) => s + (Number(p.quantity) || 0), 0));

    if (body.packaging_supply_id && sacksUsed > 0) {
      const supply = await client.query(
        "SELECT * FROM insumos WHERE id = $1 FOR UPDATE",
        [body.packaging_supply_id]
      );
      if (!supply.rowCount) throw new ApiError(404, "Insumo de empaque no encontrado");

      const stock = Number(supply.rows[0].stock_actual);
      if (stock < sacksUsed) {
        throw new ApiError(409, `Stock insuficiente de ${supply.rows[0].nombre}`);
      }

      const newStock = round3(stock - sacksUsed);
      const updatedSupply = await client.query(
        `UPDATE insumos
         SET stock_actual = $2, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [body.packaging_supply_id, newStock]
      );
      await client.query(
        `INSERT INTO insumo_movements
         (insumo_id, movement, quantity, reference_type, reference_id, notes, created_by)
         VALUES ($1, 'CONSUMPTION', $2, 'processing_batches', $3, $4, $5)`,
        [
          body.packaging_supply_id,
          -sacksUsed,
          processingBatchId,
          "Consumo automatico por empaque de arroz pilado",
          body.created_by
        ]
      );

      packagingAlert = {
        insumoId: updatedSupply.rows[0].id,
        nombre: updatedSupply.rows[0].nombre,
        stockActual: Number(updatedSupply.rows[0].stock_actual),
        nivelCritico: Number(updatedSupply.rows[0].nivel_critico),
        isCritical: Number(updatedSupply.rows[0].stock_actual) < Number(updatedSupply.rows[0].nivel_critico)
      };
    }

    await client.query(
      `INSERT INTO processing_losses (processing_batch_id, loss_type, quantity, notes)
       VALUES ($1, 'MERMA_PROCESO', $2, $3)`,
      [processingBatchId, processLossKg, "Merma calculada automaticamente al cerrar produccion"]
    );

    // ── Cobro del servicio de pilado ──
    // La matriz es la piladora. Cobra cuando pila arroz que NO es suyo: de otro
    // accionista o de un cliente externo (maquila). Su propio arroz no se cobra
    // a sí mismo. El valor sale del reporte de pilado y de la presentación.
    const matrizId = await getMatrizId(client);
    const esDeOtroAccionista = Boolean(accionistaId) && accionistaId !== matrizId;
    const cobraServicio = isMaquila || esDeOtroAccionista;

    let servicio = await calcularServicioPilado(
      client,
      (body.white_rice_presentations ?? []).map((p) => ({ presentation: p.presentation, quantity: p.quantity })),
      processedQq
    );
    // Tarifa PILADO del socio dueño del lote (Configuración › Tarifario de Servicios): es la que se le cobra.
    const fechaCierre = fechaPilado ?? hoyEc();
    const tarifaSocio = accionistaId ? await tarifaPiladoSocio(client, accionistaId, fechaCierre) : null;
    // ⚖️ Pilada a un CLIENTE (maquila): tarifa de Configuración › Parámetros de planta y cobro mínimo por rendimiento
    // ((kg de cáscara ÷ 100) + %).
    let notaMinimo = "";
    if (isMaquila) {
      const ps = await parametrosServicioPilada(client);
      const aj = aplicarMinimoServicio(servicio.detalle, { base: ps.tarifa ?? servicio.precio_base_qq, kgEntrada: inputPaddyKg, minimoPct: ps.minimoPct });
      servicio = { ...servicio, ...aj };
      if (aj.aplico_minimo) notaMinimo = ` · mínimo por rendimiento: salieron ${aj.qq_reales} QQ, se cobran ${aj.qq_minimo} QQ`;
    } else if (esDeOtroAccionista) {
      // ⚖️ Socio (dueño 2026-12-04, Excel de STALYN): pilada a tarifa pareja por QQ ($3.75 en el Tarifario), sin recargo
      // por saco (los sacos se le cobran al despachar, según el pedido). Se cobra lo MAYOR entre los QQ en blanco y los
      // QQ de cáscara que entraron (kg ÷ 45.36, quintal de 100 lb).
      const parejo = servicio.detalle.map((l) => ({ ...l, recargo_qq: 0 }));
      const aj = aplicarMinimoServicio(parejo, { base: tarifaSocio ?? servicio.precio_base_qq, kgEntrada: inputPaddyKg, minimoPct: 0, kgPorQQ: KG_POR_QQ_100LB });
      servicio = { ...servicio, ...aj };
      if (aj.aplico_minimo) notaMinimo = ` · se cobra por la cáscara: ${inputPaddyKg.toLocaleString("en-US")} kg ÷ ${KG_POR_QQ_100LB} = ${aj.qq_minimo} QQ (en blanco salieron ${aj.qq_reales})`;
    }
    // 🧹 SELECTORA (pedido del dueño 2026-11-06): su dueño cobra por QQ de arroz pilado y la cuenta queda a quien es el
    // arroz (socio) o a la Matriz (cliente o propio). Solo en 0.11: el Corriente no pasa por la selectora.
    // Dueño 2026-12-04: al socio la pilada se le cobra aparte ($3.75) y la selectada ($0.75) también: ya NO se resta de
    // la pilada.
    const selectora = /CORRIENTE/i.test(baseCode) ? null : await selectoraVigente(client, fechaCierre);
    const qqSelectora = round2(processedQq);
    const montoSelectora = selectora ? round2(qqSelectora * selectora.tarifa) : 0;
    const descuentoSelectora = 0;
    const piladoAmount = cobraServicio ? round2(servicio.total - descuentoSelectora) : 0;
    const serviceRate = descuentoSelectora > 0 && servicio.quintales > 0 ? round2(piladoAmount / servicio.quintales) : servicio.tarifa_promedio_qq;
    // ── REGLA DE NEGOCIO 'Servicio Completo' (SECADO_PILADO) ──
    // La tarifa de PILADO YA INCLUYE todo el proceso de secado. NO se
    // cobra un rubro separado de secado: eso duplicaba el cobro. El
    // único adicional válido es el recargo por sacos < 100 lb (arroba / 10 lb),
    // que ya viene sumado dentro de `piladoAmount` (calcularServicioPilado).
    const esServicioCompleto = String(batch.lot_operation_type ?? "") === "SECADO_PILADO";
    const secadoAmount = 0; // se elimina el rubro de secado en Servicio Completo
    const secadoRate = 0;
    // 🔁 Lote que era «Solo secado» y pasó a servicio completo ya secado: lo que el cliente abonó al cobro del secado
    // se le descuenta aquí (el resto de ese cobro se anuló al pasarlo). Así no paga el secado dos veces.
    const creditoSecado = cobraServicio && esServicioCompleto ? await creditoSecadoDelLote(client, String(body.lot_id), processingBatchId) : 0;
    const serviceAmount = round2(Math.max(0, piladoAmount - creditoSecado));
    let maquilaOrderId: string | null = null;
    let receivableId: string | null = null;
    let clienteNombre = "";

    if (cobraServicio && serviceAmount > 0) {
      const maquila = await client.query(
        `INSERT INTO maquila_orders
         (lot_id, farmer_id, service_type, input_quantity, price_per_quintal, total_service_amount, status)
         VALUES ($1, $2, 'PILADO_MAQUILA', $3, $4, $5, 'CONFIRMED')
         RETURNING id`,
        [body.lot_id, farmerId ?? null, inputPaddyKg, serviceRate, serviceAmount]
      );
      maquilaOrderId = maquila.rows[0].id;

      clienteNombre = esDeOtroAccionista
        ? (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "accionista"
        : (await client.query("SELECT full_name FROM farmers WHERE id = $1", [farmerId])).rows[0]?.full_name ?? "cliente";

      // El detalle explica de dónde sale el valor, presentación por presentación.
      const desglose = servicio.detalle
        .map((d) => `${d.quintales} QQ en ${d.presentacion} a $${d.precio_total_qq}/QQ = $${d.subtotal}`)
        .join(" · ");
      // 'Servicio Completo': tarifa unificada (incluye secado) + adicional por
      // sacos < 100 lb si aplica. Otros (Solo Pilada, socio): desglose normal.
      const montoBase = round2(servicio.quintales * servicio.precio_base_qq);
      const adic = servicio.adicional_sacos;
      const notaSelectora = descuentoSelectora > 0
        ? ` · menos selectora de ${selectora?.proveedor}: ${qqSelectora} QQ × $${selectora?.tarifa} = $${descuentoSelectora} · queda $${serviceAmount}`
        : "";
      const notaCreditoSecado = creditoSecado > 0.005 ? ` · menos lo abonado al secado: $${creditoSecado.toFixed(2)} · queda $${serviceAmount.toFixed(2)}` : "";
      const desc = esServicioCompleto
        ? `Servicio Completo (Secado + Pilado) a ${clienteNombre}: ${servicio.quintales} QQ × $${servicio.precio_base_qq}/QQ = $${montoBase}${adic > 0.005 ? ` (+ Adicional Sacos <100lb: $${adic})` : ""}${notaMinimo}${notaSelectora}${notaCreditoSecado}`
        : `Pilado a ${clienteNombre}: ${servicio.quintales} QQ — ${desglose}${notaMinimo}${notaSelectora}`;

      const receivable = await client.query(
        `INSERT INTO accounts_receivable
         (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
         VALUES ($1, $5, 'pilado_service', $2, $3, $4, $4)
         RETURNING id`,
        [matrizId, maquilaOrderId, desc, serviceAmount, esDeOtroAccionista ? null : farmerId]
      );
      receivableId = receivable.rows[0].id;

      let payableId: string | null = null;
      if (esDeOtroAccionista) {
        const ap = await client.query(
          `INSERT INTO accounts_payable
           (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
           VALUES ($1, NULL, 'pilado_service', $2, $3, $4, $4)
           RETURNING id`,
          [accionistaId, maquilaOrderId, desc, serviceAmount]
        );
        payableId = ap.rows[0].id;
      }

      const svc = await client.query(
        `INSERT INTO pilado_services
           (provider_accionista_id, client_accionista_id, client_name, lot_id, processing_batch_id, quintals, rate_per_qq, total, receivable_id, payable_id, detalle, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [matrizId, esDeOtroAccionista ? accionistaId : null, esDeOtroAccionista ? null : clienteNombre,
         body.lot_id, processingBatchId, servicio.quintales, serviceRate, serviceAmount, receivableId, payableId,
         JSON.stringify(descuentoSelectora > 0
           ? [...servicio.detalle, { presentacion: `selectora (se paga a ${selectora?.proveedor})`, quintales: qqSelectora, precio_base_qq: 0, recargo_qq: 0, concepto_recargo: "selectora", precio_total_qq: -Number(selectora?.tarifa), subtotal: -descuentoSelectora }]
           : servicio.detalle),
         body.created_by ?? null]
      );
      await client.query("UPDATE accounts_receivable SET reference_id = $2 WHERE id = $1", [receivableId, svc.rows[0].id]);
      if (payableId) await client.query("UPDATE accounts_payable SET reference_id = $2 WHERE id = $1", [payableId, svc.rows[0].id]);
      // 💈 Si el socio abonó por adelantado, esta pilada se descuenta sola de su saldo a favor.
      if (esDeOtroAccionista && payableId && receivableId) await aplicarSaldoAFavorPilada(client, String(accionistaId), receivableId, payableId);
    }

    // 🧹 Cuenta por pagar al dueño de la selectora: del socio dueño del arroz o, si no, de la Matriz.
    let cargoSelectora: { proveedor: string; quintales: number; tarifa: number; total: number; paga: string } | null = null;
    if (selectora && montoSelectora > 0) {
      const paga = esDeOtroAccionista ? String(accionistaId) : matrizId;
      const ap = await client.query(
        `INSERT INTO accounts_payable (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
         VALUES ($1, NULL, 'selectora_servicio', $2, $3, $4, $4)
         RETURNING id`,
        [paga, processingBatchId, `Selectora · ${selectora.proveedor} · Lote ${lotCode}: ${qqSelectora} QQ × $${selectora.tarifa}/QQ`, montoSelectora]
      );
      await client.query(
        `INSERT INTO selectora_cargos (processing_batch_id, lot_id, provider_id, accionista_id, quintales, tarifa_qq, total, payable_id, fecha)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date)`,
        [processingBatchId, body.lot_id, selectora.provider_id, paga, qqSelectora, selectora.tarifa, montoSelectora, ap.rows[0].id, fechaCierre]
      );
      cargoSelectora = {
        proveedor: selectora.proveedor, quintales: qqSelectora, tarifa: selectora.tarifa, total: montoSelectora,
        paga: esDeOtroAccionista ? socioNombre : "la Matriz"
      };
    }

    // ── Sacos de la planta en un SERVICIO DE PILADA ──
    // Solo cuando el grano es del cliente (maquila) y pidió sacos de la planta:
    // se descuentan de la bodega de la matriz y nace una Cuenta por Cobrar aparte
    // (cantidad × precio al cliente del saco), enlazada a este proceso.
    let sacosServicio: { detalle: Array<{ tipo: string; sacos: number; precio: number; subtotal: number }>; total: number; receivable_id: string | null } | null = null;
    if (isMaquila && body.sacos_servicio?.length) {
      const cliente = clienteNombre
        || (farmerId ? (await client.query("SELECT full_name FROM farmers WHERE id = $1", [farmerId])).rows[0]?.full_name : null)
        || "cliente";
      const r = await descontarSacosServicio(client, body.sacos_servicio, {
        concepto: `Servicio de pilada · Lote ${lotCode} · Cliente: ${cliente}`,
        processingBatchId
      });
      sacosMatriz = r.detalle.map((d) => ({ tipo: d.tipo, sacos: d.sacos, nuevo_stock: d.nuevo_stock }));
      let sacosReceivableId: string | null = null;
      if (r.total > 0) {
        const desc = `Sacos para servicio de pilada a ${cliente} · Lote ${lotCode}: `
          + r.detalle.map((d) => `${d.sacos} × ${d.tipo} a $${d.precio.toFixed(2)} = $${d.subtotal.toFixed(2)}`).join(" · ");
        const ar = await client.query(
          `INSERT INTO accounts_receivable
           (accionista_id, farmer_id, reference_type, reference_id, description, amount, balance)
           VALUES ($1, $2, 'sacos_servicio', $3, $4, $5, $5)
           RETURNING id`,
          [matrizId, farmerId ?? null, processingBatchId, desc, r.total]
        );
        sacosReceivableId = ar.rows[0].id;
      }
      sacosServicio = { detalle: r.detalle, total: r.total, receivable_id: sacosReceivableId };
    }

    const yieldPercent = round3((totalOutputKg / inputPaddyKg) * 100);
    // INMUTABILIDAD HISTÓRICA: se congela la tarifa PILADO vigente del socio dueño
    // del lote al momento de finalizar. Los lotes anteriores no cambian si luego
    // se edita la tarifa en Configuración.
    const tarifaPiladaAplicada = tarifaSocio;
    const yieldResult = await client.query(
        `INSERT INTO production_yields
       (processing_batch_id, lot_id, ownership, input_paddy_kg,
        white_rice_qty, white_rice_unit, white_rice_kg,
        broken_rice_qty, broken_rice_unit, broken_rice_kg,
        fine_broken_rice_qty, fine_broken_rice_unit, fine_broken_rice_kg,
        bran_qty, bran_unit, bran_kg,
        total_output_kg, process_loss_kg, yield_percent,
        packaging_supply_id, sacks_used, sack_presentation_data, service_rate_per_qq, service_amount,
        qq_de_tulas, tarifa_pilada_aplicada, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
               $21, $22::jsonb, $23, $24, $25, $26, $27)
       RETURNING *`,
      [
        processingBatchId,
        body.lot_id,
        isMaquila ? "MAQUILA" : "OWNED",
        inputPaddyKg,
        body.white_rice.quantity,
        body.white_rice.unit,
        outputToKg(body.white_rice),
        body.broken_rice?.quantity ?? 0,
        body.broken_rice?.unit ?? "QQ",
        body.broken_rice ? outputToKg(body.broken_rice) : 0,
        body.fine_broken_rice?.quantity ?? 0,
        body.fine_broken_rice?.unit ?? "QQ",
        body.fine_broken_rice ? outputToKg(body.fine_broken_rice) : 0,
        body.bran?.quantity ?? 0,
        body.bran?.unit ?? "QQ",
        body.bran ? outputToKg(body.bran) : 0,
        totalOutputKg,
        processLossKg,
        yieldPercent,
        body.packaging_supply_id ?? null,
        sacksUsed,
        JSON.stringify(outputs.map((item) => ({
          label: item.label,
          presentation: item.output.presentation ?? "",
          quantity: item.output.quantity,
          unit: item.output.unit,
          qq_equivalent: outputToQq(item.output),
          sack_weight_lb: item.output.sack_weight_lb ?? null,
          kg: item.kg
        }))),
        serviceRate,
        serviceAmount,
        tulaQq,
        tarifaPiladaAplicada,
        body.created_by
      ]
    );

    // ── CUADRO DE RENDIMIENTO (foto exacta al cierre, estilo Excel de piladora) ──
    // Se congela el desglose y los porcentajes del lote y se guarda como snapshot
    // en el rendimiento. Queda ligado al lote (y por tanto a su ACCIONISTA dueño),
    // de modo que en el historial cada socio ve exclusivamente sus propios cuadros.
    {
      const entradaQq = round3(inputPaddyKg / QQ_TO_KG);
      const blancoTotal = processedQq;
      const brokenQq = body.broken_rice ? outputToQq(body.broken_rice) : 0;
      const fineQq = body.fine_broken_rice ? outputToQq(body.fine_broken_rice) : 0;
      const branQq = body.bran ? outputToQq(body.bran) : 0;
      const subTotal = round3(brokenQq + fineQq + branQq);
      const pct = (x: number) => (entradaQq > 0 ? round2((x / entradaQq) * 100) : 0);
      const snapshot = {
        fecha: new Date().toISOString(),
        accionista_id: accionistaId,
        accionista_nombre: (batch.lot_accionista_name as string | null) ?? null,
        lote: (batch.lot_code as string | null) ?? null,
        entrada_cascara_qq: entradaQq,
        arroz_blanco: {
          total_qq: round2(blancoTotal),
          tula_qq: round2(tulaQq),
          saco_qq: round2(sacoQq),
          tulas_count: tulasCount,
          presentaciones: presLines.map((p) => ({
            presentation: p.destino === "TULA" ? "TULA" : p.presentation,
            quantity: round2(Number(p.quantity)),
            sack_weight_lb: p.sack_weight_lb ?? null,
            destino: p.destino ?? "SACO"
          }))
        },
        subproductos: [
          { label: "Arrocillo 3/4", qq: round2(brokenQq), lb_por_saco: body.broken_rice?.sack_weight_lb ?? null },
          { label: "Arrocillo Fino", qq: round2(fineQq), lb_por_saco: body.fine_broken_rice?.sack_weight_lb ?? null },
          { label: "Polvillo", qq: round2(branQq), lb_por_saco: body.bran?.sack_weight_lb ?? null }
        ].filter((s) => s.qq > 0),
        rendimientos: {
          // Rendimiento estándar (arroz blanco sobre cáscara de entrada).
          arroz_blanco_pct: pct(blancoTotal),
          // Excedente/crecimiento: (blanco − entrada)/entrada (negativo = merma).
          arroz_blanco_crecimiento_pct: entradaQq > 0 ? round2(((blancoTotal - entradaQq) / entradaQq) * 100) : 0,
          subproductos: {
            "Arrocillo 3/4": pct(brokenQq),
            "Arrocillo Fino": pct(fineQq),
            "Polvillo": pct(branQq)
          },
          subproductos_pct_total: pct(subTotal),
          merma_pct: round2(Math.max(0, 100 - pct(blancoTotal) - pct(subTotal)))
        }
      };
      await client.query(
        "UPDATE production_yields SET rendimiento_snapshot = $2::jsonb WHERE id = $1",
        [yieldResult.rows[0].id, JSON.stringify(snapshot)]
      );
    }

    const piladoReport = await createLotProcessReport(client, {
      lotId: body.lot_id,
      stage: "PILADO",
      title: `Informe de pilado ${batch.batch_number}`,
      referenceType: "processing_batches",
      referenceId: processingBatchId,
      data: {
        batch_number: batch.batch_number,
        is_maquila: isMaquila,
        input_paddy_kg: inputPaddyKg,
        outputs: outputs.map((item) => ({
          label: item.label,
          quantity: item.output.quantity,
          unit: item.output.unit,
          kg: item.kg
        }))
      },
      createdBy: body.created_by
    });

    await createLotProcessReport(client, {
      lotId: body.lot_id,
      stage: "RENDIMIENTO",
      title: `Rendimiento ${batch.batch_number}`,
      referenceType: "production_yields",
      referenceId: yieldResult.rows[0].id,
      data: {
        input_paddy_kg: inputPaddyKg,
        total_output_kg: totalOutputKg,
        process_loss_kg: processLossKg,
        yield_percent: yieldPercent,
        sacks_used: sacksUsed,
        service_amount: serviceAmount
      },
      createdBy: body.created_by,
      parentReportId: piladoReport.id
    });

    const updatedBatch = await client.query(
      `UPDATE processing_batches
       SET status = 'PAID', finished_at = now(),
           pilador_name = COALESCE($2, pilador_name),
           estibador_name = COALESCE($3, estibador_name),
           polvillo_worker_name = COALESCE($4, polvillo_worker_name)
       WHERE id = $1 RETURNING *`,
      [processingBatchId, body.pilador_name ?? null, body.estibador_name ?? null, body.polvillo_worker_name ?? null]
    );

    // Nómina: calcula automáticamente el pago del pilador, estibador y
    // encargado de llenado de polvillo según las tarifas vigentes.
    const arrocilloQq = round3(
      (body.broken_rice ? outputToQq(body.broken_rice) : 0) +
      (body.fine_broken_rice ? outputToQq(body.fine_broken_rice) : 0)
    );
    const polvilloQq = body.bran ? outputToQq(body.bran) : 0;
    await createProductionWorkerPayments(client, {
      batchId: processingBatchId,
      piladorName: updatedBatch.rows[0].pilador_name,
      estibadorName: updatedBatch.rows[0].estibador_name,
      polvilloName: body.polvillo_worker_name || updatedBatch.rows[0].polvillo_worker_name || null,
      // Pilador: cobra por TODO el arroz pilado (tula + saco) por QQ + sacas.
      qq: processedQq,
      // Estibador (MIX): la porción en TULAS se paga por N.º de tulas y la porción
      // en SACOS por QQ + sacas + arrocillo. En un lote mixto cobra ambas partes.
      qqSaco: sacoQq,
      qqArroba,
      qqDeTulas: tulaQq,
      // Pago por saca (pilador y estibador): sacos físicos de arroz blanco
      // realmente consumidos (solo líneas en saco). En tulas es 0.
      sacas: sacasArrozBlanco,
      arrocillo: arrocilloQq,
      polvillo: polvilloQq,
      tulas: tulasCount,
      createdBy: body.created_by ?? null
    });

    if (batch.drying_report_id) {
      await client.query(
        `UPDATE lots
         SET status = 'PROCESSED', is_maquila = $2
         WHERE id IN (
           SELECT lot_id
           FROM processing_batch_drying_lots
           WHERE processing_batch_id = $1
         )`,
        [processingBatchId, isMaquila]
      );
    } else {
      // Desde Stock: el lote principal y los lotes que se pilaron junto con él.
      await client.query(
        `UPDATE lots SET status = 'PROCESSED', is_maquila = $2
          WHERE id = $1 OR id IN (SELECT lot_id FROM processing_batch_drying_lots WHERE processing_batch_id = $3)`,
        [body.lot_id, isMaquila, processingBatchId]
      );
    }

    // 📅 Producción de un día anterior: todo lo de este cierre pasa a esa fecha.
    if (fechaPilado) {
      await fecharProcesoEn(client, processingBatchId, fechaPilado);
      updatedBatch.rows[0] = (await client.query("SELECT * FROM processing_batches WHERE id = $1", [processingBatchId])).rows[0];
    }

    // El cobro de pilado se informa SIEMPRE que se haya generado, no solo en
    // maquila: así el frontend puede confirmar en pantalla que la cuenta por
    // cobrar de CEYRO y la por pagar del accionista quedaron creadas.
    const servicioPilado = cobraServicio && serviceAmount > 0
      ? {
        cliente: clienteNombre,
        es_accionista: esDeOtroAccionista,
        quintales: servicio.quintales,
        total: serviceAmount,
        detalle: servicio.detalle
      }
      : null;

    return {
      batch: updatedBatch.rows[0],
      yield: yieldResult.rows[0],
      packagingAlert,
      sacos_matriz: sacosMatriz,
      sacos_servicio: sacosServicio,
      servicio_pilado: servicioPilado,
      selectora: cargoSelectora,
      maquila: isMaquila
        ? {
          maquilaOrderId,
          receivableId,
          serviceQuantityQq: processedQq,
          serviceRatePerQq: serviceRate,
          serviceAmount,
          // Desglose Secado + Pilado (secadoAmount = 0 si el secado ya se cobró aparte).
          piladoAmount,
          secadoRatePerQq: secadoRate,
          secadoAmount
        }
        : null,
      custodyMode: isMaquila
    };
  });
}

// Freno de stock negativo de materia prima (cáscara). Verifica, DENTRO de la
// misma transacción del cierre, que la existencia real del lote alcance para el
// consumo que se va a registrar. Si no alcanza, lanza 400 con un mensaje claro
// para que el frontend lo muestre como alerta y el usuario cuadre el inventario.
// Nota: inventory_stock es una VISTA (SUM sobre inventory_movements); aquí se
// suma directo con FOR-UPDATE-free porque el batch ya serializa con FOR UPDATE.
async function assertStockNoNegativo(
  client: PoolClient,
  productId: string,
  warehouseId: string,
  lotId: string,
  consumo: number
): Promise<void> {
  const r = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)::numeric AS qq
     FROM inventory_movements
     WHERE product_id = $1 AND warehouse_id = $2 AND lot_id = $3
       AND reference_type IS DISTINCT FROM $4`,
    [productId, warehouseId, lotId, REF_BORRADOR_CASCARA]
  );
  const disponible = Number(r.rows[0]?.qq ?? 0);
  // Tolerancia de 1 g (0.001 QQ) para no bloquear por redondeos.
  if (disponible - consumo < -0.001) {
    throw new ApiError(
      400,
      `⚠️ Stock insuficiente de Cáscara. El lote requiere restar ${consumo.toFixed(2)} QQ pero solo hay ${disponible.toFixed(2)} QQ. Realice un Ajuste/Cuadre Manual primero.`
    );
  }
}

processingRouter.post("/", asyncRoute(async (req, res) => {
  const body = z.object({
    lot_id: z.string().uuid(),
    drying_report_id: z.string().uuid().optional(),
    // 🔗 PILAR JUNTOS: otros túneles secos del MISMO socio cuyo arroz se mezcló antes de entrar a la piladora
    // (pedido del dueño 2026-10-19). Entran a este mismo proceso: suman su cáscara y sus lotes quedan pilados.
    drying_report_ids_extra: z.array(z.string().uuid()).max(6).default([]),
    // 📦 Lotes guardados SIN secado (cáscara seca del saldo inicial) que se pilan en esta misma pilada (Desde Stock).
    lot_ids_extra: z.array(z.string().uuid()).max(10).default([]),
    process_type: z.string().default("PILADO"),
    ownership: z.enum(["OWNED", "MAQUILA", "SERVICE_ONLY"]),
    input_product_id: z.string().uuid(),
    input_warehouse_id: z.string().uuid(),
    input_quantity: z.number().positive(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    await assertSinRecalentar(client, [body.drying_report_id, ...body.drying_report_ids_extra], [body.lot_id, ...body.lot_ids_extra]);
    let lotId = body.lot_id;
    let inputQuantity = body.input_quantity;
    let dryingLots: Array<{
      lot_id: string;
      lot_code: string;
      farmer_name: string | null;
      net_weight_kg: string | number;
      quintals: string | number;
      weighing_ticket_id: string | null;
      drying_report_id?: string;
    }> = [];

    if (body.drying_report_id) {
      const drying = await client.query(
        `SELECT *
         FROM drying_tunnel_reports
         WHERE id = $1
         FOR UPDATE`,
        [body.drying_report_id]
      );
      if (!drying.rowCount) throw new ApiError(404, "Tunel secado no encontrado");
      if (drying.rows[0].status !== "COMPLETED") {
        throw new ApiError(400, "Debe finalizar el secado antes de pasarlo a produccion");
      }

      // Finalizar son dos pasos: abrir el proceso y cerrarlo. Si un intento
      // anterior alcanzo a abrirlo pero fallo al cerrar, se reusa el proceso
      // abierto en vez de dejar el tunel trabado sin poder reintentar. La
      // entrada de materia prima ya quedo registrada, no se vuelve a descontar.
      // (El FOR UPDATE de arriba serializa dos clics seguidos en Finalizar.)
      const alreadyProcessed = await client.query(
        `SELECT *
         FROM processing_batches
         WHERE (drying_report_id = $1 OR id IN (SELECT processing_batch_id FROM processing_batch_drying_lots WHERE drying_report_id = $1))
           AND status <> 'CANCELLED'
         ORDER BY started_at ASC
         LIMIT 1`,
        [body.drying_report_id]
      );
      if (alreadyProcessed.rowCount) {
        const abierto = alreadyProcessed.rows[0];
        // Entró JUNTO con otro túnel (pilar juntos): no se pila aparte.
        if (abierto.drying_report_id && abierto.drying_report_id !== body.drying_report_id) {
          const t = (await client.query("SELECT tunnel_number FROM drying_tunnel_reports WHERE id = $1", [abierto.drying_report_id])).rows[0];
          throw new ApiError(409, `El arroz de este túnel ya entró a la pilada junto con la secadora ${t?.tunnel_number ?? "?"}.`);
        }
        if (abierto.finished_at) {
          throw new ApiError(409, "Este tunel ya fue cerrado");
        }
        if (abierto.status === "CANCELLED") {
          throw new ApiError(409, "El proceso de este tunel fue anulado");
        }
        return abierto;
      }

      const linkedLots = await client.query(
        `SELECT lot_id, lot_code, farmer_name, net_weight_kg, quintals, weighing_ticket_id
         FROM drying_tunnel_report_lots
         WHERE drying_report_id = $1
         ORDER BY created_at ASC`,
        [body.drying_report_id]
      );
      if (!linkedLots.rowCount) {
        throw new ApiError(400, "El tunel no tiene lotes vinculados");
      }

      dryingLots = linkedLots.rows;
      lotId = drying.rows[0].lot_id;
      inputQuantity = Number(drying.rows[0].input_weight_kg);

      // 🔗 Túneles que se pilan JUNTO con este: mismo socio, mismo tipo de arroz y misma clase (propio / servicio).
      const extras = [...new Set(body.drying_report_ids_extra)].filter((x) => x !== body.drying_report_id);
      if (extras.length) {
        const clase = async (dryingLotId: string) => {
          const r = (await client.query("SELECT accionista_id, operation_type, is_maquila FROM lots WHERE id = $1", [dryingLotId])).rows[0];
          return { acc: r?.accionista_id ?? null, servicio: loteEsMaquila({ operation_type: r?.operation_type, is_maquila: r?.is_maquila }) };
        };
        const base = await clase(lotId);
        const tipo = (t: unknown) => (String(t ?? "0.11").toUpperCase() === "CORRIENTE" ? "CORRIENTE" : "0.11");
        for (const extraId of extras) {
          const ex = (await client.query("SELECT * FROM drying_tunnel_reports WHERE id = $1 FOR UPDATE", [extraId])).rows[0];
          if (!ex) throw new ApiError(404, "Uno de los túneles para pilar juntos no existe.");
          const nombre = `el túnel ${ex.tunnel_number ?? "?"}`;
          if (ex.status !== "COMPLETED") throw new ApiError(400, `Finaliza primero el secado de ${nombre} para pilarlo junto.`);
          const usado = (await client.query(
            `SELECT 1 FROM processing_batches b
              WHERE b.status <> 'CANCELLED'
                AND (b.drying_report_id = $1 OR b.id IN (SELECT processing_batch_id FROM processing_batch_drying_lots WHERE drying_report_id = $1))
              LIMIT 1`, [extraId]
          )).rowCount;
          if (usado) throw new ApiError(409, `El arroz de ${nombre} ya entró a otra pilada.`);
          if (tipo(ex.rice_type) !== tipo(drying.rows[0].rice_type)) throw new ApiError(409, `${nombre} es de otro tipo de arroz (0.11 / corriente): no se pueden pilar juntos.`);
          const c = await clase(ex.lot_id);
          if (c.acc !== base.acc) throw new ApiError(409, `${nombre} es de otro socio: solo se pilan juntos lotes del mismo socio.`);
          if (c.servicio !== base.servicio) throw new ApiError(409, `${nombre} es de servicio y el otro es propio (o al revés): no se pueden pilar juntos.`);
          const lotesEx = (await client.query(
            `SELECT lot_id, lot_code, farmer_name, net_weight_kg, quintals, weighing_ticket_id
               FROM drying_tunnel_report_lots WHERE drying_report_id = $1 ORDER BY created_at ASC`, [extraId]
          )).rows;
          if (!lotesEx.length) throw new ApiError(400, `${nombre} no tiene lotes vinculados.`);
          dryingLots.push(...lotesEx.map((l) => ({ ...l, drying_report_id: extraId })));
          inputQuantity += Number(ex.input_weight_kg ?? 0);
        }
      }
    } else {
      // Candado sobre el lote: serializa dos clics seguidos en Finalizar, para
      // que el segundo espere y vea el proceso del primero en vez de abrir otro.
      const lote = await client.query("SELECT id FROM lots WHERE id = $1 FOR UPDATE", [body.lot_id]);
      if (!lote.rowCount) throw new ApiError(404, "Lote no encontrado");

      // Pilado directo desde stock (sin secadora): se rechaza cualquier lote que
      // ya tenga un proceso (abierto o cerrado, con o sin secadora), para no
      // duplicar la producción de un lote ya pilado por la vía de la secadora.
      const alreadyStarted = await client.query(
        `SELECT *
         FROM processing_batches
         WHERE lot_id = $1
           AND status <> 'CANCELLED'
         ORDER BY started_at ASC
         LIMIT 1`,
        [body.lot_id]
      );
      if (alreadyStarted.rowCount) {
        const abierto = alreadyStarted.rows[0];
        if (abierto.finished_at) {
          throw new ApiError(409, "Este lote ya fue procesado (pilado)");
        }
        // Solo se reutiliza un proceso abierto del mismo origen directo (sin secadora).
        if (!abierto.drying_report_id) return abierto;
        throw new ApiError(409, "Este lote ya tiene un proceso en curso desde secadora");
      }
    }

    // El batch hereda el accionista de su lote (no del header del usuario).
    const batchLotOwner = await client.query("SELECT accionista_id FROM lots WHERE id = $1", [lotId]);
    const batchAccionistaId = batchLotOwner.rows[0]?.accionista_id ?? null;

    const batch = await client.query(
      `INSERT INTO processing_batches
       (batch_number, lot_id, drying_report_id, process_type, ownership, input_product_id, input_quantity, status, started_at, created_by, accionista_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'CONFIRMED', now(), $8, $9)
       RETURNING *`,
      [
        nextCode("PROC"),
        lotId,
        body.drying_report_id ?? null,
        body.process_type,
        body.ownership,
        body.input_product_id,
        inputQuantity,
        body.created_by,
        batchAccionistaId
      ]
    );

    await client.query(
      "UPDATE processing_batches SET estado_lote_previo = (SELECT status::text FROM lots WHERE id = $2) WHERE id = $1",
      [batch.rows[0].id, lotId]
    );

    if (body.drying_report_id) {
      for (const linkedLot of dryingLots) {
        // Un grupo de secado puede mezclar ingresos de 0.11 y CORRIENTE en el
        // MISMO lote: cada ingreso descuenta la cáscara con la que entró a bodega
        // (su propio movimiento IN), no la del primer ingreso del lote.
        const porIngreso = linkedLot.weighing_ticket_id
          ? await client.query(
            `SELECT m.product_id, m.warehouse_id, m.ownership, m.accionista_id
             FROM inventory_movements m
             JOIN products p ON p.id = m.product_id
             WHERE m.reference_type = 'weighing_tickets'
               AND m.reference_id = $1
               AND m.lot_id = $2
               AND m.movement = 'IN'
               AND p.product_type = 'RAW_MATERIAL'
             ORDER BY m.created_at ASC
             LIMIT 1`,
            [linkedLot.weighing_ticket_id, linkedLot.lot_id]
          )
          : null;
        const sourceStock = porIngreso?.rowCount ? porIngreso : await client.query(
          `SELECT m.product_id, m.warehouse_id, m.ownership, m.accionista_id
           FROM inventory_movements m
           JOIN products p ON p.id = m.product_id
           WHERE m.lot_id = $1
             AND m.movement = 'IN'
             AND p.product_type = 'RAW_MATERIAL'
           ORDER BY m.created_at ASC
           LIMIT 1`,
          [linkedLot.lot_id]
        );
        const inputProductId = sourceStock.rows[0]?.product_id ?? body.input_product_id;
        const inputWarehouseId = sourceStock.rows[0]?.warehouse_id ?? body.input_warehouse_id;
        const inputOwnership = sourceStock.rows[0]?.ownership ?? body.ownership;
        const inputAccionistaId = sourceStock.rows[0]?.accionista_id ?? batchAccionistaId;

        await client.query(
          `INSERT INTO processing_batch_drying_lots
           (processing_batch_id, drying_report_id, lot_id, lot_code, farmer_name, net_weight_kg, quintals, weighing_ticket_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            batch.rows[0].id,
            linkedLot.drying_report_id ?? body.drying_report_id,
            linkedLot.lot_id,
            linkedLot.lot_code,
            linkedLot.farmer_name,
            linkedLot.net_weight_kg,
            linkedLot.quintals,
            linkedLot.weighing_ticket_id
          ]
        );
        // Solo se descuenta materia prima del inventario PROPIO si el lote es una
        // COMPRA. En lotes de servicio el grano es del cliente: consumirlo del
        // stock patrimonial genera saldos negativos irreales (bug de cáscara).
        const lotMeta = await client.query("SELECT operation_type FROM lots WHERE id = $1", [linkedLot.lot_id]);
        if (loteAfectaInventarioPropio(lotMeta.rows[0]?.operation_type)) {
          // Freno de stock negativo: la cáscara consumida no puede superar la
          // existencia real del lote (evita saldos irreales tipo -1.90 QQ). Si no
          // alcanza, se bloquea la transacción y el usuario debe cuadrar primero.
          await assertStockNoNegativo(client, inputProductId, inputWarehouseId, linkedLot.lot_id, Number(linkedLot.quintals));
          await client.query(
            `INSERT INTO inventory_movements
             (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id)
             VALUES ($1, $2, $3, 'PROCESS_INPUT', $4, 'processing_batches', $5, $6, $7, $8)`,
            [
              inputProductId,
              inputWarehouseId,
              linkedLot.lot_id,
              -Number(linkedLot.quintals),
              batch.rows[0].id,
              inputOwnership,
              body.created_by,
              inputAccionistaId
            ]
          );
        }
      }

      await client.query(
        `UPDATE lots
         SET status = 'IN_PROCESS'
         WHERE id IN (
           SELECT lot_id FROM drying_tunnel_report_lots WHERE drying_report_id = $1
         )`,
        [body.drying_report_id]
      );
    } else {
      const sourceStock = await client.query(
        `SELECT m.product_id, m.warehouse_id, m.ownership
         FROM inventory_movements m
         JOIN products p ON p.id = m.product_id
         WHERE m.lot_id = $1
           AND m.movement = 'IN'
           AND p.product_type = 'RAW_MATERIAL'
         ORDER BY m.created_at ASC
         LIMIT 1`,
        [lotId]
      );
      const inputProductId = sourceStock.rows[0]?.product_id ?? body.input_product_id;
      const inputWarehouseId = sourceStock.rows[0]?.warehouse_id ?? body.input_warehouse_id;
      const inputOwnership = sourceStock.rows[0]?.ownership ?? body.ownership;
      const inputAccionistaId = sourceStock.rows[0]?.accionista_id ?? batchAccionistaId;

      // Solo se descuenta materia prima del inventario PROPIO si el lote es una
      // COMPRA. En lotes de servicio el grano es del cliente y no debe tocar el
      // stock patrimonial.
      const lotMeta = await client.query("SELECT operation_type FROM lots WHERE id = $1", [lotId]);
      if (loteAfectaInventarioPropio(lotMeta.rows[0]?.operation_type)) {
        // processing_batches.input_quantity está expresado en KG (alimenta los
        // reportes de rendimiento). El inventario de cáscara, en cambio, se
        // registra en QQ. Comparar/descontar los kg como si fueran QQ inflaba el
        // consumo 45,359 veces (98,17 QQ aparecían como 4.452,92 QQ).
        const inputQuantityQq = kilogramsToQuintals(inputQuantity);
        if (!(inputQuantityQq > 0)) {
          throw new ApiError(400, "La cantidad de cáscara del lote no es válida.");
        }
        // Freno de stock negativo (igual que en el flujo desde secadora).
        await assertStockNoNegativo(client, inputProductId, inputWarehouseId, lotId, inputQuantityQq);
        await client.query(
          `INSERT INTO inventory_movements
           (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id)
           VALUES ($1, $2, $3, 'PROCESS_INPUT', $4, 'processing_batches', $5, $6, $7, $8)`,
          [inputProductId, inputWarehouseId, lotId, -inputQuantityQq, batch.rows[0].id, inputOwnership, body.created_by, inputAccionistaId]
        );
      }
      await client.query("UPDATE lots SET status = 'IN_PROCESS' WHERE id = $1", [lotId]);
    }
    // 📦 Lotes guardados sin secado que entran a esta misma pilada (Desde Stock con varios lotes).
    const lotesExtra = [...new Set(body.lot_ids_extra)].filter((x) => x !== lotId);
    if (lotesExtra.length) {
      const batchId = String(batch.rows[0].id);
      const tipo = (t: unknown) => (String(t ?? "0.11").toUpperCase() === "CORRIENTE" ? "CORRIENTE" : "0.11");
      const baseLot = (await client.query("SELECT accionista_id, rice_type, operation_type, is_maquila FROM lots WHERE id = $1", [lotId])).rows[0];
      const baseServicio = loteEsMaquila({ operation_type: baseLot?.operation_type, is_maquila: baseLot?.is_maquila });
      const lineaLote = async (id: string) => {
        const st = (await client.query(
          `SELECT m.product_id, m.warehouse_id, m.ownership, m.accionista_id, SUM(m.quantity)::float AS qq
             FROM inventory_movements m JOIN products p ON p.id = m.product_id
            WHERE m.lot_id = $1 AND p.product_type = 'RAW_MATERIAL' AND m.reference_type IS DISTINCT FROM $2
            GROUP BY m.product_id, m.warehouse_id, m.ownership, m.accionista_id HAVING SUM(m.quantity) > 0.0005`,
          [id, REF_BORRADOR_CASCARA]
        )).rows as Array<{ product_id: string; warehouse_id: string; ownership: string; accionista_id: string | null; qq: number }>;
        return st;
      };
      // Sin secado, el lote principal también queda enlazado: así la pilada lista (y suma) todos sus lotes.
      if (!body.drying_report_id) {
        const p = (await client.query("SELECT lot_code FROM lots WHERE id = $1", [lotId])).rows[0];
        const qqP = round3(kilogramsToQuintals(inputQuantity));
        await client.query(
          `INSERT INTO processing_batch_drying_lots (processing_batch_id, drying_report_id, lot_id, lot_code, farmer_name, net_weight_kg, quintals)
           VALUES ($1, NULL, $2, $3, NULL, $4, $5)`,
          [batchId, lotId, p?.lot_code ?? "—", inputQuantity, qqP]
        );
      }
      let extraKg = 0;
      for (const exId of lotesExtra) {
        const ex = (await client.query("SELECT * FROM lots WHERE id = $1 FOR UPDATE", [exId])).rows[0];
        if (!ex) throw new ApiError(404, "Uno de los lotes para pilar juntos no existe.");
        const nombre = `el lote ${ex.lot_code}`;
        if ((await client.query("SELECT 1 FROM drying_tunnel_reports WHERE lot_id = $1 AND NOT recalentado", [exId])).rowCount) {
          throw new ApiError(400, `${nombre} tiene secado: agrégalo como secadora.`);
        }
        if (ex.status !== "WEIGHED") throw new ApiError(409, `${nombre} ya entró a otra pilada.`);
        const usado = (await client.query(
          `SELECT 1 FROM processing_batches b WHERE b.status <> 'CANCELLED' AND b.id <> $2
              AND (b.lot_id = $1 OR b.id IN (SELECT x.processing_batch_id FROM processing_batch_drying_lots x WHERE x.lot_id = $1)) LIMIT 1`,
          [exId, batchId]
        )).rowCount;
        if (usado) throw new ApiError(409, `${nombre} ya entró a otra pilada.`);
        if (ex.accionista_id !== baseLot?.accionista_id) throw new ApiError(409, `${nombre} es de otro socio: solo se pilan juntos lotes del mismo socio.`);
        if (tipo(ex.rice_type) !== tipo(baseLot?.rice_type)) throw new ApiError(409, `${nombre} es de otro tipo de arroz (0.11 / corriente): no se pueden pilar juntos.`);
        if (loteEsMaquila({ operation_type: ex.operation_type, is_maquila: ex.is_maquila }) !== baseServicio) {
          throw new ApiError(409, `${nombre} es de servicio y el otro es propio (o al revés): no se pueden pilar juntos.`);
        }
        const st = await lineaLote(exId);
        const qq = round3(st.reduce((s, r) => s + Number(r.qq), 0));
        if (!(qq > 0)) throw new ApiError(400, `${nombre} no tiene cáscara en bodega.`);
        await client.query(
          `INSERT INTO processing_batch_drying_lots (processing_batch_id, drying_report_id, lot_id, lot_code, farmer_name, net_weight_kg, quintals)
           VALUES ($1, NULL, $2, $3, NULL, $4, $5)`,
          [batchId, exId, ex.lot_code, round3(qq * KG_PER_QUINTAL), qq]
        );
        if (loteAfectaInventarioPropio(ex.operation_type)) {
          for (const r of st) {
            await client.query(
              `INSERT INTO inventory_movements
               (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id)
               VALUES ($1, $2, $3, 'PROCESS_INPUT', $4, 'processing_batches', $5, $6, $7, $8)`,
              [r.product_id, r.warehouse_id, exId, -Number(r.qq), batchId, r.ownership, body.created_by ?? null, r.accionista_id]
            );
          }
        }
        await client.query("UPDATE lots SET status = 'IN_PROCESS' WHERE id = $1", [exId]);
        extraKg += qq * KG_PER_QUINTAL;
      }
      batch.rows[0] = (await client.query(
        "UPDATE processing_batches SET input_quantity = input_quantity + $2 WHERE id = $1 RETURNING *", [batchId, round3(extraKg)]
      )).rows[0];
    }

    // 🌾 La cáscara que el «Proceso guardado» había apartado ya la consumió el proceso: lo apartado vuelve a 0.
    for (const id of new Set([body.drying_report_id ?? lotId, ...(body.drying_report_id ? body.drying_report_ids_extra : []), ...body.lot_ids_extra])) {
      await sincronizarCascaraBorrador(client, id, body.created_by);
    }

    return batch.rows[0];
  });

  res.status(201).json(result);
}));

processingRouter.post("/:id/finish", asyncRoute(async (req, res) => {
  const body = z.object({
    lot_id: z.string().uuid(),
    ownership: z.enum(["OWNED", "MAQUILA", "SERVICE_ONLY"]),
    outputs: z.array(z.object({
      product_id: z.string().uuid(),
      warehouse_id: z.string().uuid(),
      quantity: z.number().positive(),
      is_byproduct: z.boolean().default(false)
    })).min(1),
    losses: z.array(z.object({
      loss_type: z.string(),
      quantity: z.number().nonnegative(),
      notes: z.string().optional()
    })).default([]),
    sacks_product_id: z.string().uuid().optional(),
    sacks_warehouse_id: z.string().uuid().optional(),
    sacks_used: z.number().nonnegative().optional(),
    pilador_name: z.string().optional(),
    estibador_name: z.string().optional(),
    created_by: z.string().uuid().optional()
  }).parse(req.body);

  const result = await inTransaction(async (client) => {
    // Candado y comprobaciones: un proceso se cierra UNA sola vez y con su propio lote (sin esto, un doble clic
    // duplicaba las salidas del inventario).
    const proceso = (await client.query("SELECT id, lot_id, drying_report_id, finished_at, status FROM processing_batches WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (!proceso) throw new ApiError(404, "Proceso no encontrado");
    if (proceso.finished_at) throw new ApiError(409, "El proceso ya fue cerrado");
    if (proceso.status === "CANCELLED") throw new ApiError(409, "El proceso de este lote fue anulado");
    await exigirLoteDelProceso(client, String(req.params.id), String(proceso.lot_id), body.lot_id);
    await retirarInventarioDeBorradores(client, String(req.params.id), proceso.drying_report_id ?? null, body.created_by);
    // El inventario producido se atribuye al accionista dueño del lote.
    const lotOwner = await client.query("SELECT accionista_id FROM lots WHERE id = $1", [body.lot_id]);
    if (!lotOwner.rowCount) throw new ApiError(404, "Lote no encontrado");
    const accionistaId = lotOwner.rows[0].accionista_id;

    for (const output of body.outputs) {
      await client.query(
        `INSERT INTO processing_outputs
         (processing_batch_id, product_id, warehouse_id, quantity, is_byproduct)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.params.id, output.product_id, output.warehouse_id, output.quantity, output.is_byproduct]
      );
      await client.query(
        `INSERT INTO inventory_movements
         (product_id, warehouse_id, lot_id, movement, quantity, reference_type, reference_id, ownership, created_by, accionista_id)
         VALUES ($1, $2, $3, 'PROCESS_OUTPUT', $4, 'processing_batches', $5, $6, $7, $8)`,
        [output.product_id, output.warehouse_id, body.lot_id, output.quantity, req.params.id, body.ownership, body.created_by, accionistaId]
      );
    }

    for (const loss of body.losses) {
      await client.query(
        `INSERT INTO processing_losses (processing_batch_id, loss_type, quantity, notes)
         VALUES ($1, $2, $3, $4)`,
        [req.params.id, loss.loss_type, loss.quantity, loss.notes]
      );
    }

    // REGLA DE NEGOCIO: solo la MATRIZ maneja stock de sacos (sack_inventory es
    // tabla única, sin accionista_id). Los socios NO deben tener egresos de sacos
    // en su inventario individual (inventory_movements por accionista). Por eso el
    // bloque que descontaba sacos como PACKAGING_CONSUMPTION del inventario del
    // socio se eliminó: el consumo físico de sacos ocurre en finish-production,
    // siempre contra la matriz (ver descontarSacosPorPeso / cargo-empaque.ts).

    const batch = await client.query(
      `UPDATE processing_batches
       SET status = 'PAID', finished_at = now(),
           pilador_name = COALESCE($2, pilador_name),
           estibador_name = COALESCE($3, estibador_name)
       WHERE id = $1 RETURNING *`,
      [req.params.id, body.pilador_name ?? null, body.estibador_name ?? null]
    );
    await client.query("UPDATE lots SET status = 'PROCESSED' WHERE id = $1", [body.lot_id]);
    return batch.rows[0];
  });

  res.json(result);
}));

processingRouter.post("/:id/finish-production", asyncRoute(async (req, res) => {
  const body = finishProductionSchema.parse(req.body);
  const result = await cerrarProcesoProduccion(String(req.params.id), body);
  res.json(result);
}));

// ↩ Anular un proceso de producción YA CERRADO (solo administrador): deshace inventario, cuentas del servicio, sacos/empaque y
// nómina del proceso, y deja el lote listo para volver a pilarse. Ver services/anular-produccion.ts (frenos y detalle).
processingRouter.post("/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const body = z.object({ motivo: z.string().trim().min(5, "Escribe el motivo (mínimo 5 letras).").max(400) }).parse(req.body);
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const result = await inTransaction((client) => anularProcesoProduccion(client, String(req.params.id), { motivo: body.motivo, userId }));
  res.status(201).json({ ok: true, ...result });
}));

// Precio de venta MANUAL por producto de salida de un lote finalizado (liquidación
// "Gana"): arroz blanco, arrocillo 3/4, arrocillo fino, polvillo. Se guarda en
// production_yields; aislado por accionista dueño del lote. Whitelist de columnas.
const PRECIO_VENTA_COL: Record<string, string> = {
  blanco: "precio_venta_blanco",
  broken: "precio_venta_broken",
  fine: "precio_venta_fine",
  bran: "precio_venta_bran"
};
processingRouter.patch("/:id/precio-venta", requirePermiso("EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const body = z.object({
    producto: z.enum(["blanco", "broken", "fine", "bran"]).default("blanco"),
    precio: z.number().nonnegative().nullable()
  }).parse(req.body);
  const batchId = String(req.params.id);
  const col = PRECIO_VENTA_COL[body.producto];

  // El lote debe pertenecer al accionista activo (aislamiento multi-socio).
  const owner = await pool.query(
    `SELECT l.accionista_id FROM processing_batches b JOIN lots l ON l.id = b.lot_id WHERE b.id = $1`,
    [batchId]
  );
  if (!owner.rowCount) throw new ApiError(404, "Lote de producción no encontrado");
  if (owner.rows[0].accionista_id !== accionistaId) {
    throw new ApiError(403, "Este lote pertenece a otro accionista.");
  }

  const result = await pool.query(
    `UPDATE production_yields SET ${col} = $2 WHERE processing_batch_id = $1
     RETURNING processing_batch_id, ${col} AS precio`,
    [batchId, body.precio]
  );
  if (!result.rowCount) throw new ApiError(404, "Rendimiento del lote no encontrado");
  res.json({ producto: body.producto, precio: result.rows[0].precio });
}));

// 🏆 Precio de COMPRA de la cáscara escrito a mano en el Gana, para una partida que todavía no está liquidada (pedido del
// dueño 2026-11-24). Solo alimenta el cuadro; con la liquidación hecha manda el precio liquidado. Sin `partida_id` = las
// partidas que aún no tienen precio (o el lote entero si la pilada no tiene partidas); no pisa lo ya escrito.
processingRouter.patch("/:id/precio-cascara", requirePermiso("EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId ?? null;
  const body = z.object({
    partida_id: z.string().uuid().optional(),
    precio: z.number().nonnegative().max(10_000).nullable()
  }).parse(req.body);
  const batchId = z.string().uuid().parse(req.params.id);
  const guardadas = await inTransaction(async (client) => {
    const owner = await client.query(
      "SELECT l.accionista_id FROM processing_batches b JOIN lots l ON l.id = b.lot_id WHERE b.id = $1 AND b.status <> 'CANCELLED' FOR UPDATE OF b",
      [batchId]
    );
    if (!owner.rowCount) throw new ApiError(404, "Lote de producción no encontrado");
    if (owner.rows[0].accionista_id !== accionistaId) throw new ApiError(403, "Este lote pertenece a otro accionista.");
    const partidas = await client.query(
      `SELECT dl.id, dl.precio_cascara_manual IS NOT NULL AS con_precio,
              EXISTS (SELECT 1 FROM liquidations lq WHERE lq.weighing_ticket_id = dl.weighing_ticket_id AND lq.status <> 'CANCELLED') AS liquidada
         FROM processing_batch_drying_lots dl WHERE dl.processing_batch_id = $1`,
      [batchId]
    );
    if (!partidas.rowCount) {
      const r = await client.query("UPDATE production_yields SET precio_cascara_manual = $2 WHERE processing_batch_id = $1", [batchId, body.precio]);
      if (!r.rowCount) throw new ApiError(404, "Rendimiento del lote no encontrado");
      return [] as string[];
    }
    const elegidas = partidas.rows.filter((p) => !body.partida_id || p.id === body.partida_id);
    if (!elegidas.length) throw new ApiError(404, "Esa partida no es de este lote.");
    const libres = elegidas.filter((p) => !p.liquidada && (body.partida_id || !p.con_precio)).map((p) => String(p.id));
    if (!libres.length) throw new ApiError(409, body.partida_id ? "Ya está liquidada: vale el precio de la liquidación." : "No falta el precio de ninguna partida.");
    await client.query("UPDATE processing_batch_drying_lots SET precio_cascara_manual = $2 WHERE id = ANY($1::uuid[])", [libres, body.precio]);
    return libres;
  });
  res.json({ partidas: guardadas, precio: body.precio });
}));

/**
 * 🔥 Recalentado (2026-12-04): un registro de recalentado no se pila (el lote se pila por su secado original o por el
 * lote) y un lote que se está recalentando no entra a la piladora hasta que termine.
 */
async function assertSinRecalentar(db: { query: PoolClient["query"] }, dryingIds: Array<string | undefined>, lotIds: Array<string | undefined>) {
  const ds = dryingIds.filter(Boolean) as string[];
  const ls = lotIds.filter(Boolean) as string[];
  if (!ds.length && !ls.length) return;
  const r = (await db.query(
    `SELECT d.recalentado AS es_rec, l.lot_code
       FROM drying_tunnel_reports d JOIN lots l ON l.id = d.lot_id
      WHERE (d.id = ANY($1::uuid[]) AND d.recalentado)
         OR (d.recalentado AND d.status = 'IN_PROGRESS'
             AND (d.lot_id = ANY($2::uuid[]) OR d.lot_id IN (SELECT x.lot_id FROM drying_tunnel_reports x WHERE x.id = ANY($1::uuid[]))))
      LIMIT 1`,
    [ds, ls]
  )).rows[0];
  if (r) throw new ApiError(409, `El lote ${r.lot_code} se está recalentando (o eligió el registro del recalentado): termine el recalentado y pile el lote desde su secado.`);
}
