import { useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { hoyLocal } from "../format";

/**
 * 🔥 RECALENTAR ARROZ YA SECO (dueño 2026-12-04). Un lote seco vuelve al tendal o a un túnel. No crea lote, no toca el
 * inventario y conserva su peso. Luego se finaliza en «Secados guardados» como cualquier secado (tendal: Editar →
 * Finalizar; túnel: con el combustible de su motor). Backend: POST /process-flow/drying/recalentar.
 */
type Recalentable = {
  lot_id: string; lot_code: string; drying_report_id: string | null; qq: number; rice_type: string | null;
  dry_method: string | null; tunnel_number: number | null; guardado: boolean; operation_type: string | null;
  is_maquila: boolean; saldo_inicial: boolean; agricultores: string | null;
};
type TunelOcupado = { tunnel_number: number | null };

const fmtQq = (n: number) => (Math.round(n * 100) / 100).toLocaleString("es-EC", { maximumFractionDigits: 2 });

export function RecalentarSecado({ secadores, avisar, onListo }: {
  /** Nombres de secadores ya usados (para sugerir). */
  secadores: string[];
  avisar: (texto: string, tipo?: "success" | "error" | "warn") => void;
  onListo: () => Promise<void> | void;
}) {
  const [lista, setLista] = useState<Recalentable[] | null>(null);
  const [ocupados, setOcupados] = useState<number[]>([]);
  const [elegido, setElegido] = useState<string>("");
  const [donde, setDonde] = useState<"TENDAL" | 1 | 2 | 3 | null>(null);
  const [dia, setDia] = useState(hoyLocal());
  const [inicio, setInicio] = useState("");
  const [secador, setSecador] = useState("");
  const [humedad, setHumedad] = useState("");
  const [nota, setNota] = useState("");
  const [enviando, setEnviando] = useState(false);

  async function cargar() {
    const [l, t] = await Promise.all([
      apiGet<Recalentable[]>("/process-flow/drying/recalentables"),
      apiGet<TunelOcupado[]>("/process-flow/drying/tunnels-status").catch(() => [] as TunelOcupado[])
    ]);
    setLista(l);
    setOcupados(t.map((x) => Number(x.tunnel_number)).filter((n) => n > 0));
  }
  useEffect(() => { cargar().catch((e) => avisar(e instanceof Error ? e.message : "No se pudo cargar", "error")); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const clave = (r: Recalentable) => r.drying_report_id ?? `L:${r.lot_id}`;
  const lote = useMemo(() => (lista ?? []).find((r) => clave(r) === elegido) ?? null, [lista, elegido]);
  const origen = (r: Recalentable) => r.saldo_inicial ? "saldo inicial"
    : r.drying_report_id ? (String(r.dry_method).toUpperCase() === "TENDAL" ? "secado en tendal" : `secado en túnel ${r.tunnel_number ?? ""}`)
    : "llegó seco (solo pilada)";

  async function mandar() {
    if (!lote) { avisar("Elige el lote que se va a recalentar.", "error"); return; }
    if (!donde) { avisar("Elige dónde se recalienta: tendal o un túnel.", "error"); return; }
    if (dia > hoyLocal()) { avisar("El día no puede ser futuro.", "error"); return; }
    const esTendal = donde === "TENDAL";
    setEnviando(true);
    try {
      await apiPost("/process-flow/drying/recalentar", {
        lot_id: lote.lot_id,
        drying_report_id: lote.drying_report_id,
        dry_method: esTendal ? "TENDAL" : "TUNEL",
        tunnel_number: esTendal ? undefined : donde,
        filled_at: dia,
        dry_start_at: esTendal ? `${dia}T00:00` : (inicio || undefined),
        operator_name: esTendal ? undefined : (secador.trim() || undefined),
        moisture_before: humedad ? Number(humedad) : undefined,
        notes: nota.trim() || undefined
      });
      avisar(`🔥 Lote ${lote.lot_code} mandado a recalentar en ${esTendal ? "el tendal" : `el túnel ${donde}`}. Finalízalo abajo en «Secados guardados».`, "success");
      setElegido(""); setDonde(null); setInicio(""); setHumedad(""); setNota("");
      await onListo();
      await cargar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo mandar a recalentar", "error");
    } finally {
      setEnviando(false);
    }
  }

  const boton = (activo: boolean, deshabilitado = false): React.CSSProperties => ({
    padding: "8px 14px", borderRadius: 10, fontWeight: 700, minHeight: 40,
    border: activo ? "2px solid #ea580c" : "1px solid var(--c-border)",
    background: activo ? "#fff7ed" : "transparent", color: activo ? "#9a3412" : undefined,
    opacity: deshabilitado ? 0.45 : 1
  });

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <p className="muted" style={{ margin: 0 }}>
        Para arroz que <strong>ya estaba seco</strong> y se vuelve a calentar. El lote sigue siendo el mismo y se queda con su peso (no se vuelve a pesar).
        En túnel entra al reparto del gas y diésel del motor, el secador cobra su día y la cuadrilla cobra el llenado y la botada; en tendal la
        cuadrilla cobra <strong>RECALENTADO TENDAL</strong>. Si el arroz es de un cliente de servicio, se le cobra con la tarifa «Recalentado».
      </p>

      <div>
        <span style={{ display: "block", fontWeight: 600, marginBottom: 6 }}>1. ¿Qué lote seco se recalienta?</span>
        {lista === null ? <div className="muted">Cargando…</div> : lista.length === 0 ? (
          <div className="muted">No hay lotes secos sin pilar de este socio.</div>
        ) : (
          <div style={{ maxHeight: 260, overflowY: "auto", border: "1px solid var(--c-border)", borderRadius: 8 }}>
            {lista.map((r) => (
              <label key={clave(r)} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "8px 10px", margin: 0, borderBottom: "1px solid var(--c-border)", cursor: "pointer",
                background: elegido === clave(r) ? "#fff7ed" : undefined }}>
                <input type="radio" name="recalentar_lote" checked={elegido === clave(r)} onChange={() => setElegido(clave(r))} style={{ width: 18, height: 18, marginTop: 2 }} />
                <span style={{ fontSize: 13, lineHeight: 1.4 }}>
                  <strong>Lote {r.lot_code}</strong> · {r.rice_type === "CORRIENTE" ? "Corriente" : "0.11"} · <strong>{fmtQq(Number(r.qq))} QQ</strong>
                  {r.operation_type && r.operation_type !== "COMPRA" ? <span style={{ marginLeft: 6, color: "#9a3412" }}>· servicio</span> : null}
                  <small className="muted" style={{ display: "block" }}>{r.agricultores || "—"} · {origen(r)}{r.guardado ? " · guardado en bodega" : ""}</small>
                </span>
              </label>
            ))}
          </div>
        )}
      </div>

      <div>
        <span style={{ display: "block", fontWeight: 600, marginBottom: 6 }}>2. ¿Dónde se recalienta?</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button type="button" style={boton(donde === "TENDAL")} onClick={() => setDonde("TENDAL")}>☀️ Tendal</button>
          {([1, 2, 3] as const).map((n) => {
            const ocupado = ocupados.includes(n);
            return (
              <button key={n} type="button" style={boton(donde === n, ocupado)} disabled={ocupado}
                title={ocupado ? "Ese túnel está secando ahora" : undefined} onClick={() => setDonde(n)}>
                🌀 Túnel {n}{ocupado ? " (ocupado)" : ""}
              </button>
            );
          })}
        </div>
      </div>

      {donde && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
          <label><span>📅 {donde === "TENDAL" ? "Día que se tendió" : "Día que se llenó"} <small className="muted">(con este día se paga a la cuadrilla)</small></span>
            <input type="date" max={hoyLocal()} value={dia} onChange={(e) => setDia(e.target.value)} /></label>
          {donde !== "TENDAL" && (
            <>
              <label><span>Hora de encendido <small className="muted">(opcional; si el motor ya está prendido se toma la suya)</small></span>
                <input type="datetime-local" value={inicio} onChange={(e) => setInicio(e.target.value)} /></label>
              <label><span>Secador</span>
                <input list="recalentar_secadores" value={secador} onChange={(e) => setSecador(e.target.value)} placeholder="Quién seca" />
                <datalist id="recalentar_secadores">{secadores.map((s) => <option key={s} value={s} />)}</datalist></label>
            </>
          )}
          <label><span>Humedad al entrar (%) <small className="muted">(opcional)</small></span>
            <input type="number" step="0.1" min="0" value={humedad} onChange={(e) => setHumedad(e.target.value)} /></label>
          <label style={{ gridColumn: "1 / -1" }}><span>Nota <small className="muted">(opcional)</small></span>
            <input value={nota} maxLength={300} onChange={(e) => setNota(e.target.value)} placeholder="Ej.: se humedeció en la bodega" /></label>
        </div>
      )}

      <div>
        <button type="button" className="primary" disabled={enviando || !lote || !donde} onClick={() => { void mandar(); }}
          style={{ minHeight: 44, padding: "8px 18px", fontWeight: 800, borderRadius: 10, background: "#ea580c" }}>
          {enviando ? "⏳ Guardando…" : `🔥 Mandar a recalentar${lote ? ` (${fmtQq(Number(lote.qq))} QQ)` : ""}`}
        </button>
      </div>
    </div>
  );
}
