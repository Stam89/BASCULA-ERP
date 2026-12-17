import { useState } from "react";
import { apiPost } from "../api";
import { money } from "../format";
import { cuenta, norm } from "./cajaDiaLeer";
import type { ApoyoDia } from "./cajaDiaGuardar";
import type { ProductoHoja } from "./cajaHojaLeer";
import { uuid } from "./cajaDiaComun";
import type { PersonaVentaDetalle } from "./VentaDetalleCard";

// 🛒 La parte de una venta detalle en ✏️ Corregir: cliente, productos, valor, de quién es el arroz, cómo pagó, quién recibió
// la plata y quién la embarcó. Lo que se puede cambiar sin rehacer la venta (cliente, otra caja) usa su propio camino.

type Item = { product_id: string; warehouse_id: string; product_name: string; qq: number; total: number };
export type VentaForm = {
  dueno: string; cliente: string; customer_id: string | null; farmer_id: string | null; items: Item[]; cobro: "EFECTIVO" | "BANCO" | "FIADO" | "DUENO" | "AGRICULTOR" | "FOMENTO"; pagado: number; banco: number;
  fomento_socio_id: string | null; embarco: "CUADRILLA" | "ESTIBADOR" | "NADIE"; estibador: string | null; sale_id: string | null; mov_id: string | null; puede_otra_caja: boolean;
  /** La plata la recibió la caja de otro socio. */
  otra_caja?: string;
};
export const ventaVacia = (cliente: string, total: number): VentaForm => ({
  dueno: "", cliente, customer_id: null, farmer_id: null, items: [{ product_id: "", warehouse_id: "", product_name: "", qq: 0, total }], cobro: "EFECTIVO", pagado: 0, banco: 0,
  fomento_socio_id: null, embarco: "NADIE", estibador: null, sale_id: null, mov_id: null, puede_otra_caja: false
});

const r2 = (x: number) => Math.round(x * 100) / 100;
const totalDe = (v: VentaForm) => r2(v.items.reduce((s, i) => s + i.total, 0));
const lineas = (v: VentaForm) => JSON.stringify(v.items.map((i) => [i.product_id, Math.round(i.qq * 1e6), r2(i.total)]));
const forma = (v: VentaForm) => JSON.stringify([v.dueno, v.cobro, v.cobro === "FIADO" ? r2(v.pagado) : 0, v.cobro === "EFECTIVO" || v.cobro === "FIADO" ? r2(v.banco) : 0, v.cobro === "FOMENTO" ? v.fomento_socio_id : null, v.embarco, v.embarco === "ESTIBADOR" ? norm(v.estibador) : ""]);

/** Qué cambió de la venta y qué le falta. `antes` null = no era una venta (o hay que escribirla entera). Lógica pura. */
export function cambiosDeVenta(antes: VentaForm | null, v: VentaForm) {
  const c = {
    cliente: !antes || norm(antes.cliente) !== norm(v.cliente), lineas: !antes || lineas(antes) !== lineas(v), forma: !antes || forma(antes) !== forma(v), otraCaja: !!v.otra_caja
  };
  const total = totalDe(v);
  const anonimo = v.cliente.trim().length < 2 || /consumidor\s*final/i.test(v.cliente);
  const falta = v.items.some((i) => !i.product_id) ? "Elige el producto." : v.items.some((i) => !(i.qq > 0)) ? "Escribe cuánto se llevó." : v.items.some((i) => !(i.total > 0)) ? "Escribe el valor de cada producto."
    : !v.dueno ? "¿De quién es el arroz?" : v.cobro === "FIADO" && anonimo ? "Escribe quién queda debiendo." : (v.cobro === "FOMENTO" || v.cobro === "AGRICULTOR") && anonimo ? "Escribe de quién es la cuenta."
      : v.cobro === "FIADO" && v.pagado >= total - 0.005 ? "Si pagó todo, no es fiada: elige efectivo o transferencia." : v.cobro === "AGRICULTOR" && v.dueno === "POR_ASIGNAR" ? "A su cuenta de agricultor: elige de quién es el arroz."
        : v.cobro === "DUENO" && v.dueno === "POR_ASIGNAR" ? "Si la plata la recibió el dueño, elige de quién es el arroz." : v.banco > (v.cobro === "FIADO" ? v.pagado : total) + 0.005 ? "La transferencia no puede ser más de lo que pagó."
          : v.embarco === "ESTIBADOR" && !v.estibador?.trim() ? "¿Qué estibador la embarcó?" : c.otraCaja && (c.lineas || c.forma) ? "Primero pasa la plata a la otra caja; lo demás se corrige después en esa caja." : null;
  return { ...c, algo: c.cliente || c.lineas || c.forma || c.otraCaja, falta };
}

const comprador = (v: VentaForm, antes: VentaForm | null, personas: PersonaVentaDetalle[]) => {
  const nombre = v.cliente.trim().replace(/\s+/g, " ") || "CONSUMIDOR FINAL";
  if (antes && norm(antes.cliente) === norm(nombre)) return { full_name: antes.cliente, ...(antes.customer_id ? { customer_id: antes.customer_id } : {}), ...(v.farmer_id ? { farmer_id: v.farmer_id } : {}) };
  const p = personas.find((x) => norm(x.full_name) === norm(nombre));
  return p ? { full_name: p.full_name, ...(p.customer_id ? { customer_id: p.customer_id } : {}), ...(p.farmer_id ? { farmer_id: p.farmer_id } : {}), ...(p.staff_id ? { staff_id: p.staff_id } : {}), ...(p.worker_key ? { worker_key: p.worker_key } : {}) } : { full_name: nombre.toUpperCase() };
};

export async function guardarVenta(o: {
  clave: string; fecha: string; fechaAntes: string; antes: VentaForm | null; v: VentaForm; apoyo: ApoyoDia; personas: PersonaVentaDetalle[]; solo: string | null; hecho: string[]; directo: (cuerpo: object) => Promise<void>;
}): Promise<void> {
  const { v, antes, apoyo, hecho } = o;
  const c = cambiosDeVenta(antes, v);
  const total = totalDe(v);
  // Sin rehacer la venta: solo el cliente, o la plata la recibió otra caja, o (si ya no se puede rehacer) su valor.
  const ligera = antes && !c.forma && (!c.lineas || o.solo) && v.sale_id && !["AGRICULTOR", "FOMENTO"].includes(v.cobro);
  if (antes && (ligera || c.otraCaja)) {
    if (c.lineas && v.mov_id) { hecho.push((await apiPost<{ resumen: string }>(`/cash/movements/${v.mov_id}/corregir-venta`, { monto: total })).resumen); }
    if (c.cliente && v.sale_id) {
      const r = await apiPost<{ antes: string | null; ahora: string }>(`/sales/${v.sale_id}/cambiar-cliente`, { comprador: comprador(v, antes, o.personas) });
      hecho.push(`cliente ${r.antes ?? "—"} → ${r.ahora}`);
      if (o.clave.startsWith("r:")) await o.directo({ quien: r.ahora }).catch(() => undefined);
    }
    if (o.fecha !== o.fechaAntes && !o.clave.startsWith("v:")) await o.directo({ fecha: o.fecha });
    if (c.otraCaja && v.mov_id) {
      const r = await apiPost<{ monto: number; a: string }>(`/cash/movements/${v.mov_id}/la-cobro-otra-caja`, { accionista_id: v.otra_caja });
      hecho.push(`${money(r.monto)} pasaron a la caja de ${r.a}`);
    }
    if (!(o.fecha !== o.fechaAntes && o.clave.startsWith("v:"))) return;
  }
  if (o.solo) throw new Error(o.solo);
  const por = comprador(v, antes, o.personas);
  const u = v.items[0];
  const bodega = apoyo.bodegaId;
  const linea = (i: Item) => ({ product_id: i.product_id, warehouse_id: i.warehouse_id || bodega, quantity_qq: i.qq, total_amount: r2(i.total), product_name: i.product_name });
  const ajeno = v.dueno !== "POR_ASIGNAR" && v.dueno !== apoyo.matriz.id;
  const contado = v.cobro === "EFECTIVO" || v.cobro === "BANCO" || v.cobro === "DUENO";
  const libras = v.items.map((i) => `${r2(i.qq * 100)} LB DE ${i.product_name}`).join(" + ").toUpperCase();
  const renglon = {
    id: uuid(), caja: apoyo.caja.id, fecha: o.fecha, bloque: "INGRESO", quien: por.full_name.toUpperCase().slice(0, 160), detalle: libras.slice(0, 300), monto: total, flujo: "venta", reportar: null, datos: {}, reemplaza: o.clave,
    sin_gaveta: v.cobro === "BANCO" ? "banco" : contado && v.cobro !== "DUENO" ? "" : "cuenta"
  };
  await apiPost("/sales/retail", {
    cash_register_id: apoyo.caja.id, ...linea(u), price_per_pound: Math.max(0.0001, u.total / (u.qq * 100)), mode: "QQ", input_amount: u.qq, items: v.items.length > 1 ? v.items.map(linea) : undefined,
    medio: v.cobro === "BANCO" ? "BANCO" : "EFECTIVO", pago_banco: (v.cobro === "EFECTIVO" || v.cobro === "FIADO") && v.banco > 0.005 ? r2(v.banco) : undefined,
    buyer: por, fecha: o.fecha, por_asignar: v.dueno === "POR_ASIGNAR" || undefined, dueno_id: ajeno ? v.dueno : undefined, cobra_dueno: v.cobro === "DUENO" && ajeno ? true : undefined, pagado: v.cobro === "FIADO" ? r2(v.pagado) : undefined,
    a_cuenta: v.cobro === "AGRICULTOR" || v.cobro === "FOMENTO" ? v.cobro : undefined, fomento_socio_id: v.cobro === "FOMENTO" ? v.fomento_socio_id ?? undefined : undefined, embarco: v.embarco, estibador: v.embarco === "ESTIBADOR" ? v.estibador : undefined
  }, { renglon, accionistaId: apoyo.matriz.id });
  hecho.push([c.cliente ? "cliente" : "", c.lineas ? "productos o valor" : "", c.forma ? "forma de pago, dueño o estiba" : "", o.fecha !== o.fechaAntes ? "fecha" : ""].filter(Boolean).join(" · "));
}

function Numero({ valor, poner, etiqueta, disabled, decimales = 2 }: { valor: number; poner: (n: number) => void; etiqueta: string; disabled?: boolean; decimales?: number }) {
  const f = (n: number) => (n ? String(Math.round(n * 10 ** decimales) / 10 ** decimales) : "");
  const [t, setT] = useState(f(valor));
  // Lo que se está escribiendo («2.») no se pisa; un cambio de afuera sí se ve.
  const visto = Math.abs(cuenta(t) - valor) < 0.5 / 10 ** decimales ? t : f(valor);
  return <input inputMode="decimal" aria-label={etiqueta} value={visto} disabled={disabled} onChange={(e) => { setT(e.target.value); poner(cuenta(e.target.value)); }} />;
}

export function VentaCampos({ v, antes, poner, apoyo, productos, personas, otrasCajas, mixta, esMatriz, solo }: {
  v: VentaForm; antes: VentaForm | null; poner: (x: Partial<VentaForm>) => void; apoyo: ApoyoDia; productos: ProductoHoja[]; personas: PersonaVentaDetalle[]; otrasCajas: Array<{ id: string; name: string }>;
  mixta: boolean; esMatriz: boolean; solo: boolean;
}) {
  const [unidad, setUnidad] = useState<Array<"LB" | "QQ">>(() => v.items.map((i) => (i.qq >= 1 ? "QQ" : "LB")));
  const uni = (n: number) => unidad[n] ?? "LB";
  const item = (n: number, x: Partial<Item>) => poner({ items: v.items.map((i, k) => (k === n ? { ...i, ...x } : i)) });
  const yo = apoyo.matriz.id;
  const ajeno = !!v.dueno && v.dueno !== "POR_ASIGNAR" && v.dueno !== yo;
  const lista = [...productos, ...v.items.filter((i) => i.product_id && !productos.some((p) => p.id === i.product_id)).map((i) => ({ id: i.product_id, label: i.product_name, precioLibra: 0 }))];
  const total = totalDe(v);
  const nuevo = v.cliente.trim().length >= 2 && !/consumidor\s*final/i.test(v.cliente) && norm(v.cliente) !== norm(antes?.cliente) && !personas.some((p) => norm(p.full_name) === norm(v.cliente));
  // Con la venta ya usada (estibada pagada, cuenta abonada…) quedan el cliente y, si entró en una sola línea, el valor.
  const soloValor = solo && !(v.items.length === 1 && v.mov_id && (v.cobro === "EFECTIVO" || v.cobro === "BANCO"));
  const soloCliente = solo && (!v.sale_id || v.cobro === "AGRICULTOR" || v.cobro === "FOMENTO");
  return (
    <>
      <label>👤 Cliente<input list="cjd-edit-clientes" autoComplete="off" value={v.cliente} disabled={soloCliente} onFocus={(e) => e.target.select()} onChange={(e) => poner({ cliente: e.target.value, farmer_id: null })} /></label>
      <datalist id="cjd-edit-clientes"><option value="CONSUMIDOR FINAL" />{personas.map((p) => <option key={p.key} value={p.full_name} label={p.roles.join(" · ")} />)}</datalist>
      {nuevo && <p className="cjd-tenue">🆕 «{v.cliente.trim().toUpperCase()}» no está en la lista: se agrega como cliente nuevo.</p>}
      <div className="cjd-edit__items">
        {v.items.map((i, n) => (
          <div key={n} className="cjd-edit__item">
            <select aria-label="Producto" value={i.product_id} disabled={solo} onChange={(e) => item(n, { product_id: e.target.value, product_name: lista.find((p) => p.id === e.target.value)?.label ?? "" })}>
              <option value="">¿Qué producto?</option>{lista.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <Numero key={uni(n)} etiqueta="Cantidad" decimales={4} valor={uni(n) === "QQ" ? i.qq : i.qq * 100} disabled={solo} poner={(x) => item(n, { qq: uni(n) === "QQ" ? x : x / 100 })} />
            <select aria-label="Libras o quintales" value={uni(n)} disabled={solo} onChange={(e) => { const u = [...unidad]; u[n] = e.target.value as "LB" | "QQ"; setUnidad(u); }}><option value="LB">lb</option><option value="QQ">QQ</option></select>
            <Numero etiqueta="Valor $" valor={i.total} disabled={soloValor} poner={(x) => item(n, { total: x })} />
            {v.items.length > 1 && !solo ? <button type="button" aria-label="Quitar este producto" onClick={() => { poner({ items: v.items.filter((_, k) => k !== n) }); setUnidad(unidad.filter((_, k) => k !== n)); }}>✕</button> : <span />}
          </div>
        ))}
        <div className="cjd-edit__total">{!solo && <button type="button" className="cjd-link" onClick={() => poner({ items: [...v.items, { product_id: "", warehouse_id: "", product_name: "", qq: 0, total: 0 }] })}>➕ otro producto</button>}<b>Total {money(total)}</b></div>
      </div>
      <div className="cjd-edit__dos">
        <label>🌾 ¿De quién es el arroz?
          <select value={v.dueno} disabled={solo} onChange={(e) => poner({ dueno: e.target.value, cobro: v.cobro === "DUENO" ? "EFECTIVO" : v.cobro })}>
            <option value="">Elige</option>{esMatriz && <option value="POR_ASIGNAR">Decidir después</option>}
            {apoyo.ctx.socios.filter((s) => esMatriz || s.id === yo).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>💵 ¿Cómo pagó?
          <select value={v.cobro} disabled={solo} onChange={(e) => poner({ cobro: e.target.value as VentaForm["cobro"], banco: 0, pagado: 0 })}>
            <option value="EFECTIVO">💵 Efectivo</option>{(mixta || v.cobro === "BANCO") && <option value="BANCO">🏦 Transferencia</option>}<option value="FIADO">📝 Fiado (todo o una parte)</option>
            {(ajeno || v.cobro === "DUENO") && <option value="DUENO">🤝 La plata la recibió el dueño del arroz</option>}<option value="FOMENTO">🌱 A su fomento</option><option value="AGRICULTOR">🌾 A su cuenta de agricultor</option>
          </select>
        </label>
        {v.cobro === "FIADO" && <label>¿Cuánto pagó al llevarla?<Numero etiqueta="Pagó al llevarla" valor={v.pagado} disabled={solo} poner={(x) => poner({ pagado: x })} /></label>}
        {(v.cobro === "EFECTIVO" || (v.cobro === "FIADO" && v.pagado > 0)) && (mixta || v.banco > 0) && <label>🏦 De eso, por transferencia<Numero etiqueta="Parte por transferencia" valor={v.banco} disabled={solo} poner={(x) => poner({ banco: x })} /></label>}
        {v.cobro === "FOMENTO" && (
          <label>🌱 Fomento con
            <select value={v.fomento_socio_id ?? ""} disabled={solo} onChange={(e) => poner({ fomento_socio_id: e.target.value || null })}><option value="">El que tenga</option>{apoyo.ctx.socios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          </label>
        )}
        <label>🧺 ¿Quién la embarcó?
          <select value={v.embarco} disabled={solo} onChange={(e) => poner({ embarco: e.target.value as VentaForm["embarco"] })}><option value="NADIE">Nadie (se la llevó)</option><option value="CUADRILLA">La cuadrilla</option><option value="ESTIBADOR">Un estibador</option></select>
        </label>
        {v.embarco === "ESTIBADOR" && <label>Estibador<input value={v.estibador ?? ""} disabled={solo} onChange={(e) => poner({ estibador: e.target.value })} /></label>}
        {v.puede_otra_caja && otrasCajas.length > 0 && (
          <label>💰 ¿Quién recibió la plata?
            <select value={v.otra_caja ?? ""} onChange={(e) => poner({ otra_caja: e.target.value || undefined })}><option value="">Esta caja (está bien)</option>{otrasCajas.map((c) => <option key={c.id} value={c.id}>La recibió {c.name}</option>)}</select>
          </label>
        )}
      </div>
      {v.cobro === "FIADO" && !solo && <p className="cjd-tenue">📝 {v.cliente.trim().toUpperCase() || "El cliente"} queda debiendo {money(Math.max(0, total - v.pagado))} al dueño del arroz.</p>}
    </>
  );
}
