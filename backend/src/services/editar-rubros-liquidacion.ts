import type { PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { registrarCargoCampoLiquidacion } from "./campo-cxc-liquidacion.js";
import { amortizarFomentosLIFO, revertirPagosFomentoDeLiquidacion } from "./fomento-liquidacion.js";
import { getMatrizId } from "./matriz.js";
import { borrarPartesSinAsignar } from "./cosecha-por-asignar.js";

// ✏️ EDITAR LOS RUBROS DE UNA LIQUIDACIÓN DESDE «POR PAGAR · MES A MES» (pedido del dueño 2026-12-02).
// Flete, cosechadora, báscula, fomento, anticipos y otros descuentos de UNA liquidación ya hecha. Cada cambio arrastra su
// cruce para que nada quede descuadrado:
//  · Flete / cosechadora: la cuenta de Transporte (campo_servicios + su Por Pagar espejo) o la del chofer/cosechadora de
//    afuera sube o baja; nunca por debajo de lo que ya se cobró o pagó. Si no tenía cuenta, se elige a quién se le debe.
//  · Báscula: la pareja Por Pagar del socio ↔ Por Cobrar de la Matriz sube o baja junta.
//  · Fomento: se deshace el abono de la liquidación y se vuelve a abonar con el monto nuevo a los MISMOS fomentos, con la
//    fecha de la liquidación (el gasto adm. no cambia de fecha).
//  · Anticipos: se devuelve o se aplica la diferencia a los anticipos del agricultor.
// Al final se recalcula el neto y la cuenta por pagar del agricultor (el saldo = neto − lo ya abonado).

const destino = z.enum(["transporte", "tercero", "ninguno"]).optional();
export const rubrosSchema = z.object({
  flete: z.number().nonnegative().transform(round2),
  cosecha: z.number().nonnegative().transform(round2),
  bascula: z.number().nonnegative().transform(round2),
  fomento: z.number().nonnegative().transform(round2),
  anticipos: z.number().nonnegative().transform(round2),
  otros: z.number().nonnegative().transform(round2),
  // 💲 Precio por QQ (dueño 2026-12-03: «muchas veces se cambia el precio»). Sin dato = el mismo. Cambia el bruto.
  precio_qq: z.number().positive().max(1000).optional(),
  // Solo cuando el rubro no tenía cuenta y ahora sí lleva valor: a quién se le debe.
  flete_destino: destino,
  flete_prestador: z.string().trim().max(120).optional(),
  cosecha_destino: destino,
  cosecha_prestador: z.string().trim().max(120).optional()
});
export type RubrosInput = z.infer<typeof rubrosSchema>;

type Liq = {
  id: string; liquidation_number: string; farmer_id: string; accionista_id: string; status: string; quintals: string;
  gross_amount: string; advances_discount: string; other_discounts: string; net_amount: string;
  discount_breakdown: Record<string, number> | null; created_at: Date; batch_id: string | null; farmer_name: string;
};

const distinto = (a: number, b: number) => Math.abs(round2(a) - round2(b)) > 0.005;
const estadoCuenta = (monto: number, pagado: number) => {
  const saldo = round2(monto - pagado);
  return saldo < 0.01 ? (pagado > 0.005 ? "PAID" : "CANCELLED") : (pagado > 0.005 ? "PARTIAL" : "CONFIRMED");
};

/** Ajusta la cuenta de flete o cosechadora de la liquidación (Transporte o de afuera) al monto nuevo. */
async function ajustarServicio(client: PoolClient, liq: Liq, que: "flete" | "cosecha", nuevo: number,
  dest: RubrosInput["flete_destino"], prestador: string | undefined, usuario: string | null): Promise<void> {
  const etiqueta = que === "flete" ? "flete" : "cosechadora";
  const servicios = (await client.query(
    que === "flete"
      ? "SELECT id, valor::float AS valor, qq::float AS qq FROM campo_servicios WHERE origen_tipo = 'liquidacion_flete' AND origen_id = $1 FOR UPDATE"
      : `SELECT id, valor::float AS valor, qq::float AS qq FROM campo_servicios
          WHERE origen_tipo = 'liquidacion_cosechadora'
            AND (origen_id = $1 OR origen_id IN (SELECT id FROM liquidation_harvest_details WHERE liquidation_id = $1))
          FOR UPDATE`,
    [liq.id]
  )).rows as Array<{ id: string; valor: number; qq: number | null }>;
  const terceros = (await client.query(
    `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_payable
      WHERE liquidation_id = $1 AND reference_type = $2 AND status::text <> 'CANCELLED' FOR UPDATE`,
    [liq.id, que === "flete" ? "flete_tercero" : "cosechadora_tercero"]
  )).rows as Array<{ id: string; amount: number; balance: number }>;
  const detalles = que === "cosecha"
    ? (await client.query("SELECT id, quintals::float AS qq, campo_parte_id FROM liquidation_harvest_details WHERE liquidation_id = $1 FOR UPDATE", [liq.id])).rows as Array<{ id: string; qq: number | null; campo_parte_id: string | null }>
    : [];

  if (servicios.length + terceros.length > 1) {
    throw new ApiError(409, `La ${etiqueta === "flete" ? "cuenta del flete" : "cosechadora"} de esta liquidación está repartida en ${servicios.length + terceros.length} cuentas: corrígela en Transporte o en Por Pagar, una por una.`);
  }

  if (servicios.length === 1) {
    const s = servicios[0];
    const cobrado = Number((await client.query(
      "SELECT COALESCE(SUM(monto), 0)::float AS c FROM campo_movimientos WHERE servicio_id = $1 AND signo = 'entrada'", [s.id]
    )).rows[0].c);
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
  } else if (terceros.length === 1) {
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
  } else if (nuevo > 0.005) {
    // No tenía cuenta: se crea donde diga quien edita. «Ninguno» = solo se descuenta (queda en casa).
    if (dest === "transporte") {
      await registrarCargoCampoLiquidacion(client, {
        liquidationId: liq.id, origenTipo: que === "flete" ? "liquidacion_flete" : "liquidacion_cosechadora", origenId: liq.id,
        tipo: que, monto: nuevo, qq: Number(liq.quintals), precioUnitario: Number(liq.quintals) > 0 ? nuevo / Number(liq.quintals) : null,
        prestador: prestador ?? null, createdBy: usuario
      });
    } else if (dest === "tercero") {
      const quien = (prestador ?? "").trim() || (que === "flete" ? "chofer particular" : "cosechadora contratada");
      await client.query(
        `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES (NULL, $1, $2, $2, 'CONFIRMED', $3, $4, $1, $5)`,
        [liq.id, nuevo, liq.accionista_id, que === "flete" ? "flete_tercero" : "cosechadora_tercero",
         `Servicio de ${etiqueta} de ${liq.farmer_name} · Prestador: ${quien}`]
      );
    }
  }

  // Cosechadora: el detalle de la máquina acompaña al monto (una sola máquina) o se va con él (monto 0).
  if (que === "cosecha" && detalles.length) {
    if (nuevo <= 0.005) {
      await client.query("DELETE FROM liquidation_harvest_details WHERE liquidation_id = $1", [liq.id]);
      await borrarPartesSinAsignar(client, detalles.map((d) => d.campo_parte_id).filter((x): x is string => !!x));
    } else if (detalles.length === 1) {
      const d = detalles[0];
      await client.query(
        "UPDATE liquidation_harvest_details SET amount = $2, price_per_quintal = CASE WHEN COALESCE(quintals, 0) > 0 THEN round($2 / quintals, 4) ELSE price_per_quintal END WHERE id = $1",
        [d.id, nuevo]);
    } else {
      throw new ApiError(409, "Esta liquidación tiene varias máquinas de cosechadora: corrígelas en Transporte.");
    }
  }
}

/** Báscula: la pareja Por Pagar del socio ↔ Por Cobrar de la Matriz sube o baja junta. */
async function ajustarBascula(client: PoolClient, liq: Liq, nuevo: number): Promise<void> {
  const cxp = (await client.query(
    "SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_payable WHERE reference_type = 'retencion_matriz' AND liquidation_id = $1 FOR UPDATE",
    [liq.id])).rows as Array<{ id: string; amount: number; balance: number }>;
  const cxc = (await client.query(
    "SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable WHERE reference_type = 'retencion_matriz' AND reference_id = $1 FOR UPDATE",
    [liq.id])).rows as Array<{ id: string; amount: number; balance: number }>;
  if (cxp.length > 1 || cxc.length > 1) throw new ApiError(409, "La báscula de esta liquidación tiene más de una cuenta con la Matriz: corrígela en Cuentas entre socios.");
  if (!cxp.length && !cxc.length) {
    const matrizId = await getMatrizId(client);
    if (nuevo > 0.005 && liq.accionista_id !== matrizId) {
      const det = (await client.query(
        `SELECT COALESCE(m.raw_payload->>'numeroTicket', w.ticket_number) AS ticket
           FROM liquidations l LEFT JOIN weighing_tickets w ON w.id = l.weighing_ticket_id
           LEFT JOIN mobile_synced_tickets m ON m.weighing_ticket_id = w.id WHERE l.id = $1`, [liq.id])).rows[0];
      const desc = `Retención de báscula - Ticket/Peso #${String(det?.ticket ?? "").trim() || "s/n"} - Agricultor: ${liq.farmer_name}`;
      await client.query(
        `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES (NULL, $1, $2, $2, 'CONFIRMED', $3, 'retencion_matriz', $1, $4)`, [liq.id, nuevo, liq.accionista_id, desc]);
      await client.query(
        `INSERT INTO accounts_receivable (farmer_id, amount, balance, status, accionista_id, reference_type, reference_id, description)
         VALUES (NULL, $1, $1, 'CONFIRMED', $2, 'retencion_matriz', $3, $4)`, [nuevo, matrizId, liq.id, desc]);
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

/** Fomento: deshace el abono de la liquidación y vuelve a abonar el monto nuevo a los mismos fomentos, con su fecha. */
async function ajustarFomento(client: PoolClient, liq: Liq, nuevo: number): Promise<number> {
  const pagos = (await client.query(
    `SELECT fp.fomento_id, fp.valor::float AS valor, fp.qq_liquidados::float AS qq
       FROM fomento_pagos fp WHERE fp.liquidation_id = $1 AND fp.concepto LIKE 'Abono por Liquidación%' ORDER BY fp.id`,
    [liq.id])).rows as Array<{ fomento_id: string; valor: number; qq: number | null }>;
  const fomentoIds = [...new Set(pagos.map((p) => p.fomento_id))];
  // Los fomentos que nacieron de esta liquidación (renovación o saldo en contra) no deben tener movimientos propios.
  const nacidos = (await client.query(
    `SELECT f.id, f.notes,
            (SELECT count(*) FROM fomento_entregas e WHERE e.fomento_id = f.id)::int AS entregas,
            (SELECT count(*) FROM fomento_pagos p WHERE p.fomento_id = f.id)::int AS pagos
       FROM fomentos f WHERE f.origen_liquidation_id = $1`, [liq.id])).rows as Array<{ id: string; notes: string | null; entregas: number; pagos: number }>;
  if (nacidos.some((f) => (f.notes ?? "").startsWith("Fomento remanente por saldo en contra"))) {
    throw new ApiError(409, "Esta liquidación dejó saldo en contra (un fomento nuevo): para cambiar el fomento anúlala y vuelve a liquidar.");
  }
  if (nacidos.some((f) => f.entregas > 1 || f.pagos > 0)) {
    throw new ApiError(409, "El fomento que se renovó con esta liquidación ya tiene entregas o abonos nuevos: corrígelo en Fomentos.");
  }
  if (fomentoIds.length) {
    const pagadoCruce = Number((await client.query(
      `SELECT COALESCE(SUM(amount - balance), 0)::float AS p FROM (
         SELECT amount, balance FROM accounts_payable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[]) AND liquidation_id = $2
         UNION ALL
         SELECT amount, balance FROM accounts_receivable WHERE reference_type = 'fomento_cruce' AND reference_id = ANY($1::uuid[])
       ) x`, [fomentoIds, liq.id])).rows[0].p);
    if (pagadoCruce > 0.005) throw new ApiError(409, "La devolución de este fomento entre socios ya tiene pagos: corrígela primero en Cuentas entre socios.");
  }
  const qq = pagos.find((p) => p.qq != null)?.qq ?? null;
  await revertirPagosFomentoDeLiquidacion(client, liq.id);
  if (nuevo <= 0.005) return 0;

  // Todo se calcula AL DÍA DE LA LIQUIDACIÓN (no a hoy): el gasto adm. corre por días.
  const fecha = String((await client.query(
    "SELECT to_char(($1::timestamptz AT TIME ZONE 'America/Guayaquil')::date, 'YYYY-MM-DD') AS d", [liq.created_at])).rows[0].d);
  const saldoAl = async (id: string) => Number((await client.query(
    `SELECT GREATEST(ROUND(COALESCE((SELECT SUM(valor) FROM fomento_entregas WHERE fomento_id = $1), 0)
       + COALESCE(fomento_gasto_adm($1, $2::date), 0) - COALESCE((SELECT SUM(valor) FROM fomento_pagos WHERE fomento_id = $1), 0), 2), 0)::float AS s`,
    [id, fecha])).rows[0].s);
  // Mismos fomentos que tocó la liquidación (en el mismo orden); si antes no tenía, LIFO entre los que ya existían ese día.
  const candidatos = fomentoIds.length ? fomentoIds : (await client.query(
    `SELECT f.id FROM fomentos f
      WHERE f.status = 'ACTIVOS' AND (f.farmer_id = $1 OR upper(trim(f.farmer_name)) = upper(trim($2))) AND f.created_at <= $3
      ORDER BY f.created_at DESC NULLS LAST, f.inicio DESC`,
    [liq.farmer_id, liq.farmer_name, liq.created_at])).rows.map((x: { id: string }) => String(x.id));
  const distribucion: Array<{ fomento_id: string; monto: number }> = [];
  let resta = nuevo;
  for (const id of candidatos) {
    if (resta <= 0.005) break;
    const m = round2(Math.min(resta, await saldoAl(id)));
    if (m > 0.005) { distribucion.push({ fomento_id: id, monto: m }); resta = round2(resta - m); }
  }
  if (!distribucion.length) return 0;
  const r = await amortizarFomentosLIFO(client, {
    liquidationId: liq.id, liquidationNumber: liq.liquidation_number, liquidatingAccionistaId: liq.accionista_id,
    farmerId: liq.farmer_id, farmerName: liq.farmer_name, montoDisponible: nuevo, qqLiquidados: qq, distribucion
  });
  await client.query("UPDATE fomento_pagos SET fecha = $2::date WHERE liquidation_id = $1", [liq.id, fecha]);
  await client.query(
    "UPDATE fomentos SET liquidado_at = $2 WHERE status = 'CERRADO_LIQUIDACION' AND id IN (SELECT fomento_id FROM fomento_pagos WHERE liquidation_id = $1)",
    [liq.id, liq.created_at]);
  await client.query("UPDATE fomentos SET inicio = $2::date WHERE origen_liquidation_id = $1", [liq.id, fecha]);
  await client.query("UPDATE fomento_entregas SET fecha = $2::date WHERE fomento_id IN (SELECT id FROM fomentos WHERE origen_liquidation_id = $1)", [liq.id, fecha]);
  // El traspaso a la renovación se calculó con el gasto adm. de hoy: se ajusta para que el fomento cerrado quede en 0 a
  // la fecha de la liquidación (y el fomento nuevo arrastre exactamente eso).
  const traspasos = (await client.query(
    `SELECT fp.id, fp.fomento_id, fp.valor::float AS valor,
            (SELECT n.id FROM fomentos n WHERE n.origen_liquidation_id = $1 AND n.fomento_origen_id = fp.fomento_id LIMIT 1) AS nuevo_id
       FROM fomento_pagos fp WHERE fp.liquidation_id = $1 AND fp.concepto LIKE 'Traspaso a fomento nuevo%'`, [liq.id])).rows as Array<{ id: string; fomento_id: string; valor: number; nuevo_id: string | null }>;
  for (const t of traspasos) {
    const crudo = round2(Number((await client.query(
      `SELECT COALESCE((SELECT SUM(valor) FROM fomento_entregas WHERE fomento_id = $1), 0)
            + COALESCE(fomento_gasto_adm($1, $2::date), 0) - COALESCE((SELECT SUM(valor) FROM fomento_pagos WHERE fomento_id = $1), 0) AS c`,
      [t.fomento_id, fecha])).rows[0].c));
    if (Math.abs(crudo) <= 0.005) continue;
    const valor = round2(t.valor + crudo);
    if (valor <= 0.005) {
      await client.query("DELETE FROM fomento_pagos WHERE id = $1", [t.id]);
      if (t.nuevo_id) {
        await client.query("DELETE FROM fomento_entregas WHERE fomento_id = $1", [t.nuevo_id]);
        await client.query("DELETE FROM fomentos WHERE id = $1", [t.nuevo_id]);
      }
    } else {
      await client.query("UPDATE fomento_pagos SET valor = $2 WHERE id = $1", [t.id, valor]);
      if (t.nuevo_id) {
        await client.query("UPDATE fomento_entregas SET valor = $2 WHERE fomento_id = $1", [t.nuevo_id, valor]);
        await client.query("UPDATE fomentos SET limite_credito = $2 WHERE id = $1", [t.nuevo_id, valor]);
      }
    }
  }
  return r.total_abonado;
}

/** Anticipos: devuelve (de lo último aplicado hacia atrás) o aplica (del anticipo más viejo) la diferencia. */
async function ajustarAnticipos(client: PoolClient, liq: Liq, nuevo: number): Promise<void> {
  const apps = (await client.query(
    "SELECT id, advance_id, amount_applied::float AS monto FROM advance_applications WHERE liquidation_id = $1 ORDER BY created_at DESC, id DESC FOR UPDATE",
    [liq.id])).rows as Array<{ id: string; advance_id: string; monto: number }>;
  const aplicado = round2(apps.reduce((s, a) => s + a.monto, 0));
  if (!distinto(nuevo, aplicado)) return;
  if (nuevo < aplicado) {
    let devolver = round2(aplicado - nuevo);
    for (const a of apps) {
      if (devolver <= 0.005) break;
      const x = round2(Math.min(devolver, a.monto));
      if (x >= a.monto - 0.005) await client.query("DELETE FROM advance_applications WHERE id = $1", [a.id]);
      else await client.query("UPDATE advance_applications SET amount_applied = amount_applied - $2 WHERE id = $1", [a.id, x]);
      await client.query(
        `UPDATE farmer_advances SET balance = balance + $2,
                status = (CASE WHEN balance + $2 >= amount - 0.005 THEN 'CONFIRMED' ELSE 'PARTIAL' END)::document_status
          WHERE id = $1`, [a.advance_id, x]);
      devolver = round2(devolver - x);
    }
    return;
  }
  let falta = round2(nuevo - aplicado);
  const pendientes = (await client.query(
    `SELECT id, balance::float AS balance FROM farmer_advances
      WHERE farmer_id = $1 AND accionista_id = $2 AND status IN ('CONFIRMED', 'PARTIAL') AND balance > 0
      ORDER BY issued_at ASC FOR UPDATE`, [liq.farmer_id, liq.accionista_id])).rows as Array<{ id: string; balance: number }>;
  const hay = round2(pendientes.reduce((s, p) => s + p.balance, 0));
  if (hay < falta - 0.005) {
    throw new ApiError(409, `El agricultor solo tiene $${hay.toFixed(2)} de anticipos pendientes: los anticipos de esta liquidación pueden llegar a $${round2(aplicado + hay).toFixed(2)}.`);
  }
  for (const p of pendientes) {
    if (falta <= 0.005) break;
    const x = round2(Math.min(falta, p.balance));
    const queda = round2(p.balance - x);
    await client.query("UPDATE farmer_advances SET balance = $2, status = $3::document_status WHERE id = $1", [p.id, queda, queda < 0.01 ? "PAID" : "PARTIAL"]);
    await client.query("INSERT INTO advance_applications (advance_id, liquidation_id, amount_applied) VALUES ($1, $2, $3)", [p.id, liq.id, x]);
    falta = round2(falta - x);
  }
}

export async function editarRubrosLiquidacion(client: PoolClient, input: {
  liquidationId: string; accionistaId: string | undefined; datos: RubrosInput; usuario: string | null;
}) {
  const liq = (await client.query(
    `SELECT l.*, f.full_name AS farmer_name FROM liquidations l JOIN farmers f ON f.id = l.farmer_id
      WHERE l.id = $1 AND l.accionista_id = $2 FOR UPDATE OF l`,
    [input.liquidationId, input.accionistaId])).rows[0] as Liq | undefined;
  if (!liq) throw new ApiError(404, "Liquidación no encontrada en esta cuenta.");
  if (liq.status === "CANCELLED") throw new ApiError(409, "Esta liquidación está anulada: no se puede editar.");
  const d = input.datos;
  const bd = liq.discount_breakdown ?? {};
  const antes = {
    flete: round2(Number(bd.flete ?? 0)), cosecha: round2(Number(bd.cosechadora ?? 0)), bascula: round2(Number(bd.bascula ?? 0)),
    fomento: round2(Number(bd.fomento ?? 0)), anticipos: round2(Number(liq.advances_discount ?? 0))
  };
  const precioAntes = Number((liq as Liq & { price_per_quintal?: string }).price_per_quintal ?? 0);
  const cambiaPrecio = d.precio_qq != null && Math.abs(d.precio_qq - precioAntes) > 0.00005;
  if (cambiaPrecio && !(Number(liq.quintals) > 0)) throw new ApiError(409, "Esta liquidación no tiene QQ: no se le puede cambiar el precio.");
  const bruto = cambiaPrecio ? round2(Number(liq.quintals) * d.precio_qq!) : round2(Number(liq.gross_amount));
  if (cambiaPrecio) {
    await client.query("UPDATE liquidations SET price_per_quintal = $2, gross_amount = $3 WHERE id = $1", [liq.id, d.precio_qq, bruto]);
  }
  const pedidos = round2(d.flete + d.cosecha + d.bascula + d.fomento + d.otros + d.anticipos);
  if (pedidos > bruto + 0.005) {
    throw new ApiError(409, `Los descuentos ($${pedidos.toFixed(2)}) pasan del bruto de la liquidación ($${bruto.toFixed(2)}).`);
  }
  // Lo ya pagado al agricultor no se puede deshacer aquí: el neto nuevo no baja de eso.
  const ap = (await client.query(
    "SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_payable WHERE liquidation_id = $1 AND reference_type IS NULL ORDER BY (status <> 'CANCELLED') DESC LIMIT 1 FOR UPDATE",
    [liq.id])).rows[0] as { id: string; amount: number; balance: number } | undefined;
  const yaPagado = ap ? round2(Math.max(0, ap.amount - ap.balance)) : 0;
  const netoPedido = round2(bruto - pedidos);
  if (netoPedido < yaPagado - 0.005) {
    throw new ApiError(409, `Al agricultor ya se le abonaron $${yaPagado.toFixed(2)} y el neto quedaría en $${netoPedido.toFixed(2)}. Reversa ese abono primero.`);
  }

  if (distinto(d.flete, antes.flete)) await ajustarServicio(client, liq, "flete", d.flete, d.flete_destino, d.flete_prestador, input.usuario);
  if (distinto(d.cosecha, antes.cosecha)) await ajustarServicio(client, liq, "cosecha", d.cosecha, d.cosecha_destino, d.cosecha_prestador, input.usuario);
  if (distinto(d.bascula, antes.bascula)) await ajustarBascula(client, liq, d.bascula);
  const fomento = distinto(d.fomento, antes.fomento) ? round2(await ajustarFomento(client, liq, d.fomento)) : antes.fomento;
  await ajustarAnticipos(client, liq, d.anticipos);

  const otros = round2(d.flete + d.cosecha + d.bascula + fomento + d.otros);
  const neto = Math.max(0, round2(bruto - otros - d.anticipos));
  const desglose = { ...bd, flete: d.flete, cosechadora: d.cosecha, bascula: d.bascula, fomento };
  await client.query(
    `UPDATE liquidations SET other_discounts = $2, advances_discount = $3, discount_breakdown = $4::jsonb, net_amount = $5 WHERE id = $1`,
    [liq.id, otros, d.anticipos, JSON.stringify(desglose), neto]);

  // Cuenta por pagar del agricultor: monto = neto nuevo; saldo = neto − lo ya abonado.
  if (ap) {
    await client.query("UPDATE accounts_payable SET amount = $2, balance = $3, status = $4::document_status WHERE id = $1",
      [ap.id, neto, Math.max(0, round2(neto - yaPagado)), estadoCuenta(neto, yaPagado)]);
  } else if (neto > 0.005) {
    await client.query(
      `INSERT INTO accounts_payable (farmer_id, liquidation_id, amount, balance, accionista_id, description, created_at)
       VALUES ($1, $2, $3, $3, $4, $5, $6)`,
      [liq.farmer_id, liq.id, neto, liq.accionista_id, `Pago por compra de arroz a ${liq.farmer_name}`, liq.created_at]);
  }
  return {
    liquidation_number: liq.liquidation_number, neto, saldo: Math.max(0, round2(neto - yaPagado)),
    fomento_no_aplicado: round2(Math.max(0, d.fomento - fomento))
  };
}
