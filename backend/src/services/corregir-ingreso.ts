// ✏️ CORREGIR UN INGRESO MAL HECHO sin anularlo (pedido del dueño 2026-12-07: «en los movimientos de la caja ¿se podría
// ser editable por algún ingreso mal hecho?», a raíz de LENI y LENIN: la misma persona quedó como dos clientes).
//   · Cliente de una venta detalle (cobrada, fiada o la que cobró el dueño): la venta, lo que debe (Por Cobrar) y los textos
//     que lo nombran pasan a la persona correcta. Si el cliente equivocado quedó sin nada y era solo un nombre escrito al
//     vuelo, se quita del directorio para que no lo vuelvan a elegir.
//   · Detalle (texto) de cualquier ingreso.
//   · Monto de un ingreso suelto (no viene de una venta, cobro ni otro registro) mientras su caja sigue abierta.
// Todo con la «🔒 Clave para corregir», como anular. Lo que no se puede corregir aquí se sigue anulando y haciendo de nuevo.
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { buscarCuentaHermana } from "./cuentas-vinculadas.js";
import { dinero } from "./notificaciones.js";
import { resolverClienteVentaDetalle, type CompradorVentaDetalle } from "./venta-detalle-personas.js";

const comoPalabra = (nombre: string) => new RegExp(
  `(?<![\\p{L}\\p{N}])${nombre.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}])`, "giu");

/**
 * Cambia un nombre por otro en un texto, solo como palabra completa («LENI» no toca «LENIN»). Los nombres de `proteger`
 * (los socios: «OPERACION STALYN») no se tocan aunque contengan el nombre viejo. Lógica pura.
 */
export function cambiarNombreEnTexto(texto: string, viejo: string, nuevo: string, proteger: string[] = []): string {
  if (viejo.trim().length < 2 || !texto) return texto;
  const guardados: string[] = [];
  let t = texto;
  const tapar = proteger.filter((x) => x.trim().length >= 2 && comoPalabra(viejo).test(x)).sort((a, b) => b.length - a.length);
  for (const n of tapar) t = t.replace(comoPalabra(n), (x) => `\u0000${guardados.push(x) - 1}\u0000`);
  t = t.replace(comoPalabra(viejo), () => nuevo);
  return t.replace(/\u0000(\d+)\u0000/g, (_x, i: string) => guardados[Number(i)]);
}

export type IngresoParaMonto = {
  movement: string; reference_type: string | null; reversal_of: string | null; reversed_at: string | Date | null;
  renglon_id: string | null; es_fondo: boolean | null; por_cuenta_de: string | null;
};

/** Por qué no se puede cambiar el monto de este ingreso (null = sí se puede). Lógica pura. */
export function porQueNoCambiaElMonto(m: IngresoParaMonto, cajaAbierta: boolean, ligadoACuentas: boolean): string | null {
  if (m.reference_type) return "Este ingreso viene de otro registro (una venta, un cobro, un fomento…): para cambiar el monto anúlalo y hazlo de nuevo.";
  if (m.renglon_id) return "Este ingreso se escribió en la 📒 Hoja del día: para cambiar el monto anula ese renglón y escríbelo bien.";
  if (m.es_fondo || m.por_cuenta_de || ligadoACuentas) return "Este ingreso está ligado a una cuenta o a un socio: para cambiar el monto anúlalo y hazlo de nuevo.";
  if (!cajaAbierta) return "La caja de ese ingreso ya se cerró: el monto ya no se cambia. Anúlalo y regístralo bien en la caja de hoy.";
  return null;
}

export type QuienCorrige = { userId: string | null; esAdmin: boolean; accionistaId: string | undefined };

/** Corrige el detalle y/o el monto de un INGRESO de la caja del accionista activo, sin crear otro movimiento. */
export async function corregirIngresoDeCaja(
  client: PoolClient,
  o: { id: string; accionistaId: string | undefined; descripcion?: string; monto?: number; hoy: string }
) {
  const m = (await client.query(
    `SELECT cm.id, cm.movement, cm.category, cm.amount::float AS amount, cm.description, cm.reference_type, cm.reversal_of,
            cm.reversed_at, cm.renglon_id, cm.es_fondo, cm.por_cuenta_de, cr.status AS caja_status
       FROM cash_movements cm JOIN cash_registers cr ON cr.id = cm.cash_register_id
      WHERE cm.id = $1 AND cr.accionista_id = $2
      FOR UPDATE OF cm`,
    [o.id, o.accionistaId ?? null]
  )).rows[0];
  if (!m) throw new ApiError(404, "Ese movimiento no es de esta caja. Refresca la hoja.");
  if (m.movement !== "INCOME") throw new ApiError(400, "Aquí solo se corrigen ingresos.");
  if (m.reversal_of) throw new ApiError(400, "Esa fila es una anulación: no se corrige.");
  if (m.reversed_at) throw new ApiError(409, "Ese ingreso ya está anulado.");

  const antes = { descripcion: m.description as string | null, monto: Number(m.amount) };
  let descripcion = o.descripcion !== undefined ? o.descripcion.trim().replace(/\s+/g, " ") : (m.description ?? "");
  let monto = antes.monto;
  if (o.monto !== undefined && Math.abs(round2(o.monto) - antes.monto) >= 0.005) {
    const ligado = (await client.query("SELECT 1 FROM cash_movement_cuentas WHERE cash_movement_id = $1 LIMIT 1", [m.id])).rowCount;
    const motivo = porQueNoCambiaElMonto(m, m.caja_status === "OPEN", !!ligado);
    if (motivo) throw new ApiError(409, motivo);
    monto = round2(o.monto);
    descripcion = `${descripcion} · ✏️ monto corregido el ${o.hoy.split("-").reverse().join("/")}: ${dinero(antes.monto)} → ${dinero(monto)}`;
  }
  if (descripcion === (antes.descripcion ?? "") && monto === antes.monto) throw new ApiError(400, "No cambiaste nada.");
  if (descripcion.length < 2) throw new ApiError(400, "Escribe el detalle del ingreso.");
  await client.query("UPDATE cash_movements SET description = $2, amount = $3 WHERE id = $1", [m.id, descripcion.slice(0, 500), monto]);
  return { id: m.id as string, antes, ahora: { descripcion, monto } };
}

/** Si el cliente quedó sin nada que lo nombre y era solo un nombre escrito al vuelo, se quita del directorio. */
export async function quitarClienteSinUso(client: PoolClient, customerId: string): Promise<boolean> {
  const c = (await client.query(
    `SELECT id FROM customers
      WHERE id = $1 AND customer_type = 'RETAIL' AND identification IS NULL AND COALESCE(btrim(phone), '') = ''
        AND COALESCE(btrim(address), '') = '' AND descuento_qq IS NULL`,
    [customerId]
  )).rows[0];
  if (!c) return false;
  // Todas las tablas que apuntan a clientes (también las que se agreguen después): con una sola fila, se queda.
  const enlaces = (await client.query(
    `SELECT k.conrelid::regclass::text AS tabla, quote_ident(a.attname) AS col
       FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE k.contype = 'f' AND k.confrelid = 'customers'::regclass`
  )).rows as Array<{ tabla: string; col: string }>;
  for (const e of enlaces) {
    if ((await client.query(`SELECT 1 FROM ${e.tabla} WHERE ${e.col} = $1 LIMIT 1`, [customerId])).rowCount) return false;
  }
  await client.query("DELETE FROM customers WHERE id = $1", [customerId]);
  return true;
}

/** Pasa una venta detalle (y lo que debe por ella) a la persona correcta. */
export async function cambiarClienteDeVenta(
  client: PoolClient,
  o: { saleId: string; comprador: CompradorVentaDetalle; quien: QuienCorrige }
) {
  const v = (await client.query(
    `SELECT s.id, s.sale_number, s.sale_status, s.accionista_id, s.customer_id, s.venta_a_cuenta, c.full_name AS cliente,
            EXISTS (SELECT 1 FROM cash_registers cr WHERE cr.id IN (s.caja_origen_id, s.cash_register_id) AND cr.accionista_id = $2) AS de_esta_caja
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.id = $1 FOR UPDATE OF s`,
    [o.saleId, o.quien.accionistaId ?? null]
  )).rows[0];
  if (!v) throw new ApiError(404, "Esa venta no existe.");
  if (v.sale_status === "CANCELLED") throw new ApiError(409, "Esa venta está anulada.");
  if (!o.quien.esAdmin && !v.de_esta_caja) {
    const acceso = await client.query("SELECT 1 FROM user_accionistas WHERE user_id = $1 AND accionista_id = $2", [o.quien.userId, v.accionista_id]);
    if (!acceso.rowCount) throw new ApiError(403, "No tienes acceso a las ventas de ese socio.");
  }
  if (v.venta_a_cuenta === "AGRICULTOR" || v.venta_a_cuenta === "FOMENTO") {
    throw new ApiError(409, "Esta venta se cargó a la cuenta de agricultor o al fomento de la persona: anúlala y hazla de nuevo con la persona correcta.");
  }
  if ((await client.query("SELECT 1 FROM sales_orders WHERE sale_id = $1 LIMIT 1", [v.id])).rowCount) {
    throw new ApiError(409, "Esta venta salió de un pedido: aquí solo se corrige el cliente de las ventas detalle.");
  }
  const nuevo = await resolverClienteVentaDetalle(client, o.comprador, v.accionista_id);
  if (nuevo.id === v.customer_id) throw new ApiError(400, `La venta ya está a nombre de ${nuevo.full_name}.`);

  const cuentas = (await client.query(
    "SELECT id FROM accounts_receivable WHERE sale_id = $1 AND status <> 'CANCELLED' FOR UPDATE", [v.id]
  )).rows.map((r) => r.id as string);
  if (cuentas.length && /consumidor\s*final/i.test(nuevo.full_name)) {
    throw new ApiError(409, "Esta venta quedó debiendo: necesita a quién cobrarle. Elige a la persona.");
  }
  for (const id of cuentas) {
    if (await buscarCuentaHermana(client, "receivable", id)) {
      throw new ApiError(409, "Lo que debe esta venta está cruzado con otro socio: anúlala y hazla de nuevo.");
    }
  }
  await client.query("UPDATE sales SET customer_id = $2 WHERE id = $1", [v.id, nuevo.id]);
  if (cuentas.length) await client.query("UPDATE accounts_receivable SET customer_id = $2 WHERE id = ANY($1::uuid[])", [cuentas, nuevo.id]);
  await client.query("UPDATE ventas_detalle_por_asignar SET customer_id = $2, customer_name = $3 WHERE sale_id = $1", [v.id, nuevo.id, nuevo.full_name]);

  // Los textos que la nombran: el cobro en caja, los abonos y lo que una caja le debe a la otra por esa venta.
  let textos = 0;
  if (v.cliente) {
    const movs = (await client.query(
      `SELECT id, description FROM cash_movements
        WHERE (reference_type = 'sales' AND reference_id = $1)
           OR (reference_type = 'accounts_receivable' AND reference_id = ANY($2::uuid[]))
           OR id IN (SELECT cash_movement_id FROM cash_movement_cuentas WHERE cuenta_id = ANY($2::uuid[]))
        FOR UPDATE`,
      [v.id, cuentas]
    )).rows as Array<{ id: string; description: string | null }>;
    const refs = [v.id, ...movs.map((x) => x.id)];
    const filas: Array<{ tabla: string; id: string; description: string | null }> = [
      ...movs.map((x) => ({ tabla: "cash_movements", ...x })),
      ...(await client.query(
        `SELECT 'accounts_receivable' AS tabla, id, description FROM accounts_receivable WHERE sale_id = $1 OR reference_id = ANY($2::uuid[])
         UNION ALL SELECT 'accounts_payable', id, description FROM accounts_payable WHERE reference_id = ANY($2::uuid[])`,
        [v.id, refs]
      )).rows
    ];
    const socios = (await client.query("SELECT name FROM accionistas")).rows.map((r) => String(r.name ?? ""));
    for (const f of filas) {
      if (!f.description) continue;
      const texto = cambiarNombreEnTexto(f.description, v.cliente, nuevo.full_name, socios);
      if (texto === f.description) continue;
      const tabla = f.tabla === "cash_movements" ? "cash_movements" : f.tabla === "accounts_payable" ? "accounts_payable" : "accounts_receivable";
      await client.query(`UPDATE ${tabla} SET description = $2 WHERE id = $1`, [f.id, texto]);
      textos++;
    }
  }
  const quitado = v.customer_id ? await quitarClienteSinUso(client, v.customer_id) : false;
  return {
    venta: v.sale_number as string, antes: (v.cliente ?? null) as string | null, ahora: nuevo.full_name,
    cuentas: cuentas.length, textos, quitado_del_directorio: quitado
  };
}
