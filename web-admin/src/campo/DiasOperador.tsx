// 🔧 Días del operador (dueño 2026-12-09), dentro de Partes diarios:
//   · DÍA DE MANTENIMIENTO: no cosechó porque arregló la máquina → se le paga su tarifa de mantenimiento (ej. $20).
//   · CAUSA MAYOR: cosechó poco (≤ el mínimo, ej. 20 QQ) por algo ajeno a él (botada lejos, máquina dañada…) →
//     ese día se le paga completo (ej. $30) en vez del día corto ($20).
// La nómina de operadores toma estos días sola.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, apiGet, apiPost } from "../api";
import { hoyLocal, money } from "../format";
import { confirmar } from "../components/Dialogo";

export const MOTIVOS_CAUSA_MAYOR = [
  "Botada lejos",
  "Máquina dañada",
  "Revisar o desarmar la máquina",
  "Lluvia o terreno malo",
  "Esperando carro o volqueta",
  "Otro"
];

type Activo = { id: string; nombre: string; tipo: string; activo: boolean };
type Operador = { id: string; nombre: string; activo: boolean };
type Dia = {
  id: string; fecha: string; operador: string; activo_id: string | null; activo_nombre: string | null;
  tipo: "MANTENIMIENTO" | "CAUSA_MAYOR"; motivo: string | null; nota: string | null; pagado: boolean; pago_monto: number | null;
};
type Corto = {
  fecha: string; operador: string; activo_id: string; activo_nombre: string; qq: number; partes: number;
  qq_minimo: number; tarifa: number; tarifa_dia_corto: number;
};
const fechaCorta = (f: string) => String(f).slice(0, 10).split("-").reverse().join("/");
const qqFmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

export default function DiasOperador({ activos, operadores, notify }: {
  activos: Activo[]; operadores: Operador[]; notify: (t: string, k?: "ok" | "err") => void;
}) {
  const [datos, setDatos] = useState<{ dias: Dia[]; cortos: Corto[] }>({ dias: [], cortos: [] });
  const [m, setM] = useState({ fecha: hoyLocal(), activo_id: "", operador: "", nota: "" });
  const [busy, setBusy] = useState(false);
  const [marcando, setMarcando] = useState<{ clave: string; motivo: string; nota: string } | null>(null);
  const maquinas = useMemo(() => activos.filter((a) => a.activo), [activos]);
  const avisar = useRef(notify);
  avisar.current = notify;

  const cargar = useCallback(async () => {
    try { setDatos(await apiGet("/campo/dias-operador")); } catch (e) { avisar.current((e as Error).message, "err"); }
  }, []);
  useEffect(() => { cargar(); }, [cargar]);

  async function guardarMantenimiento() {
    try {
      setBusy(true);
      if (!m.operador) throw new Error("Elige el operador");
      if (!m.activo_id) throw new Error("Elige la máquina que se arregló");
      await apiPost("/campo/dias-operador", { tipo: "MANTENIMIENTO", fecha: m.fecha, activo_id: m.activo_id, operador: m.operador, nota: m.nota.trim() || undefined });
      setM({ ...m, nota: "" });
      await cargar();
      notify(`🔧 Día de mantenimiento de ${m.operador} guardado: la nómina se lo paga`);
    } catch (e) { notify((e as Error).message, "err"); } finally { setBusy(false); }
  }

  async function marcarCausa(c: Corto) {
    if (!marcando?.motivo) { notify("Elige el motivo", "err"); return; }
    try {
      setBusy(true);
      await apiPost("/campo/dias-operador", { tipo: "CAUSA_MAYOR", fecha: c.fecha, activo_id: c.activo_id, operador: c.operador,
        motivo: marcando.motivo, nota: marcando.nota.trim() || undefined });
      setMarcando(null);
      await cargar();
      notify(`⚠️ ${c.operador} · ${fechaCorta(c.fecha)}: se le paga el día completo (${money(c.tarifa)})`);
    } catch (e) { notify((e as Error).message, "err"); } finally { setBusy(false); }
  }

  async function quitar(d: Dia) {
    if (!(await confirmar(`¿Quitar el ${d.tipo === "MANTENIMIENTO" ? "día de mantenimiento" : "día de causa mayor"} de ${d.operador} del ${fechaCorta(d.fecha)}?`))) return;
    try {
      const r = await apiFetch(`/campo/dias-operador/${d.id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || "No se pudo quitar");
      await cargar();
      notify("Día quitado");
    } catch (e) { notify((e as Error).message, "err"); }
  }

  return (<>
    <form className="formPanel" onSubmit={(e) => { e.preventDefault(); guardarMantenimiento(); }}>
      <h2>🔧 Día de mantenimiento del operador</h2>
      <p className="muted" style={{ marginTop: -4, fontSize: 12.5 }}>
        Ese día no cosechó porque arregló o revisó la máquina. Se le paga su <strong>tarifa de mantenimiento</strong>{" "}
        (la pones en ⚙️ Configuración → 💲 Tarifas de operadores). Si ese día sí cosechó algo, usa ⚠️ causa mayor abajo.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <label><span>Fecha</span><input type="date" value={m.fecha} max={hoyLocal()} onChange={(e) => setM({ ...m, fecha: e.target.value })} /></label>
        <label><span>Máquina</span>
          <select value={m.activo_id} onChange={(e) => setM({ ...m, activo_id: e.target.value })}>
            <option value="">Seleccione</option>
            {maquinas.map((a) => <option key={a.id} value={a.id}>{a.nombre}</option>)}
          </select>
        </label>
      </div>
      <label><span>Operador</span>
        <select value={m.operador} onChange={(e) => setM({ ...m, operador: e.target.value })}>
          <option value="">Seleccione</option>
          {operadores.map((o) => <option key={o.id} value={o.nombre}>{o.nombre}</option>)}
        </select>
      </label>
      <label><span>¿Qué se hizo? (opcional)</span>
        <input type="text" value={m.nota} onChange={(e) => setM({ ...m, nota: e.target.value })} placeholder="Ej: cambio de banda, desarmó el cilindro" />
      </label>
      <button className="primary" disabled={busy}>{busy ? "Guardando…" : "🔧 Guardar día de mantenimiento"}</button>
    </form>

    <div className="tablePanel">
      <h2>⚠️ Días cortos sin pagar</h2>
      <p className="muted" style={{ marginTop: -4, fontSize: 12.5 }}>
        Días en que el operador cosechó el mínimo o menos: la nómina le paga el <strong>día corto</strong>.
        Si fue por causa mayor, márcalo y se le paga completo.
      </p>
      {datos.cortos.length === 0 && <p className="muted">No hay días cortos pendientes (últimos 60 días).</p>}
      {datos.cortos.map((c) => {
        const clave = `${c.operador}::${c.fecha}::${c.activo_id}`;
        const abierto = marcando?.clave === clave;
        return (
          <div key={clave} style={{ borderBottom: "1px solid var(--c-border, #e5e7eb)", padding: "8px 0" }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "space-between" }}>
              <span>
                <strong>{fechaCorta(c.fecha)} · {c.operador}</strong> · {c.activo_nombre} · {qqFmt(c.qq)} QQ
                <small className="muted"> · se le paga {money(c.tarifa_dia_corto)} (hasta {qqFmt(c.qq_minimo)} QQ)</small>
              </span>
              {!abierto && <button type="button" className="btnSecondary" onClick={() => setMarcando({ clave, motivo: "", nota: "" })}>⚠️ Fue causa mayor</button>}
            </div>
            {abierto && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 8, alignItems: "end", marginTop: 6 }}>
                <label><span>Motivo</span>
                  <select value={marcando.motivo} onChange={(e) => setMarcando({ ...marcando, motivo: e.target.value })}>
                    <option value="">Seleccione</option>
                    {MOTIVOS_CAUSA_MAYOR.map((x) => <option key={x} value={x}>{x}</option>)}
                  </select>
                </label>
                <label><span>Detalle (opcional)</span>
                  <input type="text" value={marcando.nota} onChange={(e) => setMarcando({ ...marcando, nota: e.target.value })} placeholder="Ej: se rompió la banda a las 10" />
                </label>
              </div>
            )}
            {abierto && (
              <div className="buttonRow" style={{ marginTop: 6 }}>
                <button type="button" className="primary" disabled={busy} onClick={() => marcarCausa(c)}>⚠️ Pagar el día completo ({money(c.tarifa)})</button>
                <button type="button" className="btnSecondary" onClick={() => setMarcando(null)}>Cancelar</button>
              </div>
            )}
          </div>
        );
      })}
    </div>

    <div className="tablePanel" style={{ gridColumn: "1 / -1" }}>
      <h2>📋 Días marcados <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>(últimos 60 días)</span></h2>
      <table className="cajaTable">
        <thead><tr><th>Fecha</th><th>Operador</th><th>Máquina</th><th>Tipo</th><th>Motivo / detalle</th><th>Nómina</th><th></th></tr></thead>
        <tbody>
          {datos.dias.length === 0 && <tr><td colSpan={7} className="muted" style={{ textAlign: "center", padding: 12 }}>Sin días marcados</td></tr>}
          {datos.dias.map((d) => (
            <tr key={d.id}>
              <td>{fechaCorta(d.fecha)}</td>
              <td>{d.operador}</td>
              <td>{d.activo_nombre ?? "—"}</td>
              <td>{d.tipo === "MANTENIMIENTO" ? "🔧 Mantenimiento" : "⚠️ Causa mayor"}</td>
              <td>{[d.motivo, d.nota].filter(Boolean).join(" · ") || "—"}</td>
              <td>{d.pagado ? <span className="chip ok">✓ Pagado</span> : <span className="chip warn">Por pagar</span>}</td>
              <td>{!d.pagado && <button type="button" onClick={() => quitar(d)} title="Quitar">🗑</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </>);
}
