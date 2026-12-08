import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar, pedirTexto } from "./Dialogo";

// 🧾 CHEQUES A PROVEEDORES (pedido del dueño 2026-12-08, p. ej. Gas Elías): se anota el cheque con su fecha de cobro;
// mientras espera NO baja la deuda ni el banco. Avisa (aquí y en la campanita) cuando llega su fecha; al marcarlo
// «✅ Cobrado» se paga la deuda por el banco de la caja, una sola vez.

export type Cheque = {
  id: string; payable_ids: string[]; acreedor: string; monto: number; numero: string | null; banco: string | null;
  fecha_emision: string; fecha_cobro: string; estado: "PENDIENTE" | "COBRADO" | "ANULADO"; comentario: string | null;
  dias: number; alerta: "VENCIDO" | "HOY" | "PRONTO" | "ESPERA" | null;
};
type Avisar = (m: string, t: "success" | "error" | "warn") => void;

const ddmm = (f: string) => f.split("-").reverse().join("/");
const ALERTA: Record<string, { txt: (d: number) => string; fondo: string; borde: string }> = {
  VENCIDO: { txt: (d) => `🔴 Venció hace ${-d} día${d === -1 ? "" : "s"}`, fondo: "#fef2f2", borde: "#ef4444" },
  HOY: { txt: () => "🟠 Se cobra HOY", fondo: "#fff7ed", borde: "#f97316" },
  PRONTO: { txt: (d) => `🟡 En ${d} día${d === 1 ? "" : "s"}`, fondo: "#fefce8", borde: "#eab308" },
  ESPERA: { txt: (d) => `⏳ En ${d} días`, fondo: "#f9fafb", borde: "#d1d5db" }
};

export function useCheques(recarga: unknown) {
  const [cheques, setCheques] = useState<Cheque[]>([]);
  const cargar = useCallback(() => apiGet<{ cheques: Cheque[] }>("/cash/payables/cheques").then((r) => setCheques(r.cheques)).catch(() => setCheques([])), []);
  useEffect(() => { void cargar(); }, [cargar, recarga]);
  return { cheques, cargar };
}

/** Avisos de cheques arriba de «Cuentas por Pagar». */
export function ChequesAvisos({ cheques, cajaId, puedeAnular, avisar, onCambio }: {
  cheques: Cheque[]; cajaId: string | null; puedeAnular: boolean; avisar: Avisar; onCambio: () => void;
}) {
  const [ocupado, setOcupado] = useState("");
  const [verHechos, setVerHechos] = useState(false);
  const pendientes = cheques.filter((c) => c.estado === "PENDIENTE");
  const hechos = cheques.filter((c) => c.estado !== "PENDIENTE");
  if (!cheques.length) return null;
  const urgentes = pendientes.filter((c) => c.alerta === "VENCIDO" || c.alerta === "HOY").length;

  const cobrado = async (c: Cheque) => {
    if (!cajaId) { avisar("Abre la caja para descontar el cheque: el pago sale del banco de esa caja.", "error"); return; }
    const ok = await confirmar({
      titulo: `✅ Cheque cobrado · ${c.acreedor}`,
      mensaje: `Se paga ${money(c.monto)} de la deuda con ${c.acreedor} por el BANCO de la caja (no sale de la gaveta). Se hace una sola vez.`,
      confirmar: "Sí, ya se cobró"
    });
    if (!ok) return;
    setOcupado(c.id);
    try {
      const r = await apiPost<{ quedan: number }>(`/cash/payables/cheques/${c.id}/cobrado`, { cash_register_id: cajaId });
      avisar(`🧾 Cheque de ${money(c.monto)} a ${c.acreedor} descontado${r.quedan > 0.005 ? ` · aún se le deben ${money(r.quedan)}` : " · deuda saldada"}`, "success");
      onCambio();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setOcupado(""); }
  };
  const anular = async (c: Cheque) => {
    const motivo = await pedirTexto({ titulo: `Anular cheque a ${c.acreedor}`, mensaje: "¿Por qué? (la deuda sigue igual)", confirmar: "Anular cheque", minimo: 3, tono: "peligro" });
    if (!motivo || motivo.trim().length < 3) return;
    setOcupado(c.id);
    try { await apiPost(`/cash/payables/cheques/${c.id}/anular`, { motivo: motivo.trim() }); avisar("Cheque anulado: la deuda sigue en Por Pagar", "success"); onCambio(); }
    catch (e) { avisar((e as Error).message, "error"); } finally { setOcupado(""); }
  };

  return (
    <div className="cheques-avisos" style={{ border: `2px solid ${urgentes ? "#f97316" : "#d1d5db"}`, borderRadius: 10, padding: "10px 12px", margin: "8px 0 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <b>🧾 Cheques por cobrar ({pendientes.length})</b>
        {urgentes > 0 && <span style={{ background: "#f97316", color: "#fff", borderRadius: 999, padding: "1px 8px", fontSize: 12 }}>🔔 {urgentes} para descontar</span>}
        <span className="muted" style={{ fontSize: 12 }}>· mientras esperan no bajan la deuda; al cobrarse, «✅ Cobrado» la descuenta por el banco</span>
      </div>
      {pendientes.length === 0 && <p className="muted" style={{ margin: "6px 0 0", fontSize: 13 }}>No hay cheques esperando.</p>}
      <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
        {pendientes.map((c) => {
          const a = ALERTA[c.alerta ?? "ESPERA"];
          return (
            <div key={c.id} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", background: a.fondo, borderLeft: `4px solid ${a.borde}`, borderRadius: 6, padding: "6px 10px" }}>
              <span style={{ fontWeight: 700, minWidth: 150 }}>{a.txt(c.dias)}</span>
              <span><b>{c.acreedor}</b> · {money(c.monto)}</span>
              <span className="muted" style={{ fontSize: 12 }}>
                cobro {ddmm(c.fecha_cobro)}{c.numero ? ` · N.º ${c.numero}` : ""}{c.banco ? ` · ${c.banco}` : ""}{c.comentario ? ` · ${c.comentario}` : ""}
              </span>
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <button type="button" className="btnPrimary" disabled={ocupado === c.id} onClick={() => void cobrado(c)} style={{ padding: "3px 10px", fontSize: 12 }}>✅ Cobrado: descontar</button>
                {puedeAnular && <button type="button" className="btnGhost" disabled={ocupado === c.id} onClick={() => void anular(c)} style={{ padding: "3px 10px", fontSize: 12 }}>✖ Anular</button>}
              </span>
            </div>
          );
        })}
      </div>
      {hechos.length > 0 && (
        <button type="button" className="btnGhost" onClick={() => setVerHechos((v) => !v)} style={{ fontSize: 12, marginTop: 6 }}>
          {verHechos ? "Ocultar" : "Ver"} cobrados / anulados (30 días) · {hechos.length}
        </button>
      )}
      {verHechos && (
        <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 12 }}>
          {hechos.map((c) => (
            <li key={c.id}>{c.estado === "COBRADO" ? "✅ Cobrado" : "✖ Anulado"} · {c.acreedor} · {money(c.monto)} · cobro {ddmm(c.fecha_cobro)}{c.numero ? ` · N.º ${c.numero}` : ""}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** «🧾 Pagar con cheque» dentro del detalle de un acreedor. */
export function ChequeNuevo({ acreedor, payableIds, saldo, cheques, avisar, onCambio }: {
  acreedor: string; payableIds: string[]; saldo: number; cheques: Cheque[]; avisar: Avisar; onCambio: () => void;
}) {
  const [abierto, setAbierto] = useState(false);
  const [f, setF] = useState({ monto: "", numero: "", banco: "", fecha: "", comentario: "" });
  const [ocupado, setOcupado] = useState(false);
  const suyos = cheques.filter((c) => c.estado === "PENDIENTE" && c.payable_ids.some((id) => payableIds.includes(id)));
  const comprometido = Math.round(suyos.reduce((s, c) => s + c.monto, 0) * 100) / 100;
  const libre = Math.max(0, Math.round((saldo - comprometido) * 100) / 100);
  if (payableIds.length === 0) return null;
  const guardar = async () => {
    const monto = Number(f.monto.replace(",", "."));
    if (!(monto > 0)) { avisar("Escribe el valor del cheque.", "error"); return; }
    if (!f.fecha) { avisar("¿Qué día se cobra el cheque?", "error"); return; }
    setOcupado(true);
    try {
      await apiPost("/cash/payables/cheques", {
        payable_ids: payableIds, monto, numero: f.numero.trim() || undefined, banco: f.banco.trim() || undefined,
        fecha_cobro: f.fecha, comentario: f.comentario.trim() || undefined, acreedor
      });
      avisar(`🧾 Cheque de ${money(monto)} a ${acreedor} anotado para el ${ddmm(f.fecha)}: te avisaré ese día para descontarlo`, "success");
      setF({ monto: "", numero: "", banco: "", fecha: "", comentario: "" }); setAbierto(false); onCambio();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setOcupado(false); }
  };
  const campo = { padding: "6px 8px", borderRadius: 6, border: "1px solid #d1d5db", width: "100%" } as const;
  return (
    <div style={{ border: "1px solid #c7d2fe", background: "#eef2ff", borderRadius: 8, padding: "8px 10px", marginTop: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="btnSecondary" onClick={() => setAbierto((v) => !v)} style={{ fontSize: 13 }}>🧾 Pagar con cheque</button>
        {suyos.length > 0 && <span style={{ fontSize: 12 }}>Ya hay {suyos.length} cheque{suyos.length === 1 ? "" : "s"} esperando por {money(comprometido)} · libre {money(libre)}</span>}
      </div>
      {suyos.length > 0 && (
        <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 12 }}>
          {suyos.map((c) => <li key={c.id}>{money(c.monto)} · cobro {ddmm(c.fecha_cobro)}{c.numero ? ` · N.º ${c.numero}` : ""} · {ALERTA[c.alerta ?? "ESPERA"].txt(c.dias)}</li>)}
        </ul>
      )}
      {abierto && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 8, marginTop: 8 }}>
          <label style={{ fontSize: 12, fontWeight: 600 }}>Valor ($) *<input inputMode="decimal" value={f.monto} placeholder={libre.toFixed(2)} onChange={(e) => setF({ ...f, monto: e.target.value.replace(/[^\d.,]/g, "") })} style={campo} /></label>
          <label style={{ fontSize: 12, fontWeight: 600 }}>Fecha de cobro *<input type="date" value={f.fecha} onChange={(e) => setF({ ...f, fecha: e.target.value })} style={campo} /></label>
          <label style={{ fontSize: 12, fontWeight: 600 }}>N.º de cheque<input value={f.numero} maxLength={40} onChange={(e) => setF({ ...f, numero: e.target.value })} style={campo} /></label>
          <label style={{ fontSize: 12, fontWeight: 600 }}>Banco<input value={f.banco} maxLength={80} onChange={(e) => setF({ ...f, banco: e.target.value })} style={campo} /></label>
          <label style={{ fontSize: 12, fontWeight: 600, gridColumn: "1 / -1" }}>Comentario<input value={f.comentario} maxLength={300} onChange={(e) => setF({ ...f, comentario: e.target.value })} style={campo} /></label>
          <small className="muted" style={{ gridColumn: "1 / -1" }}>
            Mientras el cheque espera, la deuda sigue igual y no sale nada del banco. El día de cobro sale el aviso (aquí y en la 🔔);
            con «✅ Cobrado» se descuenta de la deuda por el banco de la caja.
          </small>
          <button type="button" className="btnPrimary" disabled={ocupado} onClick={() => void guardar()} style={{ gridColumn: "1 / -1" }}>
            {ocupado ? "Guardando…" : "🧾 Anotar cheque"}
          </button>
        </div>
      )}
    </div>
  );
}
