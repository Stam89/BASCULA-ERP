import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { confirmar } from "./Dialogo";
import type { Saco } from "./SacosModule";

// 📦 EMPACAR ADELANTADO y 📋 CONTEO DE SACOS (pedido del dueño 2026-12-02).
// · Empacar adelantado: producción llena bultos de una marca sin pedido. Bajan los sacos YA y el arroz base pasa a
//   bultos llenos de la marca; al preparar el pedido salen primero y no se vuelven a gastar sacos.
// · Conteo: se escribe lo que se contó en bodega y el sistema ajusta, mostrando las diferencias.
// · 🏷️ Desde 2026-12-02 lo normal es poner la MARCA en Producción (renglón SACO). Aquí queda para re-empacar arroz que ya
//   estaba en bodega y para «Ya estaban llenos»: bultos llenos antes del conteo de sacos → pasan a llenos SIN bajar sacos.

type Aviso = (m: string, tipo?: "success" | "error" | "warn") => void;
type Empacado = { id: string; created_at: string; bultos: number; peso_lb: number; qq: number; saco: string; marca: string; dueno: string; anulado_at: string | null; sin_sacos?: boolean };
const num = (v: unknown) => Number(v ?? 0) || 0;
const fmt = (n: number) => n.toLocaleString("es-EC", { maximumFractionDigits: 2 });

export function EmpacarAdelantado({ sacos, duenos, duenoPropio, avisar, onCambio }: {
  sacos: Saco[];
  /** Socios cuyo arroz también se empaca en la planta. */
  duenos: Array<{ id: string; name: string }>;
  duenoPropio: string;
  avisar: Aviso;
  onCambio?: () => void;
}) {
  const deMarca = useMemo(() => sacos.filter((s) => s.activo !== false && s.categoria === "MARCA" && s.product_id && (s.calidad === "0.11" || s.calidad === "CORRIENTE"))
    .sort((a, b) => String(a.marca ?? a.tipo).localeCompare(String(b.marca ?? b.tipo)) || num(b.peso_lb) - num(a.peso_lb)), [sacos]);
  const [sackId, setSackId] = useState("");
  const [bultos, setBultos] = useState("");
  const [dueno, setDueno] = useState("");
  // AHORA = se llenan hoy (bajan los sacos) · YA = ya estaban llenos antes del conteo (no bajan sacos)
  const [modo, setModo] = useState<"AHORA" | "YA">("AHORA");
  const yaLlenos = modo === "YA";
  const [busy, setBusy] = useState(false);
  const [lista, setLista] = useState<Empacado[]>([]);
  const saco = deMarca.find((s) => s.id === sackId);
  const n = Math.floor(Number(bultos));
  const qq = saco && n > 0 ? Math.round(n * num(saco.peso_lb)) / 100 : 0;
  const nombreDueno = dueno ? duenos.find((d) => d.id === dueno)?.name ?? "socio" : duenoPropio;

  const cargar = useCallback(async () => {
    try { setLista(await apiGet<Empacado[]>("/sacks/empacados")); } catch { /* sin lista */ }
  }, []);
  useEffect(() => { void cargar(); }, [cargar]);

  async function guardar() {
    if (!saco) { avisar("Elige la marca y el peso del saco", "error"); return; }
    if (!(n > 0)) { avisar("Escribe cuántos bultos se llenaron", "error"); return; }
    const base = saco.calidad === "0.11" ? "0.11" : "Corriente";
    const texto = yaLlenos
      ? `📦 ${n} bultos de ${saco.tipo} (${fmt(qq)} QQ) de ${nombreDueno} que YA ESTABAN LLENOS.\n\n• NO bajan sacos (ya no estaban en el conteo de sacos vacíos).\n• ${fmt(qq)} QQ de ${base} pasan a bultos llenos de ${saco.marca ?? saco.tipo}.\n\nAl vender, esos bultos salen primero y no se gastan sacos.`
      : `📦 ${n} bultos de ${saco.tipo} (${fmt(qq)} QQ) de ${nombreDueno}.\n\n• Bajan ${n} sacos ${saco.tipo} (quedan ${fmt(num(saco.stock) - n)}).\n• ${fmt(qq)} QQ de ${base} pasan a bultos llenos de ${saco.marca ?? saco.tipo}.\n\nCuando llegue el pedido, esos bultos salen primero y no se vuelven a gastar sacos.`;
    if (!(await confirmar(texto))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ sacos_quedan: number; base_quedan: number; base: string }>("/sacks/empacar", { sack_id: saco.id, bultos: n, dueno_id: dueno || undefined, sin_sacos: yaLlenos || undefined });
      avisar(yaLlenos ? `📦 Anotado: ${n} bultos de ${saco.tipo} que ya estaban llenos (sin bajar sacos).` : `📦 Anotado: ${n} bultos de ${saco.tipo}. Quedan ${fmt(r.sacos_quedan)} sacos.`, "success");
      if (!yaLlenos && r.sacos_quedan < 0) avisar(`Ojo: los sacos ${saco.tipo} quedaron en ${fmt(r.sacos_quedan)}. Haga un conteo o registre la compra.`, "warn");
      if (r.base_quedan < -0.005) avisar(`Ojo: ${nombreDueno} no tenía tanto ${r.base}; quedó en ${fmt(r.base_quedan)} QQ.`, "warn");
      setBultos("");
      await cargar();
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo guardar", "error"); } finally { setBusy(false); }
  }

  async function anular(e: Empacado) {
    if (!(await confirmar(`¿Anular ${e.bultos} bultos ${e.saco} (${e.dueno})?\n\n${e.sin_sacos ? "Vuelve el arroz suelto (ese registro no había bajado sacos)." : "Vuelven los sacos y el arroz suelto."}`))) return;
    setBusy(true);
    try {
      await apiPost(`/sacks/empacar/${e.id}/anular`, {});
      avisar(e.sin_sacos ? "Anulado: volvió el arroz suelto" : "Empacado anulado: volvieron los sacos y el arroz", "success");
      await cargar();
      onCambio?.();
    } catch (x) { avisar(x instanceof Error ? x.message : "No se pudo anular", "error"); } finally { setBusy(false); }
  }

  return (
    <section className="sacxCard sacEmp">
      <h3 className="sacxCard__titulo">📦 Bultos llenos sin pedido</h3>
      <p className="muted sacEmp__ayuda">Lo normal es poner la 🏷️ marca del saco en Producción. Aquí: arroz que ya estaba en bodega y se empaca, o bultos que ya estaban llenos el día del conteo.</p>
      <div className="sacEmp__chips" role="radiogroup" aria-label="¿Cuándo se llenaron?">
        <span>¿Cuándo se llenaron?</span>
        <button type="button" className={!yaLlenos ? "is-on" : ""} onClick={() => setModo("AHORA")}>Se llenan ahora (bajan sacos)</button>
        <button type="button" className={yaLlenos ? "is-on" : ""} onClick={() => setModo("YA")}>Ya estaban llenos (no bajan sacos)</button>
      </div>
      {duenos.length > 0 && (
        <div className="sacEmp__chips" role="radiogroup" aria-label="¿De quién es el arroz?">
          <span>¿De quién es el arroz?</span>
          <button type="button" className={dueno === "" ? "is-on" : ""} onClick={() => setDueno("")}>🏭 {duenoPropio}</button>
          {duenos.map((d) => <button key={d.id} type="button" className={dueno === d.id ? "is-on" : ""} onClick={() => setDueno(d.id)}>🤝 {d.name}</button>)}
        </div>
      )}
      <div className="sacEmp__fila">
        <label>
          <span>Saco (marca y peso)</span>
          <select value={sackId} onChange={(e) => setSackId(e.target.value)}>
            <option value="">— Elegir —</option>
            {deMarca.map((s) => <option key={s.id} value={s.id}>{s.tipo} · hay {fmt(num(s.stock))}</option>)}
          </select>
        </label>
        <label>
          <span>Bultos llenados</span>
          <input type="number" inputMode="numeric" min="1" step="1" value={bultos} onChange={(e) => setBultos(e.target.value)} placeholder="0" />
        </label>
      </div>
      <div className="sacEmp__total">
        <span>{saco && n > 0 ? <>= <b>{fmt(qq)} QQ</b> de {saco.calidad === "0.11" ? "0.11" : "Corriente"} · {yaLlenos ? <>no bajan sacos</> : <>bajan <b>{n}</b> sacos</>}</> : <span className="muted">Elija el saco y los bultos</span>}</span>
        <button type="button" className="primary" disabled={busy} onClick={() => { void guardar(); }}>{yaLlenos ? "📦 Anotar bultos llenos" : "📦 Anotar empacado"}</button>
      </div>
      {lista.length > 0 && (
        <div className="sacEmp__lista">
          <small className="muted">Últimos empacados</small>
          {lista.slice(0, 8).map((e) => (
            <div key={e.id} className={`sacEmp__item ${e.anulado_at ? "is-anulado" : ""}`}>
              <span>{new Date(e.created_at).toLocaleDateString("es-EC", { day: "2-digit", month: "2-digit" })} · {e.bultos} × {e.saco} · {e.dueno}{e.sin_sacos ? " · ya estaban llenos" : ""}</span>
              <span>{fmt(e.qq)} QQ</span>
              {e.anulado_at ? <small className="muted">anulado</small>
                : <button type="button" className="btnGhost" disabled={busy} onClick={() => { void anular(e); }}>Anular</button>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function ConteoSacos({ sacos, avisar, onCambio }: { sacos: Saco[]; avisar: Aviso; onCambio?: () => void }) {
  const activos = useMemo(() => sacos.filter((s) => s.activo !== false)
    .sort((a, b) => String(a.marca ?? a.tipo).localeCompare(String(b.marca ?? b.tipo)) || num(b.peso_lb) - num(a.peso_lb)), [sacos]);
  const [abierto, setAbierto] = useState(false);
  const [valores, setValores] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [resultado, setResultado] = useState<Array<{ tipo: string; antes: number; contado: number; diferencia: number }> | null>(null);

  const escritos = activos.filter((s) => (valores[s.id] ?? "").trim() !== "");
  async function guardar() {
    if (escritos.length === 0) { avisar("Escriba lo que contó de al menos un saco", "error"); return; }
    const malos = escritos.filter((s) => !(Number(valores[s.id]) >= 0) || !Number.isInteger(Number(valores[s.id])));
    if (malos.length) { avisar(`Revise «${malos[0].tipo}»: debe ser un número entero`, "error"); return; }
    const cambios = escritos.filter((s) => Number(valores[s.id]) !== num(s.stock));
    if (!(await confirmar(`📋 Guardar el conteo de ${escritos.length} saco(s)?\n\n${cambios.length ? cambios.map((s) => `• ${s.tipo}: ${fmt(num(s.stock))} → ${fmt(Number(valores[s.id]))}`).join("\n") : "Todo coincide con el sistema."}`))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ items: Array<{ tipo: string; antes: number; contado: number; diferencia: number }>; cambiados: number }>("/sacks/conteo", {
        items: escritos.map((s) => ({ sack_id: s.id, contado: Number(valores[s.id]) }))
      });
      setResultado(r.items);
      setValores({});
      avisar(r.cambiados ? `📋 Conteo guardado: ${r.cambiados} saco(s) ajustados` : "📋 Conteo guardado: todo coincidía", "success");
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo guardar", "error"); } finally { setBusy(false); }
  }

  return (
    <section className="sacxCard sacCont">
      <h3 className="sacxCard__titulo">📋 Conteo de sacos <small>(lo que hay en bodega)</small></h3>
      <p className="muted sacEmp__ayuda">Cuente los sacos vacíos y escriba cuántos hay. Los que deje en blanco no cambian. El sistema le dice cuántos se fueron sin anotar.</p>
      {!abierto ? (
        <button type="button" className="btnSecondary" onClick={() => { setAbierto(true); setResultado(null); }}>📋 Empezar conteo</button>
      ) : (
        <>
          <div className="sacCont__tabla">
            <table>
              <thead><tr><th>Saco</th><th className="num">Sistema</th><th className="num">Contado</th><th className="num">Diferencia</th></tr></thead>
              <tbody>
                {activos.map((s) => {
                  const v = valores[s.id] ?? "";
                  const d = v.trim() !== "" ? Number(v) - num(s.stock) : null;
                  return (
                    <tr key={s.id}>
                      <td>{s.tipo}</td>
                      <td className="num">{fmt(num(s.stock))}</td>
                      <td className="num"><input type="number" inputMode="numeric" min="0" step="1" value={v} placeholder="—"
                        onChange={(e) => setValores((p) => ({ ...p, [s.id]: e.target.value }))} /></td>
                      <td className={`num ${d == null ? "" : d < 0 ? "is-menos" : d > 0 ? "is-mas" : ""}`}>{d == null ? "" : d === 0 ? "✓" : `${d > 0 ? "+" : ""}${fmt(d)}`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="sacEmp__total">
            <button type="button" className="btnGhost" disabled={busy} onClick={() => { setAbierto(false); setValores({}); }}>Cancelar</button>
            <button type="button" className="primary" disabled={busy} onClick={() => { void guardar(); }}>📋 Guardar conteo ({escritos.length})</button>
          </div>
        </>
      )}
      {resultado && (
        <div className="sacEmp__lista">
          <small className="muted">Resultado del conteo</small>
          {resultado.filter((r) => r.diferencia !== 0).length === 0 && <div className="sacEmp__item"><span>✓ Todo coincidía con el sistema.</span></div>}
          {resultado.filter((r) => r.diferencia !== 0).map((r) => (
            <div key={r.tipo} className="sacEmp__item">
              <span>{r.tipo}: {fmt(r.antes)} → {fmt(r.contado)}</span>
              <b className={r.diferencia < 0 ? "is-menos" : "is-mas"}>{r.diferencia < 0 ? `faltaban ${fmt(-r.diferencia)}` : `sobraban ${fmt(r.diferencia)}`}</b>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// 🔁 VOLVER A ENSACAR (paso 3 del arreglo de pedidos, dueño 2026-12-08: «cuando está en otro saco y se necesita armar un
// pedido se reensaca»). Al preparar un pedido se reensaca solo; aquí es para hacerlo ANTES, sin pedido: se abren bultos
// llenos de una marca y peso y ese arroz se llena en otra marca o peso del mismo arroz (o queda suelto).
type Lleno = { product_id: string; product_name: string; sack_weight_lb: number | null; qq: number; qq_alla: number };
type Reensacado = {
  id: string; created_at: string; bultos: number; peso_lb: number; qq: number; marca: string; base: string; dueno: string;
  destino_marca: string | null; destino_peso_lb: number | null; destino_bultos: number | null; destino_qq: number | null;
  sacos_usados: number; anulado_at: string | null;
};
/** Desde este peso, el saco abierto vuelve como «Saco Usado (Arrocillo)» (igual que el servidor). */
const PESO_SACO_GRANDE = 50;
const bultosTxt = (n: number | null | undefined) => `${Number(n ?? 0)} ${Number(n) === 1 ? "bulto" : "bultos"}`;

export function VolverAEnsacar({ sacos, duenos, duenoPropio, avisar, onCambio }: {
  sacos: Saco[];
  duenos: Array<{ id: string; name: string }>;
  duenoPropio: string;
  avisar: Aviso;
  onCambio?: () => void;
}) {
  const deMarca = useMemo(() => sacos.filter((s) => s.activo !== false && s.categoria === "MARCA" && s.product_id && (s.calidad === "0.11" || s.calidad === "CORRIENTE"))
    .sort((a, b) => String(a.marca ?? a.tipo).localeCompare(String(b.marca ?? b.tipo)) || num(b.peso_lb) - num(a.peso_lb)), [sacos]);
  const [dueno, setDueno] = useState("");
  const [llenos, setLlenos] = useState<Lleno[]>([]);
  const [origen, setOrigen] = useState("");     // `${product_id}|${peso}`
  const [bultos, setBultos] = useState("");
  const [destinoId, setDestinoId] = useState(""); // saco de la marca que se llena ("" = queda suelto)
  const [busy, setBusy] = useState(false);
  const [lista, setLista] = useState<Reensacado[]>([]);
  const nombreDueno = dueno ? duenos.find((d) => d.id === dueno)?.name ?? "socio" : duenoPropio;

  const cargarLlenos = useCallback(async () => {
    try { setLlenos(await apiGet<Lleno[]>("/inventory/empacado", { accionistaId: dueno || undefined })); } catch { setLlenos([]); }
  }, [dueno]);
  const cargarLista = useCallback(async () => {
    try { setLista(await apiGet<Reensacado[]>("/sacks/reensacados")); } catch { /* sin lista */ }
  }, []);
  useEffect(() => { void cargarLlenos(); setOrigen(""); setDestinoId(""); }, [cargarLlenos]);
  useEffect(() => { void cargarLista(); }, [cargarLista]);

  // Bultos llenos EN LA PILADORA (los de allá no se abren aquí), con la calidad de su marca para ofrecer solo sacos del mismo arroz.
  const opciones = useMemo(() => llenos
    .map((l) => {
      const peso = num(l.sack_weight_lb);
      const qq = Math.round((num(l.qq) - num(l.qq_alla)) * 1000) / 1000;
      const calidad = deMarca.find((s) => s.product_id === l.product_id)?.calidad ?? null;
      return { k: `${l.product_id}|${peso}`, productId: l.product_id, marca: l.product_name, peso, qq, bultos: Math.floor((qq * 100) / peso + 1e-6), calidad };
    })
    .filter((o) => o.peso > 0 && o.bultos >= 1)
    .sort((a, b) => a.marca.localeCompare(b.marca) || b.peso - a.peso), [llenos, deMarca]);
  const o = opciones.find((x) => x.k === origen);
  const destinos = deMarca.filter((s) => !o || ((!o.calidad || s.calidad === o.calidad) && !(s.product_id === o.productId && num(s.peso_lb) === o.peso)));
  const destino = destinos.find((s) => s.id === destinoId);
  const n = Math.floor(Number(bultos));
  const qq = o && n > 0 ? Math.round((n * o.peso) / 100 * 1000) / 1000 : 0;
  const nuevos = destino && qq > 0 ? Math.floor((qq * 100) / num(destino.peso_lb) + 1e-6) : 0;
  const qqNuevos = destino ? Math.round((nuevos * num(destino.peso_lb)) / 100 * 1000) / 1000 : 0;
  const suelto = Math.round((qq - qqNuevos) * 1000) / 1000;
  const base = (o?.calidad ?? destino?.calidad) === "CORRIENTE" ? "Corriente" : "0.11";
  const usados = o && o.peso >= PESO_SACO_GRANDE ? n : 0;

  async function guardar() {
    if (!o) { avisar("Elija los bultos que se abren", "error"); return; }
    if (!(n > 0)) { avisar("Escriba cuántos bultos se abren", "error"); return; }
    if (n > o.bultos) { avisar(`Solo hay ${o.bultos} bultos de ${o.marca} ${o.peso} lb en la piladora`, "error"); return; }
    if (destino && nuevos < 1) { avisar(`Con ${fmt(qq)} QQ no se llena ni un saco de ${num(destino.peso_lb)} lb`, "error"); return; }
    const texto = `🔁 ${nombreDueno}: se abren ${bultosTxt(n)} de ${o.marca} ${o.peso} lb (${fmt(qq)} QQ de ${base}).\n\n`
      + (destino ? `• Se llenan ${bultosTxt(nuevos)} de ${destino.tipo}: bajan ${nuevos} sacos (quedan ${fmt(num(destino.stock) - nuevos)}).\n` : "")
      + (suelto > 0.0005 ? `• ${fmt(suelto)} QQ quedan sueltos de ${base}.\n` : "")
      + (usados > 0 ? `• Los ${usados} sacos abiertos van a «Saco Usado (Arrocillo)».\n` : o.peso < PESO_SACO_GRANDE ? "• Los sacos chicos abiertos quedan para la venta por libra (no se cuentan).\n" : "")
      + "\nEl total de arroz no cambia: solo cambia de saco.";
    if (!(await confirmar(texto))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ destino: { bultos: number; tipo: string; sacos_quedan: number | null } | null; suelto: number; sacos_usados: number }>("/sacks/reensacar", {
        product_id: o.productId, peso_lb: o.peso, bultos: n, dueno_id: dueno || undefined, destino_sack_id: destino?.id
      });
      avisar(r.destino ? `🔁 Listo: ${bultosTxt(r.destino.bultos)} de ${r.destino.tipo}${r.suelto > 0.0005 ? ` y ${fmt(r.suelto)} QQ sueltos` : ""}.` : `🔁 Listo: ${fmt(r.suelto)} QQ quedaron sueltos.`, "success");
      if (r.destino && r.destino.sacos_quedan != null && r.destino.sacos_quedan < 0) avisar(`Ojo: los sacos ${r.destino.tipo} quedaron en ${fmt(r.destino.sacos_quedan)}. Haga un conteo o registre la compra.`, "warn");
      setBultos("");
      await Promise.all([cargarLlenos(), cargarLista()]);
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo guardar", "error"); } finally { setBusy(false); }
  }

  async function anular(e: Reensacado) {
    if (!(await confirmar(`¿Anular el reensacado de ${bultosTxt(e.bultos)} ${e.marca} ${fmt(e.peso_lb)} lb (${e.dueno})?\n\nVuelven a estar llenos como antes${e.destino_marca ? `, salen ${e.destino_bultos === 1 ? "el bulto" : `los ${e.destino_bultos} bultos`} de ${e.destino_marca} ${fmt(num(e.destino_peso_lb))} lb y vuelven sus sacos vacíos` : ""}.`))) return;
    setBusy(true);
    try {
      await apiPost(`/sacks/reensacar/${e.id}/anular`, {});
      avisar("Reensacado anulado: todo quedó como antes", "success");
      await Promise.all([cargarLlenos(), cargarLista()]);
      onCambio?.();
    } catch (x) { avisar(x instanceof Error ? x.message : "No se pudo anular", "error"); } finally { setBusy(false); }
  }

  return (
    <section className="sacxCard sacEmp">
      <h3 className="sacxCard__titulo">🔁 Volver a ensacar</h3>
      <p className="muted sacEmp__ayuda">Abrir bultos llenos de una marca o peso y llenar ese arroz en otra (o dejarlo suelto). Al preparar un pedido esto pasa solo; aquí es para hacerlo antes.</p>
      {duenos.length > 0 && (
        <div className="sacEmp__chips" role="radiogroup" aria-label="¿De quién es el arroz?">
          <span>¿De quién es el arroz?</span>
          <button type="button" className={dueno === "" ? "is-on" : ""} onClick={() => setDueno("")}>🏭 {duenoPropio}</button>
          {duenos.map((d) => <button key={d.id} type="button" className={dueno === d.id ? "is-on" : ""} onClick={() => setDueno(d.id)}>🤝 {d.name}</button>)}
        </div>
      )}
      <div className="sacEmp__fila">
        <label>
          <span>Se abren bultos de</span>
          <select value={origen} onChange={(e) => { setOrigen(e.target.value); setDestinoId(""); }}>
            <option value="">{opciones.length ? "— Elegir —" : `${nombreDueno} no tiene bultos llenos aquí`}</option>
            {opciones.map((x) => <option key={x.k} value={x.k}>{x.marca} {x.peso} lb · hay {x.bultos} bultos ({fmt(x.qq)} QQ)</option>)}
          </select>
        </label>
        <label>
          <span>Bultos que se abren</span>
          <input type="number" inputMode="numeric" min="1" step="1" max={o?.bultos} value={bultos} onChange={(e) => setBultos(e.target.value)} placeholder="0" />
        </label>
      </div>
      <div className="sacEmp__fila">
        <label>
          <span>Se llenan en</span>
          <select value={destinoId} onChange={(e) => setDestinoId(e.target.value)}>
            <option value="">— Quedan sueltos —</option>
            {destinos.map((s) => <option key={s.id} value={s.id}>{s.tipo} · hay {fmt(num(s.stock))} sacos vacíos</option>)}
          </select>
        </label>
      </div>
      <div className="sacEmp__total">
        <span>{o && n > 0
          ? <>= <b>{fmt(qq)} QQ</b> de {base}{destino ? <> → <b>{nuevos}</b> bultos de {destino.tipo}</> : null}{suelto > 0.0005 ? <> · {fmt(suelto)} QQ sueltos</> : null}{usados > 0 ? <> · {usados} sacos a «Saco Usado»</> : null}</>
          : <span className="muted">Elija los bultos y cuántos se abren</span>}</span>
        <button type="button" className="primary" disabled={busy} onClick={() => { void guardar(); }}>🔁 Reensacar</button>
      </div>
      {lista.length > 0 && (
        <div className="sacEmp__lista">
          <small className="muted">Últimos reensacados</small>
          {lista.slice(0, 8).map((e) => (
            <div key={e.id} className={`sacEmp__item ${e.anulado_at ? "is-anulado" : ""}`}>
              <span>{new Date(e.created_at).toLocaleDateString("es-EC", { day: "2-digit", month: "2-digit" })} · {e.bultos} × {e.marca} {fmt(e.peso_lb)} lb → {e.destino_marca ? `${e.destino_bultos} × ${e.destino_marca} ${fmt(num(e.destino_peso_lb))} lb` : "suelto"} · {e.dueno}</span>
              <span>{fmt(e.qq)} QQ</span>
              {e.anulado_at ? <small className="muted">anulado</small>
                : <button type="button" className="btnGhost" disabled={busy} onClick={() => { void anular(e); }}>Anular</button>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
