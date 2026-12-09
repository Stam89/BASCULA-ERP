// 🧪 Stock de insumos de fomento por NOMBRE (dueño 2026-12-09): líquidos e insumos que un socio compra con su plata
// personal (p. ej. «Rovinson Insumo Personal») para entregar como fomento.
//  · COMPRA: suma al stock de cada producto y crea UNA Por Pagar a favor del proveedor (el que puso la plata), del socio
//    activo, sin tocar caja ni banco.
//  · ENTREGA a un fomento: resta del stock, valida que alcance y se carga al agricultor como una entrega del fomento (por
//    el precio de cada producto). No crea deuda nueva: ya se debe desde la compra. Si se borra la entrega en el fomento,
//    su salida se borra con ella (ON DELETE CASCADE) y el stock vuelve solo.
//  · AJUSTE: conteo físico (sube o baja el stock sin deuda).
// El stock es la suma de los movimientos vigentes (sin anular).
import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";

type Db = { query: PoolClient["query"] };
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const ZONA = "America/Guayaquil";
/** created_at con la fecha de la operación (si es de otro día), como el resto de cuentas. */
const SELLO = (p: string) => `CASE WHEN ${p}::date IS NULL OR ${p}::date >= (now() AT TIME ZONE '${ZONA}')::date THEN now()
  ELSE (${p}::date + time '12:00') AT TIME ZONE '${ZONA}' END`;

export type RenglonCompra = { insumo_id?: string; nombre?: string; unidad?: string; cantidad: number; precio: number };
export type RenglonEntrega = { insumo_id: string; cantidad: number; precio?: number };

/** Total de una lista de renglones (puro). */
export function totalRenglones(renglones: Array<{ cantidad: number; precio: number }>): number {
  return r2(renglones.reduce((t, x) => t + r2(Math.abs(x.cantidad) * x.precio), 0));
}

/** Por qué no alcanza el stock para una entrega (null = alcanza). Puro. */
export function faltanteDeStock(pedido: Array<{ nombre: string; cantidad: number; stock: number; unidad: string }>): string | null {
  const faltan = pedido.filter((p) => p.cantidad > p.stock + 0.0005);
  if (!faltan.length) return null;
  return `No alcanza el stock: ${faltan.map((f) => `${f.nombre} (hay ${r3(f.stock)} ${f.unidad.toLowerCase()}, pides ${r3(f.cantidad)})`).join("; ")}.`;
}

export async function listarStock(db: Db, accionistaId: string, supplierId?: string | null) {
  return (await db.query(
    `SELECT i.id, i.nombre, i.unidad, i.precio::float AS precio, i.activo, i.supplier_id, s.name AS proveedor,
            COALESCE(SUM(m.cantidad) FILTER (WHERE m.anulado_at IS NULL), 0)::float AS stock,
            COALESCE(SUM(m.cantidad) FILTER (WHERE m.anulado_at IS NULL AND m.tipo = 'COMPRA'), 0)::float AS comprado,
            COALESCE(-SUM(m.cantidad) FILTER (WHERE m.anulado_at IS NULL AND m.tipo = 'ENTREGA'), 0)::float AS entregado,
            (COALESCE(SUM(m.cantidad) FILTER (WHERE m.anulado_at IS NULL), 0) * i.precio)::float AS valor
       FROM fomento_insumos i
       JOIN suppliers s ON s.id = i.supplier_id
       LEFT JOIN fomento_insumo_movs m ON m.insumo_id = i.id
      WHERE i.accionista_id = $1 AND ($2::uuid IS NULL OR i.supplier_id = $2)
      GROUP BY i.id, s.name
      ORDER BY s.name, upper(i.nombre)`,
    [accionistaId, supplierId ?? null]
  )).rows;
}

/** Lo que se le debe a cada proveedor por estas compras (Por Pagar vigentes). */
export async function deudaPorProveedor(db: Db, accionistaId: string) {
  return (await db.query(
    `SELECT s.id AS supplier_id, s.name AS proveedor, COUNT(*)::int AS compras,
            SUM(ap.amount)::float AS comprado, SUM(ap.balance)::float AS debe
       FROM accounts_payable ap JOIN suppliers s ON s.id = ap.supplier_id
      WHERE ap.accionista_id = $1 AND ap.reference_type = 'fomento_insumo_compra' AND ap.status <> 'CANCELLED'
      GROUP BY s.id, s.name ORDER BY s.name`,
    [accionistaId]
  )).rows;
}

export async function historial(db: Db, accionistaId: string, o: { desde?: string; hasta?: string; insumoId?: string } = {}) {
  return (await db.query(
    `SELECT m.id, m.fecha::text AS fecha, m.tipo, m.cantidad::float AS cantidad, m.precio::float AS precio, m.valor::float AS valor,
            i.nombre, i.unidad, s.name AS proveedor, m.agricultor, m.cultivo, m.notas, m.payable_id, m.fomento_id, m.fomento_entrega_id,
            m.anulado_at, m.anulado_motivo, m.created_at,
            SUM(m.cantidad) FILTER (WHERE m.anulado_at IS NULL)
              OVER (PARTITION BY m.insumo_id ORDER BY m.fecha, m.created_at, m.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)::float AS stock_despues
       FROM fomento_insumo_movs m
       JOIN fomento_insumos i ON i.id = m.insumo_id
       JOIN suppliers s ON s.id = i.supplier_id
      WHERE i.accionista_id = $1
        AND ($2::date IS NULL OR m.fecha >= $2) AND ($3::date IS NULL OR m.fecha <= $3)
        AND ($4::uuid IS NULL OR m.insumo_id = $4)
      ORDER BY m.fecha DESC, m.created_at DESC, m.id DESC
      LIMIT 1000`,
    [accionistaId, o.desde ?? null, o.hasta ?? null, o.insumoId ?? null]
  )).rows;
}

/** Busca el producto por id o por nombre (del mismo socio y proveedor); si no existe por nombre, lo crea. */
async function productoDe(client: PoolClient, accionistaId: string, supplierId: string, r: RenglonCompra, userId: string | null) {
  if (r.insumo_id) {
    const x = (await client.query("SELECT id, nombre, unidad FROM fomento_insumos WHERE id = $1 AND accionista_id = $2 AND supplier_id = $3", [r.insumo_id, accionistaId, supplierId])).rows[0];
    if (!x) throw new ApiError(404, "Ese producto no es de este proveedor.");
    return x as { id: string; nombre: string; unidad: string };
  }
  const nombre = (r.nombre ?? "").trim().replace(/\s+/g, " ").toUpperCase();
  if (nombre.length < 2) throw new ApiError(400, "Escribe el nombre del producto.");
  const ya = (await client.query(
    "SELECT id, nombre, unidad FROM fomento_insumos WHERE accionista_id = $1 AND supplier_id = $2 AND upper(btrim(nombre)) = $3",
    [accionistaId, supplierId, nombre]
  )).rows[0];
  if (ya) return ya as { id: string; nombre: string; unidad: string };
  return (await client.query(
    `INSERT INTO fomento_insumos (accionista_id, supplier_id, nombre, unidad, precio, created_by) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, nombre, unidad`,
    [accionistaId, supplierId, nombre, (r.unidad ?? "UNIDAD").trim().toUpperCase() || "UNIDAD", r2(r.precio), userId]
  )).rows[0] as { id: string; nombre: string; unidad: string };
}

/**
 * COMPRA a crédito del proveedor (o stock inicial ya comprado con plata personal): suma al stock y crea una sola Por
 * Pagar por el total (si el total es 0 —productos sin precio todavía— solo entra el stock). Sin caja.
 */
export async function registrarCompra(client: PoolClient, o: {
  accionistaId: string; supplierId: string; fecha: string; renglones: RenglonCompra[]; detalle?: string | null; userId: string | null;
}) {
  if (!o.renglones.length) throw new ApiError(400, "Agrega al menos un producto.");
  const prov = (await client.query("SELECT id, name FROM suppliers WHERE id = $1", [o.supplierId])).rows[0];
  if (!prov) throw new ApiError(404, "Proveedor no encontrado.");
  const filas: Array<{ id: string; nombre: string; unidad: string; cantidad: number; precio: number }> = [];
  for (const r of o.renglones) {
    if (!(r.cantidad > 0)) throw new ApiError(400, "La cantidad tiene que ser mayor que 0.");
    if (r.precio < 0) throw new ApiError(400, "El precio no puede ser negativo.");
    const p = await productoDe(client, o.accionistaId, o.supplierId, r, o.userId);
    // El último precio de compra queda como precio del producto (es el que se le carga al agricultor).
    if (r.precio > 0) await client.query("UPDATE fomento_insumos SET precio = $2, activo = true WHERE id = $1", [p.id, r2(r.precio)]);
    filas.push({ ...p, cantidad: r3(r.cantidad), precio: r2(r.precio) });
  }
  const total = totalRenglones(filas);
  let payableId: string | null = null;
  if (total > 0.005) {
    const resumen = filas.map((f) => `${f.cantidad} ${f.nombre}`).join(", ");
    payableId = (await client.query(
      `INSERT INTO accounts_payable
         (farmer_id, accionista_id, amount, balance, status, reference_type, reference_id, description, supplier_id, categoria, created_by, created_at)
       VALUES (NULL, $1, $2, $2, 'CONFIRMED', 'fomento_insumo_compra', NULL, $3, $4, 'FOMENTO_ENTREGA', $5, ${SELLO("$6")})
       RETURNING id`,
      [o.accionistaId, total, `${prov.name} — Insumos para fomento${o.detalle?.trim() ? ` (${o.detalle.trim()})` : ""}: ${resumen}`.slice(0, 450),
       prov.id, o.userId, o.fecha]
    )).rows[0].id;
  }
  for (const f of filas) {
    await client.query(
      `INSERT INTO fomento_insumo_movs (insumo_id, fecha, tipo, cantidad, precio, valor, payable_id, notas, created_by, created_at)
       VALUES ($1, $2, 'COMPRA', $3, $4, $5, $6, $7, $8, ${SELLO("$2")})`,
      [f.id, o.fecha, f.cantidad, f.precio, r2(f.cantidad * f.precio), payableId, o.detalle?.trim() || null, o.userId]
    );
  }
  return { payable_id: payableId, total, productos: filas.length, proveedor: prov.name };
}

/** ENTREGA a un fomento del mismo socio: resta del stock y se carga al agricultor (una entrega del fomento). */
export async function registrarEntrega(client: PoolClient, o: {
  accionistaId: string; fomentoId: string; fecha: string; renglones: RenglonEntrega[]; cultivo?: string | null; notas?: string | null; userId: string | null;
}) {
  if (!o.renglones.length) throw new ApiError(400, "Agrega al menos un producto.");
  const fom = (await client.query("SELECT id, farmer_name, accionista_id FROM fomentos WHERE id = $1 FOR UPDATE", [o.fomentoId])).rows[0];
  if (!fom) throw new ApiError(404, "Fomento no encontrado.");
  if (fom.accionista_id !== o.accionistaId) throw new ApiError(403, "Ese fomento es de otro socio: el stock solo se entrega a los fomentos de su dueño.");
  const ids = o.renglones.map((r) => r.insumo_id);
  if (new Set(ids).size !== ids.length) throw new ApiError(400, "Un producto está repetido: júntalo en un solo renglón.");
  // Bloquea los productos para que dos entregas a la vez no se lleven el mismo stock.
  const prods = (await client.query(
    `SELECT i.id, i.nombre, i.unidad, i.precio::float AS precio,
            (SELECT COALESCE(SUM(m.cantidad), 0) FROM fomento_insumo_movs m WHERE m.insumo_id = i.id AND m.anulado_at IS NULL)::float AS stock
       FROM fomento_insumos i WHERE i.id = ANY($1::uuid[]) AND i.accionista_id = $2 FOR UPDATE OF i`,
    [ids, o.accionistaId]
  )).rows as Array<{ id: string; nombre: string; unidad: string; precio: number; stock: number }>;
  if (prods.length !== ids.length) throw new ApiError(404, "Algún producto no es de este socio.");
  const pedido = o.renglones.map((r) => {
    const p = prods.find((x) => x.id === r.insumo_id)!;
    if (!(r.cantidad > 0)) throw new ApiError(400, `La cantidad de ${p.nombre} tiene que ser mayor que 0.`);
    const precio = r2(r.precio ?? p.precio);
    if (!(precio > 0)) throw new ApiError(400, `${p.nombre} no tiene precio: ponle el precio para cargarlo al agricultor.`);
    return { ...p, cantidad: r3(r.cantidad), precio };
  });
  const falta = faltanteDeStock(pedido);
  if (falta) throw new ApiError(409, falta);
  const total = totalRenglones(pedido);
  const concepto = `Insumos: ${pedido.map((p) => `${p.cantidad} ${p.unidad.toLowerCase()} ${p.nombre}`).join(", ")}${o.cultivo?.trim() ? ` · ${o.cultivo.trim()}` : ""}`.slice(0, 500);
  const entrega = (await client.query(
    `INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto, created_at) VALUES ($1, $2, $3, $4, ${SELLO("$2")}) RETURNING id`,
    [o.fomentoId, o.fecha, total, concepto]
  )).rows[0];
  for (const p of pedido) {
    await client.query(
      `INSERT INTO fomento_insumo_movs (insumo_id, fecha, tipo, cantidad, precio, valor, fomento_entrega_id, fomento_id, agricultor, cultivo, notas, created_by, created_at)
       VALUES ($1, $2, 'ENTREGA', $3, $4, $5, $6, $7, $8, $9, $10, $11, ${SELLO("$2")})`,
      [p.id, o.fecha, -p.cantidad, p.precio, r2(p.cantidad * p.precio), entrega.id, o.fomentoId, fom.farmer_name,
       o.cultivo?.trim() || null, o.notas?.trim() || null, o.userId]
    );
  }
  return { entrega_id: entrega.id as string, total, agricultor: fom.farmer_name as string, concepto };
}

/** AJUSTE por conteo físico: deja el stock del producto en la cantidad contada (sin deuda). */
export async function ajustarStock(client: PoolClient, o: { accionistaId: string; insumoId: string; fecha: string; contado: number; motivo: string; userId: string | null }) {
  const p = (await client.query(
    `SELECT i.id, i.nombre, (SELECT COALESCE(SUM(m.cantidad), 0) FROM fomento_insumo_movs m WHERE m.insumo_id = i.id AND m.anulado_at IS NULL)::float AS stock
       FROM fomento_insumos i WHERE i.id = $1 AND i.accionista_id = $2 FOR UPDATE OF i`, [o.insumoId, o.accionistaId]
  )).rows[0];
  if (!p) throw new ApiError(404, "Producto no encontrado.");
  const dif = r3(o.contado - p.stock);
  if (Math.abs(dif) < 0.0005) throw new ApiError(400, "El conteo es igual al stock: no hay nada que ajustar.");
  await client.query(
    `INSERT INTO fomento_insumo_movs (insumo_id, fecha, tipo, cantidad, notas, created_by, created_at) VALUES ($1, $2, 'AJUSTE', $3, $4, $5, ${SELLO("$2")})`,
    [p.id, o.fecha, dif, `Conteo: ${o.motivo.trim()}`, o.userId]
  );
  return { nombre: p.nombre as string, antes: p.stock as number, ahora: r3(o.contado), diferencia: dif };
}

/**
 * Anular una COMPRA (todos sus renglones y su Por Pagar): solo si no se ha pagado nada de esa deuda y el stock de cada
 * producto alcanza para sacar lo que entró (si ya se entregó, primero se borran esas entregas en el fomento).
 */
export async function anularCompra(client: PoolClient, o: { accionistaId: string; movId: string; motivo: string }) {
  const m = (await client.query(
    `SELECT m.id, m.payable_id, m.created_at::text AS t, i.accionista_id FROM fomento_insumo_movs m JOIN fomento_insumos i ON i.id = m.insumo_id
      WHERE m.id = $1 AND m.tipo = 'COMPRA' AND m.anulado_at IS NULL`, [o.movId]
  )).rows[0];
  if (!m || m.accionista_id !== o.accionistaId) throw new ApiError(404, "Compra no encontrada.");
  const grupo = (await client.query(
    `SELECT m.id, m.insumo_id, m.cantidad::float AS cantidad, i.nombre, i.unidad FROM fomento_insumo_movs m JOIN fomento_insumos i ON i.id = m.insumo_id
      WHERE m.tipo = 'COMPRA' AND m.anulado_at IS NULL AND ${m.payable_id ? "m.payable_id = $1" : "m.payable_id IS NULL AND m.created_at = $1::timestamptz"}
      FOR UPDATE OF i`, [m.payable_id ?? m.t]
  )).rows as Array<{ id: string; insumo_id: string; cantidad: number; nombre: string; unidad: string }>;
  if (m.payable_id) {
    const ap = (await client.query("SELECT amount::float AS amount, balance::float AS balance, status FROM accounts_payable WHERE id = $1 FOR UPDATE", [m.payable_id])).rows[0];
    if (ap && ap.status !== "CANCELLED" && Math.abs(ap.amount - ap.balance) > 0.005) {
      throw new ApiError(409, "De esta compra ya se pagó algo en Por Pagar: anula primero ese pago.");
    }
  }
  const stocks = (await client.query(
    `SELECT insumo_id, SUM(cantidad)::float AS stock FROM fomento_insumo_movs WHERE insumo_id = ANY($1::uuid[]) AND anulado_at IS NULL GROUP BY insumo_id`,
    [grupo.map((g) => g.insumo_id)]
  )).rows as Array<{ insumo_id: string; stock: number }>;
  const falta = faltanteDeStock(grupo.map((g) => ({ nombre: g.nombre, unidad: g.unidad, cantidad: g.cantidad, stock: stocks.find((s) => s.insumo_id === g.insumo_id)?.stock ?? 0 })));
  if (falta) throw new ApiError(409, `Parte de esta compra ya se entregó. ${falta.replace("No alcanza el stock", "Queda")} Borra primero esas entregas en el fomento.`);
  await client.query("UPDATE fomento_insumo_movs SET anulado_at = now(), anulado_motivo = $2 WHERE id = ANY($1::uuid[])", [grupo.map((g) => g.id), o.motivo.trim()]);
  if (m.payable_id) await client.query("UPDATE accounts_payable SET balance = 0, status = 'CANCELLED' WHERE id = $1", [m.payable_id]);
  return { renglones: grupo.length };
}
