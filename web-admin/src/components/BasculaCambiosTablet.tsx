import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";

// ✏️ Lo que la TABLET le cambió a un ticket que el ERP ya tenía (2026-11-30). Arriba en Báscula salen los cambios
// «graves» (otro cliente, otra placa o un peso que ya tenía valor): puede ser OTRO camión pesado encima de un ticket en
// espera, y el primero se pierde (caso #577). Completar el 2º pesaje no cuenta. Con ✏️ en el número se ve el historial.
type Version = { cliente: string; placa: string; bruto: number; tara: number; calificacion: number; calidad: string; enEspera: boolean; fecha: string };
type Cambio = {
  id: string; ticket_id: string; numero: string | null; antes: Version; despues: Version; campos: string[]; grave: boolean;
  cambiado_en: string; visto_at: string | null; visto_por: string | null; en_espera: boolean; ingresado: boolean; quitado: boolean;
};

const kg = (n: number) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })} kg`;
const hora = (s: string) => new Date(s).toLocaleString("es-EC", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const NOMBRE: Record<string, string> = { cliente: "Cliente", placa: "Placa", bruto: "Bruto", tara: "Tara", calificacion: "Calificación", calidad: "Calidad" };
const valor = (v: Version, campo: string) => (campo === "bruto" || campo === "tara" ? kg((v as Record<string, unknown>)[campo] as number)
  : String((v as Record<string, unknown>)[campo] ?? "") || "—");

function Lineas({ c }: { c: Cambio }) {
  return (
    <>
      {c.campos.map((k) => (
        <span key={k}>{NOMBRE[k] ?? k}: {valor(c.antes, k)} → <b>{valor(c.despues, k)}</b></span>
      ))}
    </>
  );
}

export function BasculaCambiosTablet({ puedeMarcar, avisar, recargar = 0 }: {
  puedeMarcar: boolean;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void;
  /** Cambia cuando se vuelve a leer la lista de tickets. */
  recargar?: number;
}) {
  const [items, setItems] = useState<Cambio[]>([]);
  const [busy, setBusy] = useState("");
  const cargar = useCallback(async () => {
    try { setItems(await apiGet<Cambio[]>("/tickets/cambios-tablet")); } catch { setItems([]); }
  }, []);
  useEffect(() => { void cargar(); }, [cargar, recargar]);
  if (items.length === 0) return null;

  async function visto(c: Cambio) {
    setBusy(c.id);
    try { await apiPost(`/tickets/cambios-tablet/${c.id}/visto`, {}); await cargar(); }
    catch (e) { avisar(e instanceof Error ? e.message : "No se pudo marcar", "error"); } finally { setBusy(""); }
  }

  return (
    <div className="tablePanel basCambios" style={{ marginBottom: 12 }}>
      <h2 style={{ marginBottom: 2 }}>✏️ La tablet cambió {items.length === 1 ? "un ticket" : `${items.length} tickets`} de cliente, placa o peso</h2>
      <p className="muted" style={{ margin: "0 0 8px" }}>
        Si es otro camión, el primero se quedó sin ticket: hay que volver a pesarlo o registrarlo. Si fue una corrección, marque «Visto».
      </p>
      {items.map((c) => (
        <div key={c.id} className="basCambios__item">
          <div className="basCambios__txt">
            <strong>Ticket {c.numero ?? "—"} · {hora(c.cambiado_en)}{c.en_espera ? " · en espera" : c.quitado ? " · quitado" : c.ingresado ? " · ingresado" : ""}</strong>
            <span>Antes: {c.antes.cliente || "—"} · {c.antes.placa || "sin placa"} · {kg(c.antes.bruto)}{c.antes.fecha ? ` · ${c.antes.fecha}` : ""}</span>
            <Lineas c={c} />
          </div>
          {puedeMarcar ? (
            <div className="basCambios__acc">
              <button type="button" className="btnSecondary" disabled={!!busy} onClick={() => void visto(c)}>{busy === c.id ? "…" : "Visto"}</button>
            </div>
          ) : <small className="muted">Un administrador lo revisa.</small>}
        </div>
      ))}
    </div>
  );
}

/** Historial de un ticket: cada versión que mandó la tablet con lo que cambió. */
export function HistorialTablet({ ticketId, titulo, onCerrar }: { ticketId: string; titulo: string; onCerrar: () => void }) {
  const [items, setItems] = useState<Cambio[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet<Cambio[]>(`/tickets/${ticketId}/cambios-tablet`).then(setItems, (e: Error) => setError(e.message));
  }, [ticketId]);
  useEffect(() => {
    const salir = (e: KeyboardEvent) => { if (e.key === "Escape") onCerrar(); };
    window.addEventListener("keydown", salir);
    return () => window.removeEventListener("keydown", salir);
  }, [onCerrar]);
  return (
    <div className="modalOverlay" role="dialog" aria-modal="true" aria-label={`Cambios de ${titulo}`} onClick={onCerrar}>
      <div className="modalCard formPanel" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <h3 style={{ margin: 0 }}>✏️ {titulo}</h3>
          <button type="button" className="btnGhost" aria-label="Cerrar" onClick={onCerrar}>✕</button>
        </header>
        {error && <p className="muted">{error}</p>}
        {items && items.length === 0 && <p className="muted">La tablet no le cambió nada a este ticket.</p>}
        {items && items.length > 0 && (
          <div className="basCambios" style={{ marginTop: 8 }}>
            <div className="basCambios__item">
              <div className="basCambios__txt">
                <strong>Primero llegó así</strong>
                <span>{items[0].antes.cliente || "—"} · {items[0].antes.placa || "sin placa"} · bruto {kg(items[0].antes.bruto)} · tara {kg(items[0].antes.tara)}{items[0].antes.fecha ? ` · ${items[0].antes.fecha}` : ""}</span>
              </div>
            </div>
            {items.map((c) => (
              <div key={c.id} className="basCambios__item">
                <div className="basCambios__txt">
                  <strong>{c.grave ? "⚠️ " : ""}{hora(c.cambiado_en)}</strong>
                  <Lineas c={c} />
                  {c.visto_at && <small className="muted">Visto por {c.visto_por ?? "—"} el {hora(c.visto_at)}</small>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
