import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar } from "./Dialogo";

// 📥 INFORME DEL AGROQUÍMICO (dueño 2026-12-08), pestaña de Fomentos: a los fomentados se les da una orden para retirar
// insumos en el agroquímico (INSUMO LISSETTE). Cuando llega su informe (foto u hoja escrita a mano) se pasa aquí renglón
// por renglón: cada uno se suma al fomento de ese agricultor y queda como deuda al agroquímico en Por Pagar (del socio
// dueño del fomento). Sin caja ni banco. Abajo, lo ya cargado y lo que todavía se le debe.

type Fomento = { id: string; farmer_name: string; accionista_id: string; socio: string };
type Fila = { k: number; fecha: string; agricultor: string; fomento_id: string; producto: string; valor: string };
type Cargado = { id: string; fecha: string; valor: number; concepto: string | null; farmer_name: string; socio: string; proveedor: string; saldo: number };
type Avisar = (m: string, t: "success" | "error" | "warn") => void;

const norm = (s: string) => s.toUpperCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim();
const etiqueta = (f: Fomento) => `${f.farmer_name} · ${f.socio}`;
const hoyEc = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const ddmm = (f: string) => f.slice(0, 10).split("-").reverse().join("/");
// El concepto guardado lleva «· Crédito de X (Por Pagar)» y la nota del informe: en la lista basta el producto.
const producto = (c: string | null) => (c ?? "").replace(/\s*·\s*Crédito de .*?\(Por Pagar\)/, "").trim() || "—";
let sig = 1;
const filaNueva = (fecha: string): Fila => ({ k: sig++, fecha, agricultor: "", fomento_id: "", producto: "", valor: "" });

export function InformeAgroquimico({ avisar, onCargado }: { avisar: Avisar; onCargado: () => void }) {
  const [fomentos, setFomentos] = useState<Fomento[]>([]);
  const [proveedores, setProveedores] = useState<Array<{ id: string; name: string }>>([]);
  const [proveedor, setProveedor] = useState("");
  const [informe, setInforme] = useState("");
  const [vence, setVence] = useState("");
  const [filas, setFilas] = useState<Fila[]>(() => [filaNueva(hoyEc())]);
  const [enviando, setEnviando] = useState(false);
  const [cargados, setCargados] = useState<Cargado[]>([]);
  const [soloDeuda, setSoloDeuda] = useState(false);
  // 🚚 Flete de la llevada de insumos (dueño 2026-12-10): valor fijo por viaje y cada agricultor paga el suyo completo.
  // Va al fomento del agricultor + CxC de Transporte contra el socio + su Por Pagar espejo.
  const [carros, setCarros] = useState<Array<{ id: string; nombre: string }>>([]);
  const [carro, setCarro] = useState("");
  const [fletes, setFletes] = useState<Record<string, string>>({});
  const agricultorRefs = useRef(new Map<number, HTMLInputElement | null>());
  const enfocar = useRef<number | null>(null);

  const recargarCargados = useCallback(() => {
    apiGet<Cargado[]>("/fomentos/informe-proveedor/recientes").then(setCargados).catch(() => setCargados([]));
  }, []);
  useEffect(() => {
    apiGet<Fomento[]>("/fomentos/para-informe").then(setFomentos).catch(() => setFomentos([]));
    apiGet<Array<{ id: string; name: string }>>("/suppliers?all=1").then((r) => {
      setProveedores(r);
      // Por defecto el agroquímico de siempre (INSUMO LISSETTE); si no está con ese nombre exacto, el que diga LISSETTE.
      setProveedor((p) => p || r.find((s) => norm(s.name) === "INSUMO LISSETTE")?.name || r.find((s) => /LISSETTE/i.test(s.name) && !/DEMO|QA/i.test(s.name))?.name || "");
    }).catch(() => undefined);
    apiGet<Array<{ id: string; nombre: string; tipo?: string }>>("/campo/activos?solo_activos=1")
      .then((r) => setCarros(r.filter((a) => String(a.tipo ?? "").toLowerCase() !== "cosechadora"))).catch(() => setCarros([]));
    recargarCargados();
  }, [recargarCargados]);
  useEffect(() => {
    if (enfocar.current != null) { agricultorRefs.current.get(enfocar.current)?.focus(); enfocar.current = null; }
  });

  // Agricultor escrito → su fomento: por la etiqueta «NOMBRE · SOCIO», o por el nombre si tiene uno solo.
  const resolver = (texto: string): { id: string; opciones: Fomento[] } => {
    const t = norm(texto);
    if (!t) return { id: "", opciones: [] };
    const exacto = fomentos.find((f) => norm(etiqueta(f)) === t);
    if (exacto) return { id: exacto.id, opciones: [exacto] };
    const porNombre = fomentos.filter((f) => norm(f.farmer_name) === t);
    return { id: porNombre.length === 1 ? porNombre[0].id : "", opciones: porNombre };
  };
  const cambiar = (k: number, cambio: Partial<Fila>) => setFilas((fs) => fs.map((f) => {
    if (f.k !== k) return f;
    const n = { ...f, ...cambio };
    if (cambio.agricultor !== undefined) n.fomento_id = resolver(cambio.agricultor).id;
    return n;
  }));
  const agregar = () => setFilas((fs) => { const n = filaNueva(fs[fs.length - 1]?.fecha || hoyEc()); enfocar.current = n.k; return [...fs, n]; });
  const quitar = (k: number) => setFilas((fs) => (fs.length > 1 ? fs.filter((f) => f.k !== k) : [filaNueva(hoyEc())]));

  const llenas = filas.filter((f) => f.agricultor.trim() || f.producto.trim() || f.valor.trim());
  const problemas = llenas.map((f) => {
    if (!f.fomento_id) return resolver(f.agricultor).opciones.length > 1 ? "elige con qué socio" : "no tiene fomento abierto";
    if (!f.producto.trim()) return "falta el producto";
    if (!(Number(f.valor) > 0)) return "falta el valor";
    if (!f.fecha || f.fecha > hoyEc()) return "fecha inválida";
    return "";
  });
  const listas = llenas.filter((_, i) => !problemas[i]);
  const total = Math.round(listas.reduce((s, f) => s + Number(f.valor), 0) * 100) / 100;
  const porSocio = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of listas) { const fo = fomentos.find((x) => x.id === f.fomento_id); if (fo) m.set(fo.socio, (m.get(fo.socio) ?? 0) + Number(f.valor)); }
    return [...m];
  }, [listas, fomentos]);

  // Un renglón de flete por cada agricultor del informe.
  const agricultoresInforme = useMemo(() => {
    const ids = [...new Set(listas.map((f) => f.fomento_id))];
    return ids.map((id) => fomentos.find((x) => x.id === id)).filter((x): x is Fomento => !!x);
  }, [listas, fomentos]);
  const fletesListos = agricultoresInforme.map((f) => ({ fomento_id: f.id, monto: Number(fletes[f.id] || 0) })).filter((x) => x.monto > 0);
  const totalFletes = Math.round(fletesListos.reduce((s, x) => s + x.monto, 0) * 100) / 100;

  const cargar = async () => {
    if (!proveedor.trim()) { avisar("Elige el agroquímico.", "error"); return; }
    if (!llenas.length) { avisar("Escribe al menos un renglón del informe.", "error"); return; }
    const malos = problemas.filter(Boolean).length;
    if (malos) { avisar(`Revisa ${malos} renglón${malos === 1 ? "" : "es"} marcados en rojo.`, "error"); return; }
    if (fletesListos.length && !carro) { avisar("Elige el carro de Transporte que llevó los insumos (o deja el flete en blanco).", "error"); return; }
    const ok = await confirmar({
      titulo: `📥 Cargar informe de ${proveedor}`,
      mensaje: `${listas.length} retiro${listas.length === 1 ? "" : "s"} por ${money(total)}. Cada uno se suma al fomento del agricultor y queda como deuda a ${proveedor} en Por Pagar. No mueve caja ni banco.` +
        (fletesListos.length ? `\n\n🚚 ${fletesListos.length} flete${fletesListos.length === 1 ? "" : "s"} por ${money(totalFletes)}: se suman al fomento de cada agricultor y quedan por cobrar en Transporte y Cosechadora (por pagar del socio).` : ""),
      confirmar: "Sí, cargar"
    });
    if (!ok) return;
    setEnviando(true);
    try {
      const sup = proveedores.find((s) => norm(s.name) === norm(proveedor));
      const r = await apiPost<{ creados: unknown[]; repetidos: Array<{ agricultor: string; valor: number }>; total: number; proveedor: string; fletes?: unknown[] }>("/fomentos/informe-proveedor", {
        ...(sup ? { supplier_id: sup.id } : { nombre: proveedor.trim() }),
        ...(informe.trim() ? { informe: informe.trim() } : {}),
        ...(vence ? { vence } : {}),
        filas: listas.map((f) => ({ fomento_id: f.fomento_id, fecha: f.fecha, valor: Number(f.valor), concepto: f.producto.trim() })),
        ...(fletesListos.length ? { fletes: fletesListos.map((x) => ({ ...x, activo_id: carro })) } : {})
      });
      avisar(`📥 ${r.creados.length} retiro${r.creados.length === 1 ? "" : "s"} de fomentados cargado${r.creados.length === 1 ? "" : "s"} a ${r.proveedor} por ${money(r.total)}` +
        (r.fletes?.length ? ` · 🚚 ${r.fletes.length} flete${r.fletes.length === 1 ? "" : "s"} a Transporte` : "") +
        (r.repetidos.length ? ` · ${r.repetidos.length} ya estaban y no se repitieron (${r.repetidos.map((x) => `${x.agricultor} ${money(x.valor)}`).join(", ")})` : ""),
        r.repetidos.length ? "warn" : "success");
      setFilas([filaNueva(listas[listas.length - 1]?.fecha || hoyEc())]);
      setInforme("");
      setFletes({});
      recargarCargados();
      onCargado();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setEnviando(false); }
  };

  // Lo cargado: total que se le debe a cada proveedor, por socio.
  const vistos = soloDeuda ? cargados.filter((c) => c.saldo > 0.004) : cargados;
  const deudas = useMemo(() => {
    const m = new Map<string, { total: number; socios: Map<string, number> }>();
    for (const c of cargados) {
      if (c.saldo <= 0.004) continue;
      const p = m.get(c.proveedor) ?? { total: 0, socios: new Map() };
      p.total += c.saldo; p.socios.set(c.socio, (p.socios.get(c.socio) ?? 0) + c.saldo);
      m.set(c.proveedor, p);
    }
    return [...m];
  }, [cargados]);
  const variosProveedores = new Set(cargados.map((c) => c.proveedor)).size > 1;

  return (
    <div>
      <div style={{ border: "2px solid #16a34a", borderRadius: 12, padding: 12, margin: "8px 0", background: "rgba(22,163,74,0.06)" }}>
        <b>📥 Informe del agroquímico · retiros de los fomentados</b>
        <p style={{ margin: "6px 0", fontSize: 13, opacity: 0.85 }}>
          Pasa aquí los renglones del informe (foto u hoja a mano). Cada retiro se <b>suma al fomento del agricultor</b> y queda como
          <b> deuda al agroquímico en Por Pagar</b> (del socio dueño del fomento). No mueve caja ni banco. Si un renglón ya se cargó, no se repite.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
          <label>Agroquímico{" "}
            <input list="informe-agro-prov" value={proveedor} onChange={(e) => setProveedor(e.target.value)} placeholder="INSUMO LISSETTE" />
            <datalist id="informe-agro-prov">{proveedores.map((s) => <option key={s.id} value={s.name} />)}</datalist>
          </label>
          <label>Nota del informe{" "}<input value={informe} onChange={(e) => setInforme(e.target.value)} placeholder="Ej.: hoja del 08/12" maxLength={80} /></label>
          <label>Vence (opcional){" "}<input type="date" value={vence} onChange={(e) => setVence(e.target.value)} /></label>
        </div>
        <datalist id="informe-agro-fom">{fomentos.map((f) => <option key={f.id} value={etiqueta(f)} />)}</datalist>
        <div style={{ overflowX: "auto" }}>
          <table className="cajaTable" style={{ minWidth: 640 }}>
            <thead><tr><th>Fecha</th><th>Agricultor (fomento)</th><th>Producto</th><th>Valor</th><th /></tr></thead>
            <tbody>
              {filas.map((f) => {
                const i = llenas.indexOf(f);
                const prob = i >= 0 ? problemas[i] : "";
                const opciones = !f.fomento_id ? resolver(f.agricultor).opciones : [];
                return (
                  <tr key={f.k} style={prob ? { background: "rgba(239,68,68,0.08)" } : undefined}>
                    <td><input type="date" value={f.fecha} max={hoyEc()} onChange={(e) => cambiar(f.k, { fecha: e.target.value })} /></td>
                    <td>
                      <input list="informe-agro-fom" value={f.agricultor} ref={(el) => { agricultorRefs.current.set(f.k, el); }}
                        onChange={(e) => cambiar(f.k, { agricultor: e.target.value })} placeholder="Nombre del agricultor" style={{ minWidth: 220 }} />
                      {opciones.length > 1 && (
                        <div style={{ fontSize: 12 }}>¿Con qué socio?{" "}
                          {opciones.map((o) => <button key={o.id} type="button" style={{ marginLeft: 4 }} onClick={() => cambiar(f.k, { agricultor: etiqueta(o) })}>{o.socio}</button>)}
                        </div>
                      )}
                      {prob && <div style={{ fontSize: 12, color: "#dc2626" }}>⚠️ {prob}</div>}
                    </td>
                    <td><input value={f.producto} onChange={(e) => cambiar(f.k, { producto: e.target.value })} placeholder="Ej.: 2 sacos de urea" style={{ minWidth: 180 }} /></td>
                    <td>
                      <input type="number" step="0.01" min="0" inputMode="decimal" value={f.valor} style={{ width: 100 }}
                        onChange={(e) => cambiar(f.k, { valor: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); agregar(); } }} />
                    </td>
                    <td><button type="button" title="Quitar renglón" onClick={() => quitar(f.k)}>✖</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {agricultoresInforme.length > 0 && (
          <div className="fleteFomento">
            <b>🚚 Flete de la llevada (carro de Transporte)</b>
            <small className="muted"> · valor por viaje, cada agricultor el suyo; en blanco = sin flete</small>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "6px 0" }}>
              <label>Carro{" "}
                <select value={carro} onChange={(e) => setCarro(e.target.value)}>
                  <option value="">— elegir —</option>
                  {carros.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                </select>
              </label>
            </div>
            <div className="fleteFomento__lista">
              {agricultoresInforme.map((f) => (
                <label key={f.id}>
                  <span>{f.farmer_name} <small className="muted">· {f.socio}</small></span>
                  <input type="number" step="0.01" min="0" inputMode="decimal" placeholder="$ flete" value={fletes[f.id] ?? ""}
                    onChange={(e) => setFletes((x) => ({ ...x, [f.id]: e.target.value }))} />
                </label>
              ))}
            </div>
            {totalFletes > 0 && <small>Fletes: <b>{money(totalFletes)}</b> → al fomento de cada uno y por cobrar en Transporte</small>}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
          <button type="button" className="btnSecondary" onClick={agregar}>+ Renglón (o Enter en el valor)</button>
          <span style={{ marginLeft: "auto" }}>
            Total: <b>{money(total)}</b>
            {porSocio.length > 1 && <> · {porSocio.map(([s, v]) => `${s}: ${money(v)}`).join(" · ")}</>}
          </span>
          <button type="button" className="primary" disabled={enviando || !listas.length} onClick={() => void cargar()}>
            {enviando ? "Cargando…" : `✅ Cargar ${listas.length} retiro${listas.length === 1 ? "" : "s"} a Por Pagar`}
          </button>
        </div>
      </div>

      <div style={{ marginTop: 14 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <b>📋 Lo cargado a crédito</b>
          <small className="muted">(últimos 45 días y todo lo que todavía se debe)</small>
          <label style={{ marginLeft: "auto", fontSize: 13 }}>
            <input type="checkbox" checked={soloDeuda} onChange={(e) => setSoloDeuda(e.target.checked)} style={{ width: 16, height: 16, margin: "0 4px 0 0", verticalAlign: "middle" }} /> Solo lo que se debe
          </label>
        </div>
        {deudas.map(([prov, d]) => (
          <p key={prov} style={{ margin: "6px 0" }}>
            🏪 Se le debe a <b>{prov}</b>: <b>{money(d.total)}</b>
            {d.socios.size > 1 && <> · {[...d.socios].map(([s, v]) => `${s}: ${money(v)}`).join(" · ")}</>}
            <small className="muted"> · se paga en Cuentas › Por Pagar</small>
          </p>
        ))}
        {vistos.length === 0 ? (
          <p className="muted" style={{ fontSize: 13 }}>Todavía no hay retiros cargados.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="cajaTable">
              <thead><tr><th>Fecha</th><th>Agricultor</th><th>Socio</th>{variosProveedores && <th>Agroquímico</th>}<th>Producto</th><th>Valor</th><th>Debe</th></tr></thead>
              <tbody>
                {vistos.map((c) => (
                  <tr key={c.id}>
                    <td>{ddmm(c.fecha)}</td>
                    <td>{c.farmer_name}</td>
                    <td>{c.socio}</td>
                    {variosProveedores && <td>{c.proveedor}</td>}
                    <td>{producto(c.concepto)}</td>
                    <td>{money(c.valor)}</td>
                    <td>{c.saldo > 0.004 ? money(c.saldo) : "✅ pagado"}</td>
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
