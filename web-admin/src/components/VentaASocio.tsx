import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar, pedirTexto } from "./Dialogo";

// 🤝 VENTA A OTRO SOCIO (pedido del dueño 2026-12-18: «un socio quiere vender unos de sus productos a otro socio»).
// Vende el accionista de esta caja; compra otro socio del ERP. Cualquier producto (el arroz en cáscara va por lote:
// «🔄 Transferir lote» en Inventario). Sale del inventario del que vende y entra al del que compra, en la misma bodega.
// Se paga de cualquier modo: todo, una parte o nada (queda debiendo), en efectivo o por transferencia. Lo pagado sale de
// la caja del que compra y entra a esta; lo que falta queda en Por Cobrar ↔ Por Pagar entre los dos.

type Socio = { id: string; name: string };
type Producto = { id: string; name: string; product_type: string };
type Bodega = { id: string; name: string; type: string };
type StockFila = { product_id?: string; warehouse_id?: string; ownership: string; quantity: string | number };
type Linea = { k: number; product_id: string; warehouse_id: string; qq: string; precio: string };
type Venta = {
  id: string; sale_number: string; fecha: string; vendedor_id: string; vendedor: string; comprador_id: string; comprador: string;
  total: number; pagado_al_vender: number; debe: number;
  lineas: Array<{ producto: string; qq: number; precio: number; total: number; bodega: string | null }>;
};
type Forma = "" | "todo" | "parte" | "debe";

const num = (s: string) => Number(String(s).trim().replace(",", "."));
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const fmtQQ = (q: number) => `${(Math.round(q * 100) / 100).toFixed(2)} QQ`;
const hoyEc = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
const fechaTxt = (f: string) => f.split("-").reverse().join("/");
const diaDe = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }) : undefined);

/** Lo que paga ahora según la forma elegida. Lógica pura. */
export function pagoDeVentaSocio(forma: Forma, total: number, parte: string): number {
  if (forma === "todo") return r2(total);
  if (forma === "parte") return r2(num(parte));
  return 0;
}

export function VentaASocio({ vendedor, socios, productos, bodegas, bodegaDefecto, cajaId, abiertaEl, puedeAnular, avisar, onCambio }: {
  /** El accionista de esta caja (el que vende). */
  vendedor: string;
  /** Los otros accionistas del ERP (los que pueden comprar). */
  socios: Socio[];
  productos: Producto[];
  bodegas: Bodega[];
  bodegaDefecto: string | null;
  cajaId: string | null;
  abiertaEl: string | null;
  puedeAnular: boolean;
  avisar: (m: string, tipo?: "success" | "error" | "warn") => void;
  onCambio?: () => void;
}) {
  const nueva = useCallback((k: number): Linea => ({ k, product_id: "", warehouse_id: bodegaDefecto ?? "", qq: "", precio: "" }), [bodegaDefecto]);
  const [comprador, setComprador] = useState("");
  const [lineas, setLineas] = useState<Linea[]>(() => [nueva(1)]);
  const [forma, setForma] = useState<Forma>("");
  const [parte, setParte] = useState("");
  const [medio, setMedio] = useState<"EFECTIVO" | "BANCO">("EFECTIVO");
  const [fecha, setFecha] = useState(hoyEc());
  const [nota, setNota] = useState("");
  const [busy, setBusy] = useState(false);
  const [stock, setStock] = useState<StockFila[]>([]);
  const [ventas, setVentas] = useState<Venta[] | null>(null);

  const cargar = useCallback(async () => {
    try {
      const [s, v] = await Promise.all([apiGet<StockFila[]>("/inventory/stock"), apiGet<Venta[]>("/sales/a-socio?dias=60")]);
      setStock(s); setVentas(v);
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo leer las ventas a socios", "error"); }
  }, [avisar]);
  useEffect(() => { void cargar(); }, [cargar]);

  const tiene = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of stock) {
      if (s.ownership !== "OWNED" || !s.product_id || !s.warehouse_id) continue;
      const k = `${s.product_id}:${s.warehouse_id}`;
      m.set(k, (m.get(k) ?? 0) + Number(s.quantity || 0));
    }
    return m;
  }, [stock]);
  const nombreComprador = socios.find((s) => s.id === comprador)?.name ?? "el otro socio";
  const listas = lineas.map((l) => {
    const p = productos.find((x) => x.id === l.product_id), b = bodegas.find((x) => x.id === l.warehouse_id);
    const q = num(l.qq), pr = num(l.precio);
    return { ...l, p, b, q, pr, total: q > 0 && pr > 0 ? r2(q * pr) : 0, hay: tiene.get(`${l.product_id}:${l.warehouse_id}`) ?? 0 };
  });
  const total = r2(listas.reduce((s, l) => s + l.total, 0));
  const pago = pagoDeVentaSocio(forma, total, parte);
  const debe = r2(Math.max(0, total - pago));

  const poner = (k: number, x: Partial<Linea>) => setLineas((ls) => ls.map((l) => (l.k === k ? { ...l, ...x } : l)));

  async function guardar() {
    if (!cajaId) { avisar("Abre la caja para registrar la venta", "error"); return; }
    if (!comprador) { avisar("Elige a qué socio le vendes", "error"); return; }
    for (const l of listas) {
      if (!l.p) { avisar("Elige el producto de cada línea", "error"); return; }
      if (!l.b) { avisar(`Elige la bodega de ${l.p.name}`, "error"); return; }
      if (!(l.q > 0)) { avisar(`Escribe cuántos QQ de ${l.p.name}`, "error"); return; }
      if (!(l.pr > 0)) { avisar(`Escribe el precio por QQ de ${l.p.name}`, "error"); return; }
      if (l.b.type === "EXTERNO" && l.q > l.hay + 0.005) { avisar(`${vendedor} solo tiene ${fmtQQ(l.hay)} de ${l.p.name} en ${l.b.name}`, "error"); return; }
    }
    if (!forma) { avisar(`¿Cómo pagó ${nombreComprador}? Elige una opción`, "error"); return; }
    if (forma === "parte" && !(pago > 0 && pago < total)) { avisar(`Escribe cuánto pagó (más de $0 y menos de ${money(total)})`, "error"); return; }
    const faltan = listas.filter((l) => l.b?.type !== "EXTERNO" && l.q > l.hay + 0.005);
    const renglones = listas.map((l) => `• ${l.p!.name}: ${fmtQQ(l.q)} × ${money(l.pr)} = ${money(l.total)}${bodegas.length > 1 ? ` (${l.b!.name})` : ""}`).join("\n");
    const comoPago = pago > 0
      ? `\n💵 Pagó ${money(pago)} ${medio === "BANCO" ? "por transferencia" : "en efectivo"}: sale de la caja de ${nombreComprador} y entra a esta caja.` : "";
    const queda = debe > 0.005 ? `\n📝 Queda debiendo ${money(debe)}: Por Cobrar de ${vendedor} ↔ Por Pagar de ${nombreComprador}.` : "";
    const aviso = faltan.length ? `\n\n⚠️ A ${vendedor} no le alcanza ${faltan.map((l) => `${l.p!.name} (tiene ${fmtQQ(l.hay)})`).join(", ")}: su inventario quedará en negativo.` : "";
    const otroDia = fecha !== hoyEc() ? `\n📅 Con fecha ${fechaTxt(fecha)}.` : "";
    if (!(await confirmar(`🤝 ${vendedor} le vende a ${nombreComprador}:\n\n${renglones}\n\nTotal ${money(total)}. Sale del inventario de ${vendedor} y entra al de ${nombreComprador}.${comoPago}${queda}${otroDia}${aviso}`))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ sale_number: string; total: number; pagado: number; debe: number }>("/sales/a-socio", {
        cash_register_id: cajaId, comprador_id: comprador,
        items: listas.map((l) => ({ product_id: l.product_id, warehouse_id: l.warehouse_id, quantity_qq: l.q, precio_qq: l.pr })),
        pagado: pago, medio, fecha: fecha !== hoyEc() ? fecha : undefined, nota: nota.trim() || undefined
      });
      avisar(`🤝 Venta ${r.sale_number} a ${nombreComprador}: ${money(r.total)}${r.debe > 0.005 ? ` · debe ${money(r.debe)}` : " · pagada"}`, "success");
      setComprador(""); setLineas([nueva(1)]); setForma(""); setParte(""); setNota(""); setFecha(hoyEc());
      await cargar();
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo registrar la venta", "error"); } finally { setBusy(false); }
  }

  async function anular(v: Venta) {
    const motivo = await pedirTexto({
      titulo: `Anular la venta ${v.sale_number}`,
      mensaje: `${v.vendedor} → ${v.comprador} · ${money(v.total)}.\n\nEl producto vuelve a ${v.vendedor} y sale de ${v.comprador}; la deuda se anula y lo que pagó al llevarlo vuelve a su caja. Escribe el motivo:`
    });
    if (!motivo || motivo.trim().length < 3) return;
    setBusy(true);
    try {
      await apiPost(`/sales/a-socio/${v.id}/anular`, { motivo: motivo.trim() });
      avisar(`Venta ${v.sale_number} anulada`, "success");
      await cargar();
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo anular", "error"); } finally { setBusy(false); }
  }

  if (!socios.length) return <div className="cort"><div className="cj-card"><p className="muted">No hay otro socio en el ERP a quien venderle.</p></div></div>;

  return (
    <div className="cort">
      <div className="cort__form cj-card">
        <div className="cort__cab">
          <strong>🤝 Venta a otro socio</strong>
          <small>Vende <b>{vendedor}</b> (esta caja): sale de su inventario y entra al del socio que compra. El arroz en cáscara va por lote: «🔄 Transferir lote» en Inventario.</small>
        </div>

        <div className="cort__campo">
          <span>¿A qué socio le vende?</span>
          <div className="cort__chips">
            {socios.map((s) => <button key={s.id} type="button" className={comprador === s.id ? "is-on" : ""} onClick={() => setComprador(s.id)}>🤝 {s.name}</button>)}
          </div>
        </div>

        {listas.map((l, i) => {
          const falta = !!l.p && !!l.b && l.q > l.hay + 0.005;
          return (
            <div key={l.k} className="vsoc__linea">
              <label className="cort__campo">
                <span>{i === 0 ? "Producto" : `Producto ${i + 1}`}</span>
                <select value={l.product_id} onChange={(e) => poner(l.k, { product_id: e.target.value })}>
                  <option value="">— Elegir —</option>
                  {productos.map((p) => {
                    const h = tiene.get(`${p.id}:${l.warehouse_id}`) ?? 0;
                    return <option key={p.id} value={p.id}>{p.name}{Math.abs(h) > 0.005 ? ` · ${fmtQQ(h)}` : ""}</option>;
                  })}
                </select>
              </label>
              <label className="cort__campo">
                <span>Bodega</span>
                <select value={l.warehouse_id} onChange={(e) => poner(l.k, { warehouse_id: e.target.value })}>
                  <option value="">— Elegir —</option>
                  {bodegas.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label className="cort__campo">
                <span>QQ</span>
                <input type="number" inputMode="decimal" min="0" step="0.01" value={l.qq} onChange={(e) => poner(l.k, { qq: e.target.value })} placeholder="0" />
              </label>
              <label className="cort__campo">
                <span>Precio por QQ</span>
                <input type="number" inputMode="decimal" min="0" step="0.01" value={l.precio} onChange={(e) => poner(l.k, { precio: e.target.value })} placeholder="0.00" />
              </label>
              {lineas.length > 1
                ? <button type="button" className="btnGhost vsoc__quitar" title="Quitar este producto" onClick={() => setLineas((ls) => ls.filter((x) => x.k !== l.k))}>✕</button>
                : <span />}
              {l.p && l.b && (
                <div className={`vsoc__stock ${falta ? "is-falta" : ""}`}>
                  {vendedor} tiene {fmtQQ(l.hay)} de {l.p.name} en {l.b.name}
                  {falta && (l.b.type === "EXTERNO" ? " · ❌ no alcanza (lo de allá no queda en negativo)" : " · ⚠️ no alcanza: quedará en negativo")}
                  {l.total > 0 && <> · <b>{money(l.total)}</b></>}
                </div>
              )}
            </div>
          );
        })}
        <div className="cort__chips" style={{ marginBottom: 10 }}>
          <button type="button" onClick={() => setLineas((ls) => [...ls, nueva(Math.max(...ls.map((x) => x.k)) + 1)])} disabled={lineas.length >= 20}>➕ Otro producto</button>
        </div>

        <div className="cort__campo">
          <span>¿Cómo pagó {nombreComprador}?</span>
          <div className="cort__chips">
            <button type="button" className={forma === "todo" ? "is-on" : ""} onClick={() => setForma("todo")}>💵 Pagó todo</button>
            <button type="button" className={forma === "parte" ? "is-on" : ""} onClick={() => setForma("parte")}>✂️ Pagó una parte</button>
            <button type="button" className={forma === "debe" ? "is-on" : ""} onClick={() => setForma("debe")}>📝 Queda debiendo</button>
          </div>
        </div>
        {(forma === "todo" || forma === "parte") && (
          <div className="cort__fila">
            {forma === "parte" && (
              <label className="cort__campo">
                <span>¿Cuánto pagó?</span>
                <input type="number" inputMode="decimal" min="0" step="0.01" value={parte} onChange={(e) => setParte(e.target.value)} placeholder="0.00" />
              </label>
            )}
            <div className="cort__campo">
              <span>¿Efectivo o transferencia?</span>
              <div className="cort__chips">
                <button type="button" className={medio === "EFECTIVO" ? "is-on" : ""} onClick={() => setMedio("EFECTIVO")}>💵 Efectivo</button>
                <button type="button" className={medio === "BANCO" ? "is-on" : ""} onClick={() => setMedio("BANCO")}>🏦 Transferencia</button>
              </div>
            </div>
          </div>
        )}

        <div className="cort__fila">
          <label className="cort__campo">
            <span>📅 Fecha</span>
            <input type="date" value={fecha} min={diaDe(abiertaEl)} max={hoyEc()} onChange={(e) => setFecha(e.target.value || hoyEc())} />
          </label>
          <label className="cort__campo">
            <span>Nota <small>(opcional)</small></span>
            <input value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Ej.: para su pedido de la semana" maxLength={200} />
          </label>
        </div>

        <div className="cort__total">
          {total > 0
            ? <span>Total <b>{money(total)}</b>{forma && <> · {pago > 0 ? <>pagó <b>{money(pago)}</b>{medio === "BANCO" ? " por transferencia" : " en efectivo"}</> : "no pagó nada"}{debe > 0.005 && forma ? <> · queda debiendo <b>{money(debe)}</b></> : null}</>}</span>
            : <span className="muted">Escribe los QQ y el precio</span>}
          <button type="button" className="primary" disabled={busy} onClick={() => { void guardar(); }}>🤝 Registrar venta</button>
        </div>
      </div>

      <div className="cort__rep cj-card">
        <div className="cort__cab"><strong>Ventas entre socios</strong><small>de {vendedor} (vendió o compró) · últimos 60 días</small></div>
        {ventas && ventas.length === 0 && <p className="muted">Todavía no hay ventas entre socios.</p>}
        {ventas && ventas.length > 0 && (
          <div className="cort__tabla">
            <table>
              <thead><tr><th>Fecha</th><th>Vendió</th><th>Compró</th><th>Productos</th><th className="num">Total</th><th className="num">Pagó al llevarlo</th><th className="num">Debe hoy</th><th /></tr></thead>
              <tbody>
                {ventas.map((v) => (
                  <tr key={v.id}>
                    <td>{fechaTxt(v.fecha)}</td>
                    <td>{v.vendedor}</td>
                    <td>{v.comprador}</td>
                    <td style={{ whiteSpace: "normal" }}>{v.lineas.map((x) => `${x.producto} ${fmtQQ(x.qq)} × ${money(x.precio)}`).join(" · ")} <small className="muted">{v.sale_number}</small></td>
                    <td className="num">{money(v.total)}</td>
                    <td className="num">{v.pagado_al_vender > 0.005 ? money(v.pagado_al_vender) : "—"}</td>
                    <td className="num">{v.debe > 0.005 ? <b>{money(v.debe)}</b> : "✅"}</td>
                    <td>{puedeAnular && <button type="button" className="btnGhost" disabled={busy} onClick={() => { void anular(v); }}>Anular</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
