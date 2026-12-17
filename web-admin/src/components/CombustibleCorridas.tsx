import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";

// ⛽ Poner o corregir el combustible de un secado que ya terminó y con qué secadora se comparte (pedido del dueño
// 2026-12-17). Primero se calcula y se ve cuánto le toca a cada una; después se guarda. Solo con la clave para corregir.

type Secado = { id: string; tunel: number; qq: number; inicio: string; fin: string; socio: string | null; costo: number; personas: string | null };
type Corrida = {
  id: string; motor_number: number; pendiente: boolean; costo_total: number; inicio: string; fin: string; secados: Secado[];
  gas_bombona_inicio: number | null; gas_bombona_fin: number | null; gas_cilindro_cantidad: number | null; diesel_inicio: number | null; diesel_fin: number | null;
};
type Reparto = { antes: number; registro: { costo_total: string | number }; reparto: Array<{ drying_report_id: string; tunel: number | null; quintales: number; gas: number; diesel: number; total: number }> };
type Props = { onCerrar: () => void; onGuardado: (mensaje: string) => void };

const dolares = (n: number) => `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hora = (s: string) => new Date(s).toLocaleString("es-EC", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const txt = (n: number | null) => (n ? String(n) : "");
const CAMPOS = [["bi", "Bombona: % al empezar"], ["bf", "Bombona: % al terminar"], ["cil", "Cilindros usados"], ["di", "Diésel al empezar"], ["df", "Diésel al terminar"]] as const;
type Campos = Record<(typeof CAMPOS)[number][0], string>;

export function CombustibleCorridas({ onCerrar, onGuardado }: Props) {
  const [corridas, setCorridas] = useState<Corrida[] | null>(null);
  const [abierta, setAbierta] = useState<Corrida | null>(null);
  const [f, setF] = useState<Campos>({ bi: "", bf: "", cil: "", di: "", df: "" });
  const [marcados, setMarcados] = useState<string[]>([]);
  const [prueba, setPrueba] = useState<Reparto | null>(null);
  const [error, setError] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const cargar = useCallback(() => apiGet<Corrida[]>("/process-flow/drying/combustible-corridas").then(setCorridas).catch((e) => setError((e as Error).message)), []);
  useEffect(() => { void cargar(); }, [cargar]);

  function abrir(c: Corrida) {
    setAbierta(c); setPrueba(null); setError("");
    setMarcados(c.secados.map((s) => s.id));
    setF({ bi: txt(c.gas_bombona_inicio), bf: txt(c.gas_bombona_fin), cil: txt(c.gas_cilindro_cantidad), di: txt(c.diesel_inicio), df: txt(c.diesel_fin) });
  }
  async function enviar(probar: boolean) {
    if (!abierta) return;
    setOcupado(true); setError("");
    try {
      const r = await apiPost<Reparto>(`/process-flow/drying/motor-fuel/${abierta.id}/corregir`, {
        gas_bombona_inicio: Number(f.bi || 0), gas_bombona_fin: Number(f.bf || 0), gas_cilindro_cantidad: Number(f.cil || 0),
        diesel_inicio: Number(f.di || 0), diesel_fin: Number(f.df || 0), secados: marcados, probar
      });
      if (probar) setPrueba(r);
      else onGuardado(`⛽ Combustible guardado: ${r.reparto.map((p) => `Secadora ${p.tunel} ${dolares(p.total)}`).join(" · ")}`);
    } catch (e) { setPrueba(null); setError((e as Error).message); } finally { setOcupado(false); }
  }

  // Otras secadoras del mismo motor que secaron a la misma hora y siguen sin combustible: con esas se puede compartir.
  const otras = !abierta || !corridas ? [] : corridas.filter((c) => c.id !== abierta.id && c.motor_number === abierta.motor_number && c.costo_total < 0.005)
    .flatMap((c) => c.secados).filter((s) => s.inicio < abierta.fin && s.fin > abierta.inicio);
  const lista = abierta ? [...abierta.secados, ...otras] : [];

  return (
    <div className="modalOverlay" onClick={onCerrar}>
      <div className="modalCard" role="dialog" aria-label="Combustible de secados terminados" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 640, width: "100%", display: "grid", gap: 10 }}>
        <h3 style={{ margin: 0 }}>⛽ Combustible de secados terminados</h3>
        {!abierta && <>
          <small>Elige el secado al que le falta el combustible o que quedó mal repartido (últimos 45 días).</small>
          {!corridas && !error && <small>Cargando…</small>}
          {corridas?.length === 0 && <small>No hay secados terminados en los últimos 45 días.</small>}
          {corridas?.map((c) => (
            <button key={c.id} type="button" onClick={() => abrir(c)} style={{ textAlign: "left", display: "grid", gap: 2, padding: "10px 12px", height: "auto", whiteSpace: "normal" }}>
              <strong>{hora(c.inicio)} → {hora(c.fin)} · Motor {c.motor_number} · {c.costo_total > 0.004 ? dolares(c.costo_total) : "⚠️ sin combustible"}</strong>
              {c.secados.map((s) => <small key={s.id}>Secadora {s.tunel}: {s.personas ?? "—"} · {s.qq} QQ · {dolares(s.costo)}</small>)}
            </button>
          ))}
        </>}
        {abierta && <>
          <small>{hora(abierta.inicio)} → {hora(abierta.fin)} · Motor {abierta.motor_number} · hoy tiene {dolares(abierta.costo_total)}</small>
          <strong>¿Entre cuáles secadoras se comparte?</strong>
          {lista.map((s) => (
            <label key={s.id} style={{ display: "flex", flexDirection: "row", flexWrap: "nowrap", gap: 8, alignItems: "flex-start", margin: 0 }}>
              <input type="checkbox" style={{ width: "auto", minHeight: 0, flex: "0 0 auto", marginTop: 3 }} checked={marcados.includes(s.id)}
                onChange={(e) => { setPrueba(null); setMarcados((l) => (e.target.checked ? [...l, s.id] : l.filter((x) => x !== s.id))); }} />
              <span style={{ margin: 0, flex: 1, minWidth: 0 }}>Secadora {s.tunel} · {s.personas ?? "—"} · {s.qq} QQ{s.socio ? ` · ${s.socio}` : ""}</span>
            </label>
          ))}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
            {CAMPOS.map(([k, nombre]) => (
              <label key={k} style={{ margin: 0 }}><span>{nombre}</span>
                <input type="number" min="0" step="0.01" inputMode="decimal" value={f[k]} onChange={(e) => { setPrueba(null); setF({ ...f, [k]: e.target.value }); }} />
              </label>
            ))}
          </div>
          {prueba && (
            <div className="alertBox" style={{ display: "grid", gap: 4 }}>
              <strong>Total {dolares(Number(prueba.registro.costo_total))} (antes {dolares(prueba.antes)})</strong>
              {prueba.reparto.map((p) => {
                const s = lista.find((x) => x.id === p.drying_report_id);
                return <span key={p.drying_report_id}>Secadora {p.tunel} · {s?.personas ?? "—"}: {dolares(s?.costo ?? 0)} → <b>{dolares(p.total)}</b> (gas {dolares(p.gas)}, diésel {dolares(p.diesel)})</span>;
              })}
            </div>
          )}
        </>}
        {error && <div className="alertBox" role="alert">⚠️ {error}</div>}
        <div className="buttonRow" style={{ flexWrap: "wrap" }}>
          {abierta && (prueba
            ? <button type="button" className="primary" disabled={ocupado} onClick={() => { void enviar(false); }}>{ocupado ? "Guardando…" : "✅ Guardar"}</button>
            : <button type="button" className="primary" disabled={ocupado || marcados.length === 0} onClick={() => { void enviar(true); }}>{ocupado ? "Calculando…" : "Ver cuánto le toca a cada una"}</button>)}
          {abierta && <button type="button" onClick={() => { setAbierta(null); setError(""); }} disabled={ocupado}>← Otro secado</button>}
          <button type="button" onClick={onCerrar} disabled={ocupado}>Cerrar</button>
        </div>
      </div>
    </div>
  );
}
