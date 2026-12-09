// 🧪 Fomentos › Stock de insumos (dueño 2026-12-09): líquidos e insumos comprados con plata personal (p. ej. «Rovinson
// Insumo Personal») para entregar como fomento. Compra = suma al stock + Por Pagar a favor del que compró (sin caja).
// Entrega = resta del stock y se carga al agricultor en su fomento. Stock, deuda e historial en una sola pantalla.
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money, hoyLocal } from "../format";
import { ElegirBuscando } from "./BuscadorCombo";
import { confirmar, pedirTexto } from "./Dialogo";
import { adminPuedeCorregir } from "../correccion";

type Producto = { id: string; nombre: string; unidad: string; precio: number; activo: boolean; supplier_id: string; proveedor: string; stock: number; comprado: number; entregado: number; valor: number };
type Deuda = { supplier_id: string; proveedor: string; compras: number; comprado: number; debe: number };
type Mov = {
  id: string; fecha: string; tipo: "COMPRA" | "ENTREGA" | "AJUSTE"; cantidad: number; precio: number; valor: number; nombre: string; unidad: string;
  proveedor: string; agricultor: string | null; cultivo: string | null; notas: string | null; anulado_at: string | null; anulado_motivo: string | null; stock_despues: number | null;
};
type Fomento = { id: string; farmer_name: string; accionista_id: string; socio: string };
type Renglon = { insumo_id: string; nombre: string; unidad: string; cantidad: string; precio: string };

const UNIDADES = ["UNIDAD", "LITRO", "GALÓN", "FRASCO", "FUNDA", "SACO", "KILO", "CANECA"];
const num = (s: string) => Number(String(s).replace(",", ".")) || 0;
const fmtQ = (n: number) => Number(n).toLocaleString("es-EC", { maximumFractionDigits: 3 });
const ddmm = (f: string) => f.slice(0, 10).split("-").reverse().join("/");

export default function StockInsumosFomento({ avisar, accionistaId, onCambio }: {
  avisar: (m: string, t?: "success" | "error") => void; accionistaId: string | null; onCambio?: () => void;
}) {
  const [productos, setProductos] = useState<Producto[]>([]);
  const [deuda, setDeuda] = useState<Deuda[]>([]);
  const [movs, setMovs] = useState<Mov[]>([]);
  const [fomentos, setFomentos] = useState<Fomento[]>([]);
  const [proveedores, setProveedores] = useState<Array<{ id: string; name: string }>>([]);
  const [vista, setVista] = useState<"stock" | "compra" | "entrega" | "historial">("stock");
  const [busy, setBusy] = useState(false);
  const [filtro, setFiltro] = useState("");

  const cargar = useCallback(async () => {
    try {
      const r = await apiGet<{ productos: Producto[]; deuda: Deuda[] }>("/fomentos/insumos-stock");
      setProductos(r.productos); setDeuda(r.deuda);
      setMovs(await apiGet<Mov[]>("/fomentos/insumos-stock/movimientos"));
    } catch (e) { avisar((e as Error).message, "error"); }
  }, [avisar]);
  useEffect(() => { cargar(); }, [cargar, accionistaId]);
  useEffect(() => {
    apiGet<Fomento[]>("/fomentos/para-informe").then(setFomentos).catch(() => setFomentos([]));
    apiGet<Array<{ id: string; name: string }>>("/suppliers?all=1").then(setProveedores).catch(() => setProveedores([]));
  }, [accionistaId]);

  // ── Compra (o stock que ya se tiene) ────────────────────────────────────────
  const provDefecto = useMemo(() => proveedores.find((p) => /rovinson insumo personal/i.test(p.name))?.id ?? "", [proveedores]);
  const [compra, setCompra] = useState<{ supplier_id: string; fecha: string; detalle: string; renglones: Renglon[] }>({ supplier_id: "", fecha: hoyLocal(), detalle: "", renglones: [] });
  useEffect(() => { if (!compra.supplier_id && provDefecto) setCompra((c) => ({ ...c, supplier_id: provDefecto })); }, [provDefecto, compra.supplier_id]);
  const nuevoRenglon = (): Renglon => ({ insumo_id: "", nombre: "", unidad: "UNIDAD", cantidad: "", precio: "" });
  const totalCompra = compra.renglones.reduce((t, r) => t + num(r.cantidad) * num(r.precio), 0);
  async function guardarCompra() {
    const renglones = compra.renglones.filter((r) => (r.insumo_id || r.nombre.trim()) && num(r.cantidad) > 0);
    if (!compra.supplier_id) return avisar("Elige quién compró (proveedor).", "error");
    if (!renglones.length) return avisar("Agrega al menos un producto con cantidad.", "error");
    const prov = proveedores.find((p) => p.id === compra.supplier_id)?.name ?? "";
    if (!(await confirmar(`Entran ${renglones.length} producto(s) al stock y nace una Por Pagar a ${prov} por ${money(totalCompra)}. No toca la caja. ¿Guardar?`))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ total: number }>("/fomentos/insumos-stock/compra", {
        supplier_id: compra.supplier_id, fecha: compra.fecha, detalle: compra.detalle || undefined,
        renglones: renglones.map((x) => ({ insumo_id: x.insumo_id || undefined, nombre: x.insumo_id ? undefined : x.nombre, unidad: x.unidad, cantidad: num(x.cantidad), precio: num(x.precio) }))
      });
      avisar(`Compra guardada: ${money(r.total)} en Por Pagar a ${prov}.`, "success");
      setCompra({ supplier_id: compra.supplier_id, fecha: hoyLocal(), detalle: "", renglones: [] });
      await cargar(); setVista("stock"); onCambio?.();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setBusy(false); }
  }

  // ── Entrega a un fomento ─────────────────────────────────────────────────────
  const [entrega, setEntrega] = useState<{ fomento_id: string; fecha: string; cultivo: string; renglones: Renglon[] }>({ fomento_id: "", fecha: hoyLocal(), cultivo: "", renglones: [] });
  const misFomentos = fomentos.filter((f) => f.accionista_id === accionistaId);
  const conStock = productos.filter((p) => p.stock > 0.0005);
  const totalEntrega = entrega.renglones.reduce((t, r) => t + num(r.cantidad) * num(r.precio), 0);
  async function guardarEntrega() {
    const renglones = entrega.renglones.filter((r) => r.insumo_id && num(r.cantidad) > 0);
    if (!entrega.fomento_id) return avisar("Elige el agricultor (fomento).", "error");
    if (!renglones.length) return avisar("Agrega al menos un producto con cantidad.", "error");
    const agr = fomentos.find((f) => f.id === entrega.fomento_id)?.farmer_name ?? "";
    if (!(await confirmar(`Se le cargan ${money(totalEntrega)} a ${agr} en su fomento y sale del stock. ¿Guardar?`))) return;
    setBusy(true);
    try {
      await apiPost("/fomentos/insumos-stock/entrega", {
        fomento_id: entrega.fomento_id, fecha: entrega.fecha, cultivo: entrega.cultivo || undefined,
        renglones: renglones.map((x) => ({ insumo_id: x.insumo_id, cantidad: num(x.cantidad), precio: num(x.precio) || undefined }))
      });
      avisar(`Entregado a ${agr}: ${money(totalEntrega)} cargado a su fomento.`, "success");
      setEntrega({ fomento_id: "", fecha: hoyLocal(), cultivo: "", renglones: [] });
      await cargar(); setVista("stock"); onCambio?.();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setBusy(false); }
  }

  async function ajustar(p: Producto) {
    const t = await pedirTexto(`Conteo físico de ${p.nombre}\nEl sistema dice ${fmtQ(p.stock)} ${p.unidad.toLowerCase()}. ¿Cuánto hay de verdad?`);
    if (t == null || t.trim() === "") return;
    const motivo = await pedirTexto("¿Por qué no cuadra? (p. ej. se regó, se contó mal)");
    if (!motivo || motivo.trim().length < 3) return;
    try { await apiPost("/fomentos/insumos-stock/ajuste", { insumo_id: p.id, contado: num(t), motivo }); avisar("Stock ajustado.", "success"); await cargar(); }
    catch (e) { avisar((e as Error).message, "error"); }
  }
  async function cambiarPrecio(p: Producto) {
    const t = await pedirTexto(`Precio de ${p.nombre} por ${p.unidad.toLowerCase()} (lo que se le carga al agricultor)`, String(p.precio || ""));
    if (t == null || t.trim() === "") return;
    try {
      const r = await fetchPatch(`/fomentos/insumos-stock/productos/${p.id}`, { precio: num(t) });
      if (!r) throw new Error("No se pudo cambiar el precio");
      avisar("Precio guardado.", "success"); await cargar();
    } catch (e) { avisar((e as Error).message, "error"); }
  }
  async function anular(m: Mov) {
    const motivo = await pedirTexto(`Anular la compra de ${m.nombre} del ${ddmm(m.fecha)} (se anulan todos los productos de esa compra y su Por Pagar). Motivo:`);
    if (!motivo || motivo.trim().length < 3) return;
    try { await apiPost(`/fomentos/insumos-stock/compra/${m.id}/anular`, { motivo }); avisar("Compra anulada.", "success"); await cargar(); onCambio?.(); }
    catch (e) { avisar((e as Error).message, "error"); }
  }

  const valorStock = productos.reduce((t, p) => t + (p.valor || 0), 0);
  const debeTotal = deuda.reduce((t, d) => t + d.debe, 0);
  const visibles = productos.filter((p) => !filtro || p.nombre.toLowerCase().includes(filtro.toLowerCase()));
  const optsProd = (lista: Producto[]) => lista.map((p) => ({ key: p.id, titulo: p.nombre, detalle: `${fmtQ(p.stock)} ${p.unidad.toLowerCase()} · ${money(p.precio)}`, etiqueta: p.proveedor }));

  const tabla = (renglones: Renglon[], set: (r: Renglon[]) => void, modo: "compra" | "entrega") => (
    <div style={{ overflowX: "auto" }}>
      <table className="cajaTable" style={{ marginTop: 6 }}>
        <thead><tr><th>Producto</th><th>Unidad</th><th className="num">Cantidad</th><th className="num">Precio</th><th className="num">Total</th><th /></tr></thead>
        <tbody>
          {renglones.map((r, i) => {
            const cambiar = (x: Partial<Renglon>) => set(renglones.map((y, j) => (j === i ? { ...y, ...x } : y)));
            const prod = productos.find((p) => p.id === r.insumo_id);
            return (
              <tr key={i}>
                <td style={{ minWidth: 220 }}>
                  {modo === "compra" && !r.insumo_id ? (
                    <div style={{ display: "flex", gap: 6 }}>
                      <select value="" onChange={(e) => { const p = productos.find((x) => x.id === e.target.value); if (p) cambiar({ insumo_id: p.id, nombre: p.nombre, unidad: p.unidad, precio: String(p.precio || "") }); }}>
                        <option value="">— ya registrado —</option>
                        {productos.filter((p) => p.supplier_id === compra.supplier_id).map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
                      </select>
                      <input placeholder="o nombre nuevo" value={r.nombre} onChange={(e) => cambiar({ nombre: e.target.value.toUpperCase() })} />
                    </div>
                  ) : modo === "entrega" && !r.insumo_id ? (
                    <ElegirBuscando id={`ent-${i}`} placeholder="Buscar producto con stock…" opciones={optsProd(conStock)} valor="" vacio="Sin stock con ese nombre"
                      onCambiar={(k) => { const p = productos.find((x) => x.id === k); if (p) cambiar({ insumo_id: p.id, nombre: p.nombre, unidad: p.unidad, precio: String(p.precio || "") }); }} />
                  ) : (
                    <span><b>{r.nombre}</b>{modo === "entrega" && prod ? <small className="muted"> · hay {fmtQ(prod.stock)}</small> : null}
                      <button type="button" className="btnGhost" style={{ marginLeft: 6 }} onClick={() => cambiar({ insumo_id: "", nombre: "" })}>Cambiar</button></span>
                  )}
                </td>
                <td>
                  {modo === "compra" && !r.insumo_id
                    ? <select value={r.unidad} onChange={(e) => cambiar({ unidad: e.target.value })}>{UNIDADES.map((u) => <option key={u}>{u}</option>)}</select>
                    : (r.unidad || "—").toLowerCase()}
                </td>
                <td className="num"><input type="number" step="any" min="0" style={{ width: 90 }} value={r.cantidad} onChange={(e) => cambiar({ cantidad: e.target.value })} /></td>
                <td className="num"><input type="number" step="0.01" min="0" style={{ width: 90 }} value={r.precio} onChange={(e) => cambiar({ precio: e.target.value })} /></td>
                <td className="num">{money(num(r.cantidad) * num(r.precio))}</td>
                <td><button type="button" className="btnGhost" onClick={() => set(renglones.filter((_, j) => j !== i))}>✕</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button type="button" className="btnSecondary" style={{ marginTop: 6 }} onClick={() => set([...renglones, nuevoRenglon()])}>＋ Agregar producto</button>
    </div>
  );

  return (
    <div className="tablePanel">
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
        <div className="cj-card"><div className="muted" style={{ fontSize: 12 }}>🧪 Valor del stock</div><div style={{ fontSize: 22, fontWeight: 800 }}>{money(valorStock)}</div><div className="muted" style={{ fontSize: 12 }}>{conStock.length} productos con existencia</div></div>
        <div className="cj-card"><div className="muted" style={{ fontSize: 12 }}>📤 Se debe por estas compras</div><div style={{ fontSize: 22, fontWeight: 800, color: debeTotal > 0.005 ? "#b91c1c" : undefined }}>{money(debeTotal)}</div>
          {deuda.map((d) => <div key={d.supplier_id} style={{ fontSize: 12.5, display: "flex", justifyContent: "space-between" }}><span>{d.proveedor}</span><b>{money(d.debe)}</b></div>)}
          <div className="muted" style={{ fontSize: 11.5 }}>Se paga en Por Pagar (sin caja al comprar).</div>
        </div>
      </div>

      <nav className="cajaSubNav" style={{ marginTop: 10 }}>
        <button type="button" className={vista === "stock" ? "active" : ""} onClick={() => setVista("stock")}>📦 Stock</button>
        <button type="button" className={vista === "compra" ? "active" : ""} onClick={() => { setVista("compra"); if (!compra.renglones.length) setCompra((c) => ({ ...c, renglones: [nuevoRenglon()] })); }}>🛒 Compra (entra)</button>
        <button type="button" className={vista === "entrega" ? "active" : ""} onClick={() => { setVista("entrega"); if (!entrega.renglones.length) setEntrega((c) => ({ ...c, renglones: [nuevoRenglon()] })); }}>🌱 Entregar a fomento (sale)</button>
        <button type="button" className={vista === "historial" ? "active" : ""} onClick={() => setVista("historial")}>📜 Entradas y salidas</button>
      </nav>

      {vista === "stock" && (
        <>
          <input placeholder="Buscar producto…" value={filtro} onChange={(e) => setFiltro(e.target.value)} style={{ maxWidth: 280, marginTop: 8 }} />
          <div style={{ overflowX: "auto" }}>
            <table className="cajaTable" style={{ marginTop: 6 }}>
              <thead><tr><th>Producto</th><th>Unidad</th><th className="num">Comprado</th><th className="num">Entregado</th><th className="num">Stock</th><th className="num">Precio</th><th className="num">Valor</th><th>De</th><th /></tr></thead>
              <tbody>
                {visibles.length === 0 ? <tr><td colSpan={9} className="muted" style={{ textAlign: "center", padding: 14 }}>Sin productos. Regístralos con «🛒 Compra».</td></tr>
                  : visibles.map((p) => (
                    <tr key={p.id} style={{ opacity: p.stock > 0.0005 ? 1 : 0.6 }}>
                      <td><b>{p.nombre}</b></td>
                      <td>{p.unidad.toLowerCase()}</td>
                      <td className="num">{fmtQ(p.comprado)}</td>
                      <td className="num">{fmtQ(p.entregado)}</td>
                      <td className="num" style={{ fontWeight: 800, color: p.stock < -0.0005 ? "#b91c1c" : undefined }}>{fmtQ(p.stock)}</td>
                      <td className="num">{p.precio > 0 ? money(p.precio) : <button type="button" className="btnGhost" onClick={() => cambiarPrecio(p)}>⚠️ poner precio</button>}</td>
                      <td className="num">{money(p.valor)}</td>
                      <td className="muted" style={{ fontSize: 12 }}>{p.proveedor}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {p.precio > 0 && <button type="button" className="btnGhost" title="Cambiar precio" onClick={() => cambiarPrecio(p)}>✏️</button>}
                        {adminPuedeCorregir() && <button type="button" className="btnGhost" title="Conteo físico" onClick={() => ajustar(p)}>🔢</button>}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {vista === "compra" && (
        <div style={{ marginTop: 8 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <label><span>¿Quién compró? (se le debe)</span>
              <select value={compra.supplier_id} onChange={(e) => setCompra({ ...compra, supplier_id: e.target.value })}>
                <option value="">— elegir —</option>
                {proveedores.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label><span>Fecha</span><input type="date" value={compra.fecha} max={hoyLocal()} onChange={(e) => setCompra({ ...compra, fecha: e.target.value })} /></label>
            <label style={{ flex: 1, minWidth: 200 }}><span>Detalle (opcional)</span><input value={compra.detalle} placeholder="Ej: factura 123, almacén…" onChange={(e) => setCompra({ ...compra, detalle: e.target.value })} /></label>
          </div>
          {tabla(compra.renglones, (r) => setCompra({ ...compra, renglones: r }), "compra")}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, flexWrap: "wrap", gap: 8 }}>
            <b>Total a Por Pagar: {money(totalCompra)}</b>
            <button type="button" className="primary" disabled={busy} onClick={guardarCompra}>{busy ? "Guardando…" : "💾 Guardar compra"}</button>
          </div>
        </div>
      )}

      {vista === "entrega" && (
        <div style={{ marginTop: 8 }}>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ minWidth: 260, flex: 1 }}><span>Agricultor (fomento)</span>
              <ElegirBuscando id="stock-fom" placeholder="Buscar agricultor…" valor={entrega.fomento_id} vacio="No tiene fomento activo con este socio"
                opciones={misFomentos.map((f) => ({ key: f.id, titulo: f.farmer_name, etiqueta: f.socio }))} onCambiar={(k) => setEntrega({ ...entrega, fomento_id: k })} />
            </label>
            <label><span>Fecha</span><input type="date" value={entrega.fecha} max={hoyLocal()} onChange={(e) => setEntrega({ ...entrega, fecha: e.target.value })} /></label>
            <label><span>Cultivo / lote (opcional)</span><input value={entrega.cultivo} placeholder="Ej: arroz, 5 cuadras" onChange={(e) => setEntrega({ ...entrega, cultivo: e.target.value })} /></label>
          </div>
          {tabla(entrega.renglones, (r) => setEntrega({ ...entrega, renglones: r }), "entrega")}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, flexWrap: "wrap", gap: 8 }}>
            <b>Se carga al agricultor: {money(totalEntrega)}</b>
            <button type="button" className="primary" disabled={busy} onClick={guardarEntrega}>{busy ? "Guardando…" : "🌱 Entregar"}</button>
          </div>
          <p className="muted" style={{ fontSize: 12 }}>Sale del stock y queda como entrega en su fomento (con su interés como cualquier entrega). No crea deuda nueva: ya se debe desde la compra. Si borras la entrega en el fomento, el stock vuelve solo.</p>
        </div>
      )}

      {vista === "historial" && (
        <div style={{ overflowX: "auto" }}>
          <table className="cajaTable" style={{ marginTop: 8 }}>
            <thead><tr><th>Fecha</th><th>Mov.</th><th>Producto</th><th className="num">Cantidad</th><th className="num">Precio</th><th className="num">Valor</th><th className="num">Stock</th><th>Agricultor / detalle</th><th /></tr></thead>
            <tbody>
              {movs.length === 0 ? <tr><td colSpan={9} className="muted" style={{ textAlign: "center", padding: 14 }}>Sin movimientos.</td></tr>
                : movs.map((m) => (
                  <tr key={m.id} style={{ opacity: m.anulado_at ? 0.5 : 1, textDecoration: m.anulado_at ? "line-through" : undefined }}>
                    <td style={{ whiteSpace: "nowrap" }}>{ddmm(m.fecha)}</td>
                    <td>{m.tipo === "COMPRA" ? "🛒 Entra" : m.tipo === "ENTREGA" ? "🌱 Sale" : "🔢 Ajuste"}</td>
                    <td><b>{m.nombre}</b> <small className="muted">{m.unidad.toLowerCase()}</small></td>
                    <td className="num" style={{ color: m.cantidad < 0 ? "#b91c1c" : "#15803d", fontWeight: 700 }}>{m.cantidad > 0 ? "+" : ""}{fmtQ(m.cantidad)}</td>
                    <td className="num">{m.precio ? money(m.precio) : "—"}</td>
                    <td className="num">{m.valor ? money(m.valor) : "—"}</td>
                    <td className="num">{m.stock_despues != null && !m.anulado_at ? fmtQ(m.stock_despues) : "—"}</td>
                    <td style={{ fontSize: 12.5 }}>{m.agricultor ?? m.proveedor}{m.cultivo ? ` · ${m.cultivo}` : ""}{m.notas ? <div className="muted">{m.notas}</div> : null}{m.anulado_motivo ? <div className="muted">Anulado: {m.anulado_motivo}</div> : null}</td>
                    <td>{m.tipo === "COMPRA" && !m.anulado_at && adminPuedeCorregir() ? <button type="button" className="btnGhost" onClick={() => anular(m)}>Anular</button> : null}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

async function fetchPatch(path: string, body: unknown): Promise<boolean> {
  const { apiFetch } = await import("../api");
  const r = await apiFetch(path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || "No se pudo guardar");
  return true;
}
