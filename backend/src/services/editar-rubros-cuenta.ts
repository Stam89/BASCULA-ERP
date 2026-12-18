import type { PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { getMatrizId } from "./matriz.js";

// ✏️ DESCUENTOS PUESTOS A MANO EN UNA DEUDA DEL EXCEL (pedido del dueño 2026-12-03: «que en Por Pagar pueda colocar flete,
// cosechadora, báscula y fomento en caso que se me haya pasado por alto»). Es la hermana de editar-rubros-liquidacion.ts para
// las cuentas por pagar a agricultores que NO vienen de una liquidación: las cargadas del Excel como saldo inicial.
// La cuenta baja por lo descontado (monto = lo que se debía en el Excel − descuentos; tabla cxp_rubros) y cada descuento lleva
// su cruce, igual que en una liquidación:
//  · Flete / cosechadora: Transporte (campo_servicios origen 'cuenta_flete' / 'cuenta_cosechadora' + su Por Pagar espejo) o el
//    chofer/cosechadora de afuera (Por Pagar 'flete_tercero' / 'cosechadora_tercero' con reference_id = la cuenta).
//    Nunca por debajo de lo que ya se cobró o pagó.
//  · Báscula: la pareja Por Pagar del socio ↔ Por Cobrar de la Matriz ('retencion_matriz' con reference_id = la cuenta).
//    En la cuenta de la Matriz no hay pareja: la báscula queda en casa.
//  · Fomento: abonos a los fomentos ACTIVOS del agricultor (fomento_pagos.payable_id = la cuenta) con la fecha del lote,
//    como si se hubiera descontado ese día. Si el fomento es de otro socio, deuda entre socios 'fomento_cruce' por cada abono.
// Lo ya abonado al agricultor no se toca: la cuenta no puede quedar por debajo de eso.

const destino = z.enum(["transporte", "tercero", "ninguno"]).optional();
export const rubrosCuentaSchema = z.object({
  flete: z.number().nonnegative().transform(round2),
  cosecha: z.number().nonnegative().transform(round2),
  bascula: z.number().nonnegative().transform(round2),
  fomento: z.number().nonnegative().transform(round2),
  otros: z.number().nonnegative().transform(round2),
  // Solo cuando el rubro no tenía cuenta y ahora sí lleva valor: a quién se le debe.
  flete_destino: destino,
  flete_prestador: z.string().trim().max(120).optional(),
  cosecha_destino: destino,
  cosecha_prestador: z.string().trim().max(120).optional(),
  // ⚖️ QQ y precio de la fila del Excel (dueño 2026-12-18: «el peso es 8.21, no 8.20… habrá una forma para hacerlo uno
  // mismo»): cambian el bruto y con él lo que se le debe. Solo si vienen.
  qq: z.number().positive().max(100000).optional(),
  precio_qq: z.number().positive().max(10000).optional()
});
export type RubrosCuentaInput = z.infer<typeof rubrosCuentaSchema>;

type Cuenta = {
  id: string; farmer_id: string; accionista_id: string; amount: number; balance: number; status: string;
  reference_type: string | null; liquidation_id: string | null; description: string | null;
  fecha: string; agricultor: string; socio: string;
};
type Rubros = { flete: number; cosecha: number; bascula: number; fomento: number; otros: number };

const distinto = (a: number, b: number) => Math.abs(round2(a) - round2(b)) > 0.005;
const estadoCuenta = (monto: number, pagado: number) => {
  const saldo = round2(monto - pagado);
  return saldo < 0.01 ? (pagado > 0.005 ? "PAID" : "CANCELLED") : (pagado > 0.005 ? "PARTIAL" : "CONFIRMED");
};
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
/** «15.19 QQ × $46.00 = …» del detalle que escribió la carga del Excel. */
const QQ_EXCEL = /(\d+(?:\.\d+)?) QQ × \$(\d+(?:\.\d+)?)/;
/** Lo «abonado» que traía la fila del Excel (va dentro de lo que ya se le dio al agricultor). */
const ABONADO_EXCEL = / · abonado \$(\d+(?:\.\d+)?)/;
/** «15.19 QQ × $46.00 = $698.74» completo, para reescribirlo con el QQ o el precio nuevos. */
const BRUTO_EXCEL = /(\d+(?:\.\d+)?) QQ × \$(\d+(?:\.\d+)?) = \$(\d+(?:\.\d+)?)/;
const fmtQQ = (n: number) => String(Math.round(n * 10000) / 10000);

/**
 * El QQ o el precio de una fila del Excel: el bruto nuevo es QQ × precio y lo que se le debía según el Excel (monto base)
 * cambia por la misma diferencia; el detalle de la cuenta y del saldo inicial se reescriben para que la fila lo muestre.
 */
export function brutoNuevoExcel(description: string | null, qq: number | undefined, precio: number | undefined) {
  const m = (description ?? "").match(BRUTO_EXCEL);
  if (!m) return null;
  const qqAntes = Number(m[1]), precioAntes = Number(m[2]), brutoAntes = round2(Number(m[3]));
  const qqN = qq ?? qqAntes, precioN = precio ?? precioAntes;
  if (Math.abs(qqN - qqAntes) < 0.00005 && Math.abs(precioN - precioAntes) < 0.00005) return null;
  const bruto = round2(qqN * precioN);
  const texto = `${fmtQQ(qqN)} QQ × $${precioN.toFixed(2)} = $${bruto.toFixed(2)}`;
  return {
    qqAntes, precioAntes, brutoAntes, qq: qqN, precio: precioN, bruto, diferencia: round2(bruto - brutoAntes), texto,
    description: (description ?? "").replace(BRUTO_EXCEL, () => texto)
  };
}

/** Transporte: servicio de Campo contra el socio dueño de la cuenta + su Por Pagar espejo (como en una liquidación). */
async function crearServicioTransporte(client: PoolClient, cta: Cuenta, que: "flete" | "cosecha", monto: number,
  prestador: string | undefined, usuario: string | null): Promise<void> {
  const cliente = (await client.query(
    `INSERT INTO campo_clientes (nombre, tipo) VALUES ($1, 'piladora')
     ON CONFLICT (lower(trim(nombre))) DO UPDATE SET tipo = 'piladora' RETURNING id`,
    [cta.socio])).rows[0] as { id: string };
  const tipos = que === "cosecha" ? ["cosechadora"] : ["camion", "transporte", "vehiculo"];
  const activoId = (await client.query(
    `SELECT id FROM campo_activos WHERE activo = true AND tipo = ANY($1::varchar[])
      ORDER BY CASE WHEN tipo = $2 THEN 0 ELSE 1 END, nombre LIMIT 1`, [tipos, tipos[0]])).rows[0]?.id as string | undefined;
  if (!activoId) throw new ApiError(409, `No hay una máquina activa en Transporte para cargar ${que === "cosecha" ? "la cosechadora" : "el flete"}.`);
  const etiqueta = que === "cosecha" ? "Cosechadora" : "Flete";
  const quien = prestador?.trim();
  const m = (cta.description ?? "").match(QQ_EXCEL);
  const qq = m && Number(m[1]) > 0 ? round2(Number(m[1])) : null;
  const servicio = (await client.query(
    `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, qq, precio_unitario, valor, notas, created_by, origen_tipo, origen_id)
     VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (origen_tipo, origen_id) WHERE origen_id IS NOT NULL DO NOTHING RETURNING id`,
    [cta.fecha, cliente.id, activoId, que, qq, qq ? Math.round((monto / qq) * 10000) / 10000 : null, monto,
     `${etiqueta} descontado en Por Pagar (lote del Excel del ${ddmm(cta.fecha)}) · Agricultor: ${cta.agricultor}${quien ? ` · Equipo: ${quien}` : ""}`,
     usuario, que === "flete" ? "cuenta_flete" : "cuenta_cosechadora", cta.id])).rows[0] as { id: string } | undefined;
  if (!servicio) throw new ApiError(409, `Esta cuenta ya tiene ${que === "cosecha" ? "cosechadora" : "flete"} en Transporte: recarga la pantalla.`);
  // ESPEJO: el socio le debe este servicio a Transporte (el saldo lo sincroniza el disparador de campo_movimientos).
  await client.query(
    `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, 'campo_servicio', $2, $3, $4, $4, 'CONFIRMED')`,
    [cta.accionista_id, servicio.id, `Servicio de ${etiqueta.toLowerCase()} de ${cta.agricultor}${quien ? ` · Prestador/equipo: ${quien}` : ""}`, monto]);
}

/** Ajusta la cuenta de flete o cosechadora (Transporte o de afuera) al monto nuevo; si no había, la crea donde se diga. */
async function ajustarServicio(client: PoolClient, cta: Cuenta, que: "flete" | "cosecha", nuevo: number,
  dest: RubrosCuentaInput["flete_destino"], prestador: string | undefined, usuario: string | null): Promise<void> {
  const etiqueta = que === "flete" ? "flete" : "cosechadora";
  const servicios = (await client.query(
    "SELECT id, valor::float AS valor FROM campo_servicios WHERE origen_tipo = $1 AND origen_id = $2 FOR UPDATE",
    [que === "flete" ? "cuenta_flete" : "cuenta_cosechadora", cta.id])).rows as Array<{ id: string; valor: number }>;
  const terceros = (await client.query(
    `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_payable
      WHERE reference_type = $1 AND reference_id = $2 AND liquidation_id IS NULL AND status::text <> 'CANCELLED' FOR UPDATE`,
    [que === "flete" ? "flete_tercero" : "cosechadora_tercero", cta.id])).rows as Array<{ id: string; amount: number; balance: number }>;
  if (servicios.length + terceros.length > 1) {
    throw new ApiError(409, `El ${etiqueta} de esta cuenta está repartido en ${servicios.length + terceros.length} cuentas: corrígelo en Transporte o en Por Pagar, una por una.`);
  }

  if (servicios.length === 1) {
    const s = servicios[0];
    const cobrado = Number((await client.query(
      "SELECT COALESCE(SUM(monto), 0)::float AS c FROM campo_movimientos WHERE servicio_id = $1 AND signo = 'entrada'", [s.id])).rows[0].c);
    if (nuevo < cobrado - 0.005) {
      throw new ApiError(409, `Transporte ya cobró $${cobrado.toFixed(2)} de este ${etiqueta}: no se puede bajar a $${nuevo.toFixed(2)}. Reversa ese cobro primero.`);
    }
    if (nuevo <= 0.005) {
      // Sin valor y sin cobros: el servicio se borra (su Por Pagar espejo se va con él, por el disparador).
      await client.query("DELETE FROM campo_servicios WHERE id = $1", [s.id]);
    } else {
      await client.query(
        `UPDATE campo_servicios SET valor = $2, precio_unitario = CASE WHEN COALESCE(qq, 0) > 0 THEN round($2 / qq, 4) ELSE precio_unitario END
          WHERE id = $1`, [s.id, nuevo]);
      await client.query("UPDATE accounts_payable SET amount = $2 WHERE reference_type = 'campo_servicio' AND reference_id = $1", [s.id, nuevo]);
      await client.query("SELECT campo_sincronizar_cxp($1)", [s.id]);
    }
    return;
  }
  if (terceros.length === 1) {
    const t = terceros[0];
    const pagado = round2(Math.max(0, t.amount - t.balance));
    if (nuevo < pagado - 0.005) {
      throw new ApiError(409, `Al de afuera ya se le pagaron $${pagado.toFixed(2)} de este ${etiqueta}: no se puede bajar a $${nuevo.toFixed(2)}. Reversa ese pago primero.`);
    }
    if (nuevo <= 0.005 && pagado <= 0.005) {
      await client.query("DELETE FROM accounts_payable WHERE id = $1", [t.id]);
    } else {
      await client.query("UPDATE accounts_payable SET amount = $2, balance = $3, status = $4::document_status WHERE id = $1",
        [t.id, nuevo, round2(nuevo - pagado), estadoCuenta(nuevo, pagado)]);
    }
    return;
  }
  if (nuevo <= 0.005) return;
  // No tenía cuenta: se crea donde diga quien edita. «Ninguno» = solo se descuenta (queda en casa).
  if (dest === "transporte") {
    await crearServicioTransporte(client, cta, que, nuevo, prestador, usuario);
  } else if (dest === "tercero") {
    const quien = (prestador ?? "").trim() || (que === "flete" ? "chofer particular" : "cosechadora contratada");
    await client.query(
      `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
       VALUES (NULL, NULL, $1, $1, 'CONFIRMED', $2, $3, $4, $5)`,
      [nuevo, cta.accionista_id, que === "flete" ? "flete_tercero" : "cosechadora_tercero", cta.id,
       `Servicio de ${etiqueta} de ${cta.agricultor} (lote del Excel del ${ddmm(cta.fecha)}) · Prestador: ${quien}`]);
  }
}

/** Báscula: la pareja Por Pagar del socio ↔ Por Cobrar de la Matriz sube o baja junta (en la Matriz no hay pareja). */
async function ajustarBascula(client: PoolClient, cta: Cuenta, nuevo: number): Promise<void> {
  const cxp = (await client.query(
    `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_payable
      WHERE reference_type = 'retencion_matriz' AND reference_id = $1 AND liquidation_id IS NULL FOR UPDATE`, [cta.id])).rows as Array<{ id: string; amount: number; balance: number }>;
  const cxc = (await client.query(
    "SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable WHERE reference_type = 'retencion_matriz' AND reference_id = $1 FOR UPDATE",
    [cta.id])).rows as Array<{ id: string; amount: number; balance: number }>;
  if (cxp.length > 1 || cxc.length > 1) throw new ApiError(409, "La báscula de esta cuenta tiene más de una cuenta con la Matriz: corrígela en Cuentas entre socios.");
  if (!cxp.length && !cxc.length) {
    const matrizId = await getMatrizId(client);
    if (nuevo > 0.005 && cta.accionista_id !== matrizId) {
      const desc = `Retención de báscula - Lote del Excel del ${ddmm(cta.fecha)} - Agricultor: ${cta.agricultor}`;
      await client.query(
        `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES (NULL, NULL, $1, $1, 'CONFIRMED', $2, 'retencion_matriz', $3, $4)`, [nuevo, cta.accionista_id, cta.id, desc]);
      await client.query(
        `INSERT INTO accounts_receivable (farmer_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES (NULL, $1, $1, 'CONFIRMED', $2, 'retencion_matriz', $3, $4)`, [nuevo, matrizId, cta.id, desc]);
    }
    return;
  }
  const pagado = cxp.length ? round2(Math.max(0, cxp[0].amount - cxp[0].balance)) : 0;
  const cobrado = cxc.length ? round2(Math.max(0, cxc[0].amount - cxc[0].balance)) : 0;
  const yaMovido = Math.max(pagado, cobrado);
  if (nuevo < yaMovido - 0.005) {
    throw new ApiError(409, `De esta báscula ya se le pagaron $${yaMovido.toFixed(2)} a la Matriz: no se puede bajar a $${nuevo.toFixed(2)}. Reversa ese pago primero.`);
  }
  if (nuevo <= 0.005 && yaMovido <= 0.005) {
    if (cxp.length) await client.query("DELETE FROM accounts_payable WHERE id = $1", [cxp[0].id]);
    if (cxc.length) await client.query("DELETE FROM accounts_receivable WHERE id = $1", [cxc[0].id]);
    return;
  }
  if (cxp.length) await client.query("UPDATE accounts_payable SET amount = $2, balance = $3, status = $4::document_status WHERE id = $1",
    [cxp[0].id, nuevo, round2(nuevo - pagado), estadoCuenta(nuevo, pagado)]);
  if (cxc.length) await client.query("UPDATE accounts_receivable SET amount = $2, balance = $3, status = $4::document_status WHERE id = $1",
    [cxc[0].id, nuevo, round2(nuevo - cobrado), estadoCuenta(nuevo, cobrado)]);
}

/** Fomento: deshace los abonos que puso esta cuenta y abona el monto nuevo (LIFO, con la fecha del lote). Devuelve lo abonado. */
async function ajustarFomento(client: PoolClient, cta: Cuenta, nuevo: number): Promise<number> {
  const previos = (await client.query(
    `SELECT fp.id, fp.fomento_id, f.status::text AS estado, f.farmer_name
       FROM fomento_pagos fp JOIN fomentos f ON f.id = fp.fomento_id WHERE fp.payable_id = $1 FOR UPDATE OF fp`,
    [cta.id])).rows as Array<{ id: string; fomento_id: string; estado: string; farmer_name: string }>;
  if (previos.length) {
    const cerrado = previos.find((p) => p.estado !== "ACTIVOS");
    if (cerrado) {
      throw new ApiError(409, `El fomento de ${cerrado.farmer_name} ya se cerró (con una liquidación o cierre de cosecha): este descuento de fomento ya no se cambia aquí.`);
    }
    const ids = previos.map((p) => p.id);
    const pagadoCruce = Number((await client.query(
      `SELECT COALESCE(SUM(amount - balance), 0)::float AS p FROM (
         SELECT amount, balance FROM accounts_payable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[])
         UNION ALL
         SELECT amount, balance FROM accounts_receivable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[])
       ) x`, [ids])).rows[0].p);
    if (pagadoCruce > 0.005) throw new ApiError(409, "La devolución de este fomento entre socios ya tiene pagos: corrígela primero en Cuentas entre socios.");
    await client.query("DELETE FROM accounts_payable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM accounts_receivable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[])", [ids]);
    await client.query("DELETE FROM fomento_pagos WHERE payable_id = $1", [cta.id]);
  }
  if (nuevo <= 0.005) return 0;

  // Fomentos ACTIVOS del agricultor (de cualquier socio), el más reciente primero, como en la liquidación.
  const fomentos = (await client.query(
    `SELECT f.id, f.accionista_id, f.farmer_id, a.name AS dueno
       FROM fomentos f LEFT JOIN accionistas a ON a.id = f.accionista_id
      WHERE f.status = 'ACTIVOS' AND (f.farmer_id = $1 OR upper(trim(f.farmer_name)) = upper(trim($2)))
      ORDER BY f.created_at DESC NULLS LAST, f.inicio DESC
      FOR UPDATE OF f`, [cta.farmer_id, cta.agricultor])).rows as Array<{ id: string; accionista_id: string | null; farmer_id: string | null; dueno: string | null }>;
  // Saldo AL DÍA DEL LOTE: el abono lleva esa fecha y, desde ahí, esa parte ya no cobra gasto adm.
  const saldoAl = async (id: string) => Number((await client.query(
    `SELECT GREATEST(ROUND(COALESCE((SELECT SUM(valor) FROM fomento_entregas WHERE fomento_id = $1), 0)
       + COALESCE(fomento_gasto_adm($1, $2::date), 0) - COALESCE((SELECT SUM(valor) FROM fomento_pagos WHERE fomento_id = $1), 0), 2), 0)::float AS s`,
    [id, cta.fecha])).rows[0].s);
  let resta = nuevo;
  let abonado = 0;
  for (const f of fomentos) {
    if (resta <= 0.005) break;
    const abono = round2(Math.min(resta, await saldoAl(f.id)));
    if (abono <= 0.005) continue;
    const pago = (await client.query(
      `INSERT INTO fomento_pagos (fomento_id, fecha, valor, concepto, payable_id)
       VALUES ($1, $2::date, $3, $4, $5) RETURNING id`,
      [f.id, cta.fecha, abono, `Descontado en Por Pagar · lote del ${ddmm(cta.fecha)}`, cta.id])).rows[0] as { id: string };
    // Fomento de OTRO socio: el dueño de la cuenta le debe ese abono al dueño del fomento (pareja por el abono).
    if (f.accionista_id && f.accionista_id !== cta.accionista_id) {
      await client.query(
        `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES ($1, NULL, $2, $2, 'CONFIRMED', $3, 'fomento_cruce', $4, $5)`,
        [f.farmer_id ?? cta.farmer_id, abono, cta.accionista_id, pago.id,
         `Devolución de fomento entregado a ${cta.agricultor} (descontado en Por Pagar, lote del ${ddmm(cta.fecha)}) · Acreedor: ${f.dueno ?? "socio"}`]);
      await client.query(
        `INSERT INTO accounts_receivable (farmer_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES ($1, $2, $2, 'CONFIRMED', $3, 'fomento_cruce', $4, $5)`,
        [f.farmer_id ?? cta.farmer_id, abono, f.accionista_id, pago.id,
         `Devolución de fomento de ${cta.agricultor} (lote del ${ddmm(cta.fecha)}) · Pagada por ${cta.socio}`]);
    }
    abonado = round2(abonado + abono);
    resta = round2(resta - abono);
  }
  return abonado;
}

export async function editarRubrosCuenta(client: PoolClient, input: {
  payableId: string; accionistaId: string | undefined; datos: RubrosCuentaInput; usuario: string | null;
}) {
  const cta = (await client.query(
    `SELECT ap.id, ap.farmer_id, ap.accionista_id, ap.amount::float AS amount, ap.balance::float AS balance, ap.status::text AS status,
            ap.reference_type, ap.liquidation_id, ap.description,
            to_char(ap.created_at AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD') AS fecha,
            f.full_name AS agricultor, a.name AS socio
       FROM accounts_payable ap JOIN farmers f ON f.id = ap.farmer_id JOIN accionistas a ON a.id = ap.accionista_id
      WHERE ap.id = $1 AND ap.accionista_id = $2 FOR UPDATE OF ap`,
    [input.payableId, input.accionistaId])).rows[0] as Cuenta | undefined;
  if (!cta) throw new ApiError(404, "Cuenta por pagar no encontrada en esta cuenta.");
  if (cta.liquidation_id) throw new ApiError(409, "Esta cuenta viene de una liquidación: sus descuentos se corrigen en la fila de la liquidación.");
  if (cta.reference_type !== "saldo_inicial") throw new ApiError(409, "Solo las deudas cargadas del Excel llevan descuentos puestos a mano.");
  if (cta.status === "CANCELLED") throw new ApiError(409, "Esta cuenta está anulada: no se puede editar.");

  const guardado = (await client.query(
    `SELECT monto_base::float AS monto_base, flete::float AS flete, cosecha::float AS cosecha, bascula::float AS bascula,
            fomento::float AS fomento, otros::float AS otros
       FROM cxp_rubros WHERE payable_id = $1 FOR UPDATE`, [cta.id])).rows[0] as (Rubros & { monto_base: number }) | undefined;
  const antes: Rubros = guardado ?? { flete: 0, cosecha: 0, bascula: 0, fomento: 0, otros: 0 };
  // Lo que se le debía según el Excel, antes de cualquier descuento puesto aquí.
  let montoBase = guardado ? round2(guardado.monto_base) : round2(cta.amount);
  const d = input.datos;
  const cambios: string[] = [];
  if ((d.qq != null || d.precio_qq != null) && !(cta.description ?? "").match(BRUTO_EXCEL)) {
    throw new ApiError(409, "Esta deuda del Excel no trae QQ × precio: no se puede cambiar el peso aquí.");
  }
  const nuevo = brutoNuevoExcel(cta.description, d.qq, d.precio_qq);
  if (nuevo) {
    montoBase = round2(montoBase + nuevo.diferencia);
    if (montoBase < -0.005) throw new ApiError(409, "Con ese peso o precio lo que se le debe quedaría en negativo.");
    cta.description = nuevo.description;
    await client.query("UPDATE accounts_payable SET description = $2 WHERE id = $1", [cta.id, nuevo.description]);
    // El saldo inicial cargado (monto = lo que se debía en el Excel) y su detalle, igual.
    const si = (await client.query(
      "SELECT id, detalle FROM saldos_iniciales WHERE ref_tabla = 'accounts_payable' AND ref_id = $1 AND anulado_at IS NULL", [cta.id]
    )).rows[0] as { id: string; detalle: string | null } | undefined;
    if (si) {
      await client.query("UPDATE saldos_iniciales SET monto = $2, detalle = $3 WHERE id = $1",
        [si.id, montoBase, (si.detalle ?? "").replace(BRUTO_EXCEL, () => nuevo.texto)]);
    }
    if (guardado) await client.query("UPDATE cxp_rubros SET monto_base = $2 WHERE payable_id = $1", [cta.id, montoBase]);
    if (Math.abs(nuevo.qq - nuevo.qqAntes) >= 0.00005) cambios.push(`QQ ${fmtQQ(nuevo.qqAntes)} → ${fmtQQ(nuevo.qq)}`);
    if (Math.abs(nuevo.precio - nuevo.precioAntes) >= 0.00005) cambios.push(`precio $${nuevo.precioAntes.toFixed(2)} → $${nuevo.precio.toFixed(2)}`);
    cambios.push(`bruto $${nuevo.brutoAntes.toFixed(2)} → $${nuevo.bruto.toFixed(2)}`);
  }
  const pedidos = round2(d.flete + d.cosecha + d.bascula + d.fomento + d.otros);
  if (pedidos > montoBase + 0.005) {
    throw new ApiError(409, `Los descuentos ($${pedidos.toFixed(2)}) pasan de lo que se le debía en el Excel ($${montoBase.toFixed(2)}).`);
  }
  // Lo ya abonado al agricultor no se deshace aquí: la cuenta no baja de eso.
  const pagado = round2(Math.max(0, cta.amount - cta.balance));
  if (round2(montoBase - pedidos) < pagado - 0.005) {
    throw new ApiError(409, `Al agricultor ya se le abonaron $${pagado.toFixed(2)} y la cuenta quedaría en $${round2(montoBase - pedidos).toFixed(2)}. Reversa ese abono primero.`);
  }

  if (distinto(d.flete, antes.flete)) await ajustarServicio(client, cta, "flete", d.flete, d.flete_destino, d.flete_prestador, input.usuario);
  if (distinto(d.cosecha, antes.cosecha)) await ajustarServicio(client, cta, "cosecha", d.cosecha, d.cosecha_destino, d.cosecha_prestador, input.usuario);
  if (distinto(d.bascula, antes.bascula)) await ajustarBascula(client, cta, d.bascula);
  const fomento = distinto(d.fomento, antes.fomento) ? round2(await ajustarFomento(client, cta, d.fomento)) : round2(antes.fomento);

  const total = round2(d.flete + d.cosecha + d.bascula + fomento + d.otros);
  const monto = round2(montoBase - total);
  const saldo = Math.max(0, round2(monto - pagado));
  // Descontada entera (o pagada): queda PAGADA, a la vista en Por Pagar (no anulada).
  const estado = saldo < 0.01 ? "PAID" : pagado > 0.005 ? "PARTIAL" : "CONFIRMED";
  await client.query("UPDATE accounts_payable SET amount = $2, balance = $3, status = $4::document_status WHERE id = $1",
    [cta.id, monto, saldo, estado]);
  if (total <= 0.005) {
    await client.query("DELETE FROM cxp_rubros WHERE payable_id = $1", [cta.id]);
  } else {
    await client.query(
      `INSERT INTO cxp_rubros (payable_id, monto_base, flete, cosecha, bascula, fomento, otros, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)
       ON CONFLICT (payable_id) DO UPDATE SET flete = EXCLUDED.flete, cosecha = EXCLUDED.cosecha, bascula = EXCLUDED.bascula,
         fomento = EXCLUDED.fomento, otros = EXCLUDED.otros, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [cta.id, montoBase, d.flete, d.cosecha, d.bascula, fomento, d.otros, input.usuario]);
  }
  const abonadoExcel = round2(Number((cta.description ?? "").match(ABONADO_EXCEL)?.[1] ?? 0));
  const nombres: Array<[keyof Rubros, string]> = [["flete", "flete"], ["cosecha", "cosechadora"], ["bascula", "báscula"], ["fomento", "fomento"], ["otros", "otros"]];
  for (const [k, txt] of nombres) {
    const ahora = k === "fomento" ? fomento : d[k];
    if (distinto(ahora, antes[k])) cambios.push(`${txt} $${round2(antes[k]).toFixed(2)} → $${round2(ahora).toFixed(2)}`);
  }
  if (distinto(monto, cta.amount)) cambios.push(`se le debe $${round2(cta.amount).toFixed(2)} → $${monto.toFixed(2)}`);
  return {
    cambios, agricultor: cta.agricultor,
    // Neto como se ve en la fila: lo del Excel (bruto − lo abonado allá) menos los descuentos, más lo abonado allá.
    neto: round2(monto + abonadoExcel), saldo,
    fomento_no_aplicado: round2(Math.max(0, d.fomento - fomento))
  };
}
