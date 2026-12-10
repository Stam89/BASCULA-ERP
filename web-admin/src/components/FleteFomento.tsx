import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";

// 🚚 FLETE AL FOMENTADO (dueño 2026-12-10): un carro de Transporte y Cosechadora le lleva al agricultor semilla/arroz o
// insumos. Valor fijo por viaje. Se suma a su fomento y queda por cobrar en Transporte contra el socio dueño del fomento
// (con su Por Pagar espejo). No mueve caja. Para los insumos del agroquímico se pone al cargar su informe.

type Avisar = (m: string, t: "success" | "error" | "warn") => void;
const hoyEc = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

export function FleteFomento({ fomentoId, agricultor, avisar, onHecho }: {
  fomentoId: string; agricultor: string; avisar: Avisar; onHecho: () => void | Promise<void>;
}) {
  const [carros, setCarros] = useState<Array<{ id: string; nombre: string }>>([]);
  const [carro, setCarro] = useState("");
  const [fecha, setFecha] = useState(hoyEc());
  const [monto, setMonto] = useState("");
  const [motivo, setMotivo] = useState<"SEMILLA" | "INSUMOS">("SEMILLA");
  const [nota, setNota] = useState("");
  const [enviando, setEnviando] = useState(false);

  useEffect(() => {
    apiGet<Array<{ id: string; nombre: string; tipo?: string }>>("/campo/activos?solo_activos=1")
      .then((r) => setCarros(r.filter((a) => String(a.tipo ?? "").toLowerCase() !== "cosechadora"))).catch(() => setCarros([]));
  }, []);

  const guardar = async () => {
    if (!carro) { avisar("Elige el carro de Transporte que hizo el viaje.", "error"); return; }
    if (!(Number(monto) > 0)) { avisar("Escribe el valor del flete.", "error"); return; }
    setEnviando(true);
    try {
      const r = await apiPost<{ monto: number; socio: string }>(`/fomentos/${fomentoId}/flete`, {
        fecha, activo_id: carro, monto: Number(monto), motivo, ...(nota.trim() ? { nota: nota.trim() } : {})
      });
      avisar(`🚚 Flete de ${money(r.monto)} sumado al fomento de ${agricultor} y por cobrar en Transporte a ${r.socio}`, "success");
      setMonto(""); setNota("");
      await onHecho();
    } catch (e) { avisar((e as Error).message, "error"); } finally { setEnviando(false); }
  };

  return (
    <details className="fleteFomento" style={{ marginTop: 10 }}>
      <summary style={{ cursor: "pointer", fontWeight: 600 }}>🚚 Flete (llevada en carro de Transporte)</summary>
      <p style={{ margin: "6px 0", fontSize: 12, opacity: 0.85 }}>
        Se suma al fomento de {agricultor} y queda por cobrar en Transporte y Cosechadora (por pagar del socio). No mueve caja.
        Los fletes de insumos del agroquímico se ponen al cargar su informe.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ fontSize: 12, fontWeight: 600 }}>Qué se llevó<br />
          <select value={motivo} onChange={(e) => setMotivo(e.target.value as "SEMILLA" | "INSUMOS")}>
            <option value="SEMILLA">Semilla / arroz</option>
            <option value="INSUMOS">Insumos</option>
          </select>
        </label>
        <label style={{ fontSize: 12, fontWeight: 600 }}>Fecha<br />
          <input type="date" value={fecha} max={hoyEc()} onChange={(e) => setFecha(e.target.value)} />
        </label>
        <label style={{ fontSize: 12, fontWeight: 600 }}>Carro<br />
          <select value={carro} onChange={(e) => setCarro(e.target.value)}>
            <option value="">— elegir —</option>
            {carros.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 12, fontWeight: 600 }}>Valor del viaje<br />
          <input type="number" step="0.01" min="0" inputMode="decimal" value={monto} onChange={(e) => setMonto(e.target.value)} style={{ width: 100 }} />
        </label>
        <label style={{ fontSize: 12, fontWeight: 600, flex: 1, minWidth: 160 }}>Nota (opcional)<br />
          <input value={nota} onChange={(e) => setNota(e.target.value)} maxLength={200} placeholder="Ej.: 10 sacos de semilla" style={{ width: "100%" }} />
        </label>
        <button type="button" className="primary" disabled={enviando} onClick={() => void guardar()}>
          {enviando ? "Guardando…" : "🚚 Registrar flete"}
        </button>
      </div>
    </details>
  );
}
