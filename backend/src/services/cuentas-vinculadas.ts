import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { dinero, notificar } from "./notificaciones.js";
import { deshacerPagoAcreedorDeTransporte } from "./pago-acreedor-transporte.js";

/**
 * CUENTAS ESPEJO ENTRE ACCIONISTAS (socios, Matriz y Transporte y Cosechadora)
 *
 * Varias operaciones crean DOS caras de la misma deuda: una cuenta por cobrar
 * (el que cobra) y una por pagar (el que debe). Un abono en cualquiera de las
 * dos debe reflejarse en la otra, en la caja del otro socio y avisarle con una
 * notificación; si no, los libros se desincronizan.
 *
 * Enlaces conocidos (buscarCuentaHermana):
 *  · pilado_services / lot_transfers / matriz_service_charges /
 *    matriz_packaging_charges → tabla puente con receivable_id + payable_id.
 *  · fomento_cruce / retencion_matriz / saldo_inicial_socio / compra_producto_socio / cobro_por_socio / pago_por_socio →
 *    la CxC y la CxP comparten reference_type + reference_id (una en cada accionista).
 *  · campo_servicio → la Por Pagar del socio espeja un servicio de Transporte
 *    (su saldo lo mantiene un trigger; ver espejarPagoATransporte).
 */

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Tipos cuya CxC y CxP hermanas comparten reference_type + reference_id. */
// compra_producto_socio: el agricultor pagó con producto que se quedó OTRO socio (Por Cobrar › Comprar producto).
// cobro_por_socio: el cliente de un socio le depositó a OTRO (p. ej. a la Matriz); ese otro le debe el dinero.
// pago_por_socio: OTRO socio (p. ej. la Matriz) pagó una deuda de este (p. ej. a sus cosechadores); este se lo debe.
const PARES_POR_REFERENCIA = ["fomento_cruce", "retencion_matriz", "saldo_inicial_socio", "compra_producto_socio", "cobro_por_socio", "pago_por_socio", "anticipo_pilado"];

/** Id de la cuenta contraparte (la otra cara de la misma deuda), o null. */
export async function buscarCuentaHermana(
  client: PoolClient,
  desde: "receivable" | "payable",
  cuentaId: string
): Promise<string | null> {
  const puentes =
    desde === "payable"
      ? `SELECT ps.receivable_id AS id FROM pilado_services ps WHERE ps.payable_id = $1
         UNION ALL SELECT lt.receivable_id FROM lot_transfers lt WHERE lt.payable_id = $1
         UNION ALL SELECT msc.receivable_id FROM matriz_service_charges msc WHERE msc.payable_id = $1
         UNION ALL SELECT mpc.receivable_id FROM matriz_packaging_charges mpc WHERE mpc.payable_id = $1`
      : `SELECT ps.payable_id AS id FROM pilado_services ps WHERE ps.receivable_id = $1
         UNION ALL SELECT lt.payable_id FROM lot_transfers lt WHERE lt.receivable_id = $1
         UNION ALL SELECT msc.payable_id FROM matriz_service_charges msc WHERE msc.receivable_id = $1
         UNION ALL SELECT mpc.payable_id FROM matriz_packaging_charges mpc WHERE mpc.receivable_id = $1`;
  const r = await client.query(puentes, [cuentaId]);
  const porPuente = r.rows.find((x) => x.id)?.id;
  if (porPuente) return porPuente;

  // Pares por referencia compartida (misma operación, otro accionista).
  const origen = desde === "payable" ? "accounts_payable" : "accounts_receivable";
  const otra = desde === "payable" ? "accounts_receivable" : "accounts_payable";
  const par = await client.query(
    `SELECT h.id
       FROM ${origen} o
       JOIN ${otra} h ON h.reference_type = o.reference_type AND h.reference_id = o.reference_id
                     AND h.accionista_id IS DISTINCT FROM o.accionista_id
                     AND h.status <> 'CANCELLED'
      WHERE o.id = $1 AND o.reference_type = ANY($2::text[]) AND o.reference_id IS NOT NULL
      ORDER BY h.created_at
      LIMIT 1`,
    [cuentaId, PARES_POR_REFERENCIA]
  );
  return par.rows[0]?.id ?? null;
}

type Resultado = {
  accionista: string;
  cuenta: "por cobrar" | "por pagar" | "Transporte y Cosechadora";
  caja_registrada: boolean;
};

async function nombreAccionista(client: PoolClient, id: string | null | undefined): Promise<string> {
  if (!id) return "el otro accionista";
  return (await client.query("SELECT name FROM accionistas WHERE id = $1", [id])).rows[0]?.name ?? "el otro accionista";
}

/**
 * Refleja un abono en la cuenta contraparte y en la caja del otro accionista, y
 * le envía una notificación. Se llama DENTRO de la transacción del pago original.
 *
 * - Abono en la POR PAGAR  → baja la POR COBRAR hermana + INGRESO en la caja
 *   abierta del que cobra + aviso "X te pagó".
 * - Abono en la POR COBRAR → baja la POR PAGAR hermana + EGRESO en la caja
 *   abierta del que paga + aviso "X registró tu pago".
 * - Por Pagar a Transporte y Cosechadora → registra el cobro en Transporte.
 *
 * Si el otro socio no tiene caja abierta, los saldos igual se espejan (la
 * deuda es un hecho); solo queda sin registrar el movimiento de caja.
 */
export async function espejarAbonoEnContraparte(
  client: PoolClient,
  opts: { desde: "receivable" | "payable"; cuentaId: string; monto: number; descripcion: string; medio?: "EFECTIVO" | "BANCO" }
): Promise<Resultado | null> {
  if (opts.desde === "payable") {
    const ap = await client.query("SELECT reference_type FROM accounts_payable WHERE id = $1", [opts.cuentaId]);
    if (ap.rows[0]?.reference_type === "campo_servicio") {
      await espejarPagoATransporte(client, opts.cuentaId, opts.monto, opts.medio);
      return { accionista: "Transporte y Cosechadora", cuenta: "Transporte y Cosechadora", caja_registrada: true };
    }
  }

  const hermanaId = await buscarCuentaHermana(client, opts.desde, opts.cuentaId);
  if (!hermanaId) return null; // cuenta sin contraparte (venta, liquidación…)

  const tabla = opts.desde === "payable" ? "accounts_receivable" : "accounts_payable";
  const tablaOrigen = opts.desde === "payable" ? "accounts_payable" : "accounts_receivable";
  const cuenta = await client.query(
    `SELECT id, balance, accionista_id, description FROM ${tabla} WHERE id = $1 FOR UPDATE`,
    [hermanaId]
  );
  if (!cuenta.rowCount) return null;
  const actorId = (await client.query(`SELECT accionista_id FROM ${tablaOrigen} WHERE id = $1`, [opts.cuentaId])).rows[0]?.accionista_id;

  const saldo = Number(cuenta.rows[0].balance);
  const abono = Math.min(saldo, round2(opts.monto));
  const nuevoSaldo = round2(saldo - abono);
  await client.query(
    `UPDATE ${tabla} SET balance = $2, status = $3 WHERE id = $1`,
    [hermanaId, nuevoSaldo, nuevoSaldo < 0.01 ? "PAID" : "PARTIAL"]
  );

  const duenoId = cuenta.rows[0].accionista_id;
  const dueno = await nombreAccionista(client, duenoId);

  // La caja abierta del otro socio (efectivo primero). Puede no haber.
  const caja = await client.query(
    `SELECT id FROM cash_registers
     WHERE accionista_id = $1 AND status = 'OPEN'
     ORDER BY (tipo = 'EFECTIVO') DESC, opened_at DESC
     LIMIT 1`,
    [duenoId]
  );

  let cajaRegistrada = false;
  if (caja.rowCount && abono > 0) {
    await client.query(
      `INSERT INTO cash_movements
       (cash_register_id, movement, category, reference_type, reference_id, amount, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        caja.rows[0].id,
        opts.desde === "payable" ? "INCOME" : "EXPENSE",
        opts.desde === "payable" ? "COBRO_ENTRE_SOCIOS" : "PAGO_ENTRE_SOCIOS",
        tabla,
        hermanaId,
        abono,
        opts.descripcion
      ]
    );
    cajaRegistrada = true;
  }

  if (abono > 0) {
    const actor = await nombreAccionista(client, actorId);
    const concepto = cuenta.rows[0].description ? ` · ${cuenta.rows[0].description}` : "";
    await notificar(client, opts.desde === "receivable"
      ? {
        accionistaId: duenoId,
        titulo: `${actor} registró tu pago`,
        mensaje: `${actor} registró un cobro de ${dinero(abono)}${concepto}. Tu Por Pagar quedó en ${dinero(nuevoSaldo)}${cajaRegistrada ? " y se descontó de tu caja abierta" : " (no tenías caja abierta: registra el egreso si salió dinero)"}.`,
        monto: abono, referenciaTipo: "accounts_payable", referenciaId: hermanaId
      }
      : {
        accionistaId: duenoId,
        tipo: "PAGO",
        titulo: `${actor} te pagó`,
        mensaje: `${actor} registró un pago de ${dinero(abono)}${concepto}. Tu Por Cobrar quedó en ${dinero(nuevoSaldo)}${cajaRegistrada ? " y entró a tu caja abierta" : " (no tenías caja abierta: registra el ingreso)"}.`,
        monto: abono, referenciaTipo: "accounts_receivable", referenciaId: hermanaId
      });
  }

  return {
    accionista: dueno,
    cuenta: opts.desde === "payable" ? "por cobrar" : "por pagar",
    caja_registrada: cajaRegistrada
  };
}

/**
 * Anula la deuda entre socios que nació de un movimiento de caja (reference_id = el movimiento):
 *  · 'cobro_por_socio' → el depósito que recibió un socio para otro (categoría COBRO_POR_SOCIO);
 *  · 'pago_por_socio'  → lo que un socio pagó por otro (categoría PAGO_POR_SOCIO).
 * Si esa deuda ya tiene abonos (o se descontó en un pago por el socio), primero hay que anular eso.
 * Devuelve el accionista dueño de la Por Cobrar (para avisarle), o null si no había deuda viva.
 */
async function anularDeudaDeMovimiento(client: PoolClient, movimientoId: string, tipo: "cobro_por_socio" | "pago_por_socio") {
  const cxc = (await client.query(
    "SELECT id, amount, balance, status, accionista_id FROM accounts_receivable WHERE reference_type = $2 AND reference_id = $1 FOR UPDATE",
    [movimientoId, tipo]
  )).rows;
  const cxp = (await client.query(
    "SELECT id, amount, balance, status, accionista_id FROM accounts_payable WHERE reference_type = $2 AND reference_id = $1 FOR UPDATE",
    [movimientoId, tipo]
  )).rows;
  const vivas = [...cxc, ...cxp].filter((c) => c.status !== "CANCELLED");
  if (!vivas.length) return null;
  const abonada = vivas.find((c) => Number(c.balance) < Number(c.amount) - 0.005);
  if (abonada) {
    const usado = dinero(Number(abonada.amount) - Number(abonada.balance));
    throw new ApiError(409, tipo === "cobro_por_socio"
      ? `La deuda entre socios de este depósito ya tiene abonos o se usó para pagar deudas del socio (${usado}): anula primero ese pago y luego este cobro.`
      : `Lo que se debe por este pago ya tiene abonos (${usado}): anula primero ese pago entre socios y luego este.`);
  }
  for (const c of cxc) await client.query("UPDATE accounts_receivable SET balance = 0, status = 'CANCELLED' WHERE id = $1 AND status <> 'CANCELLED'", [c.id]);
  for (const c of cxp) await client.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1 AND status <> 'CANCELLED'", [c.id]);
  return { cxc: cxc[0] ?? null, cxp: cxp[0] ?? null };
}

/**
 * Anular en Caja un COBRO RECIBIDO POR OTRO SOCIO (categoría COBRO_POR_SOCIO): además de que el cliente vuelva a
 * deber (lo hace revertirAbonoDeCuentaPorAnulacion con el desglose), se anula la deuda entre los dos socios que
 * nació de ese depósito. Si esa deuda ya tiene abonos, primero hay que anular ese pago entre socios.
 */
export async function anularDeudaDeCobroPorSocio(client: PoolClient, movimientoId: string, motivo: string): Promise<boolean> {
  const d = await anularDeudaDeMovimiento(client, movimientoId, "cobro_por_socio");
  if (!d) return false;
  if (d.cxc) {
    const receptor = await nombreAccionista(client, d.cxp?.accionista_id);
    await notificar(client, {
      accionistaId: d.cxc.accionista_id,
      titulo: `Se anuló un cobro que recibió ${receptor}`,
      mensaje: `${receptor} anuló el depósito de ${dinero(Number(d.cxc.amount))} que había recibido por ti (${motivo}). Tu cliente vuelve a deber ese valor y ${receptor} ya no te lo debe.`,
      monto: Number(d.cxc.amount), referenciaTipo: "accounts_receivable", referenciaId: d.cxc.id
    });
  }
  return true;
}

/**
 * Anular en Caja un PAGO HECHO POR OTRO SOCIO (categoría PAGO_POR_SOCIO): la deuda pagada vuelve a deberse (lo hace
 * revertirAbonoDeCuentaPorAnulacion con el desglose), lo que se había descontado de los cobros recibidos vuelve a
 * deberse, y se anula la deuda nueva entre los dos. Se llama DENTRO de la transacción de la anulación.
 */
export async function anularPagoPorSocio(client: PoolClient, movimientoId: string, motivo: string): Promise<void> {
  const { cruces, d } = await deshacerCrucesYDeuda(client, movimientoId);
  const socio = d?.cxp?.accionista_id
    ?? (cruces[0] ? (await client.query("SELECT accionista_id FROM accounts_receivable WHERE id = $1", [cruces[0].receivable_id])).rows[0]?.accionista_id : null);
  const pagador = d?.cxc?.accionista_id
    ?? (cruces[0] ? (await client.query("SELECT accionista_id FROM accounts_payable WHERE id = $1", [cruces[0].payable_id])).rows[0]?.accionista_id : null);
  if (socio) {
    const quien = await nombreAccionista(client, pagador);
    await notificar(client, {
      accionistaId: socio,
      titulo: `Se anuló un pago que ${quien} hizo por ti`,
      mensaje: `${quien} anuló un pago que había hecho por ti (${motivo}). Esa deuda vuelve a tu Por Pagar${cruces.length ? " y lo que se había descontado de lo que te debía vuelve a deberse" : ""}.`,
      referenciaTipo: "cash_movements", referenciaId: movimientoId
    });
  }
}

/**
 * Deshace lo que un movimiento entre socios hizo con las deudas (sin tocar la caja): devuelve lo descontado
 * (cruces_entre_socios con ese movimiento) y anula la deuda nueva 'pago_por_socio' que nació de él. Si esa deuda ya
 * tiene abonos, no se puede (409). Lo usan anularPagoPorSocio y la anulación de «dinero entre socios».
 */
export async function deshacerCrucesYDeuda(client: PoolClient, movimientoId: string) {
  const cruces = (await client.query(
    "SELECT id, payable_id, receivable_id, monto::float AS monto FROM cruces_entre_socios WHERE cash_movement_id = $1 AND anulado_at IS NULL FOR UPDATE",
    [movimientoId]
  )).rows as Array<{ id: string; payable_id: string; receivable_id: string; monto: number }>;
  const devolver = async (tabla: string, id: string, monto: number) => {
    const c = (await client.query(`SELECT amount, balance, status FROM ${tabla} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!c || c.status === "CANCELLED") return;
    const nuevo = round2(Math.min(Number(c.amount), Number(c.balance) + monto));
    await client.query(`UPDATE ${tabla} SET balance = $2, status = $3 WHERE id = $1`,
      [id, nuevo, nuevo + 0.005 >= Number(c.amount) ? "CONFIRMED" : nuevo < 0.01 ? "PAID" : "PARTIAL"]);
  };
  for (const x of cruces) {
    await devolver("accounts_payable", x.payable_id, x.monto);
    await devolver("accounts_receivable", x.receivable_id, x.monto);
    await client.query("UPDATE cruces_entre_socios SET anulado_at = now() WHERE id = $1", [x.id]);
  }
  const d = await anularDeudaDeMovimiento(client, movimientoId, "pago_por_socio");
  return { cruces, d };
}

/**
 * Baja la POR PAGAR hermana de una CxC SIN mover caja (cruce pagado con
 * producto) y avisa al que debía. Devuelve el id de la hermana, si había.
 */
export async function bajarPayableHermanaSinCaja(client: PoolClient, receivableId: string, abono: number, motivo: string): Promise<string | null> {
  if (abono <= 0) return null;
  const hermanaId = await buscarCuentaHermana(client, "receivable", receivableId);
  if (!hermanaId) return null;
  const ap = await client.query("SELECT balance, accionista_id, description FROM accounts_payable WHERE id = $1 FOR UPDATE", [hermanaId]);
  if (!ap.rowCount) return null;
  const saldo = Number(ap.rows[0].balance);
  const baja = Math.min(saldo, round2(abono));
  const nuevo = round2(saldo - baja);
  await client.query("UPDATE accounts_payable SET balance = $2, status = $3 WHERE id = $1", [hermanaId, nuevo, nuevo < 0.01 ? "PAID" : "PARTIAL"]);
  if (baja > 0) {
    const actorId = (await client.query("SELECT accionista_id FROM accounts_receivable WHERE id = $1", [receivableId])).rows[0]?.accionista_id;
    const actor = await nombreAccionista(client, actorId);
    await notificar(client, {
      accionistaId: ap.rows[0].accionista_id,
      titulo: `${actor} aplicó un cruce a tu deuda`,
      mensaje: `${actor} registró ${dinero(baja)} por ${motivo}${ap.rows[0].description ? ` · ${ap.rows[0].description}` : ""}. Tu Por Pagar quedó en ${dinero(nuevo)} (sin movimiento de caja).`,
      monto: baja, referenciaTipo: "accounts_payable", referenciaId: hermanaId
    });
  }
  return hermanaId;
}

/**
 * El socio paga desde su POR PAGAR una deuda con Transporte y Cosechadora: el
 * cobro se registra en la CAJA de Transporte contra el servicio (su CxC). El
 * trigger de campo_movimientos re-sincroniza el saldo; la marca de sesión
 * 'bascula.origen_pago = erp' evita que el trigger vuelva a sacar el dinero de
 * la caja del socio (ya lo hizo el pago del ERP).
 */
export async function espejarPagoATransporte(client: PoolClient, payableId: string, monto: number, medio: "EFECTIVO" | "BANCO" = "EFECTIVO"): Promise<void> {
  const ap = (await client.query(
    "SELECT reference_id, description FROM accounts_payable WHERE id = $1",
    [payableId]
  )).rows[0];
  if (!ap?.reference_id) return;
  // Candado y lectura del saldo van en sentencias SEPARADAS: si fueran una sola, al
  // esperar el candado la vista del saldo quedaría con la foto vieja (dos pagos a la vez).
  const bloqueado = await client.query("SELECT 1 FROM campo_servicios WHERE id = $1 FOR UPDATE", [ap.reference_id]);
  if (!bloqueado.rowCount) throw new ApiError(404, "El servicio de Transporte de esta cuenta ya no existe.");
  const serv = (await client.query(
    `SELECT s.id, s.cliente_id, v.saldo_pendiente::float AS saldo
       FROM campo_servicios s JOIN campo_servicios_saldo v ON v.id = s.id
      WHERE s.id = $1`,
    [ap.reference_id]
  )).rows[0];
  if (!serv) throw new ApiError(404, "El servicio de Transporte de esta cuenta ya no existe.");
  const abono = round2(Math.min(monto, Number(serv.saldo)));
  if (!(abono > 0)) return;
  // Lo que el socio pagó por banco (transferencia) entra al BANCO de Transporte, no a su gaveta (antes todo iba a CAJA y
  // la gaveta de Transporte quedaba con dinero que nunca llegó en efectivo).
  const cuentaNombre = medio === "BANCO" ? "BANCO" : "CAJA";
  const caja = (await client.query("SELECT id FROM campo_cuentas WHERE nombre = $1 LIMIT 1", [cuentaNombre])).rows[0]?.id;
  if (!caja) throw new ApiError(409, `Transporte y Cosechadora no tiene la cuenta ${cuentaNombre} configurada.`);
  const sesion = await client.query("SELECT 1 FROM campo_caja_sesiones WHERE estado = 'ABIERTA' LIMIT 1");
  if (!sesion.rowCount) {
    throw new ApiError(409, "La caja de Transporte y Cosechadora está cerrada: ábrela para recibir este pago.");
  }
  // La marca es LOCAL a la transacción; si algo falla, todo se revierte igual.
  await client.query("SELECT set_config('bascula.origen_pago', 'erp', true)");
  await client.query(
    `INSERT INTO campo_movimientos (fecha, cuenta_id, signo, monto, concepto, servicio_id, cliente_id, medio_pago)
     VALUES (CURRENT_DATE, $1, 'entrada', $2, $3, $4, $5, $6)`,
    [caja, abono, `Pago recibido desde Por Pagar del socio · ${ap.description ?? "flete/cosecha"}`, serv.id, serv.cliente_id,
     medio === "BANCO" ? "TRANSFERENCIA" : "EFECTIVO"]
  );
  await client.query("SELECT set_config('bascula.origen_pago', '', true)");
}

/**
 * ANULAR EN CAJA un cobro o pago de una cuenta (cash_movements con reference_type accounts_receivable /
 * accounts_payable): antes solo devolvía el dinero a la caja y la cuenta quedaba con el saldo rebajado
 * (el cliente "debía menos" sin haber pagado). Ahora:
 *  1) la cuenta vuelve a deber lo anulado (tope: su monto original);
 *  2) si tiene cuenta HERMANA (deuda entre accionistas), también vuelve su saldo y se anula el movimiento
 *     que el espejo registró en la caja del otro accionista (mismo instante, misma cuenta, mismo monto);
 *  3) la Por Pagar a Transporte (campo_servicio) se cuadra desde Transporte: allí se anula el cobro.
 * Se llama DENTRO de la transacción de la anulación, después de marcar el movimiento como anulado.
 */
export async function revertirAbonoDeCuentaPorAnulacion(
  client: PoolClient,
  m: { id: string; movement: string; reference_type: string | null; reference_id: string | null; amount: string | number; created_at: Date | string },
  opts: { userId: string | null; motivo: string }
): Promise<{ cuenta: string; hermana: string | null; cuentas?: number } | null> {
  if (!m.reference_id || (m.reference_type !== "accounts_receivable" && m.reference_type !== "accounts_payable")) return null;
  // Pago/cobro AGRUPADO (un movimiento para varias cuentas): su desglose dice cuánto volvió a deber cada una.
  const desglose = (await client.query(
    "SELECT tabla, cuenta_id, monto::float AS monto FROM cash_movement_cuentas WHERE cash_movement_id = $1 ORDER BY created_at, id",
    [m.id]
  )).rows as Array<{ tabla: string; cuenta_id: string; monto: number }>;
  const partes = desglose.length
    ? desglose.map((d) => ({ esCxC: d.tabla === "accounts_receivable", cuentaId: d.cuenta_id, monto: round2(d.monto) }))
    : [{ esCxC: m.reference_type === "accounts_receivable", cuentaId: m.reference_id, monto: round2(Number(m.amount)) }];

  const tablaDe = (esCxC: boolean) => (esCxC ? "accounts_receivable" : "accounts_payable");
  const devolver = async (t: string, id: string, monto: number) => {
    const c = (await client.query(`SELECT amount, balance, status FROM ${t} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!c || c.status === "CANCELLED") return;
    const nuevo = round2(Math.min(Number(c.amount), Number(c.balance) + monto));
    await client.query(`UPDATE ${t} SET balance = $2, status = $3 WHERE id = $1`,
      [id, nuevo, nuevo + 0.005 >= Number(c.amount) ? "CONFIRMED" : nuevo < 0.01 ? "PAID" : "PARTIAL"]);
  };

  let primera: { cuenta: string; hermana: string | null } | null = null;
  // 💸 Pago directo a un acreedor de Transporte: se borran sus dos lados allá y la Por Pagar vuelve sola (disparador).
  const pagoDirecto = await deshacerPagoAcreedorDeTransporte(client, m.id);
  for (const p of partes) {
    const tabla = tablaDe(p.esCxC);
    const cuenta = (await client.query(`SELECT id, amount, balance, reference_type FROM ${tabla} WHERE id = $1 FOR UPDATE`, [p.cuentaId])).rows[0];
    if (!cuenta) continue;
    if (!p.esCxC && cuenta.reference_type === "campo_servicio") {
      if (pagoDirecto) { primera ??= { cuenta: cuenta.id, hermana: null }; continue; }
      throw new ApiError(409, "Este pago a Transporte y Cosechadora se anula desde Transporte (anula allí el cobro): así su saldo y el de la Por Pagar quedan cuadrados.");
    }
    await devolver(tabla, cuenta.id, p.monto);

    // Cuenta hermana (deuda entre accionistas): su saldo vuelve y se anula el movimiento del espejo.
    const hermanaId = await buscarCuentaHermana(client, p.esCxC ? "receivable" : "payable", cuenta.id);
    if (hermanaId) {
      const tablaH = tablaDe(!p.esCxC);
      await devolver(tablaH, hermanaId, p.monto);
      const espejo = (await client.query(
        `SELECT id, cash_register_id, movement, category, amount FROM cash_movements
          WHERE reference_type = $1 AND reference_id = $2 AND amount = $3
            AND created_at = (SELECT created_at FROM cash_movements WHERE id = $4)
            AND reversed_at IS NULL AND reversal_of IS NULL
          ORDER BY created_at LIMIT 1 FOR UPDATE`,
        [tablaH, hermanaId, p.monto, m.id]
      )).rows[0];
      if (espejo) {
        // Si la caja del espejo ya cerró, el contra-asiento va a la caja abierta de ese accionista (si tiene).
        const cajaEspejo = (await client.query(
          `SELECT CASE WHEN cr.status = 'OPEN' THEN cr.id
                       ELSE COALESCE((SELECT o.id FROM cash_registers o WHERE o.accionista_id = cr.accionista_id AND o.status = 'OPEN' ORDER BY o.opened_at DESC LIMIT 1), cr.id) END AS id
             FROM cash_registers cr WHERE cr.id = $1`, [espejo.cash_register_id]
        )).rows[0]?.id ?? espejo.cash_register_id;
        await client.query(
          `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, reference_type, reference_id, reversal_of, created_by)
           VALUES ($1, $2, $3, $4, $5, 'reversal', $6, $6, $7)`,
          [cajaEspejo, espejo.movement === "INCOME" ? "EXPENSE" : "INCOME", espejo.category, espejo.amount,
           `Anulación (espejo): ${opts.motivo} (mov. ${String(m.id).slice(0, 8)})`, espejo.id, opts.userId]
        );
        await client.query(`UPDATE cash_movements SET reversed_at = now(), reversed_by = $2, reversed_reason = $3 WHERE id = $1`,
          [espejo.id, opts.userId, `Espejo de una anulación: ${opts.motivo}`]);
      }
    }
    primera ??= { cuenta: cuenta.id, hermana: hermanaId };
  }
  return primera ? { ...primera, cuentas: partes.length } : null;
}
