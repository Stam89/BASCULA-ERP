import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar } from "./Dialogo";

// 🔁 SELECTAR AQUÍ EN LA PILADORA (pedido del dueño 2026-12-18: «la selectora de JACOBO MACIAS está aquí en la piladora…
// cuando tenga que selectar algo lo hace el estibador de aquí con el pilador y no hay la opción en Selección para selectar
// el rechazo»). Entra el rechazo (a veces otro producto); salen arrocillo 3/4, fino y rechazo, y el rechazo limpio entra
// como CORRIENTE. En un solo paso: baja lo que entra, sube lo que salió, la selectora cobra su tarifa por QQ que entra
// (Por Pagar) y el pilador y el estibador cobran como en una pilada (Nómina).

type Producto = { id: string; code: string; name: string; stock: number };
type Info = { selectora: { proveedor: string; tarifa: number } | null; bodega: { id: string; name: string } | null; entra: Producto[]; sale: Producto[] };
type Linea = { k: number; product_id: string; qq: string };
type Tarifas = { pilador_per_qq: number; estibador_per_qq: number; estibador_per_arrocillo: number };

const num = (s: string) => Number(String(s).trim().replace(",", "."));
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const hoyEc = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
/** El nombre que ve el dueño: el rechazo limpio entra como corriente. */
const nombreSale = (p: Producto) => (p.code === "ARROZ-PILADO-CORRIENTE" ? "Corriente (rechazo limpio)" : p.name);
/** Lo que sale por defecto (vacío): las 4 líneas que dijo el dueño. */
const SALE_DEFECTO = ["ARROZ-PILADO-CORRIENTE", "ARROCILLO-34", "ARROCILLO-FINO", "RECHAZO"];

/** QQ sobre los que se cobra (igual que el servidor): el corriente/0.11 que SALE; si no sale, lo que salió sin rechazo ni polvillo. */
export function qqBaseSelectadoAqui(salidas: Array<{ code: string; quantity: number }>): number {
  const suma = (f: (c: string) => boolean) => r2(salidas.filter((l) => f(l.code)).reduce((s, l) => s + (Number(l.quantity) > 0 ? Number(l.quantity) : 0), 0));
  const pilado = suma((c) => /^ARROZ-PILADO/.test(c));
  return pilado > 0 ? pilado : suma((c) => c !== "RECHAZO" && c !== "POLVILLO");
}

/** Lo que cobra cada uno sobre el corriente que sale (dueño 2026-12-18, como su Excel). Lógica pura. */
export function cobrosSelectadoAqui(t: Tarifas, qqBase: number, qqArrocillo: number, tarifaSelectora: number) {
  return {
    pilador: r2(qqBase * t.pilador_per_qq),
    estibador: r2(qqBase * t.estibador_per_qq + qqArrocillo * t.estibador_per_arrocillo),
    selectora: r2(qqBase * tarifaSelectora)
  };
}

export function SelectarAqui({ socio, avisar, onHecho }: {
  socio: string;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void;
  onHecho: () => Promise<void> | void;
}) {
  const [info, setInfo] = useState<Info | null>(null);
  const [tarifas, setTarifas] = useState<Tarifas | null>(null);
  const [fecha, setFecha] = useState(hoyEc());
  const [pilador, setPilador] = useState("");
  const [estibador, setEstibador] = useState("");
  const [nota, setNota] = useState("");
  const [entra, setEntra] = useState<Linea[]>([{ k: 1, product_id: "", qq: "" }]);
  const [sale, setSale] = useState<Linea[]>([]);
  const [ocupado, setOcupado] = useState(false);

  const cargar = useCallback(async () => {
    const [i, t] = await Promise.all([apiGet<Info>(`/selection/aqui?fecha=${fecha}`), apiGet<Tarifas>("/labor/rates").catch(() => null)]);
    setInfo(i);
    setTarifas(t);
    setEntra((e) => (e.length === 1 && !e[0].product_id ? [{ k: 1, product_id: i.entra.find((p) => p.code === "RECHAZO")?.id ?? "", qq: "" }] : e));
    setSale((s) => (s.length ? s : SALE_DEFECTO.map((c, n) => ({ k: n + 1, product_id: i.sale.find((p) => p.code === c)?.id ?? "", qq: "" })).filter((l) => l.product_id)));
  }, [fecha]);
  useEffect(() => { cargar().catch((e) => avisar(e instanceof Error ? e.message : "No se pudo cargar", "error")); }, [cargar]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!info) return <div className="formPanel" style={{ gridColumn: "1 / -1" }}><p className="muted">Cargando…</p></div>;
  const prod = (id: string) => [...info.entra, ...info.sale].find((p) => p.id === id);
  const qqEntra = r2(entra.reduce((s, l) => s + (num(l.qq) > 0 ? num(l.qq) : 0), 0));
  const qqSale = r2(sale.reduce((s, l) => s + (num(l.qq) > 0 ? num(l.qq) : 0), 0));
  const qqArrocillo = r2(sale.filter((l) => /^ARROCILLO/.test(prod(l.product_id)?.code ?? "")).reduce((s, l) => s + (num(l.qq) > 0 ? num(l.qq) : 0), 0));
  const qqBase = qqBaseSelectadoAqui(sale.map((l) => ({ code: prod(l.product_id)?.code ?? "", quantity: num(l.qq) })));
  const cobros = tarifas && info.selectora ? cobrosSelectadoAqui(tarifas, qqBase, qqArrocillo, info.selectora.tarifa) : null;
  const faltaStock = entra.find((l) => { const p = prod(l.product_id); return p && num(l.qq) > p.stock + 0.0005; });

  const linea = (lista: Linea[], set: (l: Linea[]) => void, opciones: Producto[], esSale: boolean) => (
    <div className="selAqui__lineas">
      {lista.map((l, i) => {
        const p = prod(l.product_id);
        return (
          <div key={l.k} className="selAqui__linea">
            <select value={l.product_id} onChange={(e) => set(lista.map((x, j) => (j === i ? { ...x, product_id: e.target.value } : x)))}>
              <option value="">— Producto —</option>
              {opciones.map((o) => <option key={o.id} value={o.id}>{esSale ? nombreSale(o) : o.name}{esSale ? "" : ` · hay ${o.stock.toFixed(2)} QQ`}</option>)}
            </select>
            <input type="number" min="0" step="0.01" inputMode="decimal" placeholder="QQ" value={l.qq}
              onChange={(e) => set(lista.map((x, j) => (j === i ? { ...x, qq: e.target.value } : x)))} />
            {lista.length > 1 && <button type="button" className="btnGhost" aria-label="Quitar" onClick={() => set(lista.filter((_, j) => j !== i))}>✕</button>}
            {!esSale && p && num(l.qq) > p.stock + 0.0005 && <small className="selAqui__falta">Solo hay {p.stock.toFixed(2)} QQ de {p.name}</small>}
          </div>
        );
      })}
      <button type="button" className="btnGhost" onClick={() => set([...lista, { k: Date.now(), product_id: "", qq: "" }])}>+ Otro producto</button>
    </div>
  );

  async function guardar() {
    const inputs = entra.filter((l) => l.product_id && num(l.qq) > 0).map((l) => ({ product_id: l.product_id, quantity: num(l.qq) }));
    const outputs = sale.filter((l) => l.product_id && num(l.qq) > 0).map((l) => ({ product_id: l.product_id, quantity: num(l.qq) }));
    if (!inputs.length) { avisar("Escriba cuántos QQ entraron a la selectora", "error"); return; }
    if (!outputs.length) { avisar("Escriba cuántos QQ salieron de cada producto", "error"); return; }
    if (!pilador.trim() && !estibador.trim()) { avisar("Escriba quién lo hizo: el pilador y el estibador", "error"); return; }
    if (faltaStock) { avisar("No alcanza el producto que entra: revise las cantidades", "error"); return; }
    const ok = await confirmar(`¿Registrar lo selectado aquí? Entran ${qqEntra.toFixed(2)} QQ y salen ${qqSale.toFixed(2)} QQ.`
      + (cobros ? ` Selectora ${info!.selectora!.proveedor} ${money(cobros.selectora)}` : "")
      + (cobros && pilador.trim() ? ` · pilador ${pilador.trim().toUpperCase()} ${money(cobros.pilador)}` : "")
      + (cobros && estibador.trim() ? ` · estibador ${estibador.trim().toUpperCase()} ${money(cobros.estibador)}` : ""));
    if (!ok) return;
    setOcupado(true);
    try {
      const r = await apiPost<{ batch_number: string }>("/selection/aqui", {
        fecha, pilador_name: pilador.trim() || undefined, estibador_name: estibador.trim() || undefined, notes: nota.trim() || undefined, inputs, outputs
      });
      avisar(`🔁 ${r.batch_number} registrado: el inventario, la selectora y la nómina ya quedaron`, "success");
      setEntra([{ k: 1, product_id: "", qq: "" }]); setSale([]); setPilador(""); setEstibador(""); setNota("");
      await cargar();
      await onHecho();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo registrar", "error");
    } finally { setOcupado(false); }
  }

  return (
    <div className="formPanel selAqui" style={{ gridColumn: "1 / -1" }}>
      <h2 style={{ margin: 0 }}>🔁 Selectar aquí en la piladora</h2>
      <p className="muted" style={{ margin: "4px 0 10px" }}>
        Producto de <b>{socio}</b> que se pasa por la selectora{info.selectora ? <> de <b>{info.selectora.proveedor}</b> ({money(info.selectora.tarifa)}/QQ)</> : null} con
        el pilador y el estibador de aquí. Baja lo que entra, sube lo que salió (el rechazo limpio entra como <b>corriente</b>), y la
        selectora, el pilador y el estibador cobran sobre el <b>corriente que sale</b> (el estibador también por el arrocillo).
      </p>
      {!info.selectora && <div className="alertBox">No hay tarifa de la selectora vigente: póngala en Producción antes de registrar.</div>}
      <div className="selAqui__grid">
        <label className="selAqui__campo"><span>📅 Fecha</span><input type="date" value={fecha} max={hoyEc()} onChange={(e) => setFecha(e.target.value)} /></label>
        <label className="selAqui__campo"><span>Pilador</span><input type="text" value={pilador} maxLength={80} onChange={(e) => setPilador(e.target.value)} /></label>
        <label className="selAqui__campo"><span>Estibador</span><input type="text" value={estibador} maxLength={80} onChange={(e) => setEstibador(e.target.value)} /></label>
      </div>
      <div className="selAqui__dos">
        <div>
          <h3>⬇️ Entra a la selectora <small className="muted">{qqEntra.toFixed(2)} QQ</small></h3>
          {linea(entra, setEntra, info.entra, false)}
        </div>
        <div>
          <h3>⬆️ Sale <small className="muted">{qqSale.toFixed(2)} QQ{qqEntra > 0 ? ` · merma ${r2(qqEntra - qqSale).toFixed(2)} QQ` : ""}</small></h3>
          {linea(sale, setSale, info.sale, true)}
        </div>
      </div>
      <label className="selAqui__campo"><span>Nota (opcional)</span><input type="text" value={nota} maxLength={300} onChange={(e) => setNota(e.target.value)} /></label>
      {cobros && qqBase > 0 && (
        <div className="mzModal__resumen" style={{ marginTop: 10 }}>
          <span><small>Se cobra sobre</small><strong>{qqBase.toFixed(2)} QQ</strong></span>
          <span><small>Selectora · {info.selectora!.proveedor}</small><strong>{money(cobros.selectora)}</strong></span>
          <span><small>Pilador</small><strong>{pilador.trim() ? money(cobros.pilador) : "—"}</strong></span>
          <span><small>Estibador</small><strong>{estibador.trim() ? money(cobros.estibador) : "—"}</strong></span>
        </div>
      )}
      <div style={{ marginTop: 12 }}>
        <button type="button" className="primary" disabled={ocupado || !info.selectora || !!faltaStock} onClick={() => { void guardar(); }}>
          {ocupado ? "Guardando…" : "💾 Registrar lo selectado"}
        </button>
      </div>
    </div>
  );
}
