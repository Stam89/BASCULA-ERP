import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar } from "./Dialogo";

// 📊 HISTORIAL DE VENTAS de todos los socios a los que el usuario tiene acceso: qué se vendió, en qué saco,
// qué sacos se descontaron, el cobro de la Matriz por sacos (con su cuenta) y el flete. Solo lectura.
type Linea = { producto: string; product_id?: string; presentacion: string | null; qq: number; precio: number; total: number; saco_propio: string | null };
type Venta = {
  id: string; sale_number: string; created_at: string; total_amount: number; sale_status: string;
  accionista_id: string; accionista_name: string; accionista_tipo: string; customer_name: string | null;
  payment_status: string; saldo_pendiente: number | null;
  order_number: string | null; guia_number: string | null; forma_pago_pedido: string | null; medio_cobro: string | null;
  flete_monto: number | null; flete_activo_nombre: string | null;
  items: Linea[];
  sacos: Array<{ tipo: string; de_matriz: boolean; sacos: number }>;
  cargo_sacos: { monto: number; detalle: Record<string, { sacos: number; tarifa: number; subtotal: number }>; estado: string } | null;
};

const FORMA: Record<string, string> = { CASH: "💵 Efectivo", TRANSFER: "🏦 Transferencia", CARD: "🏦 Tarjeta", CHECK: "🏦 Cheque", CREDIT: "📋 Crédito" };
const qqTxt = (n: number) => `${Number(n).toFixed(2)} QQ`;
const lbDe = (pres: string | null) => { const m = String(pres ?? "").match(/(\d+(?:[.,]\d+)?)/); const n = m ? Number(m[1].replace(",", ".")) : NaN; return n > 0 ? n : null; };
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const plano = (t: unknown) => String(t ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const SIN_SACO = "Sin saco (detalle)";
// La marca es el saco: Flor, Oso, Extra y las Liras se llenan con arroz 0.11, y Conejo con Corriente (igual que al despachar).
const TIPO_011 = "Todo el 0.11";
const TIPO_CORRIENTE = "Todo el Corriente";
const TIPO_DE: Record<string, string> = { "Producto 0.11": TIPO_011, Flor: TIPO_011, Oso: TIPO_011, Extra: TIPO_011, "Lira Verde": TIPO_011, "Lira Azul": TIPO_011,
  "Producto Corriente": TIPO_CORRIENTE, Conejo: TIPO_CORRIENTE };
const esDe = (l: Linea, elegido: string) => !elegido || l.producto === elegido || TIPO_DE[l.producto] === elegido;
const sacoDe = (l: Linea) => l.presentacion ?? SIN_SACO;
const bultosDe = (l: Linea) => { const lb = lbDe(l.presentacion); return lb ? Math.round((Number(l.qq) * 100) / lb) : 0; };
const hoy = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

// Cada socio ve su historial (pedido del dueño 2026-11-10): sigue al socio con el que se está trabajando, sin «Todos».
export function HistorialVentas({ socios, activo, puedeCorregir = false, avisar }: {
  socios: Array<{ id: string; name: string }>; activo: string | null;
  /** ✏️ Con la clave para corregir: cambiar el precio de una venta mal ingresada. */
  puedeCorregir?: boolean; avisar?: (msg: string, tipo?: "success" | "error" | "warn") => void;
}) {
  const [ventas, setVentas] = useState<Venta[]>([]);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState("");
  const [socio, setSocio] = useState(activo ?? socios[0]?.id ?? "");
  useEffect(() => { if (activo) setSocio(activo); }, [activo]);
  const [desde, setDesde] = useState(() => `${hoy().slice(0, 8)}01`);
  const [hasta, setHasta] = useState(hoy);
  const [abierta, setAbierta] = useState<string | null>(null);
  // ✏️ Corrección de precio en curso: venta y precio por QQ escrito para cada producto.
  const [corrigiendo, setCorrigiendo] = useState<{ id: string; precios: Record<string, string>; cantidades: Record<string, string> } | null>(null);
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(async () => {
    setCargando(true); setError("");
    try { setVentas(await apiGet<Venta[]>(`/sales/historial?desde=${desde}&hasta=${hasta}`)); }
    catch (e) { setError(e instanceof Error ? e.message : "No se pudo cargar el historial"); }
    finally { setCargando(false); }
  }, [desde, hasta]);
  useEffect(() => { void cargar(); }, [cargar]);

  async function guardarPrecio(v: Venta) {
    if (!corrigiendo) return;
    const qqDe = (l: Venta["items"][number]) => Number(corrigiendo.cantidades[l.product_id ?? ""] ?? l.qq);
    const precios = Object.entries(corrigiendo.precios).map(([product_id, t]) => {
      const l = v.items.find((x) => x.product_id === product_id);
      const q = Math.round(Number(corrigiendo.cantidades[product_id]) * 1000) / 1000;
      return { product_id, unit_price: Math.round(Number(t) * 10000) / 10000, ...(l && Math.abs(q - Number(l.qq)) >= 0.0005 ? { quantity: q } : {}) };
    });
    if (precios.some((p) => !(p.unit_price > 0))) { avisar?.("Escribe un precio mayor a $0", "error"); return; }
    if (Object.values(corrigiendo.cantidades).some((t) => !(Number(t) > 0))) { avisar?.("Escribe una cantidad mayor a 0", "error"); return; }
    const cambiaQQ = precios.some((p) => "quantity" in p);
    const nuevo = Math.round(v.items.reduce((s, l) => s + qqDe(l) * Number(corrigiendo.precios[l.product_id ?? ""] ?? l.precio), 0) * 100) / 100;
    if (!(await confirmar(`¿Corregir el precio de ${v.sale_number.replace(/^VEN-\d{8}/, "VEN-")} (${v.customer_name ?? "sin cliente"})?

` +
      `Total: ${money(Number(v.total_amount))} → ${money(nuevo)}
Lo que debe el cliente cambia en la misma diferencia. No mueve caja.${cambiaQQ ? " El inventario se ajusta a la cantidad nueva." : " No mueve inventario."}`))) return;
    setGuardando(true);
    try {
      const r = await apiPost<{ antes: number; ahora: number; diferencia: number }>(`/sales/${v.id}/corregir-precio`, { precios });
      avisar?.(`✏️ Venta corregida: ${money(r.antes)} → ${money(r.ahora)}${r.diferencia ? ` (${r.diferencia > 0 ? "+" : ""}${money(r.diferencia)} en lo que debe el cliente)` : ""}`, "success");
      setCorrigiendo(null);
      await cargar();
    } catch (e) {
      avisar?.(e instanceof Error ? e.message : "No se pudo corregir el precio", "error");
    } finally { setGuardando(false); }
  }

  // Filtro por cliente (pedido del dueño 2026-11-19): escribir parte del nombre o elegirlo de la lista.
  const [cliente, setCliente] = useState("");
  const delSocio = useMemo(() => ventas.filter((v) => v.accionista_id === socio), [ventas, socio]);
  const clientes = useMemo(() => [...new Set(delSocio.map((v) => v.customer_name ?? "Sin cliente"))].sort((a, b) => a.localeCompare(b, "es")), [delSocio]);
  // 🔎 Buscar para cuadrar el stock con el Excel (dueño 2026-12-15): por producto y saco, con el total de lo vendido. El
  // buscador acepta cliente, producto, saco, número de venta, pedido o guía, los QQ o el valor exacto.
  const [producto, setProducto] = useState("");
  const [saco, setSaco] = useState("");
  useEffect(() => { setProducto(""); setSaco(""); }, [socio]);
  const buscadas = useMemo(() => {
    const palabras = plano(cliente).split(/\s+/).filter(Boolean);
    if (!palabras.length) return delSocio;
    return delSocio.filter((v) => {
      const texto = plano([v.customer_name ?? "Sin cliente", v.sale_number, v.order_number, v.guia_number, v.flete_activo_nombre,
        ...v.items.flatMap((l) => [l.producto, l.presentacion])].join(" "));
      const numeros = [Number(v.total_amount), v.items.reduce((a, l) => a + Number(l.qq), 0), ...v.items.flatMap((l) => [Number(l.qq), Number(l.total)])];
      return palabras.every((p) => {
        if (texto.includes(p)) return true;
        const n = /^\$?\d+([.,]\d+)?$/.test(p) ? Number(p.replace("$", "").replace(",", ".")) : NaN;
        return Number.isFinite(n) && numeros.some((x) => Math.abs(x - n) < 0.005);
      });
    });
  }, [delSocio, cliente]);
  /** Las líneas de la venta que cumplen el producto y el saco elegidos. */
  const lineasDe = useCallback((v: Venta) => v.items.filter((l) => esDe(l, producto) && (!saco || sacoDe(l) === saco)), [producto, saco]);
  const visibles = useMemo(() => (producto || saco ? buscadas.filter((v) => lineasDe(v).length > 0) : buscadas), [buscadas, lineasDe, producto, saco]);
  // Vendido por producto (y, con uno elegido, por saco) en las fechas y la búsqueda de arriba. Sin las anuladas.
  const porProducto = useMemo(() => {
    const m = new Map<string, { qq: number; ventas: Set<string> }>();
    for (const v of buscadas) if (v.sale_status !== "CANCELLED") for (const l of v.items) {
      for (const clave of [TIPO_DE[l.producto], l.producto]) {
        if (!clave) continue;
        const x = m.get(clave) ?? { qq: 0, ventas: new Set<string>() };
        x.qq = r3(x.qq + Number(l.qq)); x.ventas.add(v.id); m.set(clave, x);
      }
    }
    const tipo = (n: string) => (n === TIPO_011 ? 0 : n === TIPO_CORRIENTE ? 1 : 2);
    return [...m].sort((a, b) => tipo(a[0]) - tipo(b[0]) || b[1].qq - a[1].qq);
  }, [buscadas]);
  const porSaco = useMemo(() => {
    if (!producto) return [];
    const m = new Map<string, { qq: number; bultos: number }>();
    for (const v of buscadas) if (v.sale_status !== "CANCELLED") for (const l of v.items) {
      if (!esDe(l, producto)) continue;
      const x = m.get(sacoDe(l)) ?? { qq: 0, bultos: 0 };
      x.qq = r3(x.qq + Number(l.qq)); x.bultos += bultosDe(l); m.set(sacoDe(l), x);
    }
    return [...m].sort((a, b) => b[1].qq - a[1].qq);
  }, [buscadas, producto]);
  const resumen = useMemo(() => {
    const vigentes = visibles.filter((v) => v.sale_status !== "CANCELLED");
    return {
      n: vigentes.length,
      total: vigentes.reduce((s, v) => s + (producto || saco ? lineasDe(v).reduce((a, l) => a + Number(l.total), 0) : Number(v.total_amount)), 0),
      qq: vigentes.reduce((s, v) => s + lineasDe(v).reduce((a, l) => a + Number(l.qq), 0), 0),
      cargo: vigentes.reduce((s, v) => s + Number(v.cargo_sacos?.monto ?? 0), 0),
      flete: vigentes.reduce((s, v) => s + Number(v.flete_monto ?? 0), 0)
    };
  }, [visibles, lineasDe, producto, saco]);
  const conVentas = useMemo(() => new Set(ventas.map((v) => v.accionista_id)), [ventas]);

  return (
    <div className="tablePanel histVentas">
      <div className="histVentas__cab">
        <h2 style={{ margin: 0 }}>📊 Historial de ventas</h2>
        <div className="histVentas__fechas">
          <label><span>Desde</span><input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} /></label>
          <label><span>Hasta</span><input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} /></label>
          <label className="histVentas__cliente"><span>🔎 Buscar</span>
            <input list="histVentasClientes" value={cliente} placeholder="Cliente, producto, saco, N°, QQ o valor" onChange={(e) => setCliente(e.target.value)} />
            <datalist id="histVentasClientes">{clientes.map((c) => <option key={c} value={c} />)}</datalist>
          </label>
          {cliente && <button type="button" className="btnSecondary" title="Borrar la búsqueda" onClick={() => setCliente("")}>✕</button>}
          <button type="button" className="btnSecondary" onClick={() => void cargar()} disabled={cargando}>{cargando ? "Cargando…" : "↻"}</button>
        </div>
      </div>
      <div className="histVentas__socios" role="group" aria-label="Socio">
        {socios.map((s) => (
          <button key={s.id} type="button" className={socio === s.id ? "on" : ""} onClick={() => setSocio(s.id)}>
            {s.name}{!conVentas.has(s.id) ? " · sin ventas" : ""}
          </button>
        ))}
      </div>
      {porProducto.length > 0 && (
        <div className="histVentas__productos" role="group" aria-label="Vendido por producto">
          <small>Vendido por producto · toca uno para ver solo sus ventas («Todo el 0.11» suma Flor, Oso, Lira Verde, Lira Azul y el suelto; «Todo el Corriente», Conejo y el suelto)</small>
          {porProducto.map(([nombre, x]) => (
            <button key={nombre} type="button" className={`${producto === nombre ? "on" : ""}${nombre === TIPO_011 || nombre === TIPO_CORRIENTE ? " es-tipo" : ""}`} aria-pressed={producto === nombre}
              onClick={() => { setProducto(producto === nombre ? "" : nombre); setSaco(""); }}>
              {nombre} <b>{qqTxt(x.qq)}</b> <span>{x.ventas.size} {x.ventas.size === 1 ? "venta" : "ventas"}</span>
            </button>
          ))}
          {porSaco.length > 0 && (
            <div className="histVentas__sacos">
              <small>{producto} por saco</small>
              {porSaco.map(([nombre, x]) => (
                <button key={nombre} type="button" className={saco === nombre ? "on" : ""} aria-pressed={saco === nombre} onClick={() => setSaco(saco === nombre ? "" : nombre)}>
                  {nombre} <b>{qqTxt(x.qq)}</b>{x.bultos > 0 && <span> {x.bultos} bultos</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="histVentas__resumen">
        <div><small>Ventas</small><b>{resumen.n}</b></div>
        <div><small>Total vendido</small><b>{money(resumen.total)}</b></div>
        <div><small>Cantidad</small><b>{qqTxt(resumen.qq)}</b></div>
        {!producto && !saco && <><div><small>Cobro Matriz por sacos</small><b>{money(resumen.cargo)}</b></div>
        <div><small>Fletes</small><b>{money(resumen.flete)}</b></div></>}
      </div>
      {error && <p className="cfgAviso">{error}</p>}
      {!cargando && visibles.length === 0 && <p className="muted">No hay ventas en esas fechas{socio ? " para este socio" : ""}{cliente ? ` que digan «${cliente}»` : ""}.</p>}
      {visibles.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table className="histVentas__tabla">
            <thead>
              <tr><th>Fecha</th><th>Socio</th><th>Venta</th><th>Cliente</th><th className="num">QQ</th><th className="num">Total</th><th>Pago</th><th className="num">Sacos Matriz</th><th></th></tr>
            </thead>
            <tbody>
              {visibles.map((v) => {
                const lineas = lineasDe(v);
                const qq = lineas.reduce((a, l) => a + Number(l.qq), 0);
                const total = producto || saco ? lineas.reduce((a, l) => a + Number(l.total), 0) : Number(v.total_amount);
                const anulada = v.sale_status === "CANCELLED";
                const forma = FORMA[v.forma_pago_pedido ?? ""] ?? (v.medio_cobro === "BANCO" ? "🏦 Banco" : v.medio_cobro ? "💵 Efectivo" : v.payment_status === "PAID" ? "✓ Pagado" : "📋 Crédito");
                const estado = anulada ? "🚫 Anulada" : v.payment_status === "PAID" ? "✓ Pagado" : v.payment_status === "PARTIAL" ? `⏳ Debe ${money(Number(v.saldo_pendiente ?? 0))}` : `📋 Debe ${money(Number(v.saldo_pendiente ?? v.total_amount))}`;
                const open = abierta === v.id;
                return (
                  <Fragment key={v.id}>
                    <tr className={`${anulada ? "is-anulada" : ""} ${open ? "is-open" : ""}`} onClick={() => setAbierta(open ? null : v.id)}>
                      <td>{new Date(v.created_at).toLocaleDateString("es-EC")}<span className="histVentas__clienteMovil">{v.customer_name ?? "Sin cliente"}</span></td>
                      <td><span className="histVentas__chip">{v.accionista_name}</span></td>
                      <td><strong>{v.sale_number.replace(/^VEN-\d{8}/, "VEN-")}</strong>{v.order_number ? <small className="muted"> · {v.order_number.replace(/^PED-\d{8}/, "PED-")}</small> : null}</td>
                      <td>{v.customer_name ?? "Sin cliente"}
                        <small className="muted histVentas__lineas">{lineas.map((l) => `${Number(l.qq).toFixed(2)} ${l.producto}${l.presentacion ? ` (${l.presentacion})` : ""}`).join(" · ")}</small></td>
                      <td className="num">{qq.toFixed(2)}</td>
                      <td className="num"><strong>{money(total)}</strong></td>
                      <td>{forma}<br /><small className="muted">{estado}</small></td>
                      <td className="num">{v.cargo_sacos ? money(Number(v.cargo_sacos.monto)) : "—"}</td>
                      <td>{open ? "▲" : "▼"}</td>
                    </tr>
                    {open && (
                      <tr className="histVentas__detalle">
                        <td colSpan={9}>
                          <div className="histVentas__bloques">
                            <section>
                              <h4>🍚 Lo que se vendió</h4>
                              <ul>
                                {v.items.map((l, i) => {
                                  const lb = lbDe(l.presentacion);
                                  const bultos = lb ? Math.round((Number(l.qq) * 100) / lb) : null;
                                  return (
                                    <li key={i}>
                                      <b>{Number(l.qq).toFixed(2)} QQ {l.producto}</b>
                                      {l.presentacion ? ` · ${l.presentacion}` : ""}
                                      {bultos ? ` = ${bultos} bultos` : ""}
                                      {` · ${money(Number(l.precio))}/QQ = ${money(Number(l.total))}`}
                                      {l.saco_propio ? <small className="muted"> (saco propio del socio)</small> : null}
                                    </li>
                                  );
                                })}
                              </ul>
                              {puedeCorregir && !anulada && v.items.every((l) => l.product_id) && (corrigiendo?.id !== v.id ? (
                                <button type="button" className="btnSecondary" style={{ marginTop: 6 }} onClick={(e) => {
                                  e.stopPropagation();
                                  const precios: Record<string, string> = {};
                                  const cantidades: Record<string, string> = {};
                                  for (const l of v.items) { precios[l.product_id!] = String(Number(l.precio)); cantidades[l.product_id!] = String(Number(l.qq)); }
                                  setCorrigiendo({ id: v.id, precios, cantidades });
                                }}>✏️ Corregir cantidad o precio</button>
                              ) : (
                                <div className="histVentas__corregir" onClick={(e) => e.stopPropagation()} style={{ marginTop: 6, display: "grid", gap: 6 }}>
                                  {[...new Map(v.items.map((l) => [l.product_id!, l])).values()].map((l) => (
                                    <div key={l.product_id} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                      <b>{l.producto}</b>
                                      <label style={{ display: "flex", gap: 4, alignItems: "center" }}>QQ
                                        <input type="number" min="0" step="0.01" inputMode="decimal" style={{ width: 80 }} autoFocus
                                          value={corrigiendo.cantidades[l.product_id!] ?? ""}
                                          onChange={(e) => setCorrigiendo({ ...corrigiendo, cantidades: { ...corrigiendo.cantidades, [l.product_id!]: e.target.value } })}
                                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void guardarPrecio(v); } if (e.key === "Escape") setCorrigiendo(null); }} />
                                      </label>
                                      <label style={{ display: "flex", gap: 4, alignItems: "center" }}>× $/QQ
                                        <input type="number" min="0" step="0.01" inputMode="decimal" style={{ width: 90 }}
                                          value={corrigiendo.precios[l.product_id!] ?? ""}
                                          onChange={(e) => setCorrigiendo({ ...corrigiendo, precios: { ...corrigiendo.precios, [l.product_id!]: e.target.value } })}
                                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void guardarPrecio(v); } if (e.key === "Escape") setCorrigiendo(null); }} />
                                      </label>
                                    </div>
                                  ))}
                                  <small className="muted">Nuevo total: <b>{money(Math.round(v.items.reduce((s, l) => s + (Number(corrigiendo.cantidades[l.product_id!] ?? l.qq) || 0) * (Number(corrigiendo.precios[l.product_id!]) || 0), 0) * 100) / 100)}</b> (antes {money(Number(v.total_amount))})</small>
                                  <div style={{ display: "flex", gap: 6 }}>
                                    <button type="button" className="primary" disabled={guardando} onClick={() => void guardarPrecio(v)}>{guardando ? "Guardando…" : "✓ Guardar"}</button>
                                    <button type="button" className="btnGhost" disabled={guardando} onClick={() => setCorrigiendo(null)}>Cancelar</button>
                                  </div>
                                </div>
                              ))}
                            </section>
                            <section>
                              <h4>🛍️ Sacos que se descontaron</h4>
                              {v.sacos.length === 0 ? <p className="muted">Ninguno (granel o saco del proveedor).</p> : (
                                <ul>{v.sacos.map((s, i) => <li key={i}><b>{s.sacos}</b> × {s.tipo} <small className="muted">({s.de_matriz ? "bodega de la Matriz" : "sacos propios del socio"})</small></li>)}</ul>
                              )}
                            </section>
                            <section>
                              <h4>🏭 Cobro de la Matriz por sacos</h4>
                              {!v.cargo_sacos ? (
                                <p className="muted">{v.accionista_tipo === "MATRIZ" ? "No aplica: vende la Matriz." : "Sin cobro (sacos de 100 LB o más, o saco propio/proveedor)."}</p>
                              ) : (
                                <>
                                  <ul>
                                    {Object.entries(v.cargo_sacos.detalle ?? {}).map(([tramo, d]) => (
                                      <li key={tramo}>{d.sacos} bultos de hasta {tramo.replace("lb", " LB")} × {money(Number(d.tarifa))} = <b>{money(Number(d.subtotal))}</b></li>
                                    ))}
                                  </ul>
                                  <p style={{ margin: "4px 0 0" }}>Total <b>{money(Number(v.cargo_sacos.monto))}</b> · {v.accionista_name} lo debe a la Matriz (Por Pagar) · {v.cargo_sacos.estado === "PAID" ? "pagado" : "pendiente"}</p>
                                </>
                              )}
                            </section>
                            <section>
                              <h4>🚚 Entrega</h4>
                              <p style={{ margin: 0 }}>
                                {v.flete_monto ? <>Flete {money(Number(v.flete_monto))} con {v.flete_activo_nombre ?? "carro de Transporte"}</> : "Sin flete de Transporte"}
                                {v.guia_number ? <> · Guía N° {v.guia_number}</> : null}
                              </p>
                            </section>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>
        Toca una venta para ver el detalle{puedeCorregir ? " (con «✏️ Corregir cantidad o precio» si se ingresó mal)" : ""}. Para imprimir el recibo, la guía o anular, usa «Ventas realizadas» al final de la Cola de Despachos con ese socio activo.
      </p>
    </div>
  );
}
