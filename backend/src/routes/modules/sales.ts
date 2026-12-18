import { Router } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { inTransaction } from "../../db/transaction.js";
import { lockInventoryStock } from "../../db/inventory-lock.js";
import { pool } from "../../db/pool.js";
import { asyncRoute } from "../../http/async-route.js";
import { ApiError } from "../../http/error-handler.js";
import { exigirCajaAbiertaDelAccionista, fecharMovimientosDeCaja, fechaValidaDeCaja } from "../../services/caja.js";
import { nextCode } from "../../utils/codes.js";
import { createLotProcessReport } from "../../utils/process-reports.js";
import { round2 } from "../../utils/rice-formulas.js";
import { requireAdmin, type AuthenticatedRequest, requirePermiso } from "../../auth/require-auth.js";
import { consumeInventoryFIFO } from "../../services/inventory-consume.js";
import { resolverClienteVentaDetalle } from "../../services/venta-detalle-personas.js";
import { dinero, notificar } from "../../services/notificaciones.js";
import { cobrarCuentasEnGrupo } from "./receivable.js";
import { buscarCuentaHermana } from "../../services/cuentas-vinculadas.js";
import { cambiarClienteDeVenta } from "../../services/corregir-ingreso.js";
import { registrarAnticipo } from "../../services/anticipo.js";
import { resolveGlobalFarmer } from "./fomentos.js";
import { upsertEstibadaVentaDetalle } from "./cuadrilla.js";

export const salesRouter = Router();

const QQ_TO_LB = 100;

export const saleInputSchema = z.object({
  customer_id: z.string().uuid().optional(),
  cash_register_id: z.string().uuid().optional(),
  payment_method: z.enum(["CASH", "TRANSFER", "CARD", "CHECK", "CREDIT"]).default("CASH"),
  medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
  description: z.string().trim().min(2).max(300).optional(),
  packaging_supply_id: z.string().uuid().optional(),
  presentation: z.string().optional(),
  sack_weight_lb: z.number().positive().default(100),
  created_by: z.string().uuid().optional(),
  items: z.array(z.object({
    product_id: z.string().uuid(),
    warehouse_id: z.string().uuid(),
    lot_id: z.string().uuid().optional(),
    presentation_id: z.string().uuid().optional(),
    quantity: z.number().positive(),
    unit_price: z.number().nonnegative()
  })).min(1)
});

export type SaleInput = z.infer<typeof saleInputSchema>;

/**
 * Crea la venta completa (venta + líneas + salida de inventario + caja o
 * crédito + sacos). Es LA única fuente de esta lógica: la usan la venta
 * directa y el despacho de pedidos, para que ambas hagan exactamente lo mismo.
 * Debe llamarse dentro de una transacción.
 */
export type OpcionesVenta = {
  /**
   * El despacho de un pedido ya trae su cuenta por cobrar creada al tomarlo,
   * así que la venta no debe crear otra: sería cobrar dos veces lo mismo.
   */
  omitirCuentaPorCobrar?: boolean;
  /**
   * El descuento de inventario ya se hizo al CONFIRMAR LA PREPARACIÓN del pedido
   * (salida por venta en bodega). En ese caso el despacho NO debe volver a mover
   * inventario (evita el doble descuento): solo registra la venta, sus líneas y el
   * cobro/caja. Las líneas (sale_items) sí se guardan como registro.
   */
  omitirInventario?: boolean;
  /** Si no alcanza el stock del dueño, la salida igual se hace y queda en negativo (asignar ventas por asignar). */
  permitirNegativo?: boolean;
};

export async function crearVenta(
  client: PoolClient,
  accionistaId: string | undefined,
  body: SaleInput,
  opciones: OpcionesVenta = {}
) {
  // Una venta a crédito sin cliente es una deuda de nadie: no se puede cobrar.
  if (body.payment_method === "CREDIT" && !body.customer_id) {
    throw new ApiError(400, "La venta a crédito necesita un cliente para saber quién debe.");
  }
  return crearVentaInterna(client, accionistaId, body, opciones);
}

salesRouter.post("/", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = saleInputSchema.parse(req.body);

  const result = await inTransaction((client) => crearVenta(client, accionistaId, body));

  res.status(201).json(result);
}));

const retailSaleInputSchema = z.object({
  cash_register_id: z.string().uuid(),
  product_id: z.string().uuid(),
  warehouse_id: z.string().uuid(),
  quantity_qq: z.number().positive().max(100000),
  total_amount: z.number().positive().max(100000000),
  price_per_pound: z.number().positive().max(100000),
  mode: z.enum(["DOLARES", "LIBRA", "QQ"]),
  input_amount: z.number().positive(),
  medio: z.enum(["EFECTIVO", "BANCO"]).optional(),
  // 💵🏦 Pagó una parte en efectivo y otra por transferencia (pedido del dueño 2026-12-02): cuánto fue por el banco.
  // Lo cobrado entra en efectivo y esta parte pasa al banco de la caja (traspaso interno enlazado).
  pago_banco: z.number().positive().max(100000000).optional(),
  // Día de la venta, si no es hoy (la hoja de Caja).
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // «¿De quién es el arroz?»: la caja (casi siempre la Matriz) vende arroz de OTRO socio. La venta y el inventario son
  // de ese socio; el dinero entra a esta caja (COBRO_POR_SOCIO) y esta caja queda debiéndoselo (cobro_por_socio).
  dueno_id: z.string().uuid().optional(),
  // 💵 La plata la recibió el DUEÑO del arroz en persona (pedido del dueño 2026-12-03: «se me fue a CEYRO pero la cobró
  // STALYN»): la venta entra a la caja abierta de ese socio como suya y nadie le debe nada a nadie. Solo de contado.
  cobra_dueno: z.boolean().optional(),
  // 📝 FIADO (pedido del dueño 2026-10-21): cuánto pagó ahora. Sin dato = pagó todo (contado). Si es menos, la venta
  // queda a crédito y lo que falta es Por Cobrar del DUEÑO del arroz a esa persona (lo pagado entra a esta caja).
  pagado: z.number().nonnegative().max(100000000).optional(),
  // 🕒 «Decidir después»: se cobra ahora y al final del día se adjudica a quien tenga el arroz (ver /retail/por-asignar).
  por_asignar: z.boolean().optional(),
  // 🛒 Varios productos para el mismo cliente (2026-10-21). Sin dato = el producto de arriba solo.
  items: z.array(z.object({
    product_id: z.string().uuid(),
    warehouse_id: z.string().uuid(),
    quantity_qq: z.number().positive().max(100000),
    total_amount: z.number().positive().max(100000000),
    product_name: z.string().trim().min(1).max(180)
  })).min(1).max(20).optional(),
  // 🌾 A cuenta de la persona (sin caja): AGRICULTOR = se descuenta de lo que se le debe (o en su próxima liquidación);
  // FOMENTO = se suma a su fomento. Siempre en las cuentas del dueño del arroz.
  a_cuenta: z.enum(["AGRICULTOR", "FOMENTO"]).optional(),
  // 🤝 Socio con el que es el fomento (dueño 2026-12-08: CARLOS MOLINA tiene fomento con ROVINSON pero se lleva arroz
  // de STALYN). Sin dato = primero el del dueño del arroz y si no, el de otro socio.
  fomento_socio_id: z.string().uuid().optional(),
  // 🧺 ¿Quién lo embarcó? (dueño 2026-12-04): CUADRILLA (bastante producto) o ESTIBADOR (poco, por unidades): se le
  // carga la estibada. NADIE / sin dato = el cliente se lo llevó, no se paga estibada.
  embarco: z.enum(["CUADRILLA", "ESTIBADOR", "NADIE"]).optional(),
  estibador: z.string().trim().max(80).optional(),
  // Caja del día: el arroz ya se entregó. Si al dueño no le alcanza, queda en negativo (como «Decidir después»).
  permitir_negativo: z.boolean().optional(),
  product_name: z.string().trim().min(1).max(180),
  buyer: z.object({
    full_name: z.string().trim().min(2).max(180),
    customer_id: z.string().uuid().optional(),
    farmer_id: z.string().uuid().optional(),
    staff_id: z.string().uuid().optional(),
    worker_key: z.string().trim().min(2).max(180).optional()
  })
});

// Mostrador: cliente + venta + salida de inventario + ingreso a Caja quedan en
// UNA transacción. Si algo falla, no queda medio cobro ni doble descuento.
// 🛒 Líneas de una venta detalle (uno o varios productos) con su precio por QQ.
type RetailBody = z.infer<typeof retailSaleInputSchema>;
type LineaDetalle = { product_id: string; warehouse_id: string; quantity_qq: number; total: number; unit_price_qq: number; product_name: string };
function lineasDeVenta(body: RetailBody): LineaDetalle[] {
  const crudas = body.items?.length ? body.items
    : [{ product_id: body.product_id, warehouse_id: body.warehouse_id, quantity_qq: body.quantity_qq, total_amount: body.total_amount, product_name: body.product_name }];
  return crudas.map((l) => ({
    product_id: l.product_id, warehouse_id: l.warehouse_id, quantity_qq: l.quantity_qq, product_name: l.product_name,
    total: round2(l.total_amount), unit_price_qq: Math.round((l.total_amount / l.quantity_qq) * 10000) / 10000
  }));
}
const nombresDe = (ls: LineaDetalle[]) => ls.map((l) => l.product_name).join(" + ");
const itemsDe = (ls: LineaDetalle[]) => ls.map((l) => ({ product_id: l.product_id, warehouse_id: l.warehouse_id, quantity: l.quantity_qq, unit_price: l.unit_price_qq }));

// 📋 Venta detalle cuya plata no entra (toda) a la caja donde se anotó: fiada (lo que pagó al llevarla ya es otra fila),
// a su cuenta, o la cobró el dueño del arroz. Igual se ve en la hoja de esa sesión, sin mover el saldo
// (GET /cash/registers/:id/sin-caja). Pedido del dueño 2026-12-07: «no me aparecen los movimientos de las ventas a detalle».
type VentaEnHoja = "FIADO" | "DUENO" | "AGRICULTOR" | "FOMENTO";
async function verEnHojaDeCaja(client: PoolClient, saleId: string, cajaId: string, tipo: VentaEnHoja, pagadoAlVender: number | null = null) {
  await client.query(
    "UPDATE sales SET caja_origen_id = $2, venta_a_cuenta = $3, pagado_al_vender = $4 WHERE id = $1",
    [saleId, cajaId, tipo, pagadoAlVender]
  );
}

// 🌾 Venta detalle A CUENTA de la persona (sin caja): la venta es del dueño del arroz y queda pagada; el valor se
// carga a la persona en las cuentas de ese dueño: AGRICULTOR → anticipo que se descuenta de lo que se le debe (o de
// su próxima liquidación); FOMENTO → entrega de su fomento.
/** 🌱 El fomento al que se carga una venta detalle: primero el del dueño del arroz (o el socio elegido); si no tiene, el de
 *  otro socio; si no tiene ninguno, se le abre uno con el dueño (o el socio elegido). */
async function buscarOAbrirFomento(client: PoolClient, body: RetailBody, clienteNombre: string, duenoId: string, duenoNombre: string) {
  let fomento: { id: string; farmer_name: string; accionista_id: string; socio: string } | null = null;
  let fomentoNuevo = false;
  const cliente = { full_name: clienteNombre };
    // 🤝 Primero el fomento con el dueño del arroz; si no tiene, el de OTRO socio (pedido del dueño 2026-12-03: VIENTO
  // tiene fomento con ROVINSON y se lleva 1 QQ de arroz de STALYN). Entonces el arroz sale de STALYN, se suma al
  // fomento de ROVINSON y ROVINSON le queda debiendo ese arroz a STALYN (Por Cobrar ↔ Por Pagar entre socios).
  const socioFomento = body.fomento_socio_id
    ? (await client.query("SELECT id, name FROM accionistas WHERE id = $1", [body.fomento_socio_id])).rows[0] as { id: string; name: string } | undefined
    : undefined;
  if (body.fomento_socio_id && !socioFomento) throw new ApiError(400, "El socio del fomento no existe.");
  fomento = (await client.query(
    `SELECT f.id, f.farmer_name, f.accionista_id, a.name AS socio FROM fomentos f JOIN accionistas a ON a.id = f.accionista_id
      WHERE f.status IN ('ACTIVOS', 'APROBADOS') AND f.liquidado_at IS NULL
        AND (($2::uuid IS NOT NULL AND f.farmer_id = $2) OR upper(trim(f.farmer_name)) = upper(trim($3)))
        AND ($4::uuid IS NULL OR f.accionista_id = $4)
      ORDER BY (f.accionista_id = $1) DESC, f.created_at DESC LIMIT 1 FOR UPDATE OF f`,
    [duenoId, body.buyer.farmer_id ?? null, cliente.full_name, socioFomento?.id ?? null]
  )).rows[0] ?? null;
  if (!fomento) {
    // 🌱 Sin fomento todavía (dueño 2026-12-04: «FELIPE SALTO aún no tiene fomento pero va a llevar un arroz de fomento,
    // que se agregue automáticamente»): se le ABRE un fomento con el dueño del arroz y la venta es su primera entrega.
    // Cuadras y demás datos se completan después en Fomentos.
    const persona = await resolveGlobalFarmer(client, body.buyer.farmer_id ?? undefined, cliente.full_name);
    const nuevo = (await client.query(
      `INSERT INTO fomentos (accionista_id, farmer_name, farmer_id, cuadras, inicio, cosecha, renta, status, notes)
       VALUES ($1, $2, $3, 0, COALESCE($4::date, CURRENT_DATE), COALESCE($4::date, CURRENT_DATE) + interval '4 months', 0.07, 'ACTIVOS', $5)
       RETURNING id, farmer_name`,
      [socioFomento?.id ?? duenoId, persona.full_name, persona.id, body.fecha ?? null, "Abierto solo desde Venta detalle (arroz de fomento): completar cuadras y datos"]
    )).rows[0];
    fomento = { id: nuevo.id, farmer_name: nuevo.farmer_name, accionista_id: socioFomento?.id ?? duenoId, socio: socioFomento?.name ?? duenoNombre };
    fomentoNuevo = true;
  }
  return { fomento: fomento!, nuevo: fomentoNuevo };
}

async function ventaDetalleACuenta(client: PoolClient, req: AuthenticatedRequest, body: RetailBody, dueno: string | null, lineas: LineaDetalle[]) {
  const accionistaId = req.accionistaId;
  const duenoId = dueno ?? accionistaId;
  const duenoNombre = (await client.query("SELECT name FROM accionistas WHERE id = $1", [duenoId])).rows[0]?.name ?? "el socio";
  const nombres = nombresDe(lineas);
  const cliente = await resolverClienteVentaDetalle(client, body.buyer, duenoId);
  let destino: { tipo: "AGRICULTOR"; aplicado: number; anticipo: number } | { tipo: "FOMENTO"; fomento: string };
  // Primero se valida a quién se carga (antes de mover inventario).
  let farmerId: string | null = null;
  let fomento: { id: string; farmer_name: string; accionista_id: string; socio: string } | null = null;
  let fomentoNuevo = false;
  if (body.a_cuenta === "AGRICULTOR") {
    farmerId = body.buyer.farmer_id ?? (await client.query(
      "SELECT id FROM farmers WHERE upper(trim(full_name)) = upper(trim($1)) ORDER BY created_at LIMIT 1", [cliente.full_name]
    )).rows[0]?.id ?? null;
    if (!farmerId) throw new ApiError(400, `${cliente.full_name} no está registrado como agricultor: elige su nombre de la lista de agricultores.`);
  } else {
    const f = await buscarOAbrirFomento(client, body, cliente.full_name, duenoId!, duenoNombre);
    fomento = f.fomento; fomentoNuevo = f.nuevo;
  }
  const venta = await crearVenta(client, duenoId, {
    customer_id: cliente.id,
    payment_method: "CASH",
    sack_weight_lb: 100,
    description: `Venta detalle ${nombres} · ${cliente.full_name} (a ${body.a_cuenta === "AGRICULTOR" ? "su cuenta de agricultor" : "su fomento"})`,
    items: itemsDe(lineas)
  }, { permitirNegativo: true }); // venta detalle: el arroz ya se entregó aunque el informe de producción no esté (pedido del dueño 2026-12-03)
  const total = round2(Number(venta.total_amount));
  // 🌱 Sin caja, pero se ve en la hoja de la sesión donde se hizo (pedido del dueño 2026-12-04).
  await verEnHojaDeCaja(client, venta.id, body.cash_register_id, body.a_cuenta === "AGRICULTOR" ? "AGRICULTOR" : "FOMENTO");
  const concepto = `Arroz ${nombres} (venta ${venta.sale_number})`;
  if (farmerId) {
    const { aplicado } = await registrarAnticipo(client, {
      farmerId, accionistaId: duenoId, amount: total, concept: concepto, createdBy: req.user?.id ?? null, aplicarAPagar: true
    });
    destino = { tipo: "AGRICULTOR", aplicado, anticipo: round2(total - aplicado) };
  } else {
    await client.query(
      "INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto) VALUES ($1, COALESCE($4::date, CURRENT_DATE), $2, $3)",
      [fomento!.id, total, concepto, body.fecha ?? null]
    );
    await client.query("UPDATE fomentos SET status = 'ACTIVOS' WHERE id = $1 AND status = 'APROBADOS'", [fomento!.id]);
    destino = { tipo: "FOMENTO", fomento: fomento!.farmer_name };
    if (fomento!.accionista_id !== duenoId) {
      // El socio del fomento le debe el arroz al dueño (par entre socios, se salda como cualquier deuda entre socios).
      const detalle = `${nombres} (venta ${venta.sale_number}) para el fomento de ${fomento!.farmer_name}`;
      await client.query(
        `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [duenoId, venta.id, `${fomento!.socio} se llevó tu arroz ${detalle}`, total]
      );
      await client.query(
        `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [fomento!.accionista_id, venta.id, `Arroz de ${duenoNombre}: ${detalle}`, total]
      );
      await notificar(client, {
        accionistaId: fomento!.accionista_id, tipo: "PAGO",
        titulo: `Arroz de ${duenoNombre} al fomento de ${fomento!.farmer_name}`,
        mensaje: `Se entregó ${nombres} de ${duenoNombre} por ${dinero(total)} y se sumó al fomento de ${fomento!.farmer_name} contigo. Le debes ese valor a ${duenoNombre} (Por Pagar).`,
        monto: total, referenciaTipo: "sales", referenciaId: venta.id
      });
    }
  }
  if (dueno) {
    const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
    await notificar(client, {
      accionistaId: dueno, tipo: "COBRO",
      titulo: `${cajero} vendió arroz tuyo a cuenta`,
      mensaje: `${cajero} entregó ${nombres} a ${cliente.full_name} por ${dinero(total)}: salió de tu inventario y se cargó ${destino.tipo === "AGRICULTOR" ? "a su cuenta de agricultor contigo" : "a su fomento contigo"}.`,
      monto: total, referenciaTipo: "sales", referenciaId: venta.id
    });
  }
  const otroSocio = fomento && fomento.accionista_id !== duenoId ? fomento.socio : null;
  return { ...venta, customer_id: cliente.id, customer_name: cliente.full_name, a_cuenta: { ...destino, total, de: duenoNombre, ...(fomentoNuevo ? { fomento_nuevo: true } : {}), ...(otroSocio ? { fomento_de: otroSocio } : {}) }, ...(dueno ? { dueno: duenoNombre, se_lo_debes: 0 } : {}) };
}

// 📝 Venta detalle FIADA (toda o en parte): la venta es del dueño del arroz (esta caja o el socio elegido) y queda
// a crédito a nombre de la persona; lo que pagó ahora se cobra con el mismo camino de Por Cobrar (si el arroz es de
// otro socio, el dinero entra a esta caja como cobro recibido por él y esta caja se lo debe).
async function ventaDetalleFiada(
  client: PoolClient, req: AuthenticatedRequest, body: RetailBody, dueno: string | null, lineas: LineaDetalle[]
) {
  const nombres = nombresDe(lineas);
  const accionistaId = req.accionistaId;
  await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
  const duenoId = dueno ?? accionistaId;
  const duenoNombre = (await client.query("SELECT name FROM accionistas WHERE id = $1", [duenoId])).rows[0]?.name ?? "el socio";
  const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
  const cliente = await resolverClienteVentaDetalle(client, body.buyer, duenoId);
  const venta = await crearVenta(client, duenoId, {
    customer_id: cliente.id,
    payment_method: "CREDIT",
    sack_weight_lb: 100,
    description: `Venta detalle ${nombres} · ${cliente.full_name} (fiado${dueno ? `, vendió ${cajero}` : ""})`,
    items: itemsDe(lineas)
  }, { permitirNegativo: true });
  const total = round2(Number(venta.total_amount));
  const pagado = round2(Math.min(Number(body.pagado ?? 0), total));
  await verEnHojaDeCaja(client, venta.id, body.cash_register_id, "FIADO", pagado);
  if (pagado > 0.005) {
    // Efectivo o banco del abono (el disparador de caja lo toma de aquí).
    if (body.medio) await client.query("SELECT set_config('app.medio_pago', $1, true)", [body.medio]);
    const cxc = (await client.query("SELECT id FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED' ORDER BY created_at LIMIT 1", [venta.id])).rows[0];
    if (!cxc) throw new ApiError(500, "No se creó la cuenta por cobrar de la venta fiada.");
    await cobrarCuentasEnGrupo(client, { accionistaId: duenoId, user: req.user } as AuthenticatedRequest, {
      receivable_ids: [cxc.id], amount: pagado,
      ...(dueno ? { recibido_por: accionistaId, medio_pago: body.medio ?? "EFECTIVO" } : { cash_register_id: body.cash_register_id }),
      concepto: `Abono al comprar ${nombres}`
    });
  }
  const debe = round2(total - pagado);
  if (dueno) {
    await notificar(client, {
      accionistaId: dueno, tipo: "COBRO",
      titulo: `${cajero} vendió arroz tuyo fiado`,
      mensaje: `${cajero} vendió ${nombres} a ${cliente.full_name} por ${dinero(total)}. Salió de tu inventario; ${cliente.full_name} te debe ${dinero(debe)} (Por Cobrar).` +
        (pagado > 0.005 ? ` Pagó ${dinero(pagado)} que recibió ${cajero} (te lo debe).` : ""),
      monto: total, referenciaTipo: "sales", referenciaId: venta.id
    });
  }
  return {
    ...venta, customer_id: cliente.id, customer_name: cliente.full_name,
    ...(dueno ? { dueno: duenoNombre, se_lo_debes: pagado } : {}),
    credito: { pagado, debe, de: duenoNombre }
  };
}

// 🕒 VENTA DETALLE POR ASIGNAR (pedido del dueño 2026-10-21): se cobra ahora (la plata entra a esta caja) sin decidir
// de quién es el arroz; el inventario NO se descuenta hasta asignarla (POST /retail/por-asignar/asignar).
async function ventaDetallePorAsignar(client: PoolClient, req: AuthenticatedRequest, body: RetailBody, lineas: LineaDetalle[], fiada: boolean) {
  const accionistaId = req.accionistaId;
  await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
  const cliente = await resolverClienteVentaDetalle(client, body.buyer, accionistaId);
  const caja = (await client.query("SELECT tipo FROM cash_registers WHERE id = $1", [body.cash_register_id])).rows[0];
  const medio = caja?.tipo === "BANCO" ? "BANCO" : caja?.tipo === "MIXTO" ? (body.medio ?? "EFECTIVO") : "EFECTIVO";
  const totalVenta = round2(lineas.reduce((t, l) => t + l.total, 0));
  // 📝 Fiada (2026-10-22): lo pagado se reparte entre los productos según su valor (la última línea lleva el resto).
  // 🌱 A su fomento (dueño 2026-12-09): no entra plata; cada producto se entrega al fomento ya, el arroz se asigna después.
  const aFomento = body.a_cuenta === "FOMENTO";
  const fomento = aFomento
    ? (await buscarOAbrirFomento(client, body, cliente.full_name, accionistaId!, (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz"))
    : null;
  let porRepartir = aFomento ? 0 : fiada ? round2(Math.min(Number(body.pagado ?? 0), totalVenta)) : totalVenta;
  // Una fila (y un ingreso, si pagó algo) por producto: cada uno se puede asignar a un dueño distinto.
  const ids: string[] = [];
  let total = 0;
  for (const [i, l] of lineas.entries()) {
    const pagadoLinea = aFomento ? 0 : !fiada ? l.total
      : i === lineas.length - 1 ? porRepartir : round2(Math.min(porRepartir, (Number(body.pagado ?? 0) * l.total) / totalVenta));
    porRepartir = round2(porRepartir - pagadoLinea);
    const id = (await client.query(
      `INSERT INTO ventas_detalle_por_asignar (accionista_id, cash_register_id, product_id, warehouse_id, product_name, quantity_qq, unit_price_qq, total, libras, customer_id, customer_name, created_by, pagado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [accionistaId, body.cash_register_id, l.product_id, l.warehouse_id, l.product_name, l.quantity_qq, l.unit_price_qq, l.total,
       round2(l.quantity_qq * QQ_TO_LB), cliente.id, cliente.full_name, req.user?.id ?? null, aFomento ? 0 : fiada ? pagadoLinea : null]
    )).rows[0].id as string;
    if (fomento) {
      const ent = (await client.query(
        "INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto) VALUES ($1, COALESCE($4::date, CURRENT_DATE), $2, $3) RETURNING id",
        [fomento.fomento.id, l.total, `Arroz ${l.product_name} (venta detalle, el dueño del arroz se asigna al cierre)`, body.fecha ?? null]
      )).rows[0].id as string;
      await client.query("UPDATE fomentos SET status = 'ACTIVOS' WHERE id = $1 AND status = 'APROBADOS'", [fomento.fomento.id]);
      await client.query("UPDATE ventas_detalle_por_asignar SET fomento_id = $2, fomento_entrega_id = $3 WHERE id = $1", [id, fomento.fomento.id, ent]);
    }
    if (pagadoLinea > 0.005) {
      const mov = (await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio, created_by)
         VALUES ($1, 'INCOME', 'VENTA_DETALLE_POR_ASIGNAR', 'venta_detalle_por_asignar', $2, $3, $4, $5, $6) RETURNING id`,
        [body.cash_register_id, id, pagadoLinea,
         `Venta detalle por asignar: ${l.product_name} · ${cliente.full_name}${fiada ? ` (abono; debe ${dinero(round2(l.total - pagadoLinea))})` : ""}`, medio, req.user?.id ?? null]
      )).rows[0].id as string;
      await client.query("UPDATE ventas_detalle_por_asignar SET cash_movement_id = $2 WHERE id = $1", [id, mov]);
    }
    ids.push(id);
    total = round2(total + l.total);
  }
  const pagado = fiada ? round2(Math.min(Number(body.pagado ?? 0), totalVenta)) : totalVenta;
  return {
    id: ids[0], ids, total_amount: total, customer_id: cliente.id, customer_name: cliente.full_name, por_asignar: true,
    ...(fomento ? { a_cuenta: { tipo: "FOMENTO" as const, fomento: fomento.fomento.farmer_name, total, de: fomento.fomento.socio, ...(fomento.nuevo ? { fomento_nuevo: true } : {}) } } : {}),
    ...(fiada && !fomento ? { credito: { pagado, debe: round2(total - pagado), de: "quien se le asigne el arroz" } } : {})
  };
}

// Ventas por asignar de esta caja + cuánto arroz tiene cada accionista de esos productos (para decidir a quién).
salesRouter.get("/retail/por-asignar", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const ventas = (await pool.query(
    `SELECT v.id, v.product_id, v.warehouse_id, v.product_name, v.quantity_qq::float AS qq, v.libras::float AS libras, v.total::float AS total,
            v.customer_name, v.created_at, v.pagado::float AS pagado, (v.cash_movement_id IS NOT NULL) AS en_caja
       FROM ventas_detalle_por_asignar v
       LEFT JOIN cash_movements m ON m.id = v.cash_movement_id
      WHERE v.accionista_id = $1 AND v.asignado_at IS NULL AND v.anulado_at IS NULL AND (m.id IS NULL OR m.reversed_at IS NULL)
      ORDER BY v.created_at`,
    [accionistaId]
  )).rows;
  const productos = [...new Set(ventas.map((v) => `${v.product_id}|${v.warehouse_id}`))];
  const stock: Array<{ product_id: string; warehouse_id: string; accionista_id: string; qq: number }> = [];
  for (const k of productos) {
    const [productId, warehouseId] = k.split("|");
    const r = (await pool.query(
      `SELECT a.id AS accionista_id, COALESCE(SUM(m.quantity), 0)::float AS qq
         FROM accionistas a
         LEFT JOIN inventory_movements m ON m.accionista_id = a.id AND m.product_id = $1 AND m.warehouse_id = $2 AND m.ownership = 'OWNED'
        WHERE a.is_active = true AND a.tipo IN ('MATRIZ', 'SOCIO')
        GROUP BY a.id`,
      [productId, warehouseId]
    )).rows as Array<{ accionista_id: string; qq: number }>;
    for (const x of r) stock.push({ product_id: productId, warehouse_id: warehouseId, accionista_id: x.accionista_id, qq: round2(Number(x.qq)) });
  }
  res.json({ ventas, stock });
}));

// Adjudicar ventas por asignar a un dueño: nace la venta suya (sale de SU inventario; si no le alcanza, no se asigna)
// y el ingreso de caja pasa a VENTA (si es de esta caja) o a COBRO_POR_SOCIO con su deuda: esta caja se lo debe.
salesRouter.post("/retail/por-asignar/asignar", asyncRoute(async (req, res) => {
  const r = req as AuthenticatedRequest;
  const accionistaId = r.accionistaId;
  const body = z.object({ ids: z.array(z.string().uuid()).min(1).max(300), dueno_id: z.string().uuid() }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const dueno = (await client.query("SELECT id, name, tipo FROM accionistas WHERE id = $1 AND is_active = true", [body.dueno_id])).rows[0];
    if (!dueno) throw new ApiError(404, "Ese dueño no existe o está inactivo.");
    const esPropia = dueno.id === accionistaId;
    const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
    const filas = (await client.query(
      `SELECT v.*, m.reversed_at FROM ventas_detalle_por_asignar v LEFT JOIN cash_movements m ON m.id = v.cash_movement_id
        WHERE v.id = ANY($1::uuid[]) AND v.accionista_id = $2 ORDER BY v.created_at FOR UPDATE OF v`,
      [body.ids, accionistaId]
    )).rows;
    if (filas.length !== new Set(body.ids).size) throw new ApiError(404, "Alguna venta no existe o es de otra caja. Refresca la pantalla.");
    let total = 0;
    let cobrado = 0;
    let fiado = 0;
    for (const v of filas) {
      if (v.asignado_at || v.anulado_at || v.reversed_at) throw new ApiError(409, "Alguna venta ya se asignó o se anuló. Refresca la pantalla.");
      const fecha = new Date(v.created_at).toLocaleDateString("es-EC", { timeZone: "America/Guayaquil" });
      // 📝 Fiada: la venta del dueño nace A CRÉDITO a nombre del cliente y lo que pagó (ya en la caja) se le abona.
      const deFomento = !!v.fomento_entrega_id;
      const esFiada = !deFomento && v.pagado != null && Number(v.pagado) < Number(v.total) - 0.005;
      let venta;
      try {
        venta = await crearVenta(client, dueno.id, {
          customer_id: v.customer_id,
          payment_method: esFiada ? "CREDIT" : "CASH",
          sack_weight_lb: 100,
          description: `Venta detalle ${v.product_name} · ${v.customer_name ?? "cliente"} (del ${fecha}${deFomento ? ", a su fomento" : esFiada ? ", fiado" : ""}${esPropia || deFomento ? "" : `, cobró ${cajero}`})`,
          items: [{ product_id: v.product_id, warehouse_id: v.warehouse_id, quantity: Number(v.quantity_qq), unit_price: Number(v.unit_price_qq) }]
        }, { permitirNegativo: true }); // el arroz ya se entregó: si al dueño no le alcanza, queda en negativo (pedido del dueño 2026-11-10)
      } catch (e) {
        if (e instanceof ApiError && e.statusCode === 409) {
          throw new ApiError(409, `${dueno.name} no tiene suficiente ${v.product_name} para esta venta (${round2(Number(v.quantity_qq))} QQ): elige otro dueño. (${e.message})`);
        }
        throw e;
      }
      // La venta y su salida de inventario son del día en que se entregó, no del día en que se decidió de quién era
      // (2026-11-23). Si ese mes del dueño ya está cerrado, quedan hoy.
      await client.query(
        `WITH abierto AS (
           SELECT 1 WHERE NOT EXISTS (
             SELECT 1 FROM cierres_mes c WHERE c.accionista_id = $3 AND c.anulado_at IS NULL
                AND make_date(c.anio, c.mes, 1) = date_trunc('month', $2::timestamptz AT TIME ZONE 'America/Guayaquil')::date)),
         venta AS (UPDATE sales SET created_at = $2 WHERE id = $1 AND created_at = now() AND EXISTS (SELECT 1 FROM abierto))
         UPDATE inventory_movements SET created_at = $2
          WHERE reference_type = 'sales' AND reference_id = $1 AND created_at = now() AND EXISTS (SELECT 1 FROM abierto)`,
        [venta.id, v.created_at, dueno.id]
      );
      if (deFomento) {
        // 🌱 Ya se entregó al fomento al vender: el arroz sale del dueño; si el fomento es de otro socio, ese socio se lo debe.
        await verEnHojaDeCaja(client, venta.id, v.cash_register_id, "FOMENTO");
        const fo = (await client.query(
          "SELECT f.farmer_name, f.accionista_id, a.name AS socio FROM fomentos f JOIN accionistas a ON a.id = f.accionista_id WHERE f.id = $1", [v.fomento_id]
        )).rows[0] as { farmer_name: string; accionista_id: string; socio: string } | undefined;
        await client.query("UPDATE fomento_entregas SET concepto = $2 WHERE id = $1",
          [v.fomento_entrega_id, `Arroz ${v.product_name} (venta ${venta.sale_number})`]);
        if (fo && fo.accionista_id !== dueno.id) {
          const detalle = `${v.product_name} (venta ${venta.sale_number}) para el fomento de ${fo.farmer_name}`;
          await client.query(
            `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
             VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
            [dueno.id, venta.id, `${fo.socio} se llevó tu arroz ${detalle}`, round2(Number(v.total))]
          );
          await client.query(
            `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
             VALUES ($1, 'compra_producto_socio', $2, $3, $4, $4, 'CONFIRMED')`,
            [fo.accionista_id, venta.id, `Arroz de ${dueno.name}: ${detalle}`, round2(Number(v.total))]
          );
        }
        await client.query(
          "UPDATE ventas_detalle_por_asignar SET asignado_a = $2, sale_id = $3, asignado_at = now(), asignado_by = $4 WHERE id = $1",
          [v.id, dueno.id, venta.id, r.user?.id ?? null]
        );
        total = round2(total + Number(v.total));
        continue;
      }
      const monto = esFiada ? round2(Number(v.pagado)) : round2(Number(v.total));
      if (esFiada) {
        fiado = round2(fiado + Number(v.total) - monto);
        // Lo que quedó debiendo se sigue viendo en la hoja de la caja donde se anotó.
        await verEnHojaDeCaja(client, venta.id, v.cash_register_id, "FIADO", monto);
        if (monto > 0.005 && v.cash_movement_id) {
          // El abono ya entró a la caja: se aplica a la cuenta nueva como un cobro de Por Cobrar (con su desglose,
          // así anularlo en Caja la devuelve a deber).
          const cxc = (await client.query(
            "SELECT id, amount FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED' ORDER BY created_at LIMIT 1 FOR UPDATE", [venta.id]
          )).rows[0];
          if (!cxc) throw new ApiError(500, "No se creó la cuenta por cobrar de la venta fiada.");
          const saldo = round2(Number(cxc.amount) - monto);
          await client.query("UPDATE accounts_receivable SET balance = $2, status = $3 WHERE id = $1", [cxc.id, saldo, saldo < 0.01 ? "PAID" : "PARTIAL"]);
          await client.query(
            "INSERT INTO cash_movement_cuentas (cash_movement_id, tabla, cuenta_id, monto) VALUES ($1, 'accounts_receivable', $2, $3)",
            [v.cash_movement_id, cxc.id, monto]
          );
          await client.query(
            `UPDATE cash_movements SET category = $2, reference_type = 'accounts_receivable', reference_id = $3, description = $4 WHERE id = $1`,
            [v.cash_movement_id, esPropia ? "COBRO_CREDITO" : "COBRO_POR_SOCIO", cxc.id,
             esPropia ? `Abono venta detalle fiada: ${v.product_name} · ${v.customer_name ?? "cliente"}`
               : `Abono de ${v.customer_name ?? "cliente"} para ${dueno.name}: ${v.product_name} (se lo debes)`]
          );
        }
      } else {
        await client.query(
          `UPDATE cash_movements SET category = $2, reference_type = 'sales', reference_id = $3, description = $4 WHERE id = $1`,
          [v.cash_movement_id, esPropia ? "VENTA" : "COBRO_POR_SOCIO", venta.id,
           esPropia ? `Venta detalle ${v.product_name} · ${v.customer_name ?? "cliente"}` : `Venta detalle de ${dueno.name}: ${v.product_name} · ${v.customer_name ?? "cliente"} (se lo debes)`]
        );
      }
      if (!esPropia && monto > 0.005 && v.cash_movement_id) {
        await client.query(
          `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
           VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
          [dueno.id, v.cash_movement_id, `${cajero} cobró tu venta detalle: ${v.product_name} · ${v.customer_name ?? "cliente"}`, monto]
        );
        await client.query(
          `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
           VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
          [accionistaId, v.cash_movement_id, `Cobraste una venta detalle de ${dueno.name}: ${v.product_name} · ${v.customer_name ?? "cliente"}`, monto]
        );
      }
      await client.query(
        "UPDATE ventas_detalle_por_asignar SET asignado_a = $2, sale_id = $3, asignado_at = now(), asignado_by = $4 WHERE id = $1",
        [v.id, dueno.id, venta.id, r.user?.id ?? null]
      );
      total = round2(total + Number(v.total));
      cobrado = round2(cobrado + monto);
    }
    if (!esPropia) {
      await notificar(client, {
        accionistaId: dueno.id, tipo: "PAGO",
        titulo: `${cajero} te asignó ventas al detalle`,
        mensaje: `${cajero} te asignó ${filas.length} venta(s) al detalle por ${dinero(total)}. Salieron de tu inventario` +
          (cobrado > 0.005 ? ` y ${cajero} te debe lo que cobró, ${dinero(cobrado)} (Por Cobrar)` : "") +
          (fiado > 0.005 ? `. Quedaron fiados ${dinero(fiado)}: los clientes te los deben a ti (Por Cobrar)` : "") + ".",
        monto: total, referenciaTipo: "ventas_detalle_por_asignar", referenciaId: filas[0].id
      });
    }
    return { asignadas: filas.length, total, dueno: dueno.name, se_lo_debes: esPropia ? 0 : cobrado, fiado };
  });
  res.json(out);
}));

// Anular una venta por asignar que no tiene ingreso en Caja (fiada sin abono). Las que sí cobraron algo se anulan en
// Caja (el ingreso), como cualquier movimiento. Solo administrador.
salesRouter.post("/retail/por-asignar/:id/corregir", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = z.object({
    product_id: z.string().uuid(),
    product_name: z.string().trim().min(1).max(120),
    libras: z.number().positive().max(1_000_000)
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const p = (await client.query("SELECT id FROM products WHERE id = $1 AND is_active = true", [body.product_id])).rows[0];
    if (!p) throw new ApiError(404, "Ese producto no existe o está desactivado.");
    const v = (await client.query(
      `SELECT id, product_name, total::float AS total, cash_movement_id FROM ventas_detalle_por_asignar
        WHERE id = $1 AND accionista_id = $2 AND asignado_at IS NULL AND anulado_at IS NULL FOR UPDATE`,
      [req.params.id, accionistaId]
    )).rows[0] as { id: string; product_name: string; total: number; cash_movement_id: string | null } | undefined;
    if (!v) throw new ApiError(409, "Esa venta ya se asignó o se anuló: ya no se corrige aquí.");
    const qq = Math.round(body.libras / 100 * 10000) / 10000;
    await client.query(
      `UPDATE ventas_detalle_por_asignar SET product_id = $2, product_name = $3, libras = $4, quantity_qq = $5,
              unit_price_qq = CASE WHEN $5::numeric > 0 THEN ROUND(total / $5::numeric, 4) ELSE unit_price_qq END
        WHERE id = $1`,
      [v.id, body.product_id, body.product_name, body.libras, qq]
    );
    if (v.cash_movement_id && v.product_name !== body.product_name) {
      await client.query(
        "UPDATE cash_movements SET description = REPLACE(description, $2, $3) WHERE id = $1",
        [v.cash_movement_id, `: ${v.product_name} ·`, `: ${body.product_name} ·`]
      );
    }
    return { ok: true, antes: v.product_name, ahora: body.product_name, qq };
  });
  res.json(out);
}));

salesRouter.post("/retail/por-asignar/:id/anular", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const v = (await pool.query(
    `UPDATE ventas_detalle_por_asignar SET anulado_at = now()
      WHERE id = $1 AND accionista_id = $2 AND asignado_at IS NULL AND anulado_at IS NULL AND cash_movement_id IS NULL RETURNING id, fomento_entrega_id`,
    [req.params.id, accionistaId]
  )).rows[0];
  if (!v) throw new ApiError(409, "Esa venta ya se asignó, ya se anuló o cobró algo: si cobró, anula su ingreso en Caja.");
  // 🌱 Si se cargó al fomento, la entrega se quita.
  if (v.fomento_entrega_id) await pool.query("DELETE FROM fomento_entregas WHERE id = $1", [v.fomento_entrega_id]);
  res.json({ ok: true });
}));

salesRouter.post("/retail", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const body = retailSaleInputSchema.parse(req.body);
  const dueno = body.dueno_id && body.dueno_id !== accionistaId ? body.dueno_id : null;
  const lineas = lineasDeVenta(body);
  const totalVenta = round2(lineas.reduce((t, l) => t + l.total, 0));
  const aCredito = !body.a_cuenta && body.pagado != null && round2(body.pagado) < totalVenta - 0.005;
  if (aCredito && /consumidor\s*final/i.test(body.buyer.full_name)) {
    throw new ApiError(400, "Para fiar escribe el nombre de la persona que queda debiendo (no «Consumidor final»).");
  }
  if (body.por_asignar && (dueno || body.a_cuenta === "AGRICULTOR")) {
    throw new ApiError(400, "«Decidir después» no se carga a la cuenta de agricultor: para eso elige de quién es el arroz.");
  }
  if (body.cobra_dueno && (!dueno || body.a_cuenta || body.por_asignar || aCredito)) {
    throw new ApiError(400, "«La recibió el dueño» es solo para una venta de contado de arroz de otro socio.");
  }
  const pagoBanco = round2(Number(body.pago_banco ?? 0));
  if (pagoBanco > 0) {
    if (body.a_cuenta) throw new ApiError(400, "Una venta a su cuenta no entra a la caja: no lleva transferencia.");
    const cobradoAhora = aCredito ? round2(Number(body.pagado ?? 0)) : totalVenta;
    if (pagoBanco > cobradoAhora + 0.005) {
      throw new ApiError(400, `La transferencia (${dinero(pagoBanco)}) no puede ser más de lo que paga ahora (${dinero(cobradoAhora)}).`);
    }
    body.medio = "EFECTIVO"; // todo entra primero en efectivo; luego la parte del banco pasa al banco
  }
  const result = await inTransaction(async (client) => {
    // La caja donde entra la plata: esta, o la del dueño del arroz si la recibió él.
    const cajaCobro = body.cobra_dueno && dueno ? await cajaAbiertaDelSocio(client, req as AuthenticatedRequest, dueno) : body.cash_register_id;
    const fechaVenta = await fechaValidaDeCaja(client, cajaCobro, body.fecha);
    if (pagoBanco > 0) await prepararCajaParaTransferencia(client, cajaCobro);
    const hecha = await ventaDetalleSegunPago(client, cajaCobro);
    if (body.embarco === "CUADRILLA" || body.embarco === "ESTIBADOR") {
      if (body.embarco === "ESTIBADOR" && !body.estibador?.trim()) throw new ApiError(400, "¿Qué estibador lo embarcó? Escribe su nombre.");
      await upsertEstibadaVentaDetalle(client, {
        sale_id: hecha.id, ref: String((hecha as { sale_number?: string }).sale_number ?? "detalle"), customer_name: body.buyer.full_name,
        quantity_qq: round2(lineas.reduce((t, l) => t + Number(l.quantity_qq), 0)), work_date: fechaVenta ?? null,
        worker: body.embarco === "ESTIBADOR" ? body.estibador ?? null : null, created_by: (req as AuthenticatedRequest).user?.id ?? null,
        accionista_id: dueno ?? accionistaId
      });
    }
    if (pagoBanco > 0) await pasarParteAlBanco(client, cajaCobro, pagoBanco, hecha, req as AuthenticatedRequest);
    // Otro día: el dinero, la venta y su salida de inventario quedan en ese día.
    if (fechaVenta) {
      await fecharMovimientosDeCaja(client, cajaCobro, fechaVenta);
      const dia = "($2::date + (now() AT TIME ZONE 'America/Guayaquil')::time) AT TIME ZONE 'America/Guayaquil'";
      await client.query(`UPDATE sales SET created_at = ${dia} WHERE id = $1 AND created_at = now()`, [hecha.id, fechaVenta]);
      await client.query(`UPDATE inventory_movements SET created_at = ${dia} WHERE reference_type = 'sales' AND reference_id = $1 AND created_at = now()`, [hecha.id, fechaVenta]);
      await client.query(`UPDATE ventas_detalle_por_asignar SET created_at = ${dia} WHERE cash_register_id = $1 AND created_at = now()`, [body.cash_register_id, fechaVenta]);
    }
    return hecha;
  });
  res.status(201).json(result);

  async function ventaDetalleSegunPago(client: PoolClient, cajaCobro: string) {
    if (body.por_asignar) return await ventaDetallePorAsignar(client, req as AuthenticatedRequest, body, lineas, aCredito);
    if (body.a_cuenta) return await ventaDetalleACuenta(client, req as AuthenticatedRequest, body, dueno, lineas);
    if (aCredito) return await ventaDetalleFiada(client, req as AuthenticatedRequest, body, dueno, lineas);
    const nombres = nombresDe(lineas);
    if (dueno && body.cobra_dueno) {
      // 💵 La recibió el dueño: venta normal suya, en su caja. Esta caja no cobra ni queda debiendo.
      const socio = (await client.query("SELECT id, name FROM accionistas WHERE id = $1", [dueno])).rows[0];
      const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
      const caja = (await client.query("SELECT tipo FROM cash_registers WHERE id = $1", [cajaCobro])).rows[0];
      const medio = caja?.tipo === "BANCO" ? "BANCO" : caja?.tipo === "MIXTO" ? (body.medio ?? "EFECTIVO") : "EFECTIVO";
      const cliente = await resolverClienteVentaDetalle(client, body.buyer, dueno);
      const venta = await crearVenta(client, dueno, {
        customer_id: cliente.id,
        cash_register_id: cajaCobro,
        payment_method: medio === "BANCO" ? "TRANSFER" : "CASH",
        sack_weight_lb: 100,
        medio,
        description: `Venta detalle ${nombres} · ${cliente.full_name} (la plata la recibió ${socio?.name ?? "el dueño"}; la anotó ${cajero})`,
        items: itemsDe(lineas)
      }, { permitirNegativo: true });
      // En la hoja de esta caja también, sin plata: entró a la caja del dueño.
      await verEnHojaDeCaja(client, venta.id, body.cash_register_id, "DUENO");
      await notificar(client, {
        accionistaId: dueno, tipo: "PAGO",
        titulo: `${cajero} anotó una venta tuya`,
        mensaje: `${cajero} anotó la venta de ${nombres} a ${cliente.full_name} por ${dinero(Number(venta.total_amount))}: la plata la recibiste tú y entró a tu caja.`,
        monto: Number(venta.total_amount), referenciaTipo: "sales", referenciaId: venta.id
      });
      return { ...venta, customer_id: cliente.id, customer_name: cliente.full_name, dueno: socio?.name, cobro_dueno: true };
    }
    if (dueno) {
      await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
      const socio = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [dueno])).rows[0];
      if (!socio) throw new ApiError(404, "El socio dueño del arroz no existe o está inactivo.");
      const cajero = (await client.query("SELECT name FROM accionistas WHERE id = $1", [accionistaId])).rows[0]?.name ?? "la Matriz";
      const cliente = await resolverClienteVentaDetalle(client, body.buyer, dueno);
      // La venta y la salida de inventario son del DUEÑO (sin caja suya: el dinero no entró a su caja).
      const venta = await crearVenta(client, dueno, {
        customer_id: cliente.id,
        payment_method: "CASH",
        sack_weight_lb: 100,
        description: `Venta detalle ${nombres} · ${cliente.full_name} (cobró ${cajero})`,
        items: itemsDe(lineas)
      }, { permitirNegativo: true });
      const total = round2(Number(venta.total_amount));
      const caja = (await client.query("SELECT tipo FROM cash_registers WHERE id = $1", [body.cash_register_id])).rows[0];
      const medio = caja?.tipo === "BANCO" ? "BANCO" : caja?.tipo === "MIXTO" ? (body.medio ?? "EFECTIVO") : "EFECTIVO";
      const mov = await client.query(
        `INSERT INTO cash_movements (cash_register_id, movement, category, reference_type, reference_id, amount, description, medio)
         VALUES ($1, 'INCOME', 'COBRO_POR_SOCIO', 'sales', $2, $3, $4, $5) RETURNING id`,
        [body.cash_register_id, venta.id, total, `Venta detalle de ${socio.name}: ${nombres} · ${cliente.full_name} (se lo debes)`, medio]
      );
      const movId = mov.rows[0].id;
      await client.query(
        `INSERT INTO accounts_receivable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [dueno, movId, `${cajero} cobró tu venta detalle: ${nombres} · ${cliente.full_name}`, total]
      );
      await client.query(
        `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
         VALUES ($1, 'cobro_por_socio', $2, $3, $4, $4, 'CONFIRMED')`,
        [accionistaId, movId, `Cobraste una venta detalle de ${socio.name}: ${nombres} · ${cliente.full_name}`, total]
      );
      await notificar(client, {
        accionistaId: dueno, tipo: "PAGO",
        titulo: `${cajero} vendió arroz tuyo`,
        mensaje: `${cajero} vendió ${nombres} a ${cliente.full_name} por ${dinero(total)}. Salió de tu inventario y ${cajero} te lo debe (Por Cobrar).`,
        monto: total, referenciaTipo: "sales", referenciaId: venta.id
      });
      return { ...venta, customer_id: cliente.id, customer_name: cliente.full_name, dueno: socio.name, se_lo_debes: total };
    }
    const cliente = await resolverClienteVentaDetalle(client, body.buyer, accionistaId);
    const venta = await crearVenta(client, accionistaId, {
      customer_id: cliente.id,
      cash_register_id: body.cash_register_id,
      payment_method: body.medio === "BANCO" ? "TRANSFER" : "CASH",
      sack_weight_lb: 100,
      medio: body.medio,
      description: `Venta detalle ${nombres} · ${cliente.full_name}`,
      items: itemsDe(lineas)
    }, { permitirNegativo: true });
    return { ...venta, customer_id: cliente.id, customer_name: cliente.full_name };
  }
}));

// 💵 Caja abierta del socio dueño del arroz, cuando la plata la recibió él (el que anota necesita acceso a su cuenta).
async function cajaAbiertaDelSocio(client: PoolClient, req: AuthenticatedRequest, socioId: string): Promise<string> {
  const socio = (await client.query("SELECT id, name FROM accionistas WHERE id = $1 AND is_active = true", [socioId])).rows[0];
  if (!socio) throw new ApiError(404, "El socio dueño del arroz no existe o está inactivo.");
  if (req.user?.role_name !== "ADMINISTRADOR") {
    const acceso = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [req.user?.id ?? null, socioId]);
    if (!acceso.rowCount) throw new ApiError(403, `No tienes acceso a la caja de ${socio.name}: elige «Entró a esta caja» o pide al administrador.`);
  }
  const caja = (await client.query(
    "SELECT id FROM cash_registers WHERE accionista_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1", [socioId]
  )).rows[0];
  if (!caja) throw new ApiError(409, `${socio.name} no tiene la caja abierta: ábrela para anotar la plata que recibió.`);
  return String(caja.id);
}

// 💵🏦 Pago repartido: la caja tiene que llevar efectivo y banco. Una caja solo de efectivo pasa a mixta (como cuando
// entra un cobro por transferencia); una caja solo de banco no recibe efectivo.
async function prepararCajaParaTransferencia(client: PoolClient, cashRegisterId: string) {
  const caja = (await client.query("SELECT tipo FROM cash_registers WHERE id = $1 FOR UPDATE", [cashRegisterId])).rows[0];
  if (!caja) throw new ApiError(404, "Caja no disponible.");
  if (caja.tipo === "BANCO") throw new ApiError(400, "Esta caja es solo de banco: no recibe la parte en efectivo.");
  if (caja.tipo === "EFECTIVO") {
    await client.query("UPDATE cash_movements SET medio = 'EFECTIVO' WHERE cash_register_id = $1 AND medio IS NULL", [cashRegisterId]);
    await client.query(
      `UPDATE cash_registers SET tipo = 'MIXTO', opening_balance_cash = COALESCE(opening_balance_cash, opening_balance, 0),
              opening_balance_bank = COALESCE(opening_balance_bank, 0) WHERE id = $1`, [cashRegisterId]);
  }
}

// La parte que llegó por transferencia sale del efectivo y entra al banco de la misma caja (dos líneas enlazadas, como
// «Depósito del efectivo al banco»: anular una anula las dos). El total de la caja no cambia.
async function pasarParteAlBanco(
  client: PoolClient, cashRegisterId: string, monto: number,
  hecha: { sale_number?: string; customer_name?: string }, req: AuthenticatedRequest
) {
  const txt = `Parte por transferencia de la venta detalle${hecha.sale_number ? ` ${hecha.sale_number}` : ""} · ${hecha.customer_name ?? "cliente"}`;
  const sale = (await client.query(
    `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, created_by)
     VALUES ($1, 'EXPENSE', 'TRASPASO_INTERNO', $2, $3, 'EFECTIVO', 'traspaso_interno', $4) RETURNING id`,
    [cashRegisterId, monto, txt, req.user?.id ?? null]
  )).rows[0];
  await client.query(
    `INSERT INTO cash_movements (cash_register_id, movement, category, amount, description, medio, reference_type, reference_id, created_by)
     VALUES ($1, 'INCOME', 'TRASPASO_INTERNO', $2, $3, 'BANCO', 'traspaso_interno', $4, $5)`,
    [cashRegisterId, monto, txt, sale.id, req.user?.id ?? null]
  );
}

async function crearVentaInterna(
  client: PoolClient,
  accionistaId: string | undefined,
  body: SaleInput,
  opciones: OpcionesVenta = {}
) {
  {
    if (body.payment_method !== "CREDIT" && body.cash_register_id) {
      await exigirCajaAbiertaDelAccionista(client, body.cash_register_id, accionistaId);
    }
    // Tomar todos los candados en orden estable evita interbloqueos cuando dos
    // ventas incluyen los mismos productos en distinto orden.
    const stockScopes = [...new Map(body.items.map((item) => {
      const key = `${item.product_id}:${item.warehouse_id}`;
      return [key, item] as const;
    })).entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [, item] of stockScopes) {
      await lockInventoryStock(client, {
        productId: item.product_id,
        warehouseId: item.warehouse_id,
        accionistaId,
        ownership: "OWNED"
      });
    }

    const total = round2(body.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0));
    const sale = await client.query(
      `INSERT INTO sales (sale_number, customer_id, cash_register_id, total_amount, payment_status, sale_status, created_by, accionista_id)
       VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', $6, $7)
       RETURNING *`,
      [nextCode("VEN"), body.customer_id, body.cash_register_id, total, body.payment_method === "CREDIT" ? "CONFIRMED" : "PAID", body.created_by, accionistaId]
    );

    for (const item of body.items) {
      // Si hay presentation_id, obtener el peso en lb y convertir quantity a QQ
      let quantityQQ = item.quantity;
      if (item.presentation_id) {
        const presentation = await client.query(
          `SELECT weight_lb FROM product_presentations WHERE id = $1`,
          [item.presentation_id]
        );
        if (presentation.rows[0]) {
          const weightLb = Number(presentation.rows[0].weight_lb);
          quantityQQ = round2((item.quantity * weightLb) / 100); // Convertir a QQ
        }
      }

      const itemTotal = round2(item.quantity * item.unit_price);
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, lot_id, warehouse_id, quantity, unit_price, total)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [sale.rows[0].id, item.product_id, item.lot_id, item.warehouse_id, quantityQQ, item.unit_price, itemTotal]
      );
      // Salida de inventario. Se OMITE si ya se descontó en la preparación.
      if (!opciones.omitirInventario) {
        await consumeInventoryFIFO(client, {
          productId: item.product_id,
          warehouseId: item.warehouse_id,
          accionistaId,
          quantity: quantityQQ,
          referenceType: "sales",
          referenceId: sale.rows[0].id,
          createdBy: body.created_by,
          preferredLotId: item.lot_id ?? null,
          permitirNegativo: opciones.permitirNegativo
        });
      }

      if (item.lot_id) {
        await createLotProcessReport(client, {
          lotId: item.lot_id,
          stage: "VENTA",
          title: `Venta ${sale.rows[0].sale_number}`,
          referenceType: "sales",
          referenceId: sale.rows[0].id,
          data: {
            sale_number: sale.rows[0].sale_number,
            product_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.unit_price,
            total: itemTotal,
            payment_method: body.payment_method
          },
          createdBy: body.created_by
        });
      }
    }

    if (body.payment_method === "CREDIT" && !opciones.omitirCuentaPorCobrar) {
      await client.query(
        `INSERT INTO accounts_receivable (customer_id, sale_id, amount, balance, accionista_id)
         VALUES ($1, $2, $3, $3, $4)`,
       [body.customer_id, sale.rows[0].id, total, accionistaId]
      );
    } else if (body.payment_method !== "CREDIT" && body.cash_register_id) {
      await client.query(
        `INSERT INTO cash_movements
         (cash_register_id, movement, category, reference_type, reference_id, amount, description, created_by, medio)
         VALUES ($1, 'INCOME', 'VENTA', 'sales', $2, $3, $4, $5, $6)`,
        [body.cash_register_id, sale.rows[0].id, total, body.description || `Venta ${sale.rows[0].sale_number}`, body.created_by, body.medio]
      );
    }

    const totalSoldPounds = body.items.reduce((sum, item) => sum + item.quantity * QQ_TO_LB, 0);
    const sacksUsed = body.packaging_supply_id ? Math.ceil(totalSoldPounds / body.sack_weight_lb) : 0;
    let packagingAlert: null | {
      insumoId: string;
      nombre: string;
      stockActual: number;
      nivelCritico: number;
      isCritical: boolean;
    } = null;

    if (body.packaging_supply_id && sacksUsed > 0) {
      const supply = await client.query(
        "SELECT * FROM insumos WHERE id = $1 FOR UPDATE",
        [body.packaging_supply_id]
      );
      if (!supply.rowCount) throw new ApiError(404, "Bodega de sacos no encontrada");

      const stock = Number(supply.rows[0].stock_actual);
      if (stock < sacksUsed) {
        throw new ApiError(409, `Stock insuficiente de ${supply.rows[0].nombre}`);
      }

      const nextStock = stock - sacksUsed;
      const updatedSupply = await client.query(
        `UPDATE insumos
         SET stock_actual = $2, updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [body.packaging_supply_id, nextStock]
      );
      await client.query(
        `INSERT INTO insumo_movements
         (insumo_id, movement, quantity, reference_type, reference_id, notes, created_by)
         VALUES ($1, 'CONSUMPTION', $2, 'sales', $3, $4, $5)`,
        [
          body.packaging_supply_id,
          -sacksUsed,
          sale.rows[0].id,
          `Consumo automatico de sacos por pedido ${sale.rows[0].sale_number}${body.presentation ? ` (${body.presentation})` : ""}`,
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

    return {
      ...sale.rows[0],
      sacks_used: sacksUsed,
      packaging_alert: packagingAlert
    };
  }
}

// 📊 HISTORIAL DE VENTAS de TODOS los socios a los que el usuario tiene acceso (el administrador ve todos),
// con sus líneas (producto, saco/presentación, QQ), los sacos que se descontaron, el cobro de la Matriz por
// sacos (con su detalle por tramo), el flete y la forma de pago. Solo lectura.
salesRouter.get("/historial", asyncRoute(async (req, res) => {
  const user = (req as AuthenticatedRequest).user;
  const desde = typeof req.query.desde === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.desde) ? req.query.desde : null;
  const hasta = typeof req.query.hasta === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.hasta) ? req.query.hasta : null;
  const esAdmin = user?.role_name === "ADMINISTRADOR";
  const result = await pool.query(
    `SELECT s.id, s.sale_number, s.created_at, s.total_amount::float AS total_amount, s.sale_status,
            s.accionista_id, a.name AS accionista_name, a.tipo AS accionista_tipo,
            c.full_name AS customer_name,
            CASE WHEN ar.id IS NULL OR ar.status = 'CANCELLED' THEN s.payment_status::text
                 WHEN ar.balance <= 0.005 THEN 'PAID'
                 WHEN ar.balance + 0.005 < ar.amount THEN 'PARTIAL'
                 ELSE 'PENDING' END AS payment_status,
            ar.balance::float AS saldo_pendiente,
            o.id AS order_id, o.order_number, o.guia_number, o.payment_method AS forma_pago_pedido,
            o.flete_monto::float AS flete_monto, fa.nombre AS flete_activo_nombre,
            (SELECT cm.medio FROM cash_movements cm WHERE cm.reference_type = 'sales' AND cm.reference_id = s.id ORDER BY cm.created_at LIMIT 1) AS medio_cobro,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'producto', p.name, 'product_id', i.product_id, 'presentacion', i.presentation_name, 'qq', i.quantity::float,
                       'precio', i.unit_price::float, 'total', i.total::float,
                       'saco_propio', sk.tipo) ORDER BY i.id)
                FROM sales_order_items i JOIN products p ON p.id = i.product_id
                LEFT JOIN sack_inventory sk ON sk.id = i.sack_id
               WHERE i.order_id = o.id
            ), (
              SELECT json_agg(json_build_object('producto', p.name, 'product_id', si.product_id, 'presentacion', NULL, 'qq', si.quantity::float,
                       'precio', si.unit_price::float, 'total', si.total::float, 'saco_propio', NULL))
                FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = s.id
            ), '[]'::json) AS items,
            COALESCE((
              SELECT json_agg(x ORDER BY x.tipo) FROM (
                SELECT sk.tipo, sk.accionista_id IS NULL AS de_matriz,
                       SUM(CASE WHEN sm.movement = 'SALIDA' THEN sm.cantidad ELSE -sm.cantidad END)::float AS sacos
                  FROM sack_movements sm JOIN sack_inventory sk ON sk.id = sm.sack_id
                 WHERE o.id IS NOT NULL AND sm.ref_order = o.id
                 GROUP BY sk.tipo, sk.accionista_id
                HAVING SUM(CASE WHEN sm.movement = 'SALIDA' THEN sm.cantidad ELSE -sm.cantidad END) <> 0
              ) x
            ), '[]'::json) AS sacos,
            (SELECT json_build_object('monto', mpc.monto::float, 'detalle', mpc.detalle, 'estado', mpc.status)
               FROM matriz_packaging_charges mpc WHERE o.id IS NOT NULL AND mpc.order_id = o.id
              ORDER BY mpc.created_at DESC LIMIT 1) AS cargo_sacos
       FROM sales s
       JOIN accionistas a ON a.id = s.accionista_id
       LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN sales_orders o ON o.sale_id = s.id
       LEFT JOIN campo_activos fa ON fa.id = o.flete_activo_id
       LEFT JOIN LATERAL (
         SELECT x.id, x.status, x.amount, x.balance FROM accounts_receivable x
          WHERE x.sale_id = s.id ORDER BY x.created_at DESC LIMIT 1
       ) ar ON true
      WHERE ($1::boolean OR s.accionista_id IN (SELECT ua.accionista_id FROM user_accionistas ua WHERE ua.user_id = $2))
        AND ($3::date IS NULL OR (s.created_at AT TIME ZONE 'America/Guayaquil')::date >= $3::date)
        AND ($4::date IS NULL OR (s.created_at AT TIME ZONE 'America/Guayaquil')::date <= $4::date)
      ORDER BY s.created_at DESC
      LIMIT 5000`,
    [esAdmin, user?.id ?? null, desde, hasta]
  );
  res.json(result.rows);
}));

// ✏️ CORREGIR EL PRECIO DE UNA VENTA (pedido del dueño 2026-12-03: «esta venta fue mal ingresado el precio»). Con la clave
// para corregir: cambia el precio por QQ de un producto en la venta y en su pedido, y lo que debe el cliente sube o baja
// en la misma diferencia. No mueve caja ni inventario. Si ya se cobró más que el nuevo total, no se deja (se anula el cobro).
// 🤝 Una venta a otro socio también movió el inventario, la deuda y quizá la caja del que compró: no se corrige por partes.
const VENTA_SOCIO_SE_REHACE = "Es una venta a otro socio: para cambiar producto, cantidad, precio o a quién, anúlala y hazla de nuevo en Caja › Venta detalle › 🤝 A otro socio.";

salesRouter.post("/:id/corregir-precio", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const saleId = z.string().uuid().parse(req.params.id);
  const body = z.object({
    // quantity (QQ): también la cantidad, si se ingresó mal (dueño 2026-12-08: «eran 0.25, no 0.23»).
    precios: z.array(z.object({ product_id: z.string().uuid(), unit_price: z.number().positive().max(100000), quantity: z.number().positive().max(100000).optional() })).min(1).max(20)
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const v = (await client.query(
      `SELECT s.id, s.sale_number, s.total_amount::float AS total, s.sale_status, s.accionista_id, s.customer_id, c.full_name AS cliente, s.venta_a_cuenta
         FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = $1 FOR UPDATE OF s`, [saleId]
    )).rows[0];
    if (!v) throw new ApiError(404, "Esa venta no existe.");
    if (v.sale_status === "CANCELLED") throw new ApiError(409, "Esa venta está anulada.");
    if (v.venta_a_cuenta === "SOCIO") throw new ApiError(409, VENTA_SOCIO_SE_REHACE);
    if (auth.user?.role_name !== "ADMINISTRADOR") {
      const acceso = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [auth.user?.id ?? null, v.accionista_id]);
      if (!acceso.rowCount) throw new ApiError(403, "No tienes acceso a las ventas de ese socio.");
    }
    const orden = (await client.query("SELECT id FROM sales_orders WHERE sale_id = $1 LIMIT 1", [saleId])).rows[0];
    const cambiosCantidad: string[] = [];
    for (const p of body.precios) {
      if (p.quantity === undefined) continue;
      const items = (await client.query(
        `SELECT si.id, si.quantity::float AS qq, si.warehouse_id, si.lot_id, pr.name FROM sale_items si JOIN products pr ON pr.id = si.product_id
          WHERE si.sale_id = $1 AND si.product_id = $2 FOR UPDATE OF si`, [saleId, p.product_id]
      )).rows;
      if (items.length !== 1) throw new ApiError(400, "Ese producto va en varias líneas de la venta: para cambiar la cantidad anúlala y hazla de nuevo.");
      const it = items[0];
      const nueva = Math.round(p.quantity * 1000) / 1000;
      if (Math.abs(nueva - it.qq) < 0.0005) continue;
      if (orden) throw new ApiError(409, "Esta venta salió de un pedido: la cantidad se corrige en el pedido (o anulando el despacho), no aquí.");
      // El inventario: se deshace la salida de este producto y se saca de nuevo con la cantidad correcta, el mismo día.
      const dia = (await client.query(
        `DELETE FROM inventory_movements WHERE reference_type = 'sales' AND reference_id = $1 AND movement = 'OUT' AND product_id = $2
         RETURNING created_at`, [saleId, p.product_id]
      )).rows[0]?.created_at ?? null;
      await consumeInventoryFIFO(client, {
        productId: p.product_id, warehouseId: it.warehouse_id, accionistaId: v.accionista_id, quantity: nueva,
        referenceType: "sales", referenceId: saleId, createdBy: auth.user?.id, preferredLotId: it.lot_id ?? null, permitirNegativo: true
      });
      if (dia) {
        await client.query("UPDATE inventory_movements SET created_at = $3 WHERE reference_type = 'sales' AND reference_id = $1 AND product_id = $2 AND created_at = now()",
          [saleId, p.product_id, dia]);
      }
      await client.query("UPDATE sale_items SET quantity = $2 WHERE id = $1", [it.id, nueva]);
      cambiosCantidad.push(`${it.name} ${it.qq} → ${nueva} QQ`);
    }
    for (const p of body.precios) {
      const u = await client.query(
        "UPDATE sale_items SET unit_price = $3, total = round(quantity * $3::numeric, 2) WHERE sale_id = $1 AND product_id = $2", [saleId, p.product_id, p.unit_price]);
      if (!u.rowCount) throw new ApiError(400, "Ese producto no está en la venta. Refresca la pantalla.");
      if (orden) {
        await client.query("UPDATE sales_order_items SET unit_price = $3, total = round(quantity * $3::numeric, 2) WHERE order_id = $1 AND product_id = $2",
          [orden.id, p.product_id, p.unit_price]);
      }
    }
    const nuevo = round2(Number((await client.query("SELECT COALESCE(SUM(total), 0)::float AS t FROM sale_items WHERE sale_id = $1", [saleId])).rows[0].t));
    const delta = round2(nuevo - v.total);
    if (cambiosCantidad.length) {
      res.locals.auditResumen = `Corrigió la venta ${v.sale_number}: ${cambiosCantidad.join(", ")} · total ${dinero(v.total)} → ${dinero(nuevo)}`;
    }
    if (Math.abs(delta) < 0.005) return { venta: v.sale_number, antes: v.total, ahora: nuevo, diferencia: 0, cantidades: cambiosCantidad };
    await client.query("UPDATE sales SET total_amount = $2 WHERE id = $1", [saleId, nuevo]);
    if (orden) await client.query("UPDATE sales_orders SET total_amount = (SELECT COALESCE(SUM(total), 0) FROM sales_order_items WHERE order_id = $1) WHERE id = $1", [orden.id]);
    const nota = ` · ✏️ ${cambiosCantidad.length ? `cantidad (${cambiosCantidad.join(", ")}) y precio` : "precio"} corregido el ${new Date().toLocaleDateString("es-EC", { timeZone: "America/Guayaquil" })}: ${dinero(v.total)} → ${dinero(nuevo)}`;
    const ar = (await client.query(
      `SELECT id, amount::float AS amount, balance::float AS balance FROM accounts_receivable
        WHERE sale_id = $1 AND status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [saleId]
    )).rows[0];
    let cuenta: string | null = null;
    if (ar) {
      if (await buscarCuentaHermana(client, "receivable", ar.id)) {
        throw new ApiError(409, "Lo que debe esta venta está cruzado con otro socio: corrígela anulándola y haciéndola de nuevo.");
      }
      const saldo = round2(ar.balance + delta);
      if (saldo < -0.005) {
        throw new ApiError(409, `Ya se cobraron ${dinero(round2(ar.amount - ar.balance))}: el nuevo total (${dinero(nuevo)}) no puede ser menos. Anula primero el cobro.`);
      }
      const monto = round2(ar.amount + delta);
      await client.query(
        `UPDATE accounts_receivable SET amount = $2, balance = $3, description = COALESCE(description, '') || $5,
                status = (CASE WHEN $3 < 0.01 THEN 'PAID' WHEN $3 >= $4 - 0.005 THEN 'CONFIRMED' ELSE 'PARTIAL' END)::document_status
          WHERE id = $1`, [ar.id, monto, Math.max(0, saldo), monto, nota]);
      await client.query(`UPDATE sales SET payment_status = $2::document_status WHERE id = $1`, [saleId, saldo < 0.01 ? "PAID" : "CONFIRMED"]);
      cuenta = ar.id;
    } else if (delta > 0) {
      // De contado: la diferencia queda Por Cobrar al cliente (no hay a quién cobrarle si es consumidor final).
      if (!v.customer_id || /consumidor\s*final/i.test(String(v.cliente ?? ""))) {
        throw new ApiError(409, "Esta venta fue de contado a consumidor final: la diferencia no tiene a quién cobrarse. Anúlala y hazla de nuevo.");
      }
      cuenta = (await client.query(
        `INSERT INTO accounts_receivable (customer_id, sale_id, reference_type, reference_id, description, amount, balance, status, accionista_id)
         VALUES ($1, $2, 'correccion_precio', $2, $3, $4, $4, 'CONFIRMED', $5) RETURNING id`,
        [v.customer_id, saleId, `Venta ${v.sale_number} — ${v.cliente}: falta cobrar por precio corregido${nota}`, delta, v.accionista_id]
      )).rows[0].id;
    } else {
      throw new ApiError(409, "Esta venta ya se cobró completa: para bajarle el precio hay que devolver plata. Anula el cobro (o la venta) y hazla de nuevo.");
    }
    return { venta: v.sale_number, antes: v.total, ahora: nuevo, diferencia: delta, cuenta, cantidades: cambiosCantidad };
  });
  res.json(out);
}));

// ✏️ CAMBIAR EL CLIENTE de una venta detalle (pedido del dueño 2026-12-07: LENI y LENIN eran la misma persona). Con la
// clave para corregir: la venta, lo que debe y los textos que lo nombran pasan a la persona correcta (services/corregir-ingreso.ts).
salesRouter.post("/:id/cambiar-cliente", requirePermiso("ANULAR"), asyncRoute(async (req, res) => {
  const auth = req as AuthenticatedRequest;
  const saleId = z.string().uuid().parse(req.params.id);
  const body = z.object({
    comprador: z.object({
      full_name: z.string().trim().min(2).max(180),
      customer_id: z.string().uuid().optional(),
      farmer_id: z.string().uuid().optional(),
      staff_id: z.string().uuid().optional(),
      worker_key: z.string().trim().min(2).max(180).optional()
    })
  }).parse(req.body);
  const out = await inTransaction(async (client) => {
    const tipo = (await client.query("SELECT venta_a_cuenta FROM sales WHERE id = $1", [saleId])).rows[0]?.venta_a_cuenta;
    if (tipo === "SOCIO") throw new ApiError(409, VENTA_SOCIO_SE_REHACE);
    return cambiarClienteDeVenta(client, {
      saleId, comprador: body.comprador,
      quien: { userId: auth.user?.id ?? null, esAdmin: auth.user?.role_name === "ADMINISTRADOR", accionistaId: auth.accionistaId }
    });
  });
  res.locals.auditResumen = `Cambió el cliente de la venta ${out.venta}: ${out.antes ?? "—"} → ${out.ahora}${out.quitado_del_directorio ? ` (${out.antes} se quitó del directorio)` : ""}`;
  res.json(out);
}));

// GET todas las ventas con detalles de cliente
salesRouter.get("/", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const result = await pool.query(`
    SELECT s.*,
           -- Estado de pago REAL: el de su cuenta por cobrar (a crédito pasa a Parcial / Pagado con los abonos).
           CASE WHEN ar.id IS NULL OR ar.status = 'CANCELLED' THEN s.payment_status::text
                WHEN ar.balance <= 0.005 THEN 'PAID'
                WHEN ar.balance + 0.005 < ar.amount THEN 'PARTIAL'
                ELSE 'PENDING' END AS payment_status,
           ar.balance::float AS saldo_pendiente,
           c.full_name AS customer_name,
           c.phone AS customer_phone,
           COUNT(si.id) AS items_count,
           COALESCE(SUM(si.total), 0) AS items_total
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN sale_items si ON si.sale_id = s.id
    LEFT JOIN LATERAL (
      SELECT a.id, a.status, a.amount, a.balance FROM accounts_receivable a
       WHERE a.sale_id = s.id ORDER BY a.created_at DESC LIMIT 1
    ) ar ON true
    WHERE s.accionista_id = $1
    GROUP BY s.id, c.full_name, c.phone, ar.id, ar.status, ar.amount, ar.balance
    ORDER BY s.created_at DESC
    LIMIT 500
  `, [accionistaId]);
  res.json(result.rows);
}));

// GET detalle de una venta con items
salesRouter.get("/:id", asyncRoute(async (req, res) => {
  const accionistaId = (req as AuthenticatedRequest).accionistaId;
  const sale = await pool.query(`
    SELECT s.*, c.full_name AS customer_name, c.phone AS customer_phone
    FROM sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    WHERE s.id = $1 AND s.accionista_id = $2
  `, [req.params.id, accionistaId]);

  if (!sale.rows[0]) { res.status(404).json({ error: "Venta no encontrada" }); return; }

  const items = await pool.query(`
    SELECT si.*, p.name AS product_name
    FROM sale_items si
    JOIN products p ON p.id = si.product_id
    WHERE si.sale_id = $1
  `, [req.params.id]);

  res.json({ ...sale.rows[0], items: items.rows });
}));
