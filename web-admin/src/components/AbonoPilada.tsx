import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { hoyLocal, money } from "../format";

// 💈 ABONO POR PILADA (dueño 2026-12-04): el socio le entrega plata a la Matriz por el servicio de pilada. Primero paga
// lo que debe de pilada; lo que pase queda A SU FAVOR y cada pilada nueva se descuenta sola de ahí. Sacos y báscula no.

type Acc = { id: string; name: string };

export function AbonoPilada({ socios, cajaId, cajaTipo, avisar, onListo, onCerrar }: {
  socios: Acc[];
  cajaId: string | null;
  cajaTipo: string | null;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void;
  onListo: () => unknown;
  onCerrar: () => void;
}) {
  const [socio, setSocio] = useState(socios.length === 1 ? socios[0].id : "");
  const [monto, setMonto] = useState("");
  const [nota, setNota] = useState("");
  const [fecha, setFecha] = useState(() => hoyLocal()); // 📅 abono de otro día (dueño 2026-12-10)
  const [medio, setMedio] = useState<"EFECTIVO" | "BANCO">("EFECTIVO");
  const [estado, setEstado] = useState<{ debe: number; a_favor: number } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setEstado(null);
    if (!socio) return;
    apiGet<{ debe: number; a_favor: number }>(`/receivable/abono-pilada/${socio}`).then(setEstado).catch(() => setEstado(null));
  }, [socio]);

  const m = Math.round((Number(monto) || 0) * 100) / 100;
  const aplica = estado ? Math.min(estado.debe, m) : 0;
  const sobra = Math.round((m - aplica) * 100) / 100;
  const nombre = socios.find((s) => s.id === socio)?.name ?? "el socio";

  async function guardar() {
    if (!cajaId) { avisar("Abre la caja para recibir el abono", "error"); return; }
    if (!socio) { avisar("Elige el socio que abona", "error"); return; }
    if (!(m > 0)) { avisar("Escribe cuánto abona", "error"); return; }
    setBusy(true);
    try {
      const r = await apiPost<{ aplicado: number; a_favor: number; saldo_a_favor: number }>("/receivable/abono-pilada", {
        socio_id: socio, monto: m, cash_register_id: cajaId, nota: nota.trim() || undefined, fecha: fecha !== hoyLocal() ? fecha : undefined, ...(cajaTipo === "MIXTO" ? { medio } : {})
      });
      avisar(`💈 ${nombre}: ${r.aplicado > 0 ? `${money(r.aplicado)} pagaron su pilada` : "no debía pilada"}${r.a_favor > 0 ? ` · ${money(r.a_favor)} quedan a su favor (lleva ${money(r.saldo_a_favor)})` : ""}`, "success");
      await onListo();
      onCerrar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo guardar el abono", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modalOverlay" onClick={onCerrar}>
      <div className="modalCard" role="dialog" aria-modal="true" aria-label="Abono por pilada" style={{ maxWidth: 520, width: "100%" }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <h3 style={{ margin: 0 }}>💈 Abono por pilada</h3>
          <button type="button" onClick={onCerrar} aria-label="Cerrar" style={{ fontSize: 18, lineHeight: 1, padding: "2px 8px" }}>✕</button>
        </div>
        <p className="muted" style={{ margin: "6px 0 10px" }}>
          El socio entrega plata por el servicio de pilada. Primero paga lo que debe de pilada; si da más, <b>queda a su favor</b> y cada pilada nueva se descuenta sola de ahí. Los sacos y la báscula no se tocan.
        </p>
        <div style={{ display: "grid", gap: 10 }}>
          <label className="mantCampo">¿Qué socio abona?
            <select value={socio} onChange={(e) => setSocio(e.target.value)} style={{ display: "block", width: "100%", marginTop: 4, padding: "9px 12px", borderRadius: 8 }}>
              <option value="">Elige…</option>
              {socios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          {estado && (
            <p className="muted" style={{ margin: 0 }}>
              Debe de pilada: <b>{money(estado.debe)}</b>{estado.a_favor > 0 ? <> · ya tiene a su favor <b>{money(estado.a_favor)}</b></> : null}
            </p>
          )}
          <label className="mantCampo">¿Cuánto abona? $
            <input type="number" inputMode="decimal" min="0" step="0.01" value={monto} autoFocus placeholder="0.00" onChange={(e) => setMonto(e.target.value)}
              style={{ display: "block", width: "100%", marginTop: 4, padding: "10px 12px", borderRadius: 8, fontWeight: 700 }} />
          </label>
          {cajaTipo === "MIXTO" && (
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className={medio === "EFECTIVO" ? "primary" : ""} onClick={() => setMedio("EFECTIVO")}>💵 Efectivo</button>
              <button type="button" className={medio === "BANCO" ? "primary" : ""} onClick={() => setMedio("BANCO")}>🏦 Banco</button>
            </div>
          )}
          <label className="mantCampo">📅 ¿Qué día abonó? {fecha !== hoyLocal() && <b style={{ color: "#b45309" }}>· otro día</b>}
            <input type="date" value={fecha} max={hoyLocal()} onChange={(e) => setFecha(e.target.value || hoyLocal())} style={{ display: "block", width: "100%", marginTop: 4, padding: "9px 12px", borderRadius: 8 }} />
          </label>
          <label className="mantCampo">Nota (opcional)
            <input value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Ej.: abono de la semana" style={{ display: "block", width: "100%", marginTop: 4, padding: "9px 12px", borderRadius: 8 }} />
          </label>
          {estado && m > 0 && (
            <dl className="resumenBox" aria-live="polite">
              <div><dt>Paga su pilada</dt><dd>{money(aplica)}</dd></div>
              <div className="resumenBox__total"><dt>Queda a su favor</dt><dd>{money(sobra)}</dd></div>
            </dl>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button type="button" className="primary" disabled={busy || !socio || !(m > 0)} onClick={() => void guardar()} style={{ fontWeight: 700 }}>
            {busy ? "Guardando…" : "✅ Guardar abono"}
          </button>
          <button type="button" onClick={onCerrar} style={{ marginLeft: "auto" }}>Cancelar</button>
        </div>
      </div>
    </div>
  );
}
