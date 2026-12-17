import type { PoolClient } from "pg";
import type { ContextoRenglon, FilaReemplazada } from "../http/caja-contexto.js";
import { ApiError } from "../http/error-handler.js";
import { hoyEc } from "../utils/fechas.js";
import { fechaValidaDeCaja } from "./caja.js";
import { moverAEsaHora, pasarLoDeAhoraA } from "./fecha-movimiento.js";

// 📒 Lo que la transacción de un renglón de la hoja deja al final (ver http/caja-contexto.ts).

type ConUsuario = { user?: { id?: string; role_name?: string | null } | null };

/** ✏️ Deshace la fila que el renglón reemplaza. Lo registra routes/modules/caja-dia-anular.ts (aquí no se importa: usa Caja,
 *  Ventas y Nómina, que a su vez usan inTransaction). */
type Anulador = (client: PoolClient, ctx: ContextoRenglon) => Promise<FilaReemplazada>;
let anulador: Anulador | null = null;
export const registrarAnulador = (f: Anulador): void => { anulador = f; };

/** Antes de escribir nada: la caja existe, está abierta, el usuario puede usarla y el día vale. */
export async function validarRenglon(client: PoolClient, ctx: ContextoRenglon): Promise<void> {
  const { renglon } = ctx;
  const caja = (await client.query("SELECT accionista_id, status FROM cash_registers WHERE id = $1", [renglon.caja])).rows[0] as { accionista_id: string; status: string } | undefined;
  if (!caja) throw new ApiError(404, "La caja de la hoja ya no existe: vuelve a abrir la Caja.");
  if (caja.status !== "OPEN") throw new ApiError(409, "La caja no está abierta.");
  const user = (ctx.req as unknown as ConUsuario).user;
  if (!user?.id) throw new ApiError(401, "Sesión requerida");
  // El rol se lee de la base (el token puede ser viejo).
  const u = (await client.query(
    `SELECT u.is_active, r.name AS rol, EXISTS (SELECT 1 FROM user_accionistas ua WHERE ua.user_id = u.id AND ua.accionista_id = $2) AS acceso
       FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
    [user.id, caja.accionista_id]
  )).rows[0] as { is_active: boolean; rol: string | null; acceso: boolean } | undefined;
  if (!u?.is_active || (u.rol !== "ADMINISTRADOR" && !u.acceso)) throw new ApiError(403, "No tienes acceso a esa caja.");
  await fechaValidaDeCaja(client, renglon.caja, renglon.fecha);
  // ✏️ Corregir: primero se deshace la fila vieja; el flujo escribe la nueva en esta misma transacción (todo o nada).
  if (renglon.reemplaza && !ctx.viejo) {
    if (!anulador) throw new ApiError(500, "La corrección no está disponible: vuelve a intentarlo.");
    ctx.viejo = await anulador(client, ctx);
  }
}

// La hora de ahora en el día de la hoja. Se calcula en SQL: un Date de JavaScript pierde los microsegundos y ya no sería
// igual a lo que su flujo fechó con la misma expresión (fecharMovimientosDeCaja).
const EN_ESE_DIA = "(($1::date + (now() AT TIME ZONE 'America/Guayaquil')::time) AT TIME ZONE 'America/Guayaquil')";

/** Al final, dentro de la misma transacción: enlaza lo que nació del renglón, lo deja en su día y guarda el renglón. */
export async function cerrarRenglon(client: PoolClient, ctx: ContextoRenglon): Promise<void> {
  const { renglon } = ctx;
  const userId = (ctx.req as unknown as ConUsuario).user?.id ?? null;
  // Los movimientos de esta transacción: los recién creados (now()) y los que su flujo ya pasó a ese día.
  await client.query(
    `UPDATE cash_movements SET renglon_id = $2 WHERE renglon_id IS NULL AND reversal_of IS NULL AND (created_at = now() OR created_at = ${EN_ESE_DIA})`,
    [renglon.fecha, renglon.id]
  );
  // Qué más nació de este renglón (para verlo y para anularlo aunque no haya movido la gaveta).
  // (Lo que se deshizo al corregir en esta misma transacción no es de él.) Algunos flujos ya lo pasaron al día de la hoja.
  const nacio = `(created_at = now() OR created_at = ${EN_ESE_DIA})`;
  const refs = (await client.query(
    `SELECT 'accounts_payable' AS t, id::text AS id FROM accounts_payable WHERE ${nacio} AND status <> 'CANCELLED'
     UNION ALL SELECT 'accounts_receivable', id::text FROM accounts_receivable WHERE ${nacio} AND status <> 'CANCELLED'
     UNION ALL SELECT 'sales', id::text FROM sales WHERE ${nacio} AND sale_status <> 'CANCELLED'
     UNION ALL SELECT 'por_asignar', id::text FROM ventas_detalle_por_asignar WHERE ${nacio} AND anulado_at IS NULL
     UNION ALL SELECT 'fomento_entregas', id::text FROM fomento_entregas WHERE ${nacio}
     UNION ALL SELECT 'fomento_pagos', id::text FROM fomento_pagos WHERE ${nacio}`,
    [renglon.fecha]
  )).rows as Array<{ t: string; id: string }>;
  // ⏳ Venta que dijo que pagó (2026-12-08): no movió la gaveta, queda por confirmar en Por Cobrar del dueño del arroz.
  const porConfirmar = (await client.query(
    `SELECT 1 FROM accounts_receivable WHERE created_at = now() AND por_confirmar IS NOT NULL AND status <> 'CANCELLED'
     UNION ALL SELECT 1 FROM ventas_detalle_por_asignar WHERE created_at = now() AND cash_movement_id IS NULL AND COALESCE(pagado, total) > 0.005
     LIMIT 1`
  )).rowCount;
  // Todo lo que nació en esta transacción queda en el día de la hoja (la misma lista que «corregir fecha»: 2026-12-17, antes
  // era otra más corta y el sueldo, el anticipo descontado o la entrega de fomento se quedaban con la fecha de hoy).
  const viejo = ctx.viejo;
  const hora = viejo ? await alLugarDe(client, viejo, renglon.fecha) : null;
  if (!viejo && renglon.fecha !== hoyEc()) await pasarLoDeAhoraA(client, renglon.fecha);
  // Un renglón que mueve la gaveta solo existe si de verdad movió algo.
  const movimientos = (await client.query("SELECT id FROM cash_movements WHERE renglon_id = $1 ORDER BY created_at, registro", [renglon.id])).rows.map((x: { id: string }) => x.id);
  const movio = movimientos.length > 0;
  if (viejo && !movio && !refs.length) throw new ApiError(409, "La corrección no dejó nada guardado: todo queda como estaba. Vuelve a intentarlo.");
  if (!movio && renglon.sin_gaveta === "" && !porConfirmar) return;
  const sinGaveta = !movio && renglon.sin_gaveta === "" ? "confirmar" : renglon.sin_gaveta;
  const reportar = renglon.reportar?.trim() || null;
  const reportado = viejo && reportar && reportar === viejo.reportar ? viejo.reportado : null;
  // ✏️ Lo corregido recuerda cómo estaba (la bitácora guarda el antes → después).
  const corrige = viejo ? { corrige: [...viejo.historia, { fecha: viejo.fecha, quien: viejo.quien, detalle: viejo.detalle, monto: viejo.monto, por: userId, el: new Date().toISOString() }] } : {};
  await client.query(
    `INSERT INTO caja_renglones (id, cash_register_id, accionista_id, fecha, bloque, quien, detalle, monto, sin_gaveta, flujo, datos, reportar, created_by,
                                 created_at, registro, reportado_at, reportado_by, reportado_nota)
     SELECT $1, r.id, r.accionista_id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
            COALESCE($13::timestamptz, now()), COALESCE($14::bigint, nextval('cash_movements_registro_seq')), $15::timestamptz, $16::uuid, $17
       FROM cash_registers r WHERE r.id = $2
     ON CONFLICT (id) DO NOTHING`,
    [renglon.id, renglon.caja, renglon.fecha, renglon.bloque, renglon.quien, renglon.detalle, renglon.monto, sinGaveta, renglon.flujo,
     JSON.stringify({ ...renglon.datos, refs, ...corrige }), reportar, userId, hora, viejo?.registro ?? null, reportado?.at ?? null, reportado?.by ?? null, reportado?.nota ?? null]
  );
  if (viejo && hora) {
    // En la hoja y en el estado de cuenta queda con el mismo número que tenía en cada caja.
    for (const [caja, registro] of Object.entries(viejo.registros)) {
      await client.query("UPDATE cash_movements SET registro = $3 WHERE renglon_id = $1 AND cash_register_id = $2", [renglon.id, caja, registro]);
    }
    await viejo.despues(client, { renglon: renglon.id, hora, movimientos, cuentas: refs.filter((x) => x.t === "accounts_payable").map((x) => x.id) });
    const res = ctx.req.res;
    if (res) res.locals.auditCorreccion = resumenCorreccion(viejo, renglon);
  }
}

/** ✏️ Lo corregido va al mismo lugar que tenía: la hora de la fila vieja en el día de la hoja (nunca en el futuro). */
async function alLugarDe(client: PoolClient, viejo: FilaReemplazada, fecha: string): Promise<string> {
  const h = (await client.query(
    `SELECT now()::text AS ahora, (${EN_ESE_DIA})::text AS en_ese_dia,
            LEAST((($1::date + ($2::timestamptz AT TIME ZONE 'America/Guayaquil')::time) AT TIME ZONE 'America/Guayaquil') + interval '2 milliseconds', now())::text AS destino`,
    [fecha, viejo.hora]
  )).rows[0] as { ahora: string; en_ese_dia: string; destino: string };
  for (const x of new Set([h.ahora, h.en_ese_dia])) if (x !== h.destino) await moverAEsaHora(client, x, h.destino);
  return h.destino;
}

const fechaTxt = (f: string) => f.split("-").reverse().join("/");
const dinero = (n: number) => `$${n.toFixed(2)}`;
/** Antes → después, para la bitácora. Lógica pura. */
export function resumenCorreccion(v: Pick<FilaReemplazada, "fecha" | "quien" | "detalle" | "monto">, n: { fecha: string; quien: string; detalle: string; monto: number; flujo: string }): string {
  const t = (x: { quien: string; detalle: string }) => [x.quien, x.detalle].filter(Boolean).join(" · ") || "(sin texto)";
  const partes = [
    v.fecha !== n.fecha ? `fecha ${fechaTxt(v.fecha)} → ${fechaTxt(n.fecha)}` : "",
    Math.abs(v.monto - n.monto) >= 0.005 ? `valor ${dinero(v.monto)} → ${dinero(n.monto)}` : "",
    t(v) !== t(n) ? `«${t(v)}» → «${t(n)}»` : ""
  ].filter(Boolean);
  return `✏️ Corrigió «${t(v)}» (${dinero(v.monto)} del ${fechaTxt(v.fecha)}): ${partes.join(" · ") || "qué es o a qué cuenta va"} · queda como ${n.flujo}`;
}
