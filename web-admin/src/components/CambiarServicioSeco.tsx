import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";

// 🔁 Cambiar el servicio de un arroz que ya terminó de secar (2026-12-17: JOSE PIZA entró como compra y era servicio de
// pilada). Compra ↔ servicio completo ↔ solo secado, mientras no se haya pilado ni liquidado. Solo con la clave para corregir.

type Tipo = "COMPRA" | "SECADO_PILADO" | "SECADO";
type Lote = {
  lot_id: string; lot_code: string; operation_type: string; rice_type: string | null; personas: string | null; n_personas: number; tunnel_number: number | null;
  dryer_name: string | null; dry_method: string | null; quintales: number; dry_end_at: string | null; cobro_secado: number; abonado: number;
};
type Props = {
  avisar: (mensaje: string, tipo?: "success" | "error" | "warn") => void;
  confirmar: (texto: string) => Promise<boolean>;
  onCambio: () => void | Promise<unknown>;
  version?: unknown;
};

const NOMBRE: Record<Tipo, string> = { COMPRA: "🌾 Compra (arroz propio)", SECADO_PILADO: "🛎️ Servicio de pilada (secado + pilado)", SECADO: "🔥 Solo secado" };
const nombreDe = (t: string) => NOMBRE[t as Tipo] ?? t;
const dolares = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qq = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function CambiarServicioSeco({ avisar, confirmar, onCambio, version }: Props) {
  const [lotes, setLotes] = useState<Lote[]>([]);
  const [abierto, setAbierto] = useState(false);
  const [nuevo, setNuevo] = useState<Record<string, Tipo>>({});
  const [enCurso, setEnCurso] = useState<string | null>(null);
  const cargar = useCallback(async () => { setLotes(await apiGet<Lote[]>("/process-flow/lotes-secos/servicio")); }, []);
  useEffect(() => { cargar().catch(() => undefined); }, [cargar, version]);
  if (lotes.length === 0) return null;

  async function pasar(l: Lote, a: Tipo) {
    const partes: string[] = [];
    if (l.operation_type === "COMPRA") partes.push(`La cáscara (${qq(l.quintales)} QQ) sale de tu stock: pasa a ser del cliente.`);
    if (a === "COMPRA") partes.push("La cáscara vuelve a tu stock y ya no se le cobra servicio. Se le paga al liquidar.");
    if (a === "SECADO_PILADO") partes.push("Al pilarlo se le cobra el servicio de pilada, que ya incluye el secado.");
    if (a === "SECADO") partes.push("Se le cobra el secado ahora mismo (queda en Por Cobrar).");
    if (l.cobro_secado > 0 && a !== "SECADO") partes.push(l.abonado > 0.005
      ? `Del cobro del secado (${dolares(l.cobro_secado)}) quedan los ${dolares(l.abonado)} que ya abonó y se le descuentan de la pilada.`
      : `El cobro del secado (${dolares(l.cobro_secado)}) se anula.`);
    if (!(await confirmar(`¿Cambiar el lote ${l.lot_code} de ${l.personas ?? "cliente"} (${qq(l.quintales)} QQ)?\n\n${nombreDe(l.operation_type)}  →  ${NOMBRE[a]}\n\n${partes.join("\n")}`))) return;
    setEnCurso(l.lot_id);
    try {
      await apiPost(`/process-flow/lots/${l.lot_id}/cambiar-servicio`, { operation_type: a });
      avisar(`${l.personas ?? l.lot_code}: ahora es ${NOMBRE[a]}`, "success");
      await cargar();
      await onCambio();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo cambiar el servicio", "error");
    } finally {
      setEnCurso(null);
    }
  }

  return (
    <div className="soloSecadoBox">
      <button type="button" className="soloSecadoBox-titulo" aria-expanded={abierto} onClick={() => setAbierto((v) => !v)}>
        <span>🔁 Cambiar el servicio de un arroz ya seco ({lotes.length}) · compra o servicio de pilada</span>
        <span aria-hidden>{abierto ? "▲" : "▼"}</span>
      </button>
      {abierto && (
        <div className="soloSecadoBox-lista">
          {lotes.map((l) => {
            const elegido = nuevo[l.lot_id] ?? (l.operation_type as Tipo);
            const varios = l.n_personas > 1;
            return (
              <div key={l.lot_id} className="soloSecadoBox-fila">
                <div style={{ minWidth: 0 }}>
                  <strong>{l.personas ?? "Sin nombre"}</strong> · {qq(l.quintales)} QQ · {l.rice_type === "CORRIENTE" ? "Corriente" : "0.11"}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {l.dry_method === "TENDAL" ? "Tendal" : l.dryer_name ?? `Secadora ${l.tunnel_number ?? "?"}`} · lote {l.lot_code} · hoy es {nombreDe(l.operation_type)}
                    {varios && l.operation_type === "COMPRA" ? " · 🔒 tiene arroz de varias personas: no puede ser servicio" : ""}
                  </div>
                </div>
                {!(varios && l.operation_type === "COMPRA") && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <select aria-label={`Servicio de ${l.personas ?? l.lot_code}`} value={elegido} onChange={(e) => setNuevo((n) => ({ ...n, [l.lot_id]: e.target.value as Tipo }))}>
                      {(Object.keys(NOMBRE) as Tipo[]).map((t) => <option key={t} value={t}>{NOMBRE[t]}</option>)}
                    </select>
                    <button type="button" className="primary" disabled={enCurso === l.lot_id || elegido === l.operation_type} onClick={() => { void pasar(l, elegido); }}>
                      {enCurso === l.lot_id ? "Cambiando…" : "Cambiar"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
