import type { PoolClient } from "pg";
import { ApiError } from "../../http/error-handler.js";
import type { FilaReemplazada } from "../../http/caja-contexto.js";
import { puedeAnular, type AuthenticatedRequest } from "../../auth/require-auth.js";
import { registrarAnulador } from "../../services/caja-renglon.js";
import { fechaValidaDeCaja } from "../../services/caja.js";
import { flujoDeMovimiento, MOTIVO_CORREGIDO, quienYQue, type Bloque } from "../../services/caja-dia.js";
import { dinero } from "../../services/notificaciones.js";
import { REF_PAGADO_CON_BANCO } from "../../services/pagado-con-banco.js";
import { round2 } from "../../utils/rice-formulas.js";
import { anularGastoACredito, anularMovimientoDeCaja, cancelarAnticipoAgricultor, quitarDeFomento } from "./cash.js";
import { revertCuadrillaDespachoVentaEntry } from "./cuadrilla.js";

// 🗑️ Deshacer una fila de la hoja de Caja con TODO lo que dejó (la usan «Anular» y ✏️ Corregir). Corregir = deshacer la
// vieja y escribir la nueva por su camino normal, en la misma transacción (ver http/caja-contexto.ts, `reemplaza`): así
// cambiar el valor, la persona, la cuenta, el producto o «qué es» deja las cuentas, el fomento, la nómina y el
// inventario igual que si se hubiera escrito bien desde el principio (pedido del dueño 2026-12-17).

type Usuario = AuthenticatedRequest["user"] | undefined;
const TZ = "America/Guayaquil";
const fechaTxt = (f: string) => f.split("-").reverse().join("/");

export type Renglon = {
  id: string; cash_register_id: string; accionista_id: string; fecha: string; bloque: Bloque; quien: string; detalle: string; monto: number; sin_gaveta: string; flujo: string;
  datos: Record<string, unknown> | null; anulado_at: Date | null; reportar: string | null; reportado_at: string | null; reportado_by: string | null; reportado_nota: string | null;
  hora: string; registro: number | null;
};

export async function renglonDeLaCaja(client: PoolClient, id: string, accionistaId: string | null): Promise<Renglon> {
  const r = (await client.query(
    `SELECT r.id, r.cash_register_id, r.accionista_id, r.fecha::text AS fecha, r.bloque, r.quien, r.detalle, r.monto::float AS monto, r.sin_gaveta, r.flujo, r.datos, r.anulado_at,
            r.reportar, r.reportado_at::text AS reportado_at, r.reportado_by, r.reportado_nota, r.created_at::text AS hora, r.registro::float8 AS registro
       FROM caja_renglones r WHERE r.id = $1 AND r.accionista_id = $2 FOR UPDATE`,
    [id, accionistaId]
  )).rows[0] as Renglon | undefined;
  if (!r) throw new ApiError(404, "Ese renglón no existe o es de otra caja. Refresca la hoja.");
  return r;
}

export type MovFila = {
  id: string; caja: string; caja_acc: string; caja_nombre: string; movement: "INCOME" | "EXPENSE"; category: string; categoria_nombre: string | null;
  reference_type: string | null; reference_id: string | null; amount: number; description: string | null; medio: "EFECTIVO" | "BANCO"; hora: string; dia: string; registro: number | null;
  renglon_id: string | null; es_fondo: boolean | null; fondo_estado: string | null; responsable: string | null; subcategoria: string | null; supplier_id: string | null; codigo: string | null;
  maq_activo: string | null; area: string | null; por_cuenta_de: string | null; categoria_por_cuenta: string | null; reversal_of: string | null; reversed_at: Date | null;
};

/** Una fila de la hoja (de cualquiera de las dos hojas) con todo lo que dejó. */
export type Fila = {
  clave: string; bloque: Bloque; quien: string; detalle: string; monto: number; fecha: string; hora: string; registro: number | null; flujo: string;
  caja: { id: string; nombre: string; tipo: string; status: string; accionista_id: string };
  renglon: Renglon | null; movs: MovFila[];
  /** Ventas detalle, líneas «decidir después» y gastos a crédito que nacieron con ella. */
  ventas: string[]; porAsignar: string[]; creditos: string[];
  /** Por qué no se puede rehacer (solo se corrigen la fecha y el texto). */
  noRehace: string | null;
};

const MOVS = `
  SELECT m.id, m.cash_register_id AS caja, c.accionista_id AS caja_acc, a.name AS caja_nombre, m.movement, m.category, k.nombre AS categoria_nombre, m.reference_type, m.reference_id,
         m.amount::float AS amount, m.description, COALESCE(m.medio, 'EFECTIVO') AS medio, m.created_at::text AS hora, ((m.created_at AT TIME ZONE '${TZ}')::date)::text AS dia,
         m.registro::float8 AS registro, m.renglon_id, m.es_fondo, m.fondo_estado, m.responsable, m.subcategoria, m.supplier_id, m.codigo, m.maq_activo, m.area, m.por_cuenta_de,
         m.categoria_por_cuenta, m.reversal_of, m.reversed_at
    FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id JOIN accionistas a ON a.id = c.accionista_id
    LEFT JOIN cash_categories k ON k.codigo = COALESCE(m.categoria_por_cuenta, m.category)`;

async function cajaDe(client: PoolClient, id: string): Promise<Fila["caja"]> {
  return (await client.query(
    "SELECT r.id, a.name AS nombre, r.tipo, r.status, r.accionista_id FROM cash_registers r JOIN accionistas a ON a.id = r.accionista_id WHERE r.id = $1", [id]
  )).rows[0];
}

const refsDe = (r: Renglon, t: string): string[] =>
  ((Array.isArray(r.datos?.refs) ? r.datos.refs : []) as Array<{ t: string; id: string }>).filter((x) => x.t === t).map((x) => x.id);

/** Lee una fila por su clave: `r:` renglón de la Hoja del día, `m:` movimiento, `v:` venta detalle que no movió esta caja. */
export async function leerFila(client: PoolClient, clave: string, accionistaId: string | null): Promise<Fila> {
  const tipo = clave.slice(0, 1), id = clave.slice(2);
  if (tipo === "m") {
    const m = (await client.query(`${MOVS} WHERE m.id = $1 AND c.accionista_id = $2 FOR UPDATE OF m`, [id, accionistaId])).rows[0] as MovFila | undefined;
    if (!m) throw new ApiError(404, "Ese movimiento no existe o es de otra caja. Refresca la hoja.");
    if (m.reversal_of) throw new ApiError(400, "Esa fila es una anulación: no se corrige.");
    if (m.reversed_at) throw new ApiError(409, "Ese movimiento ya está anulado.");
    let noRehace: string | null = null;
    if (m.renglon_id) {
      const r = (await client.query("SELECT r.id, r.accionista_id, r.anulado_at, a.name FROM caja_renglones r JOIN accionistas a ON a.id = r.accionista_id WHERE r.id = $1", [m.renglon_id])).rows[0];
      if (r && !r.anulado_at) {
        if (r.accionista_id === accionistaId) return leerFila(client, `r:${r.id}`, accionistaId);
        noRehace = `Esto se escribió en la hoja de ${r.name}: el valor y lo demás se corrigen desde esa caja.`;
      }
    }
    const [quien, detalle] = quienYQue(m.description, m.categoria_nombre);
    const flujo = flujoDeMovimiento(m);
    const f: Fila = {
      clave, bloque: m.movement === "INCOME" ? "INGRESO" : flujo === "transporte" ? "TRANSPORTE" : "EGRESO", quien, detalle, monto: m.amount, fecha: m.dia, hora: m.hora, registro: m.registro, flujo,
      caja: await cajaDe(client, m.caja), renglon: null, movs: [m], creditos: [], noRehace,
      ventas: m.reference_type === "sales" && m.reference_id ? [m.reference_id] : [],
      porAsignar: m.reference_type === "venta_detalle_por_asignar" && m.reference_id ? [m.reference_id] : []
    };
    if (f.ventas.length || f.porAsignar.length) await conSuParteAlBanco(client, f);
    return f;
  }
  if (tipo === "r") {
    const r = await renglonDeLaCaja(client, id, accionistaId);
    if (r.anulado_at) throw new ApiError(409, "Ese renglón ya está anulado.");
    const movs = (await client.query(
      `${MOVS} WHERE m.renglon_id = $1 AND m.reversal_of IS NULL AND m.reversed_at IS NULL ORDER BY (m.cash_register_id <> $2), m.created_at, m.registro FOR UPDATE OF m`, [r.id, r.cash_register_id]
    )).rows as MovFila[];
    const ventas = new Set([...refsDe(r, "sales"), ...movs.filter((m) => m.reference_type === "sales").map((m) => m.reference_id!)]);
    const porAsignar: string[] = [];
    for (const v of (await client.query("SELECT id, sale_id, anulado_at FROM ventas_detalle_por_asignar WHERE id = ANY($1::uuid[])", [refsDe(r, "por_asignar")])).rows) {
      if (v.sale_id) ventas.add(v.sale_id); else if (!v.anulado_at) porAsignar.push(v.id);
    }
    const vivas = (await client.query("SELECT id, created_at::text AS hora FROM sales WHERE id = ANY($1::uuid[]) AND sale_status <> 'CANCELLED'", [[...ventas]])).rows as Array<{ id: string; hora: string }>;
    const creditos = (await client.query(
      "SELECT id FROM accounts_payable WHERE id = ANY($1::uuid[]) AND reference_type = 'gasto_credito' AND status <> 'CANCELLED'", [refsDe(r, "accounts_payable")]
    )).rows.map((x) => x.id as string);
    return {
      clave, bloque: r.bloque, quien: r.quien, detalle: r.detalle, monto: r.monto, fecha: r.fecha, hora: movs[0]?.hora ?? vivas[0]?.hora ?? r.hora, registro: r.registro, flujo: r.flujo,
      caja: await cajaDe(client, r.cash_register_id), renglon: r, movs, ventas: vivas.map((v) => v.id), porAsignar, creditos, noRehace: null
    };
  }
  // Venta detalle anotada en esta caja sin que entrara la plata: fiada, a su cuenta, o la cobró el dueño del arroz.
  const v = (await client.query(
    `SELECT s.id, s.sale_status, s.total_amount::float AS total, s.created_at::text AS hora, ((s.created_at AT TIME ZONE '${TZ}')::date)::text AS dia, c.full_name AS cliente, s.caja_origen_id AS caja,
            (SELECT string_agg(DISTINCT p.name, ' + ') FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id) AS productos
       FROM sales s JOIN cash_registers cr ON cr.id = s.caja_origen_id LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.id = $1 AND cr.accionista_id = $2 FOR UPDATE OF s`, [id, accionistaId]
  )).rows[0] ?? (await client.query(
    `SELECT v.id, CASE WHEN v.anulado_at IS NULL THEN 'OK' ELSE 'CANCELLED' END AS sale_status, v.total::float AS total, v.created_at::text AS hora,
            ((v.created_at AT TIME ZONE '${TZ}')::date)::text AS dia, v.customer_name AS cliente, v.cash_register_id AS caja, v.product_name AS productos, true AS por_asignar, v.cash_movement_id
       FROM ventas_detalle_por_asignar v WHERE v.id = $1 AND v.accionista_id = $2 AND v.sale_id IS NULL FOR UPDATE`, [id, accionistaId]
  )).rows[0];
  if (!v) throw new ApiError(404, "Esa venta no existe o es de otra caja. Refresca la hoja.");
  if (v.sale_status === "CANCELLED") throw new ApiError(409, "Esa venta ya está anulada.");
  const movs = v.cash_movement_id ? (await client.query(`${MOVS} WHERE m.id = $1 AND m.reversed_at IS NULL`, [v.cash_movement_id])).rows as MovFila[] : [];
  const f: Fila = {
    clave, bloque: "INGRESO", quien: (v.cliente ?? "").trim(), detalle: v.productos ?? "venta detalle", monto: round2(v.total), fecha: v.dia, hora: v.hora, registro: null, flujo: "venta",
    caja: await cajaDe(client, v.caja), renglon: null, movs, ventas: v.por_asignar ? [] : [v.id], porAsignar: v.por_asignar ? [v.id] : [], creditos: [], noRehace: null
  };
  await conSuParteAlBanco(client, f);
  return f;
}

/** Los dos movimientos «Parte por transferencia de la venta detalle» (💵 → 🏦) de la misma operación. */
export async function parteAlBanco(client: PoolClient, cajaId: string, hora: string): Promise<{ id: string; monto: number } | null> {
  return (await client.query(
    `SELECT id, amount::float AS monto FROM cash_movements WHERE cash_register_id = $1 AND created_at = $2::timestamptz AND reference_type = 'traspaso_interno' AND movement = 'EXPENSE'
        AND description LIKE 'Parte por transferencia de la venta detalle%' AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1`, [cajaId, hora]
  )).rows[0] ?? null;
}

/** Venta que se pagó parte por transferencia: ese paso al banco es de TODA la venta, así que se corrige completa aunque
 *  «Decidir después» la haya dejado en varias filas (una por producto). */
async function conSuParteAlBanco(client: PoolClient, f: Fila): Promise<void> {
  if (!(await parteAlBanco(client, f.caja.id, f.hora))) return;
  const hermanas = (await client.query(
    "SELECT id, sale_id, total::float AS total, cash_movement_id FROM ventas_detalle_por_asignar WHERE cash_register_id = $1 AND created_at = $2::timestamptz AND anulado_at IS NULL", [f.caja.id, f.hora]
  )).rows as Array<{ id: string; sale_id: string | null; total: number; cash_movement_id: string | null }>;
  if (hermanas.length < 2) return;
  f.ventas = [...new Set([...f.ventas, ...hermanas.filter((x) => x.sale_id).map((x) => x.sale_id!)])];
  f.porAsignar = [...new Set([...f.porAsignar, ...hermanas.filter((x) => !x.sale_id).map((x) => x.id)])];
  const faltan = hermanas.map((x) => x.cash_movement_id).filter((x): x is string => !!x && !f.movs.some((m) => m.id === x));
  if (faltan.length) f.movs.push(...(await client.query(`${MOVS} WHERE m.id = ANY($1::uuid[]) AND m.reversed_at IS NULL ORDER BY m.registro`, [faltan])).rows as MovFila[]);
  f.monto = round2(hermanas.reduce((s, x) => s + x.total, 0));
}

async function exigirAcceso(client: PoolClient, user: Usuario, accionistaId: string, propia: string, nombre: string): Promise<void> {
  if (accionistaId === propia || user?.role_name === "ADMINISTRADOR") return;
  const ok = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [user?.id ?? null, accionistaId]);
  if (!ok.rowCount) throw new ApiError(403, `Esto también movió la caja de ${nombre} y no tienes acceso a ella.`);
}

/** Deshace la fila completa (va dentro de una transacción). Si algo ya se usó después (un abono, una liquidación, un mes
 *  cerrado…) lanza el porqué y no cambia nada. */
export async function anularFila(client: PoolClient, f: Fila, o: { user: Usuario; motivo: string }): Promise<void> {
  if (f.noRehace) throw new ApiError(409, f.noRehace);
  if (f.caja.status !== "OPEN") throw new ApiError(409, "Esa caja ya se cerró: solo se corrige el texto. Si el valor está mal, anúlalo y regístralo bien en la caja de hoy.");
  // Con el mes cerrado el contra-asiento caería en hoy: no se toca.
  await fechaValidaDeCaja(client, f.caja.id, f.fecha);
  const propia = f.caja.accionista_id;
  for (const id of f.ventas) await anularVentaCompleta(client, id, { user: o.user, motivo: o.motivo, propia, renglonId: f.renglon?.id ?? null });
  if (f.porAsignar.length) await anularPorAsignar(client, f, o);
  for (const m of f.movs) {
    if (m.reference_type === REF_PAGADO_CON_BANCO) continue; // se anula con el gasto al que acompaña
    await anularSiVive(client, m, o, propia);
  }
  if (f.renglon) {
    if (!f.movs.length && !f.ventas.length && !f.porAsignar.length) await anularSinGaveta(client, f.renglon, o.motivo);
    await client.query("UPDATE caja_renglones SET anulado_at = now(), anulado_by = $2, anulado_motivo = $3 WHERE id = $1", [f.renglon.id, o.user?.id ?? null, o.motivo]);
  }
}

async function anularSiVive(client: PoolClient, m: { id: string; caja_acc: string; caja_nombre: string }, o: { user: Usuario; motivo: string }, propia: string): Promise<void> {
  // Una línea que acompaña a otra (traspaso, lo pagó un socio, su venta) ya se anuló con ella.
  if (!(await client.query("SELECT 1 FROM cash_movements WHERE id = $1 AND reversed_at IS NULL", [m.id])).rowCount) return;
  await exigirAcceso(client, o.user, m.caja_acc, propia, m.caja_nombre);
  await anularMovimientoDeCaja(client, { id: m.id, accionistaId: m.caja_acc, user: o.user, reason: o.motivo, mismoDia: true });
}

/** Anula una venta detalle ENTERA: sus cobros (también el que entró a la caja del dueño o la parte por transferencia), su
 *  cuenta, lo que cargó a la cuenta de agricultor o al fomento, la salida de inventario y la estibada. */
export async function anularVentaCompleta(client: PoolClient, saleId: string, o: { user: Usuario; motivo: string; propia: string; renglonId: string | null }): Promise<void> {
  const v = (await client.query(
    `SELECT s.id, s.sale_number, s.sale_status, s.venta_a_cuenta, s.created_at::text AS hora, EXISTS (SELECT 1 FROM sales_orders x WHERE x.sale_id = s.id) AS de_pedido
       FROM sales s WHERE s.id = $1 FOR UPDATE OF s`, [saleId]
  )).rows[0] as { id: string; sale_number: string; sale_status: string; venta_a_cuenta: string | null; hora: string; de_pedido: boolean } | undefined;
  if (!v || v.sale_status === "CANCELLED") return;
  if (v.de_pedido) throw new ApiError(409, "Esta venta salió de un pedido: se corrige en Ventas › Pedidos (anular el despacho o corregir cantidad y precio).");
  const estibada = (await client.query(
    "SELECT worker_name FROM cuadrilla_entries WHERE origen = 'VENTA' AND referencia_id = $1 AND paid_at IS NOT NULL LIMIT 1", [v.id]
  )).rows[0];
  if (estibada) throw new ApiError(409, `La estibada de esta venta ya se le pagó a ${estibada.worker_name}: anula primero ese pago en Nómina.`);

  const cuentas = (await client.query("SELECT id FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED' FOR UPDATE", [v.id])).rows.map((x) => x.id as string);
  // 🤝 Venta a otro socio: lo que el que compró pagó al llevarla (sale de su caja y entra a la del que vendió) se anula con
  // ella; un pago de otro día, no (se anula primero en Caja).
  const parSocio = v.venta_a_cuenta === "SOCIO" ? (await client.query(
    `SELECT id FROM accounts_payable WHERE reference_type = 'compra_producto_socio' AND reference_id = $1 AND status <> 'CANCELLED'
     UNION ALL SELECT id FROM accounts_receivable WHERE reference_type = 'compra_producto_socio' AND reference_id = $1 AND status <> 'CANCELLED'`, [v.id]
  )).rows.map((x) => x.id as string) : [];
  const movs = (await client.query(
    `SELECT m.id, m.amount::float AS amount, c.id AS caja, c.accionista_id AS caja_acc, a.name AS caja_nombre, m.created_at::text AS hora, ((m.created_at AT TIME ZONE '${TZ}')::date)::text AS dia,
            (m.reference_type = 'sales' OR m.created_at = $3::timestamptz OR m.renglon_id = $4) AS suyo
       FROM cash_movements m JOIN cash_registers c ON c.id = m.cash_register_id JOIN accionistas a ON a.id = c.accionista_id
      WHERE m.reversal_of IS NULL AND m.reversed_at IS NULL
        AND ((m.reference_type = 'sales' AND m.reference_id = $1) OR (m.reference_type = 'accounts_receivable' AND m.reference_id = ANY($2::uuid[]))
             OR m.id IN (SELECT cash_movement_id FROM cash_movement_cuentas WHERE tabla = 'accounts_receivable' AND cuenta_id = ANY($2::uuid[]))
             OR (m.reference_type IN ('accounts_receivable', 'accounts_payable') AND m.reference_id = ANY($5::uuid[]))
             OR m.id IN (SELECT cash_movement_id FROM cash_movement_cuentas WHERE cuenta_id = ANY($5::uuid[])))
      ORDER BY m.created_at`, [v.id, cuentas, v.hora, o.renglonId, parSocio]
  )).rows as Array<{ id: string; amount: number; caja: string; caja_acc: string; caja_nombre: string; hora: string; dia: string; suyo: boolean }>;
  const ajeno = movs.find((m) => !m.suyo);
  if (ajeno) throw new ApiError(409, `A esta venta ya le pagaron ${dinero(ajeno.amount)} el ${fechaTxt(ajeno.dia)}: anula primero ese cobro en Caja.`);
  for (const m of movs) {
    const parte = await parteAlBanco(client, m.caja, m.hora);
    if (parte) await anularSiVive(client, { ...m, id: parte.id }, o, o.propia);
    await anularSiVive(client, m, o, o.propia);
  }
  // Lo que quede abonado no salió de una caja (un cruce de cuentas): no se toca.
  const pagado = (await client.query("SELECT amount::float AS a, balance::float AS b FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED'", [v.id])).rows.find((x) => x.b < x.a - 0.005);
  if (pagado) throw new ApiError(409, `Esta venta ya tiene ${dinero(pagado.a - pagado.b)} abonados o cruzados: deshaz eso primero en Cuentas.`);

  // Arroz que se llevó el fomento de OTRO socio: la deuda entre los dos socios.
  for (const tabla of ["accounts_receivable", "accounts_payable"]) {
    const par = (await client.query(`SELECT id, amount::float AS a, balance::float AS b FROM ${tabla} WHERE reference_type = 'compra_producto_socio' AND reference_id = $1 AND status <> 'CANCELLED' FOR UPDATE`, [v.id])).rows;
    if (par.some((x) => x.b < x.a - 0.005)) throw new ApiError(409, "El arroz de esta venta ya se lo pagaron entre los socios: anula primero ese pago.");
    await client.query(`UPDATE ${tabla} SET status = 'CANCELLED', balance = 0, description = left(COALESCE(description, '') || $2, 500) WHERE id = ANY($1::uuid[])`, [par.map((x) => x.id), ` · ANULADO: ${o.motivo}`]);
  }
  if (v.venta_a_cuenta === "AGRICULTOR") {
    for (const a of (await client.query("SELECT id FROM farmer_advances WHERE concept LIKE $1 AND status <> 'CANCELLED'", [`%(venta ${v.sale_number})%`])).rows) await cancelarAnticipoAgricultor(client, a.id);
  }
  if (v.venta_a_cuenta === "FOMENTO") {
    for (const e of (await client.query("SELECT id FROM fomento_entregas WHERE concepto LIKE $1", [`%(venta ${v.sale_number})%`])).rows) await quitarDeFomento(client, { reference_type: "fomento_entregas", reference_id: e.id });
  }
  await client.query("UPDATE accounts_receivable SET status = 'CANCELLED', balance = 0, por_confirmar = NULL, description = left(COALESCE(description, '') || $2, 500) WHERE sale_id = $1 AND status <> 'CANCELLED'", [v.id, ` · ANULADO: ${o.motivo}`]);
  if (v.venta_a_cuenta === "SOCIO") await quitarEntradaDelSocio(client, v.id);
  await client.query("DELETE FROM inventory_movements WHERE reference_type = 'sales' AND reference_id = $1 AND movement = 'OUT'", [v.id]);
  await client.query("UPDATE sales SET sale_status = 'CANCELLED' WHERE id = $1", [v.id]);
  await client.query("UPDATE ventas_detalle_por_asignar SET anulado_at = now() WHERE sale_id = $1 AND anulado_at IS NULL", [v.id]);
  await revertCuadrillaDespachoVentaEntry(client, v.id);
}

/** 🤝 Venta a otro socio anulada: sale del inventario del que compró lo que le entró, si todavía lo tiene (si ya vendió o
 *  usó una parte, no se deja: quedaría en negativo). */
async function quitarEntradaDelSocio(client: PoolClient, saleId: string): Promise<void> {
  // «antes» = lo que el socio tenía justo antes de comprar (fecha de la venta); «tiene» = hoy.
  const entradas = (await client.query(
    `WITH e AS (
       SELECT e.accionista_id, e.product_id, e.warehouse_id, SUM(e.quantity)::float AS entro, MIN(e.created_at) AS cuando
         FROM inventory_movements e
        WHERE e.reference_type = 'compra_producto_socio' AND e.reference_id = $1 AND e.movement = 'IN'
        GROUP BY e.accionista_id, e.product_id, e.warehouse_id)
     SELECT a.name AS socio, p.name AS producto, e.entro,
            (SELECT COALESCE(SUM(x.quantity), 0) FROM inventory_movements x
              WHERE x.accionista_id = e.accionista_id AND x.product_id = e.product_id AND x.warehouse_id = e.warehouse_id AND x.ownership = 'OWNED')::float AS tiene,
            (SELECT COALESCE(SUM(x.quantity), 0) FROM inventory_movements x
              WHERE x.accionista_id = e.accionista_id AND x.product_id = e.product_id AND x.warehouse_id = e.warehouse_id AND x.ownership = 'OWNED'
                AND x.created_at < e.cuando)::float AS antes
       FROM e JOIN accionistas a ON a.id = e.accionista_id JOIN products p ON p.id = e.product_id`, [saleId]
  )).rows as Array<{ socio: string; producto: string; entro: number; tiene: number; antes: number }>;
  // Solo se frena si ya usó o vendió lo que compró: antes no debía ese producto y, sin esta compra, quedaría en negativo.
  // Si ya lo tenía en negativo (arroz prestado o pilándose en la piladora), anular solo lo deja como estaba.
  const falta = entradas.find((e) => e.antes > -0.005 && e.tiene - e.entro < -0.005);
  if (falta) {
    throw new ApiError(409, `${falta.socio} ya vendió o usó parte de ese ${falta.producto}: le entraron ${falta.entro.toFixed(2)} QQ y hoy tiene ${falta.tiene.toFixed(2)} QQ, ` +
      `así que al anular quedaría en ${(falta.tiene - falta.entro).toFixed(2)} QQ. Para deshacerla, que ${falta.socio} se lo venda de vuelta en 🤝 A otro socio.`);
  }
  await client.query("DELETE FROM inventory_movements WHERE reference_type = 'compra_producto_socio' AND reference_id = $1 AND movement = 'IN'", [saleId]);
}

/** Ventas «decidir después» que siguen sin dueño: se anula su cobro (si lo hubo), la entrega a su fomento y la línea. */
async function anularPorAsignar(client: PoolClient, f: Fila, o: { user: Usuario; motivo: string }): Promise<void> {
  const parte = await parteAlBanco(client, f.caja.id, f.hora);
  const propia = f.caja.accionista_id;
  if (parte) await anularSiVive(client, { id: parte.id, caja_acc: propia, caja_nombre: f.caja.nombre }, o, propia);
  const lineas = (await client.query(
    "SELECT id, asignado_at, anulado_at, cash_movement_id, fomento_entrega_id FROM ventas_detalle_por_asignar WHERE id = ANY($1::uuid[]) FOR UPDATE", [f.porAsignar]
  )).rows as Array<{ id: string; asignado_at: Date | null; anulado_at: Date | null; cash_movement_id: string | null; fomento_entrega_id: string | null }>;
  for (const l of lineas) {
    if (l.anulado_at) continue;
    if (l.asignado_at) throw new ApiError(409, "Esa venta ya se asignó a su dueño. Refresca la hoja.");
    if (l.cash_movement_id) await anularSiVive(client, { id: l.cash_movement_id, caja_acc: propia, caja_nombre: f.caja.nombre }, o, propia);
    await client.query("UPDATE ventas_detalle_por_asignar SET anulado_at = now() WHERE id = $1 AND anulado_at IS NULL", [l.id]);
    if (l.fomento_entrega_id) await quitarDeFomento(client, { reference_type: "fomento_entregas", reference_id: l.fomento_entrega_id });
  }
}

/** Renglón que no movió la gaveta (a crédito, fiado, a su fomento): se deshace lo que dejó. */
export async function anularSinGaveta(client: PoolClient, r: Renglon, motivo: string): Promise<void> {
  for (const id of refsDe(r, "accounts_payable")) {
    const ap = (await client.query("SELECT reference_type FROM accounts_payable WHERE id = $1", [id])).rows[0];
    if (ap?.reference_type === "gasto_credito") await anularGastoACredito(client, { id, accionistaId: r.accionista_id, reason: motivo });
    else if (ap) throw new ApiError(409, "Ese renglón dejó una cuenta por pagar: anúlala en Cuentas.");
  }
  const porAsignar = refsDe(r, "por_asignar");
  if (porAsignar.length) {
    const n = await client.query("UPDATE ventas_detalle_por_asignar SET anulado_at = now() WHERE id = ANY($1::uuid[]) AND asignado_at IS NULL AND anulado_at IS NULL AND cash_movement_id IS NULL RETURNING fomento_entrega_id", [porAsignar]);
    if (n.rowCount !== porAsignar.length) throw new ApiError(409, "Esa venta ya se asignó a su dueño: se anula en Ventas.");
    // 🌱 Las cargadas al fomento: se quita la entrega.
    const entregas = n.rows.map((x: { fomento_entrega_id: string | null }) => x.fomento_entrega_id).filter(Boolean);
    if (entregas.length) await client.query("DELETE FROM fomento_entregas WHERE id = ANY($1::uuid[])", [entregas]);
  }
  for (const id of refsDe(r, "fomento_entregas")) await quitarDeFomento(client, { reference_type: "fomento_entregas", reference_id: id });
  for (const id of refsDe(r, "sales")) await anularVentaSinCaja(client, id, motivo);
  if (!(Array.isArray(r.datos?.refs) && r.datos.refs.length)) throw new ApiError(409, "Ese renglón no dejó nada en la caja: se anula en el módulo donde quedó (Transporte o Cuentas).");
}

/** Anula una venta que no movió ninguna caja (fiada o ⏳ por confirmar): su cuenta, su salida de inventario y su estibada. */
export async function anularVentaSinCaja(client: PoolClient, id: string, motivo: string): Promise<void> {
  const tipo = (await client.query("SELECT venta_a_cuenta FROM sales WHERE id = $1", [id])).rows[0]?.venta_a_cuenta;
  if (tipo === "SOCIO") throw new ApiError(409, "Es una venta a otro socio: anúlala en Caja › Venta detalle › 🤝 A otro socio (o desde su fila en la hoja).");
  const cxc = (await client.query("SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED' FOR UPDATE", [id])).rows;
  if (cxc.some((x) => x.balance < x.amount - 0.005)) throw new ApiError(409, "Esa venta ya tiene cobros confirmados: anula primero esos cobros en Caja.");
  await client.query("UPDATE accounts_receivable SET status = 'CANCELLED', balance = 0, por_confirmar = NULL, description = description || $2 WHERE sale_id = $1 AND status <> 'CANCELLED'", [id, ` · ANULADO: ${motivo}`]);
  await client.query("DELETE FROM inventory_movements WHERE reference_type = 'sales' AND reference_id = $1 AND movement = 'OUT'", [id]);
  await client.query("UPDATE sales SET sale_status = 'CANCELLED' WHERE id = $1", [id]);
  await revertCuadrillaDespachoVentaEntry(client, String(id)); // estibada de la venta detalle
}

// ── ✏️ Corregir: lo que no se puede perder de la fila vieja ───────────────────
const primero = <T,>(xs: Array<T | null | undefined>): T | null => xs.find((x): x is T => x != null && x !== ("" as unknown as T)) ?? null;

async function recordar(client: PoolClient, f: Fila): Promise<FilaReemplazada> {
  const ids = f.movs.map((m) => m.id);
  const registros: Record<string, number> = {};
  for (const m of f.movs) if (m.registro && (registros[m.caja] === undefined || m.registro < registros[m.caja])) registros[m.caja] = m.registro;
  const fotos = (await client.query(
    "SELECT DISTINCT ON (archivo_url) archivo_url, nombre, created_by, created_at::text AS hora FROM caja_comprobantes WHERE ref_id = ANY($1::uuid[]) ORDER BY archivo_url, created_at",
    [[...ids, ...f.creditos, ...(f.renglon ? [f.renglon.id] : [])]]
  )).rows as Array<{ archivo_url: string; nombre: string | null; created_by: string | null; hora: string }>;
  const hoja = (await client.query(
    `SELECT area, section, provider, invoice_number, receipt_photo_url, reported_failure, diagnosis, work_done, responsible, next_maintenance_date::text AS next_maintenance_date
       FROM equipment_maintenance
      WHERE (id = ANY($1::uuid[]) OR cash_movement_id = ANY($2::uuid[])) AND parent_id IS NULL AND COALESCE(status, '') <> 'ANULADO' ORDER BY created_at LIMIT 1`,
    [f.movs.filter((m) => m.reference_type === "equipment_maintenance").map((m) => m.reference_id), ids]
  )).rows[0] as Record<string, string | null> | undefined;
  const transporte = (await client.query(
    "SELECT activo_id, tipo, proveedor, factura, observaciones FROM campo_mantenimientos WHERE cxp_id = ANY($1::uuid[]) LIMIT 1",
    [f.movs.filter((m) => m.reference_type === "campo_cxp").map((m) => m.reference_id)]
  )).rows[0] as Record<string, string | null> | undefined;
  const suelto = f.movs.find((m) => !m.reference_type || m.reference_type === "pagado_por_socio") ?? null;
  const credito = (await client.query("SELECT categoria, subcategoria, supplier_id, due_date::text AS due_date FROM accounts_payable WHERE id = ANY($1::uuid[]) LIMIT 1", [f.creditos])).rows[0] as
    { categoria: string | null; subcategoria: string | null; supplier_id: string | null; due_date: string | null } | undefined;
  // 🌱 La entrega puede llevar otro día que la caja (desde ahí corre el interés) y su propio trato de interés.
  const entrega = (await client.query(
    `SELECT fomento_id, fecha::text AS fecha, fecha_interes::text AS fecha_interes, interes_hasta::text AS interes_hasta, corre_interes, meses_interes_fijo, es_saldo_anterior
       FROM fomento_entregas WHERE id = ANY($1::uuid[]) LIMIT 1`, [[...f.movs.filter((m) => m.reference_type === "fomento_entregas").map((m) => m.reference_id), ...(f.renglon ? refsDe(f.renglon, "fomento_entregas") : [])]]
  )).rows[0] as { fomento_id: string; fecha: string; fecha_interes: string | null; interes_hasta: string | null; corre_interes: boolean; meses_interes_fijo: number | null; es_saldo_anterior: boolean } | undefined;
  const gasto = (await client.query(
    "SELECT fecha::text AS fecha FROM campo_cxp WHERE id = ANY($1::uuid[]) LIMIT 1", [f.movs.filter((m) => m.reference_type === "campo_cxp").map((m) => m.reference_id)]
  )).rows[0] as { fecha: string } | undefined;
  // 💳 Pagado o cobrado por el banco cuando el banco no se llevaba: la línea que lo acompaña deja la gaveta igual.
  const par = (await client.query(
    `SELECT reference_id, cash_register_id, movement, category, description, created_by FROM cash_movements
      WHERE reference_type = $1 AND reference_id = ANY($2::uuid[]) AND reversal_of IS NULL AND reversed_at IS NULL LIMIT 1`, [REF_PAGADO_CON_BANCO, ids]
  )).rows[0] as { cash_register_id: string; movement: string; category: string; description: string; created_by: string | null } | undefined;
  return {
    clave: f.clave, fecha: f.fecha, quien: f.quien, detalle: f.detalle, monto: f.monto, hora: f.hora, registro: f.registro ?? primero(f.movs.map((m) => m.registro)), registros,
    reportar: f.renglon?.reportar ?? null, reportado: { at: f.renglon?.reportado_at ?? null, by: f.renglon?.reportado_by ?? null, nota: f.renglon?.reportado_nota ?? null },
    salio: f.movs.filter((m) => m.caja === f.caja.id && (m.movement === "EXPENSE" || m.reference_type === "traspaso_interno")).reduce((s, m) => Math.max(s, m.amount), 0),
    historia: Array.isArray(f.renglon?.datos?.corrige) ? f.renglon.datos.corrige : [],
    despues: async (c, nuevo) => {
      for (const foto of fotos) {
        for (const ref of new Set([nuevo.renglon, ...nuevo.movimientos, ...nuevo.cuentas])) {
          await c.query("INSERT INTO caja_comprobantes (ref_id, archivo_url, nombre, created_by, created_at) VALUES ($1, $2, $3, $4, $5::timestamptz)", [ref, foto.archivo_url, foto.nombre, foto.created_by, foto.hora]);
        }
      }
      if (hoja) {
        await c.query(
          `UPDATE equipment_maintenance em SET provider = COALESCE(em.provider, $4), invoice_number = COALESCE(em.invoice_number, $5), receipt_photo_url = COALESCE(em.receipt_photo_url, $6),
                  reported_failure = COALESCE(em.reported_failure, $7), diagnosis = COALESCE(em.diagnosis, $8), work_done = COALESCE(em.work_done, $9), responsible = COALESCE(em.responsible, $10),
                  next_maintenance_date = COALESCE(em.next_maintenance_date, $11::date)
            WHERE em.area = $2 AND em.section = $3
              AND (em.cash_movement_id = ANY($1::uuid[]) OR em.id IN (SELECT reference_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND reference_type = 'equipment_maintenance'))`,
          [nuevo.movimientos, hoja.area, hoja.section, hoja.provider, hoja.invoice_number, hoja.receipt_photo_url, hoja.reported_failure, hoja.diagnosis, hoja.work_done, hoja.responsible, hoja.next_maintenance_date]
        );
      }
      if (transporte) {
        await c.query(
          `UPDATE campo_mantenimientos SET tipo = COALESCE($3, tipo), proveedor = COALESCE(proveedor, $4), factura = COALESCE(factura, $5), observaciones = COALESCE($6, observaciones)
            WHERE activo_id = $2 AND cxp_id IN (SELECT reference_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND reference_type = 'campo_cxp')`,
          [nuevo.movimientos, transporte.activo_id, transporte.tipo, transporte.proveedor, transporte.factura, transporte.observaciones]
        );
      }
      const mismoDia = (await c.query("SELECT (($1::timestamptz AT TIME ZONE 'America/Guayaquil')::date)::text AS d", [nuevo.hora])).rows[0].d === f.fecha;
      if (entrega) {
        await c.query(
          `UPDATE fomento_entregas SET corre_interes = $3, meses_interes_fijo = $4, es_saldo_anterior = $5,
                  fecha = CASE WHEN $6 THEN $7::date ELSE fecha END, fecha_interes = CASE WHEN $6 THEN $8::date ELSE fecha_interes END, interes_hasta = CASE WHEN $6 THEN $9::date ELSE interes_hasta END
            WHERE fomento_id = $2 AND id IN (SELECT reference_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND reference_type = 'fomento_entregas')`,
          [nuevo.movimientos, entrega.fomento_id, entrega.corre_interes, entrega.meses_interes_fijo, entrega.es_saldo_anterior, mismoDia, entrega.fecha, entrega.fecha_interes, entrega.interes_hasta]
        );
      }
      if (gasto && mismoDia) {
        await c.query("UPDATE campo_cxp SET fecha = $2::date WHERE id IN (SELECT reference_id FROM cash_movements WHERE id = ANY($1::uuid[]) AND reference_type = 'campo_cxp')", [nuevo.movimientos, gasto.fecha]);
      }
      if (par) {
        const nuevos = (await c.query(
          "UPDATE cash_movements SET medio = 'EFECTIVO' WHERE id = ANY($1::uuid[]) AND cash_register_id = $2 AND medio = 'BANCO' AND movement <> $3 RETURNING id, amount, created_at::text AS hora", [nuevo.movimientos, par.cash_register_id, par.movement]
        )).rows as Array<{ id: string; amount: string; hora: string }>;
        for (const n of nuevos) {
          await c.query(
            `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, medio, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'EFECTIVO', $9::timestamptz)`, [par.cash_register_id, par.movement, par.category, REF_PAGADO_CON_BANCO, n.id, n.amount, par.description, par.created_by, n.hora]
          );
        }
      }
      if (suelto) {
        await c.query(
          `UPDATE cash_movements SET subcategoria = COALESCE(subcategoria, $3), supplier_id = COALESCE(supplier_id, $4), codigo = COALESCE(codigo, $5), maq_activo = COALESCE(maq_activo, $6), area = COALESCE(area, $7)
            WHERE id = ANY($1::uuid[]) AND category = $2 AND (reference_type IS NULL OR reference_type = 'pagado_por_socio')`,
          [nuevo.movimientos, suelto.category, suelto.subcategoria, suelto.supplier_id, suelto.codigo, suelto.maq_activo, suelto.area]
        );
      }
      if (credito) {
        await c.query(
          "UPDATE accounts_payable SET subcategoria = COALESCE(subcategoria, $3), due_date = COALESCE(due_date, $4::date) WHERE id = ANY($1::uuid[]) AND categoria = $2 AND reference_type = 'gasto_credito'",
          [nuevo.cuentas, credito.categoria, credito.subcategoria, credito.due_date]
        );
      }
    }
  };
}

registrarAnulador(async (client, ctx) => {
  const req = ctx.req as AuthenticatedRequest;
  if (!(await puedeAnular(req))) throw new ApiError(403, "Para corregir hace falta la clave del administrador (🔒 Clave para corregir).");
  const caja = (await client.query("SELECT accionista_id FROM cash_registers WHERE id = $1", [ctx.renglon.caja])).rows[0] as { accionista_id: string };
  const fila = await leerFila(client, String(ctx.renglon.reemplaza), caja.accionista_id);
  if (fila.caja.id !== ctx.renglon.caja) throw new ApiError(409, "Esa fila es de otra caja. Refresca la hoja.");
  const viejo = await recordar(client, fila);
  await anularFila(client, fila, { user: req.user, motivo: MOTIVO_CORREGIDO });
  return viejo;
});
