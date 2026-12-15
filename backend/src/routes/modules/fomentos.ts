import type { PoolClient } from "pg";
import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import multer from "multer";
import ExcelJS from "exceljs";
import crypto from "crypto";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { inTransaction } from "../../db/transaction.js";
import { ApiError, AvisoConfirmable } from "../../http/error-handler.js";
import { confirmado } from "../../http/confirmaciones.js";
import { avisarSobregiro, exigirCajaAbiertaDelAccionista, fecharMovimientosDeCaja, fechaValidaDeCaja, medioParaCaja } from "../../services/caja.js";
import { requirePermiso, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { nombreNormalSql } from "../../services/agricultor-nombres.js";
import { calcularLimiteFomento } from "../../services/fomento-limite.js";
import { cerrarCosechaFomento, reabrirCosechaFomento } from "../../services/fomento-liquidacion.js";
import { hoyEc } from "../../utils/fechas.js";
import { cruzarGastoPorSocio, validarSocioDelGasto } from "../../services/gasto-por-socio.js";
import { registrarCobroEnBanco, registrarPagoConBanco } from "../../services/pagado-con-banco.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { resolverProveedor } from "../../services/proveedores.js";
import { quitarFleteDeEntrega, registrarFleteFomento } from "../../services/fomento-flete.js";

export const fomentosRouter = Router();

function getAccionistaId(req: Request): string {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  if (!accionistaId) throw new ApiError(400, "Selecciona un accionista antes de continuar.");
  return accionistaId;
}

async function assertFomentoAccionista(client: PoolClient, fomentoId: string, accionistaId: string) {
  const result = await client.query<{ accionista_id: string | null }>(
    "SELECT accionista_id FROM fomentos WHERE id = $1",
    [fomentoId]
  );
  if (!result.rowCount) throw new ApiError(404, "Fomento no encontrado");
  if (result.rows[0].accionista_id !== accionistaId) {
    throw new ApiError(403, "Este fomento no pertenece al accionista activo");
  }
}

export async function resolveGlobalFarmer(client: PoolClient, farmerId: string | undefined, farmerName: string) {
  if (farmerId) {
    const selected = await client.query<{ id: string; full_name: string }>(
      "SELECT id, full_name FROM farmers WHERE id = $1",
      [farmerId]
    );
    if (!selected.rowCount) throw new ApiError(404, "El agricultor seleccionado ya no existe");
    return selected.rows[0];
  }

  const name = farmerName.trim();
  const existing = await client.query<{ id: string; full_name: string }>(
    // Sin tildes / mayúsculas / espacios dobles: «Jesús Guerrero» es el mismo agricultor que «JESUS GUERRERO».
    `SELECT id, full_name FROM farmers WHERE ${nombreNormalSql("full_name")} = ${nombreNormalSql("$1::text")} ORDER BY created_at ASC LIMIT 1`,
    [name]
  );
  if (existing.rowCount) return existing.rows[0];

  // El directorio de personas es global: el vínculo con el socio vive en
  // fomentos. Un agricultor nuevo no queda apropiado por el socio activo.
  const created = await client.query<{ id: string; full_name: string }>(
    "INSERT INTO farmers (full_name, accionista_id) VALUES ($1, NULL) RETURNING id, full_name",
    [name]
  );
  return created.rows[0];
}

const fomentoSchema = z.object({
  farmer_name:  z.string().min(2),
  farmer_id:    z.string().uuid().optional(),
  cuadras:      z.number().positive(),
  inicio:       z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  cosecha:      z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  renta:        z.number().min(0).max(1).default(0.07),
  status:       z.enum(["ACTIVOS","NO ACTIVOS","APROBADOS"]).default("ACTIVOS"),
  notes:        z.string().optional(),
  // Informativos (NO alteran el cálculo del crédito, que sigue en cuadras*800).
  variedad:       z.string().optional(),
  limite_credito: z.number().nonnegative().optional(),
  // N.º de Página / Libreta (Folio): ubicación de la firma física. Se acepta
  // cadena vacía para poder LIMPIARLO desde la edición.
  folio:          z.string().max(50).optional()
});

const entregaSchema = z.object({
  // Para el saldo arrastrado la fecha es irrelevante (no corre por días): se hace
  // opcional y la BD la deja en CURRENT_DATE por defecto.
  fecha:            z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  valor:            z.number().positive(),
  concepto:         z.string().optional(),
  cash_register_id: z.string().uuid().optional(),
  medio_pago:       z.enum(["EFECTIVO", "BANCO"]).optional(),
  // 🏦 Se transfirió (al agricultor o a quien hizo el trabajo, p. ej. la fangueada): en una caja de efectivo no sale de la gaveta.
  pagado_con_banco: z.boolean().optional(),
  transferido_a:    z.string().trim().max(120).optional(),
  // "Saldos en contra": fila de saldo de cosecha pasada con interés fijo por meses.
  es_saldo_anterior: z.boolean().optional().default(false),
  meses_interes_fijo: z.number().int().min(1).max(60).optional(),
  // 🏪 Crédito de un PROVEEDOR (dueño 2026-12-08: insumos fiados, p. ej. Insumo Lissette): no sale de Caja ni de Banco;
  // suma al fomento del agricultor y nace la Por Pagar al proveedor (del dueño del fomento).
  credito_proveedor: z.object({
    supplier_id: z.string().uuid().optional(),
    nombre: z.string().trim().min(2).max(160).optional(),
    vence: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
  }).refine((p) => !!p.supplier_id || !!p.nombre, { message: "Elige o escribe el proveedor del crédito." }).optional()
});

const pagoSchema = z.object({
  fecha:            z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  valor:            z.number().positive(),
  concepto:         z.string().optional(),
  cash_register_id: z.string().uuid().optional(),
  medio_pago:       z.enum(["EFECTIVO", "BANCO"]).optional(),
  // 🏦 El agricultor pagó por transferencia: en una caja de efectivo no entra a la gaveta.
  pagado_con_banco: z.boolean().optional()
});

export const SELECT_FOMENTO = `
  SELECT
    f.*,
    ROUND(f.cuadras * 16, 2)  AS paradas,
    ROUND(f.cuadras * 800, 2) AS monto_limite,
    COALESCE(e.total_pedido, 0) AS total_pedido,
    COALESCE(p.total_pagado, 0) AS total_pagado,
    -- Gasto administrativo: UNA fórmula en la base (migración 20261157): por días (los abonos restan a la entrega más
    -- vieja desde su fecha) + saldo arrastrado con meses fijos, o el puesto a mano (fomentos.gasto_adm_manual).
    -- REGLA DE ORO: el reloj se detiene el día de la cuenta (fomento_corte).
    ROUND(COALESCE(g.gasto_adm, 0), 2) AS gasto_adm,
    ROUND(f.cuadras * 800 - COALESCE(e.total_pedido, 0), 2) AS falta_por_pedir,
    ROUND(COALESCE(e.total_pedido, 0) + COALESCE(g.gasto_adm, 0) - COALESCE(p.total_pagado, 0), 2) AS deuda_total,
    CASE WHEN f.cuadras * 800 - COALESCE(e.total_pedido, 0) > 0
         THEN 'HABILITADO' ELSE 'DESABILITADO' END AS estado_credito
  FROM fomentos f
  LEFT JOIN (
    SELECT fomento_id, SUM(valor) AS total_pedido
    FROM fomento_entregas
    GROUP BY fomento_id
  ) e ON e.fomento_id = f.id
  LEFT JOIN (
    SELECT fomento_id, SUM(valor) AS total_pagado
    FROM fomento_pagos
    GROUP BY fomento_id
  ) p ON p.fomento_id = f.id
  CROSS JOIN LATERAL (SELECT fomento_gasto_adm(f.id, fomento_corte(f.status::text, f.liquidado_at)) AS gasto_adm) g
`;

fomentosRouter.get("/", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const result = await pool.query(`${SELECT_FOMENTO} WHERE f.accionista_id = $1 ORDER BY f.created_at DESC`, [accionistaId]);
  res.json(result.rows);
}));

/** Accionistas que el usuario puede ver (el administrador, todos los activos). */
export async function accionistasVisibles(req: Request): Promise<string[]> {
  const r = req as AuthenticatedRequest;
  if (r.user?.role_name === "ADMINISTRADOR") {
    return (await pool.query("SELECT id FROM accionistas WHERE is_active = true")).rows.map((x) => x.id as string);
  }
  return (await pool.query("SELECT accionista_id FROM user_accionistas WHERE user_id = $1", [r.user?.id ?? null])).rows.map((x) => x.accionista_id as string);
}

async function esMatriz(db: { query: PoolClient["query"] }, accionistaId: string): Promise<boolean> {
  return (await db.query("SELECT tipo FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.tipo === "MATRIZ";
}

// 💸 Caja › Fomentos (pedido del dueño 2026-10-22): la caja de la MATRIZ también entrega fomentos de los SOCIOS (la plata
// sale de la caja de la Matriz, la entrega queda en el fomento del socio y el socio se la debe a la Matriz). Por eso, si el
// accionista activo es la Matriz, la lista trae los fomentos ACTIVOS suyos y los de los socios que el usuario puede ver
// (y las cuentas APROBADAS en cero, que esperan su primera entrega).
fomentosRouter.get("/para-caja", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const ids = (await esMatriz(pool, accionistaId))
    ? [...new Set([accionistaId, ...(await accionistasVisibles(req))])]
    : [accionistaId];
  const result = await pool.query(
    `SELECT x.*, a.name AS accionista_nombre, (x.accionista_id <> $2) AS es_de_otro_socio
       FROM (${SELECT_FOMENTO} WHERE f.accionista_id = ANY($1::uuid[]) AND f.status IN ('ACTIVOS', 'APROBADOS') AND f.liquidado_at IS NULL) x
       JOIN accionistas a ON a.id = x.accionista_id
      ORDER BY (x.accionista_id <> $2), x.farmer_name`,
    [ids, accionistaId]
  );
  res.json(result.rows);
}));

const upload = multer({ storage: multer.memoryStorage() });

// 📥 Fomentos que se pueden cargar desde el informe del agroquímico (de todos los socios visibles).
fomentosRouter.get("/para-informe", asyncRoute(async (req, res) => {
  const ids = await accionistasVisibles(req);
  const r = await pool.query(
    `SELECT f.id, f.farmer_name, f.accionista_id, a.name AS socio, f.status
       FROM fomentos f JOIN accionistas a ON a.id = f.accionista_id
      WHERE f.accionista_id = ANY($1::uuid[]) AND f.status IN ('ACTIVOS', 'APROBADOS') AND f.liquidado_at IS NULL
      ORDER BY f.farmer_name, a.name`,
    [ids]
  );
  res.json(r.rows);
}));

// 📥 Lo cargado a crédito de proveedores (informe del agroquímico o entrega a crédito): lo de los últimos 45 días y todo
// lo que todavía se le debe, con su saldo en Por Pagar.
fomentosRouter.get("/informe-proveedor/recientes", asyncRoute(async (req, res) => {
  const ids = await accionistasVisibles(req);
  const r = await pool.query(
    `SELECT e.id, e.fecha::text AS fecha, e.valor::float AS valor, e.concepto, f.farmer_name, a.name AS socio,
            s.name AS proveedor, ap.balance::float AS saldo
       FROM fomento_entregas e
       JOIN accounts_payable ap ON ap.id = e.payable_id
       JOIN suppliers s ON s.id = ap.supplier_id
       JOIN fomentos f ON f.id = e.fomento_id
       JOIN accionistas a ON a.id = f.accionista_id
      WHERE f.accionista_id = ANY($1::uuid[]) AND ap.reference_type = 'fomento_credito' AND ap.status <> 'CANCELLED'
        AND (e.fecha >= CURRENT_DATE - 45 OR ap.balance > 0.004)
      ORDER BY e.fecha DESC, e.created_at DESC
      LIMIT 300`,
    [ids]
  );
  res.json(r.rows);
}));
// ── Exportar fomentos a Excel ───────────────────────────────────────────────
// 📈 INTERESES GANADOS: solo los fomentos a los que YA se les hizo la cuenta (liquidado_at), aunque el
// agricultor haya quedado con saldo en contra. El interés es el de ese fomento congelado al día de la
// cuenta (misma fórmula que la deuda: por días desde cada entrega; el saldo arrastrado, por meses fijos).
// El saldo en contra que pasa a un fomento nuevo incluye ese interés como capital: allí NO se vuelve a
// contar (solo su interés nuevo, cuando a ese fomento se le haga la cuenta).
fomentosRouter.get("/intereses", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const q = z.object({
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  }).parse(req.query);
  if (q.desde > q.hasta) throw new ApiError(400, "La fecha «desde» es posterior a «hasta».");
  const r = await pool.query(
    `WITH c AS (
       SELECT f.id, f.farmer_name, f.renta::float AS renta, f.status, f.liquidado_at,
              (f.liquidado_at AT TIME ZONE 'America/Guayaquil')::date AS fecha_cuenta,
              f.liquidado_at::date AS corte
         FROM fomentos f
        WHERE f.accionista_id = $1 AND f.liquidado_at IS NOT NULL
          AND (f.liquidado_at AT TIME ZONE 'America/Guayaquil')::date BETWEEN $2::date AND $3::date
     )
     SELECT c.id, c.farmer_name, c.renta, c.fecha_cuenta::text AS fecha_cuenta,
            COALESCE(e.capital, 0)::float AS capital,
            COALESCE(e.saldo_anterior, 0)::float AS saldo_anterior,
            ROUND(COALESCE(e.interes, 0)::numeric, 2)::float AS interes,
            COALESCE(p.cobrado, 0)::float AS cobrado,
            COALESCE(p.arrastrado, 0)::float AS saldo_en_contra,
            p.liquidacion
       FROM c
       LEFT JOIN LATERAL (
         SELECT SUM(fe.valor) FILTER (WHERE NOT fe.es_saldo_anterior) AS capital,
                SUM(fe.valor) FILTER (WHERE fe.es_saldo_anterior) AS saldo_anterior,
                fomento_gasto_adm(c.id, c.corte) AS interes
           FROM fomento_entregas fe WHERE fe.fomento_id = c.id
       ) e ON true
       LEFT JOIN LATERAL (
         SELECT SUM(fp.valor) FILTER (WHERE fp.concepto IS NULL OR fp.concepto NOT LIKE 'Traspaso a fomento nuevo%') AS cobrado,
                SUM(fp.valor) FILTER (WHERE fp.concepto LIKE 'Traspaso a fomento nuevo%') AS arrastrado,
                (SELECT l.liquidation_number FROM fomento_pagos x JOIN liquidations l ON l.id = x.liquidation_id
                  WHERE x.fomento_id = c.id ORDER BY x.created_at DESC NULLS LAST LIMIT 1) AS liquidacion
           FROM fomento_pagos fp WHERE fp.fomento_id = c.id
       ) p ON true
      ORDER BY c.fecha_cuenta DESC, c.farmer_name`,
    [accionistaId, q.desde, q.hasta]
  );
  const filas = r.rows as Array<{ interes: number; capital: number; saldo_anterior: number; cobrado: number; saldo_en_contra: number; fecha_cuenta: string }>;
  const sum = (k: keyof (typeof filas)[number]) => Math.round(filas.reduce((a, f) => a + Number(f[k] || 0), 0) * 100) / 100;
  const porMes = new Map<string, { mes: string; interes: number; cuentas: number }>();
  for (const f of filas) {
    const mes = f.fecha_cuenta.slice(0, 7);
    const m = porMes.get(mes) ?? { mes, interes: 0, cuentas: 0 };
    m.interes = Math.round((m.interes + Number(f.interes)) * 100) / 100; m.cuentas++;
    porMes.set(mes, m);
  }
  // Cartera ACTIVA (aún sin hacer la cuenta): lo prestado hoy y el interés que va acumulado a la fecha.
  // Ese interés todavía NO es ganado: se gana (y se congela) cuando se le hace la cuenta.
  const act = (await pool.query(
    `SELECT count(*)::int AS fomentos,
            COALESCE(sum(e.capital), 0)::float AS capital,
            ROUND(COALESCE(sum(e.interes), 0)::numeric, 2)::float AS interes,
            COALESCE(sum(p.pagado), 0)::float AS abonado
       FROM fomentos f
       LEFT JOIN LATERAL (
         SELECT sum(fe.valor) AS capital,
                fomento_gasto_adm(f.id, CURRENT_DATE) AS interes
           FROM fomento_entregas fe WHERE fe.fomento_id = f.id
       ) e ON true
       LEFT JOIN LATERAL (SELECT sum(fp.valor) AS pagado FROM fomento_pagos fp WHERE fp.fomento_id = f.id) p ON true
      WHERE f.accionista_id = $1 AND f.liquidado_at IS NULL AND f.status = 'ACTIVOS'`,
    [accionistaId]
  )).rows[0];
  res.json({
    desde: q.desde, hasta: q.hasta,
    activos: {
      fomentos: Number(act.fomentos), capital: Number(act.capital), interes_acumulado: Number(act.interes),
      // Capital prestado NETO: lo entregado menos los abonos ya recibidos (pedido del dueño 2026-12-01).
      capital_neto: Math.round((Number(act.capital) - Number(act.abonado)) * 100) / 100,
      abonado: Number(act.abonado), deuda: Math.round((Number(act.capital) + Number(act.interes) - Number(act.abonado)) * 100) / 100
    },
    totales: {
      cuentas: filas.length, interes: sum("interes"), capital: sum("capital"), saldo_anterior: sum("saldo_anterior"),
      cobrado: sum("cobrado"), saldo_en_contra: sum("saldo_en_contra"),
      con_saldo_en_contra: filas.filter((f) => Number(f.saldo_en_contra) > 0.005).length
    },
    por_mes: [...porMes.values()].sort((a, b) => a.mes.localeCompare(b.mes)),
    filas
  });
}));

fomentosRouter.get("/export", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const result = await pool.query(`${SELECT_FOMENTO} WHERE f.accionista_id = $1 ORDER BY f.created_at DESC`, [accionistaId]);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Fomentos");
  sheet.columns = [
    { header: "ID", key: "id", width: 40 },
    { header: "Nombre Agricultor", key: "farmer_name", width: 30 },
    { header: "Cuadras", key: "cuadras", width: 12 },
    { header: "Fecha Inicio", key: "inicio", width: 15 },
    { header: "Fecha Cosecha", key: "cosecha", width: 15 },
    { header: "Renta (%)", key: "renta", width: 12 },
    { header: "Estado", key: "status", width: 14 },
    { header: "Deuda Total", key: "deuda_total", width: 14 }
  ];

  for (const row of result.rows) {
    sheet.addRow({
      id: row.id,
      farmer_name: row.farmer_name,
      cuadras: Number(row.cuadras),
      inicio: row.inicio ? new Date(row.inicio) : null,
      cosecha: row.cosecha ? new Date(row.cosecha) : null,
      renta: Number(row.renta),
      status: row.status,
      deuda_total: Number(row.deuda_total ?? 0)
    });
  }

  const buffer = (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
  const filename = `fomentos_${hoyEc()}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
}));

// ── Importar fomentos desde Excel ─────────────────────────────────────────────
const importRowSchema = z.object({
  id: z.string().uuid().optional(),
  farmer_name: z.string().min(2),
  cuadras: z.number().positive(),
  inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  cosecha: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  renta: z.number().min(0).max(1).default(0.07),
  status: z.enum(["ACTIVOS", "NO ACTIVOS", "APROBADOS"])
});

const cellString = (val: unknown): string | undefined => {
  const s = String(val ?? "").trim();
  return s.length > 0 ? s : undefined;
};

const cellNumber = (val: unknown): number | undefined => {
  const n = parseFloat(String(val ?? ""));
  return isNaN(n) ? undefined : n;
};

const parseExcelDate = (val: unknown): string | undefined => {
  if (!val) return undefined;
  if (val instanceof Date) return val.toISOString().split("T")[0];
  if (typeof val === "string") {
    const s = val.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  }
  if (typeof val === "number") {
    const days = Math.floor(val);
    const fraction = val - days;
    const d = new Date(Date.UTC(1899, 11, 30 + days, 0, 0, fraction * 86400));
    return d.toISOString().split("T")[0];
  }
  return undefined;
};

const parseRenta = (val: unknown): number | undefined => {
  const n = cellNumber(val);
  return n && n > 0 && n <= 1 ? n : undefined;
};

function calcularCosecha(inicio: string): string {
  const [yy, mm, dd] = inicio.split("-").map(Number);
  const d = new Date(Date.UTC(yy, mm - 1, dd));
  d.setUTCMonth(d.getUTCMonth() + 4);
  return d.toISOString().slice(0, 10);
}

// Normaliza el "Estado del Fomento" del Excel maestro (Columna C) al enum del ERP.
function mapEstadoFomento(val: unknown): "ACTIVOS" | "NO ACTIVOS" | "APROBADOS" {
  const s = String(val ?? "").trim().toUpperCase();
  if (s.startsWith("APROB")) return "APROBADOS";
  if (s.startsWith("NO ") || s === "NO" || s.includes("INACTIV") || s.includes("DESACTIV")) return "NO ACTIVOS";
  return "ACTIVOS"; // "ACTIVO"/"ACTIVOS"/vacío → activo por defecto
}

const round2Fom = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

fomentosRouter.post("/import", upload.single("file"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) throw new ApiError(400, "No se envio archivo");

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file.buffer as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new ApiError(400, "El archivo no tiene hojas");

  const expected = ["ID", "Nombre Agricultor", "Cuadras", "Fecha Inicio", "Fecha Cosecha", "Renta (%)", "Estado", "Deuda Total"];
  const headers = ((sheet.getRow(1).values ?? []) as unknown[]).slice(1).map((v) => String(v ?? "").trim());

  // ── PLANTILLA PLANA (espejo de los cuadros del cliente) ─────────────────────
  // Encabezados: CLIENTE | CUADRAS | LIMITE | No | Fecha inicial | Fecha final |
  // Dias | Mes | VALOR | GASTO ADMINISTRATIVO | ES_SALDO_ANTERIOR (SI/NO).
  // Se AGRUPA por CLIENTE; la 1ª fila de cada cliente da cuadras/límite; cada fila
  // es una entrega (Fecha inicial + VALOR). Días/Mes/Fecha final se IGNORAN (el
  // motor recalcula por días). Si ES_SALDO_ANTERIOR='SI' → interés fijo por N meses.
  // Los encabezados se normalizan (espacios extra) para tolerar el copy-paste.
  const hnorm = headers.map((h) => h.replace(/\s+/g, " ").trim().toUpperCase());
  const col = (pred: (h: string) => boolean) => { const i = hnorm.findIndex(pred); return i >= 0 ? i + 1 : 0; };
  const cCliente = col((h) => h === "CLIENTE");
  const cValor = col((h) => h === "VALOR");
  const esPlantillaPlana = cCliente > 0 && cValor > 0;

  if (esPlantillaPlana) {
    const cCuadras = col((h) => h === "CUADRAS");
    const cLimite = col((h) => h === "LIMITE" || h.startsWith("LIMITE") || h.startsWith("LÍMITE"));
    const cFechaIni = col((h) => h.startsWith("FECHA INICIAL") || h.startsWith("FECHA INICIO"));
    const cMes = col((h) => h === "MES");
    const cSaldo = col((h) => h.includes("SALDO ANTERIOR") || h.includes("SALDO_ANTERIOR") || h.startsWith("ES_SALDO"));

    type EntradaPlana = { fecha: string | undefined; valor: number; esSaldo: boolean; meses: number | null };
    type GrupoPlano = { cliente: string; cuadras: number; limite: number | null; entregas: EntradaPlana[] };
    const grupos = new Map<string, GrupoPlano>();
    let ultimoCliente = "";

    for (let i = 2; i <= sheet.rowCount; i++) {
      const row = sheet.getRow(i);
      // El CLIENTE puede repetirse o dejarse en blanco en las filas de continuación.
      const clienteCelda = cellString(row.getCell(cCliente).value);
      const cliente = clienteCelda ?? ultimoCliente;
      const valor = cellNumber(row.getCell(cValor).value);
      if (!cliente || valor === undefined || !(valor > 0)) continue;
      ultimoCliente = cliente;

      const key = cliente.trim().toLowerCase();
      let g = grupos.get(key);
      if (!g) {
        // 1ª fila del cliente: cabecera (cuadras/límite).
        const cuadras = cCuadras ? (cellNumber(row.getCell(cCuadras).value) ?? 0) : 0;
        const limiteRaw = cLimite ? cellNumber(row.getCell(cLimite).value) : undefined;
        g = { cliente: cliente.trim(), cuadras: cuadras > 0 ? cuadras : 0, limite: limiteRaw && limiteRaw > 0 ? limiteRaw : null, entregas: [] };
        grupos.set(key, g);
      }
      const esSaldo = cSaldo ? String(cellString(row.getCell(cSaldo).value) ?? "").trim().toUpperCase().startsWith("SI") : false;
      const meses = esSaldo ? Math.max(1, Math.round(cMes ? (cellNumber(row.getCell(cMes).value) ?? 1) : 1)) : null;
      g.entregas.push({ fecha: parseExcelDate(row.getCell(cFechaIni).value) ?? undefined, valor, esSaldo, meses });
    }

    const plana = await inTransaction(async (client) => {
      let created = 0, farmersCreated = 0, entregasCreadas = 0, saldosAnteriores = 0, omitidos = 0;
      const errores: Array<{ cliente: string; error: string }> = [];
      for (const g of grupos.values()) {
        const nombre = g.cliente;
        const fechas = g.entregas.map((e) => e.fecha).filter((f): f is string => !!f).sort();
        const inicio = fechas[0] ?? hoyEc();
        const cosecha = calcularCosecha(inicio);

        // Dedup por (accionista, nombre, cuadras, límite, inicio).
        const dup = await client.query(
          "SELECT 1 FROM fomentos WHERE accionista_id = $1 AND lower(farmer_name) = lower($2) AND cuadras = $3 AND COALESCE(limite_credito, 0) = COALESCE($4::numeric, 0) AND inicio = $5 LIMIT 1",
          [accionistaId, nombre, g.cuadras, g.limite, inicio]
        );
        if (dup.rowCount) { omitidos++; continue; }

        // (a) Agricultor: buscar/crear.
        const existe = await client.query(`SELECT id FROM farmers WHERE ${nombreNormalSql("full_name")} = ${nombreNormalSql("$1::text")} ORDER BY created_at LIMIT 1`, [nombre]);
        let farmerId: string;
        if (existe.rowCount) farmerId = existe.rows[0].id;
        else { farmerId = (await client.query("INSERT INTO farmers (full_name, accionista_id) VALUES ($1, NULL) RETURNING id", [nombre])).rows[0].id; farmersCreated++; }

        // (b) Fomento (cabecera).
        const fom = await client.query(
          `INSERT INTO fomentos (accionista_id, farmer_name, farmer_id, cuadras, inicio, cosecha, renta, status, notes, limite_credito)
           VALUES ($1,$2,$3,$4,$5,$6,0.07,'ACTIVOS',$7,$8) RETURNING id`,
          [accionistaId, nombre, farmerId, g.cuadras, inicio, cosecha, "Importado (plantilla plana)", g.limite]
        );
        created++;

        // (c) Entregas: fecha inicial + valor; ES_SALDO_ANTERIOR → interés fijo N meses.
        for (const e of g.entregas) {
          await client.query(
            "INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto, es_saldo_anterior, meses_interes_fijo) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6)",
            [fom.rows[0].id, e.fecha ?? null, e.valor,
             e.esSaldo ? "Saldo en contra cosecha pasada" : "Entrega importada (plantilla plana)",
             e.esSaldo, e.esSaldo ? e.meses : null]
          );
          entregasCreadas++;
          if (e.esSaldo) saldosAnteriores++;
        }
      }
      return { created, farmersCreated, entregasCreadas, saldosAnteriores, omitidos, errores };
    });

    res.json({ success: true, plana: true, created: plana.created, farmersCreated: plana.farmersCreated,
      entregasCreadas: plana.entregasCreadas, saldosAnteriores: plana.saldosAnteriores, omitidos: plana.omitidos, errors: plana.errores });
    return;
  }

  // ── Migración masiva del EXCEL MAESTRO del cliente (mapeo POSICIONAL C..L) ──
  // Si el archivo NO trae los encabezados de la exportación del ERP, se asume que
  // es el maestro anual del cliente y se importa por posición de columna:
  //   C(3)=Estado · D(4)=Fecha Inicio · E(5)=Fecha Cosecha · F(6)=Cuadras ·
  //   G(7)=Paradas(info) · H(8)=Estado operativo(info) · I(9)=Disponible ·
  //   J(10)=Monto Límite · K(11)=N.º Libreta · L(12)=Agricultor.
  // El flujo de re-importar la exportación del ERP (por encabezados) queda intacto.
  const esFormatoExportacionErp = headers.includes("Nombre Agricultor") && headers.includes("Cuadras");
  if (!esFormatoExportacionErp) {
    const migr = await inTransaction(async (client) => {
      let created = 0, farmersCreated = 0, saldosMigrados = 0, omitidos = 0;
      const errores: Array<{ fila: number; error: string }> = [];

      for (let i = 2; i <= sheet.rowCount; i++) {
        const row = sheet.getRow(i);
        const nombre = cellString(row.getCell(12).value);           // L
        const cuadras = cellNumber(row.getCell(6).value);           // F
        // Salta filas vacías; y cabeceras/totales colados (sin cuadras numéricas).
        if (!nombre && cuadras === undefined) continue;
        if (!nombre) { errores.push({ fila: i, error: "Falta el nombre del agricultor (Columna L)." }); continue; }
        if (!(cuadras !== undefined && cuadras > 0)) {
          if (/agricultor|nombre|total/i.test(nombre)) continue; // encabezado/total intermedio
          errores.push({ fila: i, error: `Cuadras inválidas (Columna F) para "${nombre}".` });
          continue;
        }

        const inicio = parseExcelDate(row.getCell(4).value);        // D
        if (!inicio) { errores.push({ fila: i, error: `Fecha de inicio inválida (Columna D) para "${nombre}".` }); continue; }
        const cosecha = parseExcelDate(row.getCell(5).value) ?? calcularCosecha(inicio); // E
        const status = mapEstadoFomento(row.getCell(3).value);      // C
        const disponible = cellNumber(row.getCell(9).value) ?? 0;   // I
        const limite = cellNumber(row.getCell(10).value) ?? 0;      // J
        const libretaRaw = row.getCell(11).value;                   // K
        const folio = libretaRaw != null && String(libretaRaw).trim() !== ""
          ? String(libretaRaw).trim().replace(/\.0+$/, "").slice(0, 50)
          : null;

        // Dedup: evita duplicar si se vuelve a subir el mismo maestro.
        const dup = await client.query(
          "SELECT 1 FROM fomentos WHERE accionista_id = $1 AND lower(farmer_name) = lower($2) AND inicio = $3 AND cuadras = $4 LIMIT 1",
          [accionistaId, nombre, inicio, cuadras]
        );
        if (dup.rowCount) { omitidos++; continue; }

        // (a) Verificación de agricultor en el Directorio (Báscula = farmers).
        //     Si no existe, se crea para mantener integridad referencial.
        const existente = await client.query(`SELECT id FROM farmers WHERE ${nombreNormalSql("full_name")} = ${nombreNormalSql("$1::text")} ORDER BY created_at LIMIT 1`, [nombre]);
        let farmerId: string;
        if (existente.rowCount) {
          farmerId = existente.rows[0].id;
        } else {
          const nuevo = await client.query(
            "INSERT INTO farmers (full_name, accionista_id) VALUES ($1, NULL) RETURNING id",
            [nombre]
          );
          farmerId = nuevo.rows[0].id;
          farmersCreated++;
        }

        // (b) Creación del Fomento.
        const fom = await client.query(
          `INSERT INTO fomentos (accionista_id, farmer_name, farmer_id, cuadras, inicio, cosecha, renta, status, notes, limite_credito, folio)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [accionistaId, nombre, farmerId, cuadras, inicio, cosecha, 0.07, status,
           "Migrado del Excel maestro", limite > 0 ? limite : null, folio]
        );
        created++;

        // (c) Saldo inicial: Deuda = Monto Límite (J) − Disponible (I).
        const deuda = round2Fom(limite - disponible);
        if (deuda > 0.005) {
          await client.query(
            `INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto)
             VALUES ($1, $2, $3, $4)`,
            [fom.rows[0].id, inicio, deuda, "SALDO INICIAL MIGRADO"]
          );
          saldosMigrados++;
        }
      }
      return { created, farmersCreated, saldosMigrados, omitidos, errores };
    });

    res.json({
      success: true,
      migracion: true,
      created: migr.created,
      updated: 0,
      farmersCreated: migr.farmersCreated,
      saldosMigrados: migr.saldosMigrados,
      omitidos: migr.omitidos,
      errors: migr.errores
    });
    return;
  }

  const missing = expected.filter((h) => !headers.includes(h));
  if (missing.length) throw new ApiError(400, `Columnas incorrectas. Faltan: ${missing.join(", ")}`);

  const colIndex = (name: string) => headers.indexOf(name) + 1;
  const rows: Array<z.infer<typeof importRowSchema>> = [];
  const errors: Array<{ fila: number; error: string }> = [];

  for (let i = 2; i <= sheet.rowCount; i++) {
    const row = sheet.getRow(i);
    const farmerName = cellString(row.getCell(colIndex("Nombre Agricultor")).value);
    const cuadras = cellNumber(row.getCell(colIndex("Cuadras")).value);
    if (!farmerName && !cuadras) continue;

    const idValue = row.getCell(colIndex("ID")).value;
    const id = idValue ? String(idValue).trim() : undefined;

    const parsed = importRowSchema.safeParse({
      id,
      farmer_name: farmerName,
      cuadras,
      inicio: parseExcelDate(row.getCell(colIndex("Fecha Inicio")).value),
      cosecha: parseExcelDate(row.getCell(colIndex("Fecha Cosecha")).value) ?? undefined,
      renta: parseRenta(row.getCell(colIndex("Renta (%)")).value),
      status: cellString(row.getCell(colIndex("Estado")).value)?.toUpperCase()
    });

    if (!parsed.success) {
      const msgs = parsed.error.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ");
      errors.push({ fila: i, error: msgs });
      continue;
    }
    rows.push(parsed.data);
  }

  if (rows.length === 0) {
    res.status(400).json({ success: false, created: 0, updated: 0, errors: [{ fila: 0, error: "No se encontraron filas con datos para importar. Verifica que el archivo tenga al menos Nombre Agricultor y Cuadras." }] });
    return;
  }

  if (errors.length) {
    res.status(400).json({ success: false, created: 0, updated: 0, errors });
    return;
  }

  const result = await inTransaction(async (client) => {
    let created = 0;
    let updated = 0;
    for (const row of rows) {
      const cosecha = row.cosecha ?? calcularCosecha(row.inicio);
      const renta = row.renta;
      const rowId = row.id;
      const existing = rowId
        ? await client.query<{ accionista_id: string | null }>("SELECT accionista_id FROM fomentos WHERE id = $1", [rowId])
        : null;
      const exists = existing ? (existing.rowCount ?? 0) > 0 : false;
      if (exists) {
        if (existing!.rows[0].accionista_id !== accionistaId) {
          throw new ApiError(403, `El fomento con ID ${rowId} pertenece a otro accionista`);
        }
        await client.query(
          `UPDATE fomentos
           SET farmer_name = $1, cuadras = $2, inicio = $3, cosecha = $4, renta = $5, status = $6
           WHERE id = $7`,
          [row.farmer_name, row.cuadras, row.inicio, cosecha, renta, row.status, rowId]
        );
        updated++;
      } else {
        const newId = rowId || crypto.randomUUID();
        await client.query(
          `INSERT INTO fomentos (id, accionista_id, farmer_name, cuadras, inicio, cosecha, renta, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [newId, accionistaId, row.farmer_name, row.cuadras, row.inicio, cosecha, renta, row.status]
        );
        created++;
      }
    }
    return { created, updated };
  });

  res.json({ success: true, ...result, errors: [] });
}));

// ── Importación MASIVA por "mosaico 2D" (el frontend parsea el Excel con XLSX y
// envía los bloques ya estructurados). Por cada cliente: busca/crea el agricultor,
// crea el fomento (cuadras/límite) e inserta sus entregas con la fecha original.
// El interés lo calcula el motor existente (por días desde cada entrega). ──────
const bulkImportSchema = z.object({
  bloques: z.array(z.object({
    cliente: z.string().min(2).max(160),
    cuadras: z.number().nonnegative().optional(),
    limite:  z.number().nonnegative().optional(),
    // Interés mensual del cuadro («RENTA:», p. ej. 0.07 = 7 %). Sin dato → 0.07 como antes.
    renta: z.number().min(0).max(0.5).optional(),
    entregas: z.array(z.object({
      // El front ya convierte la fecha de Excel a ISO; se acepta opcional.
      fecha: z.string().optional(),
      valor: z.number().positive(),
      // Saldo arrastrado (interés fijo por N meses) si el cuadro lo marca.
      es_saldo_anterior: z.boolean().optional(),
      meses_interes_fijo: z.number().int().min(1).max(60).optional()
    })).default([])
  })).min(1, "No se detectó ningún bloque (busca la celda 'NOMBRE:').")
});

// Fecha segura: ISO 'YYYY-MM-DD' directo; si no, null → la BD usa CURRENT_DATE.
function fechaISOsegura(v: string | undefined): string | null {
  if (!v) return null;
  const s = String(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

fomentosRouter.post("/bulk-import", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const data = bulkImportSchema.parse(req.body);

  const result = await inTransaction(async (client) => {
    let fomentosCreados = 0, agricultoresCreados = 0, entregasCreadas = 0, omitidos = 0;
    const errores: Array<{ cliente: string; error: string }> = [];

    for (const b of data.bloques) {
      const nombre = b.cliente.trim();
      if (!nombre) { errores.push({ cliente: "(vacío)", error: "Nombre vacío" }); continue; }

      // (a) Agricultor: buscar por nombre o crear (integridad referencial).
      const existente = await client.query(`SELECT id FROM farmers WHERE ${nombreNormalSql("full_name")} = ${nombreNormalSql("$1::text")} ORDER BY created_at LIMIT 1`, [nombre]);
      let farmerId: string;
      if (existente.rowCount) {
        farmerId = existente.rows[0].id;
      } else {
        const nuevo = await client.query("INSERT INTO farmers (full_name, accionista_id) VALUES ($1, NULL) RETURNING id", [nombre]);
        farmerId = nuevo.rows[0].id;
        agricultoresCreados++;
      }

      const cuadras = b.cuadras && b.cuadras > 0 ? b.cuadras : 0;
      const limite = b.limite && b.limite > 0 ? b.limite : null;
      // inicio = la entrega más antigua con fecha válida, o HOY.
      const fechas = b.entregas.map((e) => fechaISOsegura(e.fecha)).filter((f): f is string => !!f).sort();
      const inicio = fechas[0] ?? hoyEc();
      const cosecha = calcularCosecha(inicio);

      // Dedup: evita duplicar si se re-sube el mismo mosaico.
      const dup = await client.query(
        "SELECT 1 FROM fomentos WHERE accionista_id = $1 AND lower(farmer_name) = lower($2) AND cuadras = $3 AND COALESCE(limite_credito, 0) = COALESCE($4::numeric, 0) AND inicio = $5 LIMIT 1",
        [accionistaId, nombre, cuadras, limite, inicio]
      );
      if (dup.rowCount) { omitidos++; continue; }

      // (b) Fomento principal.
      const fom = await client.query(
        `INSERT INTO fomentos (accionista_id, farmer_name, farmer_id, cuadras, inicio, cosecha, renta, status, notes, limite_credito)
         VALUES ($1,$2,$3,$4,$5,$6,$9,'ACTIVOS',$7,$8) RETURNING id`,
        [accionistaId, nombre, farmerId, cuadras, inicio, cosecha, "Importado (mosaico 2D)", limite, b.renta ?? 0.07]
      );
      fomentosCreados++;

      // (c) Entregas: fecha original (o CURRENT_DATE) + valor. El interés lo calcula
      //     el motor existente (por días desde cada fecha) — NO se marca saldo anterior.
      for (const e of b.entregas) {
        const esSaldo = e.es_saldo_anterior === true;
        await client.query(
          "INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto, es_saldo_anterior, meses_interes_fijo) VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6)",
          [fom.rows[0].id, fechaISOsegura(e.fecha), e.valor,
           esSaldo ? "Saldo en contra cosecha pasada" : "Entrega importada (mosaico)",
           esSaldo, esSaldo ? (e.meses_interes_fijo ?? 1) : null]
        );
        entregasCreadas++;
      }
    }
    return { fomentosCreados, agricultoresCreados, entregasCreadas, omitidos, errores };
  });

  res.json({ success: true, ...result });
}));

// 🧾 Lo que el agricultor REALMENTE debe o se le debe (dueño 2026-12-10: el estado de cuenta de un fomento cerrado
// decía «SALDADO $0.00» aunque el resto había pasado al fomento nuevo). Suma sus fomentos abiertos (de los socios que el
// usuario puede ver) y lo que hay por pagarle (Por Pagar con su nombre).
fomentosRouter.get("/:id/posicion-agricultor", asyncRoute(async (req, res) => {
  const f = (await pool.query("SELECT farmer_id, farmer_name FROM fomentos WHERE id = $1", [req.params.id])).rows[0];
  if (!f) throw new ApiError(404, "Fomento no encontrado");
  const visibles = await accionistasVisibles(req);
  const fomentos = f.farmer_id ? (await pool.query(
    `SELECT x.id, x.folio, x.deuda_total::float AS debe, a.name AS socio
       FROM (${SELECT_FOMENTO} WHERE f.farmer_id = $1 AND f.status <> 'CERRADO_LIQUIDACION' AND f.accionista_id = ANY($2::uuid[])) x
       JOIN accionistas a ON a.id = x.accionista_id
      WHERE x.deuda_total > 0.005 AND x.id <> $3 ORDER BY x.created_at`,
    [f.farmer_id, visibles, req.params.id]
  )).rows : [];
  const porPagar = f.farmer_id ? (await pool.query(
    `SELECT a.name AS socio, SUM(ap.balance)::float AS monto
       FROM accounts_payable ap JOIN accionistas a ON a.id = ap.accionista_id
      WHERE ap.farmer_id = $1 AND ap.status IN ('CONFIRMED', 'PARTIAL') AND ap.balance > 0.005 AND ap.accionista_id = ANY($2::uuid[])
        -- Solo lo que se le debe A ÉL (liquidaciones y saldo inicial), no las deudas entre socios que llevan su nombre.
        AND (ap.reference_type IS NULL OR ap.reference_type IN ('saldo_inicial', 'liquidation'))
      GROUP BY a.name ORDER BY a.name`,
    [f.farmer_id, visibles]
  )).rows : [];
  res.json({ agricultor: f.farmer_name, fomentos, por_pagar: porPagar });
}));

fomentosRouter.get("/:id", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomento = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [req.params.id, accionistaId]);
  if (!fomento.rows[0]) { res.status(404).json({ error: "No encontrado" }); return; }

  const [entregas, pagos, liquidaciones] = await Promise.all([
    pool.query(
      // Gasto adm. de cada entrega con la fórmula única (los abonos restan a la más vieja desde su fecha).
      `WITH x AS (
         SELECT * FROM fomento_interes_entregas($1,
           (SELECT fomento_corte(status::text, liquidado_at) FROM fomentos WHERE id = $1))
       )
       SELECT e.*,
        COALESCE(x.dias, 0) AS dias_corte,
        ROUND(COALESCE(x.interes, 0), 2) AS interes,
        ROUND(e.valor + COALESCE(x.interes, 0), 2) AS suman
       FROM fomento_entregas e
       LEFT JOIN x ON x.entrega_id = e.id
       WHERE e.fomento_id = $1
       ORDER BY e.fecha, e.created_at, e.id`,
      [req.params.id]
    ),
    pool.query(
      `SELECT * FROM fomento_pagos WHERE fomento_id = $1 ORDER BY fecha`,
      [req.params.id]
    ),
    // Liquidaciones que abonaron a ESTE fomento: para el Estado de Cuenta se
    // exponen el bruto del arroz y los descuentos operativos (flete/cosechadora).
    pool.query(
      `SELECT l.liquidation_number, l.created_at,
              l.gross_amount::float           AS gross_amount,
              l.quintals::float               AS quintals,
              l.price_per_quintal::float      AS price_per_quintal,
              COALESCE((l.discount_breakdown->>'flete')::float, 0)       AS flete,
              COALESCE((l.discount_breakdown->>'cosechadora')::float, 0) AS cosechadora,
              COALESCE((l.discount_breakdown->>'bascula')::float, 0)     AS bascula,
              SUM(fp.valor)::float            AS abono_fomento
         FROM fomento_pagos fp
         JOIN liquidations l ON l.id = fp.liquidation_id
        WHERE fp.fomento_id = $1 AND fp.liquidation_id IS NOT NULL AND l.status <> 'CANCELLED'
        GROUP BY l.id, l.liquidation_number, l.created_at, l.gross_amount, l.quintals, l.price_per_quintal, l.discount_breakdown
        ORDER BY l.created_at`,
      [req.params.id]
    )
  ]);

  res.json({ ...fomento.rows[0], entregas: entregas.rows, pagos: pagos.rows, liquidaciones: liquidaciones.rows });
}));

fomentosRouter.post("/", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const data = fomentoSchema.parse(req.body);
  const cosecha = data.cosecha ?? (() => {
    const d = new Date(data.inicio);
    d.setMonth(d.getMonth() + 4);
    return d.toISOString().slice(0, 10);
  })();

  const result = await inTransaction(async (client) => {
    const farmer = await resolveGlobalFarmer(client, data.farmer_id, data.farmer_name);
    return client.query(
      `INSERT INTO fomentos (accionista_id, farmer_name, farmer_id, cuadras, inicio, cosecha, renta, status, notes, variedad, limite_credito, folio)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [accionistaId, farmer.full_name, farmer.id, data.cuadras, data.inicio, cosecha,
       data.renta, data.status, data.notes ?? null, data.variedad ?? null, data.limite_credito ?? null,
       data.folio && data.folio.trim() !== "" ? data.folio.trim() : null]
    );
  });
  res.status(201).json(result.rows[0]);
}));

// Cambiar la tasa (renta) es «editar precios y tarifas»; el resto de la edición, no.
fomentosRouter.patch("/:id", (req, res, next) => (req.body?.renta !== undefined ? requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS")(req, res, next) : next()), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.id);
  const parsed = fomentoSchema.partial().parse(req.body);
  const result = await inTransaction(async (client) => {
    await assertFomentoAccionista(client, fomentoId, accionistaId);
    const current = await client.query<{ farmer_name: string; inicio: string; status: string }>(
      "SELECT farmer_name, inicio::text, status FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [fomentoId, accionistaId]
    );
    if (!current.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    const data: Record<string, unknown> = { ...parsed };

    // Un fomento archivado por liquidación nunca puede reabrirse como efecto
    // lateral de editar su fecha o sus datos descriptivos.
    if (current.rows[0].status === "CERRADO_LIQUIDACION") delete data.status;

    if (parsed.farmer_id !== undefined || parsed.farmer_name !== undefined) {
      const farmer = await resolveGlobalFarmer(client, parsed.farmer_id, parsed.farmer_name ?? current.rows[0].farmer_name);
      data.farmer_id = farmer.id;
      data.farmer_name = farmer.full_name;
    }
    const fields: string[] = [];
    const vals: unknown[] = [];
    let i = 1;
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) { fields.push(`${key} = $${i++}`); vals.push(value); }
    }
    if (fields.length) {
      vals.push(fomentoId, accionistaId);
      await client.query(
        `UPDATE fomentos SET ${fields.join(", ")} WHERE id = $${i} AND accionista_id = $${i + 1}`,
        vals
      );
    }

    // La fecha inicial es la base de las entregas que nacieron con el fomento.
    // Al corregirla se mueven solo las filas ligadas a la fecha anterior; las
    // entregas posteriores conservan su fecha real. Los saldos con interés fijo
    // tampoco cambian porque su cálculo depende de meses, no de días.
    if (parsed.inicio !== undefined && parsed.inicio.slice(0, 10) !== current.rows[0].inicio.slice(0, 10)) {
      await client.query(
        `UPDATE fomento_entregas
         SET fecha = $2::date
         WHERE fomento_id = $1
           AND NOT es_saldo_anterior
           AND fecha = $3::date`,
        [fomentoId, parsed.inicio, current.rows[0].inicio]
      );
    }

    return client.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  });
  if (!result.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
  res.json(result.rows[0]);
}));

// Nota: el interés FIJO ahora se gestiona POR FILA (entregas de saldo arrastrado),
// no globalmente. El antiguo PATCH /:id/interes fue retirado; las columnas
// fomentos.modo_interes/interes_fijo_monto quedan sin uso (se dejan en BD).

// ¿La fila es un saldo ARRASTRADO de la cosecha anterior (y no una entrega normal a la que se le pusieron meses fijos)?
// Al correr por días conserva su marca de saldo anterior: los informes y las anulaciones la necesitan.
const ES_ARRASTRE = "(es_saldo_anterior AND (corre_interes OR meses_interes_fijo IS NULL OR COALESCE(concepto, '') ~* '^saldo (en contra|anterior)'))";

// Ajuste de INTERÉS FIJO del SALDO ARRASTRADO desde la cabecera del fomento:
// marca (o desmarca) TODAS las entregas del fomento como saldo anterior con N meses
// fijos. `activo:false` vuelve al interés dinámico por días. Modificador directo
// sobre el saldo de la cuenta (regla de negocio del cliente).
fomentosRouter.patch("/:id/interes-fijo", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({
    activo: z.boolean(),
    meses: z.number().int().min(1).max(60).optional()
  }).parse(req.body);
  const fomentoId = String(req.params.id);

  await inTransaction(async (client) => {
    const fom = await client.query("SELECT 1 FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId]);
    if (!fom.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (body.activo) {
      const meses = body.meses ?? 1;
      await client.query(
        "UPDATE fomento_entregas SET es_saldo_anterior = true, corre_interes = false, meses_interes_fijo = $2 WHERE fomento_id = $1",
        [fomentoId, meses]
      );
    } else {
      await client.query(
        `UPDATE fomento_entregas SET es_saldo_anterior = ${ES_ARRASTRE}, corre_interes = ${ES_ARRASTRE}, meses_interes_fijo = NULL WHERE fomento_id = $1`,
        [fomentoId]
      );
    }
  });

  // Devuelve el fomento con los derivados recalculados (gasto_adm/deuda_total).
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// Interés de UNA entrega: por días (meses = null), N meses fijos (1–24) o, en un saldo arrastrado, 0 = fijo sin interés. Así cada entrega lleva lo suyo:
// a una 1 mes, a otra 2 meses, y las demás por días. No se permite en un fomento ya cerrado por su cuenta.
fomentosRouter.patch("/:id/entregas/:entregaId/interes-fijo", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({ meses: z.number().int().min(0).max(24).nullable() }).parse(req.body);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    const fom = await client.query("SELECT status, liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId]);
    if (!fom.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.rows[0].liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: su interés quedó cerrado.");
    const e = (await client.query(`SELECT ${ES_ARRASTRE} AS arrastre FROM fomento_entregas WHERE id = $2 AND fomento_id = $1 FOR UPDATE`, [fomentoId, req.params.entregaId])).rows[0];
    if (!e) throw new ApiError(404, "Entrega no encontrada en este fomento");
    if (body.meses === 0 && !e.arrastre) throw new ApiError(400, "Sin interés fijo es solo para el saldo de la cosecha anterior.");
    await client.query(
      `UPDATE fomento_entregas SET es_saldo_anterior = $3, meses_interes_fijo = $4, corre_interes = $5 WHERE id = $2 AND fomento_id = $1`,
      [fomentoId, req.params.entregaId, body.meses != null || e.arrastre, body.meses || null, body.meses == null && e.arrastre]
    );
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// 📈 Saldo ARRASTRADO: FIJO (como siempre) o CORRE INTERÉS por días con la tasa del fomento, desde la fecha de la fila o
// desde la que se ponga (pedido del dueño 2026-12-15). No cambia el capital; al volver a FIJO recupera sus meses, si tenía.
fomentosRouter.patch("/:id/entregas/:entregaId/corre-interes", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({
    corre: z.boolean(),
    desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
  }).parse(req.body);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    const fom = await client.query("SELECT liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId]);
    if (!fom.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.rows[0].liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: su gasto administrativo quedó cerrado.");
    const e = (await client.query(
      `SELECT es_saldo_anterior, fecha::text AS fecha, interes_hasta::text AS hasta, CURRENT_DATE::text AS hoy
         FROM fomento_entregas WHERE id = $2 AND fomento_id = $1 FOR UPDATE`, [fomentoId, req.params.entregaId]
    )).rows[0];
    if (!e) throw new ApiError(404, "Entrega no encontrada en este fomento");
    if (!e.es_saldo_anterior) throw new ApiError(409, "Esto es solo para el saldo de la cosecha anterior: las demás entregas ya corren por días.");
    if (!body.corre) {
      await client.query("UPDATE fomento_entregas SET corre_interes = false WHERE id = $1", [req.params.entregaId]);
      return;
    }
    if (body.desde && (body.desde < "2000-01-01" || body.desde > e.hoy)) throw new ApiError(400, "La fecha desde la que corre el interés no puede ser futura.");
    if (e.hasta && (body.desde ?? e.fecha) > e.hasta) throw new ApiError(400, "Este saldo se cobra hasta una fecha anterior a esa: cambia primero «Cobrar hasta» en ⚙️ Gasto adm. por entrega.");
    // La misma fecha de la fila se guarda como NULL: si luego se corrige la fila, el interés la sigue.
    await client.query("UPDATE fomento_entregas SET corre_interes = true, fecha_interes = NULLIF($2::date, fecha) WHERE id = $1",
      [req.params.entregaId, body.desde ?? null]);
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// 📅 Fecha HASTA la que se cobra el gasto administrativo «por días» de UNA entrega (null = hasta hoy / hasta la cuenta).
// Pedido del dueño 2026-10-29: la entrega es del 29/07 y se le cobra hasta el 28/08 (después ya no sube).
fomentosRouter.patch("/:id/entregas/:entregaId/interes-hasta", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }).parse(req.body);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    const fom = await client.query("SELECT liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId]);
    if (!fom.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.rows[0].liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: su gasto administrativo quedó cerrado.");
    const e = (await client.query(
      `SELECT (CASE WHEN corre_interes THEN COALESCE(fecha_interes, fecha) ELSE fecha END)::text AS fecha, (es_saldo_anterior AND NOT corre_interes) AS fijo
         FROM fomento_entregas WHERE id = $2 AND fomento_id = $1 FOR UPDATE`,
      [fomentoId, req.params.entregaId]
    )).rows[0];
    if (!e) throw new ApiError(404, "Entrega no encontrada en este fomento");
    if (e.fijo) throw new ApiError(409, "Esta entrega cobra meses fijos: la fecha solo aplica «por días».");
    if (body.fecha && body.fecha < String(e.fecha).slice(0, 10)) throw new ApiError(400, "La fecha hasta la que se cobra no puede ser antes de la entrega.");
    await client.query("UPDATE fomento_entregas SET interes_hasta = $3::date WHERE id = $2 AND fomento_id = $1",
      [fomentoId, req.params.entregaId, body.fecha]);
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// ✏️ Corregir UNA entrega (fecha, valor o detalle). Pedido del dueño 2026-12-01: tras importar el Excel quedó una entrega
// con valor y fecha equivocados y no había cómo arreglarla sin borrarla. Lo hace quien tiene la clave para corregir o
// el permiso «Fomentos: eliminar» (el mismo que ya podía borrarla). Si movió la caja, el valor no se toca aquí: se anula
// en Caja y se registra de nuevo (la fecha y el detalle sí se pueden corregir).
fomentosRouter.patch("/:id/entregas/:entregaId", requirePermiso("ANULAR", "FOMENTO_ELIMINAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    valor: z.number().positive().max(10_000_000).optional(),
    concepto: z.string().trim().max(450).nullable().optional()
  }).parse(req.body);
  const fomentoId = String(req.params.id);
  const entregaId = String(req.params.entregaId);
  await inTransaction(async (client) => {
    const fom = (await client.query<{ liquidado_at: string | null; inicio: string }>(
      "SELECT liquidado_at, inicio::text AS inicio FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE",
      [fomentoId, accionistaId]
    )).rows[0];
    if (!fom) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: sus entregas ya no se corrigen.");
    const e = (await client.query<{ fecha: string; valor: string; interes_hasta: string | null }>(
      "SELECT fecha::text AS fecha, valor, interes_hasta::text AS interes_hasta FROM fomento_entregas WHERE id = $2 AND fomento_id = $1 FOR UPDATE",
      [fomentoId, entregaId]
    )).rows[0];
    if (!e) throw new ApiError(404, "Entrega no encontrada en este fomento");
    const hoy = new Date().toISOString().slice(0, 10);
    if (body.fecha && (body.fecha < "2000-01-01" || body.fecha > hoy)) throw new ApiError(400, "La fecha de la entrega no puede ser futura.");

    const cambiaValor = body.valor !== undefined && Math.abs(body.valor - Number(e.valor)) > 0.004;
    if (cambiaValor && (await client.query("SELECT 1 FROM campo_servicios WHERE origen_tipo = 'fomento_flete' AND origen_id = $1", [entregaId])).rowCount) {
      throw new ApiError(409, "Es un flete de Transporte: para cambiar el valor, elimínalo y regístralo otra vez.");
    }
    if (cambiaValor) {
      const mov = await client.query(
        `SELECT 1 FROM cash_movements
          WHERE reference_type = 'fomento_entregas' AND reference_id = $1 AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1`,
        [entregaId]
      );
      if (mov.rowCount) throw new ApiError(409, "Esta entrega salió de la caja: para cambiar el valor anule su movimiento en Caja y regístrela de nuevo. La fecha y el detalle sí se pueden corregir aquí.");
      const otros = (await client.query<{ entregado: number; pagado: number }>(
        `SELECT (SELECT COALESCE(SUM(valor),0)::float FROM fomento_entregas WHERE fomento_id = $1 AND id <> $2) AS entregado,
                (SELECT COALESCE(SUM(valor),0)::float FROM fomento_pagos WHERE fomento_id = $1) AS pagado`,
        [fomentoId, entregaId]
      )).rows[0];
      if (otros.pagado > 0.005 && otros.entregado + body.valor! < otros.pagado - 0.005) {
        throw new ApiError(400, "Con ese valor lo entregado quedaría por debajo de lo que el agricultor ya pagó.");
      }
    }

    const nuevaFecha = body.fecha ?? e.fecha.slice(0, 10);
    // «Cobrar hasta» antes de la nueva fecha ya no tiene sentido: vuelve a «hasta hoy».
    const hasta = e.interes_hasta && e.interes_hasta.slice(0, 10) < nuevaFecha ? null : e.interes_hasta;
    await client.query(
      `UPDATE fomento_entregas
          SET fecha = $3::date, valor = $4, interes_hasta = $5::date,
              concepto = CASE WHEN $6::boolean THEN NULLIF($7, '') ELSE concepto END
        WHERE id = $2 AND fomento_id = $1`,
      [fomentoId, entregaId, nuevaFecha, cambiaValor ? body.valor : e.valor, hasta, body.concepto !== undefined, body.concepto ?? null]
    );
    // Si era la entrega que marcaba el inicio del fomento, el inicio pasa a la primera entrega que quede.
    if (body.fecha && e.fecha.slice(0, 10) === fom.inicio.slice(0, 10) && nuevaFecha !== fom.inicio.slice(0, 10)) {
      await client.query(
        `UPDATE fomentos f SET inicio = sub.primera
           FROM (SELECT MIN(fecha) AS primera FROM fomento_entregas WHERE fomento_id = $1 AND NOT es_saldo_anterior) sub
          WHERE f.id = $1 AND sub.primera IS NOT NULL`,
        [fomentoId]
      );
    }
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// 📦 Cerrar la cosecha a mano (sin liquidación): congela el gasto adm., archiva el fomento y, si se pide, pasa el saldo
// pendiente a un fomento nuevo como «Saldo anterior» (pedido del dueño 2026-11-18). ↩ Reabrir lo deshace.
fomentosRouter.post("/:id/cerrar-cosecha", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({ pasar_saldo: z.boolean().default(true) }).parse(req.body ?? {});
  const user = (req as AuthenticatedRequest).user;
  const r = await inTransaction((client) => cerrarCosechaFomento(client, {
    fomentoId: String(req.params.id), accionistaId, pasarSaldo: body.pasar_saldo, usuario: user?.name ?? user?.username ?? null
  }));
  res.json(r);
}));

fomentosRouter.post("/:id/reabrir-cosecha", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const r = await inTransaction((client) => reabrirCosechaFomento(client, { fomentoId: String(req.params.id), accionistaId }));
  res.json(r);
}));

fomentosRouter.delete("/:id", requirePermiso("FOMENTO_ELIMINAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    await assertFomentoAccionista(client, fomentoId, accionistaId);
    // Si algo de este fomento movió la caja, borrarlo la dejaría descuadrada contra el fomento.
    const conCaja = await client.query(
      `SELECT 1 FROM cash_movements m
        WHERE m.reversal_of IS NULL AND m.reversed_at IS NULL
          AND ((m.reference_type = 'fomento_entregas' AND m.reference_id IN (SELECT id FROM fomento_entregas WHERE fomento_id = $1))
            OR (m.reference_type = 'fomento_pagos' AND m.reference_id IN (SELECT id FROM fomento_pagos WHERE fomento_id = $1)))
        LIMIT 1`,
      [fomentoId]
    );
    if (conCaja.rowCount) {
      throw new ApiError(409, "Este fomento tiene entregas o pagos que movieron la caja: anula primero esos movimientos en Caja (administrador) y luego elimínalo.");
    }
    await client.query("DELETE FROM fomentos WHERE id = $1 AND accionista_id = $2", [fomentoId, accionistaId]);
  });
  res.json({ ok: true });
}));

// ── Entregas (dinero entregado al agricultor) ────────────────────────────────
// 🏪 La Por Pagar al proveedor de una entrega a crédito: del dueño del fomento, con el agricultor en el detalle y con la
// fecha de la entrega (si es de otro día). Se usa al registrar una entrega y al cargar el informe del agroquímico.
async function porPagarDeCredito(client: PoolClient, o: {
  entregaId: string; accionistaId: string; valor: number; vence: string | null; proveedor: { id: string; name: string };
  agricultor: string; concepto?: string | null; userId: string | null; fecha: string | null;
}): Promise<string> {
  const ap = (await client.query(
    `INSERT INTO accounts_payable
       (farmer_id, accionista_id, amount, balance, status, due_date, reference_type, reference_id, description, supplier_id, categoria, created_by, created_at)
     VALUES (NULL, $1, $2, $2, 'CONFIRMED', $3, 'fomento_credito', $4, $5, $6, 'FOMENTO_ENTREGA', $7,
             CASE WHEN $8::date IS NULL OR $8::date >= (now() AT TIME ZONE 'America/Guayaquil')::date THEN now()
                  ELSE ($8::date + time '12:00') AT TIME ZONE 'America/Guayaquil' END)
     RETURNING id`,
    [o.accionistaId, o.valor, o.vence, o.entregaId,
     `${o.proveedor.name} — Fomento de ${o.agricultor}${o.concepto?.trim() ? `: ${o.concepto.trim()}` : ""}`.slice(0, 450),
     o.proveedor.id, o.userId, o.fecha]
  )).rows[0];
  await client.query("UPDATE fomento_entregas SET payable_id = $2 WHERE id = $1", [o.entregaId, ap.id]);
  return ap.id as string;
}

// 📥 INFORME DEL AGROQUÍMICO (dueño 2026-12-08): a los fomentados se les da una orden para retirar insumos en INSUMO
// LISSETTE; cuando llega su informe (foto u hoja a mano) se pasa en Por Pagar renglón por renglón y cada uno queda como
// entrega a crédito en el fomento de ese agricultor + Por Pagar al proveedor (del socio dueño del fomento). Sin caja.
// Un renglón igual a uno ya cargado (mismo fomento, proveedor, fecha, valor y producto) se salta: no duplica.
const informeSchema = z.object({
  supplier_id: z.string().uuid().optional(),
  nombre: z.string().trim().min(2).max(160).optional(),
  vence: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  informe: z.string().trim().max(80).optional(),
  filas: z.array(z.object({
    fomento_id: z.string().uuid(),
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    valor: z.number().positive().max(1000000),
    concepto: z.string().trim().min(1).max(200)
  })).min(1).max(200),
  // 🚚 Flete de la llevada de insumos: uno por agricultor (valor fijo por viaje, cada uno paga el suyo completo).
  fletes: z.array(z.object({
    fomento_id: z.string().uuid(),
    activo_id: z.string().uuid(),
    monto: z.number().positive().max(1000)
  })).max(200).optional()
}).refine((b) => !!b.supplier_id || !!b.nombre, { message: "Elige el agroquímico (proveedor)." });

fomentosRouter.post("/informe-proveedor", asyncRoute(async (req, res) => {
  const body = informeSchema.parse(req.body);
  const hoy = hoyEc();
  if (body.filas.some((f) => f.fecha > hoy)) throw new ApiError(400, "Hay un renglón con fecha futura.");
  const visibles = await accionistasVisibles(req);
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const out = await inTransaction(async (client) => {
    const proveedor = await resolverProveedor(client, body.supplier_id, body.nombre);
    if (!proveedor) throw new ApiError(400, "Elige el agroquímico (proveedor).");
    const ids = [...new Set(body.filas.map((f) => f.fomento_id))].sort();
    const fomentos = new Map((await client.query(
      `SELECT f.id, f.farmer_name, f.accionista_id, a.name AS socio, ROUND(f.cuadras * 800, 2)::float AS limite, f.liquidado_at,
              (SELECT COALESCE(SUM(valor), 0)::float FROM fomento_entregas e WHERE e.fomento_id = f.id) AS total
         FROM fomentos f JOIN accionistas a ON a.id = f.accionista_id WHERE f.id = ANY($1::uuid[]) ORDER BY f.id FOR UPDATE OF f`,
      [ids]
    )).rows.map((r) => [r.id as string, r as { id: string; farmer_name: string; accionista_id: string; socio: string; limite: number; liquidado_at: Date | null; total: number }]));
    for (const id of ids) {
      const f = fomentos.get(id);
      if (!f) throw new ApiError(404, "Uno de los fomentos ya no existe. Refresca la pantalla.");
      if (!visibles.includes(f.accionista_id)) throw new ApiError(403, `No tienes acceso al fomento de ${f.farmer_name}.`);
      if (f.liquidado_at) throw new ApiError(409, `Al fomento de ${f.farmer_name} ya se le hizo la cuenta.`);
    }
    // Límite: se avisa una sola vez por todo el informe.
    const sumaPorFomento = new Map<string, number>();
    for (const fl of body.filas) sumaPorFomento.set(fl.fomento_id, (sumaPorFomento.get(fl.fomento_id) ?? 0) + fl.valor);
    const pasados = [...sumaPorFomento].map(([id, v]) => ({ f: fomentos.get(id)!, e: calcularLimiteFomento(fomentos.get(id)!.limite, fomentos.get(id)!.total, v) }))
      .filter((x) => x.e.superaLimite);
    if (pasados.length && !confirmado(req, "LIMITE_FOMENTO")) {
      throw new AvisoConfirmable(
        `Con este informe pasan su límite: ${pasados.map((x) => `${x.f.farmer_name} (queda en $${x.e.totalResultante.toFixed(2)}, excedido $${x.e.excesoResultante.toFixed(2)})`).join("; ")}. ¿Cargar de todos modos?`,
        "LIMITE_FOMENTO"
      );
    }
    const creados: Array<{ agricultor: string; socio: string; valor: number; concepto: string }> = [];
    const repetidos: Array<{ agricultor: string; valor: number; concepto: string; fecha: string }> = [];
    const nota = body.informe ? ` · ${body.informe}` : "";
    for (const fl of body.filas) {
      const f = fomentos.get(fl.fomento_id)!;
      const ya = await client.query(
        `SELECT 1 FROM fomento_entregas e JOIN accounts_payable ap ON ap.id = e.payable_id
          WHERE e.fomento_id = $1 AND e.fecha = $2::date AND e.valor = $3 AND ap.supplier_id = $4 AND ap.status <> 'CANCELLED'
            AND upper(e.concepto) LIKE upper($5) || '%' LIMIT 1`,
        [fl.fomento_id, fl.fecha, fl.valor, proveedor.id, fl.concepto]
      );
      if (ya.rowCount) { repetidos.push({ agricultor: f.farmer_name, valor: fl.valor, concepto: fl.concepto, fecha: fl.fecha }); continue; }
      const entrega = (await client.query(
        `INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto) VALUES ($1, $2::date, $3, $4) RETURNING id`,
        [fl.fomento_id, fl.fecha, fl.valor, `${fl.concepto} · Crédito de ${proveedor.name} (Por Pagar)${nota}`.slice(0, 450)]
      )).rows[0];
      await client.query("UPDATE fomentos SET status = 'ACTIVOS' WHERE id = $1 AND status = 'APROBADOS'", [fl.fomento_id]);
      await porPagarDeCredito(client, {
        entregaId: entrega.id, accionistaId: f.accionista_id, valor: fl.valor, vence: body.vence ?? null, proveedor,
        agricultor: f.farmer_name, concepto: fl.concepto, userId, fecha: fl.fecha
      });
      creados.push({ agricultor: f.farmer_name, socio: f.socio, valor: fl.valor, concepto: fl.concepto });
    }
    // 🚚 Fletes: con la fecha del último retiro de ese agricultor en el informe; no se repiten si ya hay uno igual ese día.
    const fletes: Array<{ agricultor: string; monto: number; carro: string }> = [];
    for (const fl of body.fletes ?? []) {
      const f = fomentos.get(fl.fomento_id);
      if (!f) throw new ApiError(400, "El flete es de un agricultor que no está en el informe.");
      const fecha = body.filas.filter((x) => x.fomento_id === fl.fomento_id).map((x) => x.fecha).sort().pop()!;
      const ya = await client.query(
        `SELECT 1 FROM fomento_entregas e JOIN campo_servicios s ON s.origen_tipo = 'fomento_flete' AND s.origen_id = e.id
          WHERE e.fomento_id = $1 AND e.fecha = $2::date AND e.valor = $3 LIMIT 1`, [fl.fomento_id, fecha, fl.monto]
      );
      if (ya.rowCount) continue;
      const r = await registrarFleteFomento(client, {
        fomentoId: fl.fomento_id, fecha, activoId: fl.activo_id, monto: fl.monto, motivo: "INSUMOS",
        nota: body.informe ? `informe ${body.informe}` : `insumos de ${proveedor.name}`, userId
      });
      fletes.push({ agricultor: r.agricultor, monto: r.monto, carro: r.carro });
    }
    const total = Math.round(creados.reduce((s, c) => s + c.valor, 0) * 100) / 100;
    return { proveedor: proveedor.name, creados, repetidos, total, fletes };
  });
  res.locals.auditResumen = `📥 Informe de ${out.proveedor}: ${out.creados.length} retiros de fomentados por ${dinero(out.total)} a Por Pagar` +
    (out.repetidos.length ? ` (${out.repetidos.length} ya estaban)` : "");
  res.status(201).json(out);
}));
// 🚚 Flete al fomentado (insumos o semilla/arroz llevados en un carro de Transporte): suma al fomento + CxC de
// Transporte contra el socio dueño + su Por Pagar espejo. Sin caja. Ver services/fomento-flete.ts.
fomentosRouter.post("/:id/flete", asyncRoute(async (req, res) => {
  const body = z.object({
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    activo_id: z.string().uuid(),
    monto: z.number().positive().max(1000),
    motivo: z.enum(["INSUMOS", "SEMILLA"]).default("INSUMOS"),
    nota: z.string().trim().max(200).optional()
  }).parse(req.body);
  if (body.fecha > hoyEc()) throw new ApiError(400, "La fecha del flete no puede ser futura.");
  const fomentoId = String(req.params.id);
  const visibles = await accionistasVisibles(req);
  const userId = (req as AuthenticatedRequest).user?.id ?? null;
  const out = await inTransaction(async (client) => {
    const dueno = (await client.query("SELECT accionista_id FROM fomentos WHERE id = $1", [fomentoId])).rows[0];
    if (!dueno || !visibles.includes(dueno.accionista_id)) throw new ApiError(404, "Fomento no encontrado.");
    return registrarFleteFomento(client, {
      fomentoId, fecha: body.fecha, activoId: body.activo_id, monto: body.monto, motivo: body.motivo, nota: body.nota ?? null, userId
    });
  });
  res.locals.auditResumen = `🚚 Flete al fomentado ${out.agricultor}: ${dinero(out.monto)} (${out.carro}) → fomento + CxC de Transporte a ${out.socio}`;
  res.status(201).json(out);
}));

fomentosRouter.post("/:id/entregas", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.id);
  const data = entregaSchema.parse(req.body);

  // Validación de la fila de saldo arrastrado: requiere N meses de interés fijo.
  if (data.es_saldo_anterior && !(data.meses_interes_fijo && data.meses_interes_fijo >= 1)) {
    throw new ApiError(400, "Indica cuántos meses de interés fijo cobrar al saldo de cosecha pasada.");
  }

  const result = await inTransaction(async (client) => {
    const fomentoBloqueado = await client.query<{ farmer_name: string; limite: number; accionista_id: string | null }>(
      `SELECT farmer_name, ROUND(cuadras * 800, 2)::float AS limite, accionista_id
         FROM fomentos
        WHERE id = $1
        FOR UPDATE`,
      [fomentoId]
    );
    if (!fomentoBloqueado.rowCount) throw new ApiError(404, "Fomento no encontrado");
    // Fomento de OTRO socio: solo lo entrega la caja de la Matriz (la plata sale de su caja y el socio se la debe).
    const duenoId = fomentoBloqueado.rows[0].accionista_id;
    // 🏪 A crédito de un proveedor: sin caja ni banco (si vino una caja, se ignora).
    const credito = data.credito_proveedor && !data.es_saldo_anterior ? data.credito_proveedor : null;
    if (credito) data.cash_register_id = undefined;
    const socio = duenoId !== accionistaId
      ? await (async () => {
        if (!duenoId) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
        if (credito) {
          // No mueve la caja de nadie: basta con ver los fomentos de ese socio. La deuda con el proveedor es suya.
          if (!(await accionistasVisibles(req)).includes(duenoId)) throw new ApiError(403, "No tienes acceso a los fomentos de ese socio.");
          return null;
        }
        if (!data.cash_register_id || data.es_saldo_anterior) {
          throw new ApiError(403, "Este fomento es de otro socio: solo se le puede entregar dinero desde la caja de la Matriz.");
        }
        if (!(await esMatriz(client, accionistaId))) throw new ApiError(403, "Solo la caja de la Matriz entrega fomentos de los socios.");
        if (!(await accionistasVisibles(req)).includes(duenoId)) throw new ApiError(403, "No tienes acceso a los fomentos de ese socio.");
        return validarSocioDelGasto(client, accionistaId, duenoId);
      })()
      : null;

    // El saldo anterior describe una deuda histórica; no es una nueva entrega
    // de crédito. Las entregas operativas sí requieren confirmación al rebasar
    // el cupo, y el lock evita que dos registros simultáneos omitan el aviso.
    if (!data.es_saldo_anterior) {
      const acumulado = await client.query<{ total: number }>(
        "SELECT COALESCE(SUM(valor), 0)::float AS total FROM fomento_entregas WHERE fomento_id = $1",
        [fomentoId]
      );
      const estadoLimite = calcularLimiteFomento(
        fomentoBloqueado.rows[0].limite,
        acumulado.rows[0]?.total ?? 0,
        data.valor
      );
      if (estadoLimite.superaLimite && !confirmado(req, "LIMITE_FOMENTO")) {
        const yaExcedido = estadoLimite.totalActual > estadoLimite.limite;
        const contexto = yaExcedido
          ? `${fomentoBloqueado.rows[0].farmer_name} ya había superado su límite.`
          : `Esta entrega supera el disponible de $${estadoLimite.disponibleAntes.toFixed(2)}.`;
        throw new AvisoConfirmable(
          `${contexto} El total quedará en $${estadoLimite.totalResultante.toFixed(2)}, excedido por $${estadoLimite.excesoResultante.toFixed(2)}. ¿Registrar de todos modos?`,
          "LIMITE_FOMENTO"
        );
      }
    }
    let tipoCaja: string | null = null;
    // 📅 Fomento que se dio OTRO DÍA (pedido del dueño 2026-12-07): la entrega corre gasto adm. desde ese día y su salida
    // de caja queda en ese día, con las reglas de todo movimiento (desde que se abrió la caja, nunca futuro ni mes cerrado).
    let fechaMov: string | null = null;
    if (data.cash_register_id && !data.es_saldo_anterior) {
      const caja = await exigirCajaAbiertaDelAccionista(client, data.cash_register_id, accionistaId);
      tipoCaja = caja.tipo;
      fechaMov = await fechaValidaDeCaja(client, data.cash_register_id, data.fecha?.slice(0, 10));
    }
    const transferencia = !!data.pagado_con_banco && tipoCaja !== null;
    // Caja de efectivo: el banco no se lleva en el ERP, así que la gaveta no cambia. Caja mixta: sale de su lado de banco.
    const noTocaGaveta = transferencia && tipoCaja === "EFECTIVO";
    if (tipoCaja && !noTocaGaveta) await avisarSobregiro(client, data.cash_register_id!, data.valor, req);
    const proveedor = credito ? await resolverProveedor(client, credito.supplier_id, credito.nombre) : null;
    if (credito && !proveedor) throw new ApiError(400, "Elige o escribe el proveedor del crédito.");
    const conceptoEntrega = [
      data.concepto?.trim() || (data.es_saldo_anterior ? "Saldo en contra cosecha pasada" : null),
      transferencia ? (data.transferido_a ? `Transferido a ${data.transferido_a}` : "Transferencia") : null,
      proveedor ? `Crédito de ${proveedor.name} (Por Pagar)` : null
    ].filter(Boolean).join(" · ") || null;
    // El saldo arrastrado no depende de la fecha; se deja en CURRENT_DATE (default).
    const entrega = await client.query(
      `INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto, es_saldo_anterior, meses_interes_fijo)
       VALUES ($1, COALESCE($2, CURRENT_DATE), $3, $4, $5, $6) RETURNING *`,
      [fomentoId, data.fecha ?? null, data.valor,
       conceptoEntrega,
       data.es_saldo_anterior ?? false,
       data.es_saldo_anterior ? (data.meses_interes_fijo ?? null) : null]
    );

    // Cuenta aprobada en cero: con su primera entrega ya está activa.
    await client.query("UPDATE fomentos SET status = 'ACTIVOS' WHERE id = $1 AND status = 'APROBADOS'", [fomentoId]);

    // 🏪 Crédito de proveedor: la Por Pagar al proveedor nace aquí, del dueño del fomento, con el agricultor en el detalle.
    if (credito && proveedor) {
      const apId = await porPagarDeCredito(client, {
        entregaId: entrega.rows[0].id, accionistaId: duenoId ?? accionistaId, valor: data.valor, vence: credito.vence ?? null,
        proveedor, agricultor: fomentoBloqueado.rows[0]?.farmer_name ?? "agricultor", concepto: data.concepto,
        userId: (req as AuthenticatedRequest).user?.id ?? null, fecha: data.fecha?.slice(0, 10) ?? null
      });
      return { ...entrega.rows[0], payable_id: apId, credito_proveedor: { proveedor: proveedor.name, payable_id: apId } };
    }

    // Un saldo ARRASTRADO no es un desembolso nuevo de caja: no genera egreso.
    if (data.cash_register_id && !data.es_saldo_anterior) {
      const agricultor = fomentoBloqueado.rows[0]?.farmer_name ?? "agricultor";
      const detalle = conceptoEntrega ? ` · ${conceptoEntrega}` : "";
      const descripcion = `${socio ? `Fomento de ${socio.name} entregado a ${agricultor}` : `Fomento entregado a ${agricultor}`}${detalle}`.slice(0, 450);
      const mov = await client.query<{ id: string }>(
        // De otro socio: GASTO_POR_SOCIO (no es fomento de la Matriz) con la categoría real FOMENTO_ENTREGA, que no
        // cuenta como gasto del socio (es plata que el agricultor le devuelve en su liquidación).
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio, por_cuenta_de, categoria_por_cuenta)
         VALUES ($1, 'EXPENSE', $6, 'fomento_entregas', $2, $3, $4, $5, $7, $8) RETURNING id`,
        [data.cash_register_id, entrega.rows[0].id, data.valor,
         descripcion,
         medioParaCaja(tipoCaja ?? "EFECTIVO", transferencia ? "BANCO" : data.medio_pago),
         socio ? "GASTO_POR_SOCIO" : "FOMENTO_ENTREGA", socio?.id ?? null, socio ? "FOMENTO_ENTREGA" : null]
      );
      if (noTocaGaveta) {
        await registrarPagoConBanco(client, {
          cajaId: data.cash_register_id, gastoId: mov.rows[0].id, monto: data.valor, concepto: descripcion,
          userId: (req as AuthenticatedRequest).user?.id ?? null
        });
      }
      const cruce = socio
        ? await cruzarGastoPorSocio(client, {
          movimientoId: mov.rows[0].id, pagadorId: accionistaId, socio, monto: data.valor,
          concepto: `fomento entregado a ${agricultor}`, tipo: "fomento"
        })
        : null;
      if (fechaMov) await fecharMovimientosDeCaja(client, data.cash_register_id, fechaMov);
      if (socio && cruce) return { ...entrega.rows[0], entregado_por_matriz: { socio: socio.name, ...cruce } };
    }
    return entrega.rows[0];
  });

  res.status(201).json(result);
}));

// Una entrega o un pago de fomento que movió la caja no se borra a escondidas: su movimiento de caja seguiría
// contando y la caja quedaría descuadrada contra el fomento. Primero se anula el movimiento en Caja (administrador).
async function exigirSinMovimientoDeCajaVigente(client: PoolClient, referenceType: "fomento_entregas" | "fomento_pagos", id: string): Promise<void> {
  const mov = await client.query(
    `SELECT 1 FROM cash_movements
      WHERE reference_type = $1 AND reference_id = $2 AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1`,
    [referenceType, id]
  );
  if (mov.rowCount) {
    throw new ApiError(409, `Este registro movió la caja: anula primero su movimiento en Caja (administrador) y luego elimínalo. Si no, la caja quedaría descuadrada.`);
  }
}

fomentosRouter.delete("/:fomentoId/entregas/:id", requirePermiso("FOMENTO_ELIMINAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.fomentoId);
  const entregaId = String(req.params.id);
  await inTransaction(async (client) => {
    await assertFomentoAccionista(client, fomentoId, accionistaId);
    // La entrega debe existir en ESTE fomento (lock para serializar).
    const entrega = (await client.query(
      "SELECT valor FROM fomento_entregas WHERE id=$1 AND fomento_id=$2 FOR UPDATE",
      [entregaId, fomentoId]
    )).rows[0];
    if (!entrega) throw new ApiError(404, "Entrega no encontrada");
    await exigirSinMovimientoDeCajaVigente(client, "fomento_entregas", entregaId);

    // Integridad: lo entregado NUNCA puede quedar por debajo de lo ya pagado.
    const pagado = Number((await client.query(
      "SELECT COALESCE(SUM(valor),0)::float AS t FROM fomento_pagos WHERE fomento_id=$1", [fomentoId]
    )).rows[0].t);
    const entregasRestantes = Number((await client.query(
      "SELECT COALESCE(SUM(valor),0)::float AS t FROM fomento_entregas WHERE fomento_id=$1 AND id<>$2", [fomentoId, entregaId]
    )).rows[0].t);
    if (pagado > 0.005 && entregasRestantes < pagado - 0.005) {
      throw new ApiError(400, "No se puede eliminar la entrega porque excede los pagos ya registrados en este fomento.");
    }

    // 🏪 Entrega a crédito de proveedor: su Por Pagar se va con ella, si todavía no se le ha pagado nada al proveedor.
    const cxp = (await client.query(
      `SELECT ap.id, ap.amount::float AS amount, ap.balance::float AS balance, ap.status FROM fomento_entregas e
         JOIN accounts_payable ap ON ap.id = e.payable_id WHERE e.id = $1 FOR UPDATE OF ap`, [entregaId]
    )).rows[0];
    if (cxp && cxp.status !== "CANCELLED") {
      if (Math.abs(cxp.amount - cxp.balance) > 0.005) {
        throw new ApiError(409, "Al proveedor ya se le pagó parte de este crédito en Por Pagar: anula primero ese pago y luego elimina la entrega.");
      }
      const cheque = await client.query("SELECT 1 FROM cheques_por_pagar WHERE estado = 'PENDIENTE' AND $1 = ANY(payable_ids) LIMIT 1", [cxp.id]);
      if (cheque.rowCount) throw new ApiError(409, "Hay un cheque pendiente para esta deuda con el proveedor: anúlalo primero en Por Pagar.");
      await client.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1", [cxp.id]);
    }

    // 🚚 Si era un flete al fomentado, se van su CxC de Transporte y la Por Pagar espejo del socio.
    await quitarFleteDeEntrega(client, entregaId);
    await client.query("DELETE FROM fomento_entregas WHERE id=$1 AND fomento_id=$2", [entregaId, fomentoId]);
  });
  res.json({ ok: true });
}));

// ── Pagos (agricultor paga su deuda) ────────────────────────────────────────
fomentosRouter.post("/:id/pagos", asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.id);
  const data = pagoSchema.parse(req.body);

  const result = await inTransaction(async (client) => {
    const bloqueado = await client.query<{ id: string; farmer_name: string; accionista_id: string | null }>(
      "SELECT id, farmer_name, accionista_id FROM fomentos WHERE id = $1 FOR UPDATE",
      [fomentoId]
    );
    if (!bloqueado.rowCount) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    // 🌾 Devolución de un fomento de OTRO socio (2026-11-23): solo la recibe la caja de la Matriz. La plata entra a su caja,
    // la cuenta del agricultor baja en el fomento del socio y la Matriz se la debe (cobro_por_socio), como un cobro suyo.
    const duenoId = bloqueado.rows[0].accionista_id;
    const socio = duenoId !== accionistaId
      ? await (async () => {
        if (!duenoId || !data.cash_register_id || !(await esMatriz(client, accionistaId))) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
        if (!(await accionistasVisibles(req)).includes(duenoId)) throw new ApiError(403, "No tienes acceso a los fomentos de ese socio.");
        return validarSocioDelGasto(client, accionistaId, duenoId);
      })()
      : null;

    // Un pago manual solo puede cubrir la deuda vigente. Impide saldos negativos
    // y conserva el excedente de una liquidación fuera de este fomento.
    const cuenta = await client.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, duenoId]);
    const deuda = Math.max(0, Math.round(Number(cuenta.rows[0]?.deuda_total ?? 0) * 100) / 100);
    if (deuda < 0.01) throw new ApiError(409, "Este fomento ya está saldado.");
    if (data.valor > deuda + 0.005) {
      throw new ApiError(400, `El pago supera la deuda. El máximo que puede registrar es $${deuda.toFixed(2)}.`);
    }

    let tipoCaja: string | null = null;
    // 📅 Abono recibido otro día: queda con esa fecha en el fomento y en la caja (mismas reglas que la entrega).
    let fechaMov: string | null = null;
    if (data.cash_register_id) {
      const caja = await exigirCajaAbiertaDelAccionista(client, data.cash_register_id, accionistaId);
      tipoCaja = caja.tipo;
      fechaMov = await fechaValidaDeCaja(client, data.cash_register_id, data.fecha.slice(0, 10));
    }
    const transferencia = !!data.pagado_con_banco && tipoCaja !== null;
    const conceptoPago = [data.concepto?.trim(), transferencia ? "Transferencia" : null].filter(Boolean).join(" · ") || null;
    const pago = await client.query(
      `INSERT INTO fomento_pagos (fomento_id, cash_register_id, fecha, valor, concepto)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [fomentoId, data.cash_register_id ?? null, data.fecha, data.valor, conceptoPago]
    );

    // Si hay caja, registrar el ingreso
    if (data.cash_register_id) {
      const agricultor = bloqueado.rows[0].farmer_name ?? "agricultor";
      const descripcion = `Pago de fomento de ${agricultor}${socio ? ` para ${socio.name} (se lo debes)` : ""}${transferencia ? " · Transferencia" : ""}`;
      const ingreso = await client.query<{ id: string }>(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio)
         VALUES ($1, 'INCOME', $6, 'fomento_pagos', $2, $3, $4, $5) RETURNING id`,
        [data.cash_register_id, pago.rows[0].id, data.valor, descripcion,
         medioParaCaja(tipoCaja ?? "EFECTIVO", transferencia ? "BANCO" : data.medio_pago), socio ? "COBRO_POR_SOCIO" : "PAGO_FOMENTO"]
      );
      if (socio) {
        const yo = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
        const movId = ingreso.rows[0].id;
        await client.query(
          `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
           VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
          [socio.id, movId, `${yo} recibió la devolución del fomento de ${agricultor}`, data.valor]
        );
        await client.query(
          `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
           VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
          [accionistaId, movId, `Recibiste la devolución del fomento de ${agricultor}, de ${socio.name}`, data.valor]
        );
        await notificar(client, {
          accionistaId: socio.id, tipo: "COBRO",
          titulo: `${agricultor} devolvió fomento`,
          mensaje: `${agricultor} devolvió ${dinero(data.valor)} en la caja de ${yo}: bajó de su fomento contigo y ${yo} te lo debe (Por Cobrar).`,
          monto: data.valor, referenciaTipo: "cash_movements", referenciaId: movId
        });
      }
      if (transferencia && tipoCaja === "EFECTIVO") {
        await registrarCobroEnBanco(client, {
          cajaId: data.cash_register_id, ingresoId: ingreso.rows[0].id, monto: data.valor, concepto: descripcion,
          userId: (req as AuthenticatedRequest).user?.id ?? null
        });
      }
      if (fechaMov) await fecharMovimientosDeCaja(client, data.cash_register_id, fechaMov);
    }
    return pago.rows[0];
  });

  res.status(201).json(result);
}));

// ✏️ Corregir un ABONO (fecha, valor o detalle). Pedido del dueño 2026-12-01. Igual que las entregas: con la clave o el
// permiso «Fomentos: eliminar». Los pagos de una liquidación o un traspaso son la cuenta misma: esos no. Si entró a la caja,
// el valor no se toca aquí (se anula en Caja y se registra de nuevo); la fecha y el detalle sí.
fomentosRouter.patch("/:id/pagos/:pagoId", requirePermiso("ANULAR", "FOMENTO_ELIMINAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const body = z.object({
    fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    valor: z.number().positive().max(10_000_000).optional(),
    concepto: z.string().trim().max(450).nullable().optional()
  }).parse(req.body);
  const fomentoId = String(req.params.id);
  const pagoId = String(req.params.pagoId);
  await inTransaction(async (client) => {
    const fom = (await client.query<{ liquidado_at: string | null }>(
      "SELECT liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId]
    )).rows[0];
    if (!fom) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: sus abonos ya no se corrigen.");
    const p = (await client.query<{ valor: string; liquidation_id: string | null; concepto: string | null; payable_id: string | null }>(
      "SELECT valor, liquidation_id, concepto, payable_id FROM fomento_pagos WHERE id = $2 AND fomento_id = $1 FOR UPDATE", [fomentoId, pagoId]
    )).rows[0];
    if (!p) throw new ApiError(404, "Abono no encontrado en este fomento");
    if (p.payable_id) throw new ApiError(409, "Este abono se descontó en Por Pagar (deuda del Excel): se corrige allá, en el fomento de esa fila.");
    if (p.liquidation_id || (p.concepto ?? "").startsWith("Traspaso a fomento nuevo")) {
      throw new ApiError(409, "Este pago salió de la cuenta (liquidación): se corrige desde la liquidación, no aquí.");
    }
    const hoy = new Date().toISOString().slice(0, 10);
    if (body.fecha && (body.fecha < "2000-01-01" || body.fecha > hoy)) throw new ApiError(400, "La fecha del abono no puede ser futura.");
    const cambiaValor = body.valor !== undefined && Math.abs(body.valor - Number(p.valor)) > 0.004;
    if (cambiaValor) {
      const mov = await client.query(
        `SELECT 1 FROM cash_movements
          WHERE reference_type = 'fomento_pagos' AND reference_id = $1 AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1`,
        [pagoId]
      );
      if (mov.rowCount) throw new ApiError(409, "Este abono entró a la caja: para cambiar el valor anule su movimiento en Caja y regístrelo de nuevo. La fecha y el detalle sí se pueden corregir aquí.");
    }
    await client.query(
      `UPDATE fomento_pagos
          SET fecha = COALESCE($3::date, fecha), valor = $4,
              concepto = CASE WHEN $5::boolean THEN NULLIF($6, '') ELSE concepto END
        WHERE id = $2 AND fomento_id = $1`,
      [fomentoId, pagoId, body.fecha ?? null, cambiaValor ? body.valor : p.valor, body.concepto !== undefined, body.concepto ?? null]
    );
    if (cambiaValor) {
      // Lo abonado no puede pasar de lo que debe (entregas + gasto adm.).
      const d = (await client.query<{ deuda_total: string }>(`${SELECT_FOMENTO} WHERE f.id = $1`, [fomentoId])).rows[0];
      if (Number(d.deuda_total) < -0.005) throw new ApiError(400, "Con ese valor el abono pasa de lo que debe el agricultor.");
    }
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// ✋ Si un abono baja o no el gasto administrativo (viene marcado). Mismo permiso que cambiar el gasto adm.
fomentosRouter.patch("/:id/pagos/:pagoId/baja-interes", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const { baja } = z.object({ baja: z.boolean() }).parse(req.body);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    const fom = (await client.query("SELECT liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId])).rows[0];
    if (!fom) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: su gasto administrativo quedó cerrado.");
    const r = await client.query("UPDATE fomento_pagos SET baja_interes = $3 WHERE id = $2 AND fomento_id = $1", [fomentoId, req.params.pagoId, baja]);
    if (!r.rowCount) throw new ApiError(404, "Abono no encontrado en este fomento");
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

// ✋ Gasto administrativo del fomento puesto A MANO (null = volver al calculado). Pedido del dueño 2026-12-01.
fomentosRouter.patch("/:id/gasto-adm-manual", requirePermiso("FOMENTO_GASTO_ADM", "EDITAR_PRECIOS"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const { monto } = z.object({ monto: z.number().min(0).max(10_000_000).nullable() }).parse(req.body);
  const fomentoId = String(req.params.id);
  await inTransaction(async (client) => {
    const fom = (await client.query("SELECT liquidado_at FROM fomentos WHERE id = $1 AND accionista_id = $2 FOR UPDATE", [fomentoId, accionistaId])).rows[0];
    if (!fom) throw new ApiError(404, "Fomento no encontrado o no pertenece al accionista activo");
    if (fom.liquidado_at) throw new ApiError(409, "A este fomento ya se le hizo la cuenta: su gasto administrativo quedó cerrado.");
    await client.query("UPDATE fomentos SET gasto_adm_manual = $2 WHERE id = $1", [fomentoId, monto === null ? null : Math.round(monto * 100) / 100]);
  });
  const full = await pool.query(`${SELECT_FOMENTO} WHERE f.id = $1 AND f.accionista_id = $2`, [fomentoId, accionistaId]);
  res.json(full.rows[0]);
}));

fomentosRouter.delete("/:fomentoId/pagos/:id", requirePermiso("FOMENTO_ELIMINAR"), asyncRoute(async (req, res) => {
  const accionistaId = getAccionistaId(req);
  const fomentoId = String(req.params.fomentoId);
  await inTransaction(async (client) => {
    await assertFomentoAccionista(client, fomentoId, accionistaId);
    const pago = await client.query("SELECT payable_id FROM fomento_pagos WHERE id=$1 AND fomento_id=$2 FOR UPDATE", [req.params.id, fomentoId]);
    if (!pago.rowCount) throw new ApiError(404, "Pago no encontrado");
    if (pago.rows[0].payable_id) throw new ApiError(409, "Este abono se descontó en Por Pagar (deuda del Excel): se quita allá, poniendo el fomento de esa fila en 0.");
    await exigirSinMovimientoDeCajaVigente(client, "fomento_pagos", String(req.params.id));
    await client.query("DELETE FROM fomento_pagos WHERE id=$1 AND fomento_id=$2",
      [req.params.id, fomentoId]);
  });
  res.json({ ok: true });
}));
