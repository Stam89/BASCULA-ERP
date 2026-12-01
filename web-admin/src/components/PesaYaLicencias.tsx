import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";

// 📟 Licencias de PesaYa (la app de báscula para vender; 2026-12-01). El comprador manda el «código de la tablet» que
// le muestra PesaYa; aquí sale el código de activación para pegar en la tablet. Funciona sin internet en la tablet.
type Licencia = {
  id: string; cliente: string; telefono: string | null; codigo_tablet: string; vence: string | null; codigo: string;
  notas: string | null; creado_por: string | null; created_at: string; anulada_at: string | null;
};
type Respuesta = { llave_lista: boolean; items: Licencia[] };

const hoyEc = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" });
function sumarMeses(meses: number): string {
  const [a, m, d] = hoyEc().split("-").map(Number);
  const f = new Date(Date.UTC(a, m - 1 + meses, d));
  return f.toISOString().slice(0, 10);
}
const fechaCorta = (s: string) => s.split("-").reverse().join("/");
const tabletBonita = (t: string) => `${t.slice(0, 4)}-${t.slice(4)}`;
const textoWhatsApp = (l: Licencia) =>
  `Activación de PesaYa para ${l.cliente}\nTablet: ${tabletBonita(l.codigo_tablet)}\n${l.vence ? `Vale hasta: ${fechaCorta(l.vence)}` : "Sin vencimiento"}\n\nCódigo:\n${l.codigo}\n\nEn PesaYa: Menú › Licencia › Pegar el código.`;

export function PesaYaLicencias({ avisar }: { avisar: (msg: string, tipo?: "success" | "error" | "warn") => void }) {
  const [datos, setDatos] = useState<Respuesta | null>(null);
  const [cliente, setCliente] = useState("");
  const [telefono, setTelefono] = useState("");
  const [tablet, setTablet] = useState("");
  const [plazo, setPlazo] = useState("12");
  const [fecha, setFecha] = useState("");
  const [notas, setNotas] = useState("");
  const [busy, setBusy] = useState(false);
  const [nueva, setNueva] = useState<Licencia | null>(null);

  const cargar = useCallback(async () => {
    try { setDatos(await apiGet<Respuesta>("/pesaya/licencias")); } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo leer", "error"); }
  }, [avisar]);
  useEffect(() => { void cargar(); }, [cargar]);

  const vence = plazo === "sin" ? null : plazo === "fecha" ? fecha : sumarMeses(Number(plazo));

  async function crear(e: React.FormEvent) {
    e.preventDefault();
    if (plazo === "fecha" && !fecha) { avisar("Elija la fecha de vencimiento", "warn"); return; }
    setBusy(true);
    try {
      const l = await apiPost<Licencia>("/pesaya/licencias", { cliente, telefono: telefono || null, codigo_tablet: tablet, vence, notas: notas || null });
      setNueva(l);
      setCliente(""); setTelefono(""); setTablet(""); setNotas("");
      avisar("Código de activación listo", "success");
      await cargar();
    } catch (err) {
      avisar(err instanceof Error ? err.message : "No se pudo crear", "error");
    } finally { setBusy(false); }
  }

  async function copiar(texto: string) {
    try { await navigator.clipboard.writeText(texto); avisar("Copiado", "success"); } catch { avisar("No se pudo copiar: selecciónelo a mano", "warn"); }
  }

  async function anular(l: Licencia) {
    if (!window.confirm(`¿Marcar como anulada la licencia de ${l.cliente}? (La tablet sigue activa hasta su fecha: no hay forma de apagarla a distancia.)`)) return;
    try { await apiPost(`/pesaya/licencias/${l.id}/anular`, {}); await cargar(); } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo", "error"); }
  }

  function whatsapp(l: Licencia) {
    const tel = (l.telefono ?? "").replace(/\D/g, "").replace(/^0/, "593");
    window.open(`https://wa.me/${tel}?text=${encodeURIComponent(textoWhatsApp(l))}`, "_blank", "noopener");
  }

  if (!datos) return <p className="muted">Cargando…</p>;
  return (
    <div>
      <p className="muted" style={{ marginTop: 0 }}>
        El cliente instala PesaYa y tiene <strong>15 días de prueba</strong>. Para seguir, le manda el <strong>código de la tablet</strong> que sale en
        PesaYa (Menú › Licencia). Escríbalo aquí y mándele el código de activación por WhatsApp.
      </p>
      {!datos.llave_lista && <div className="alertBox">Falta la llave de licencias en el servidor: no se pueden sacar códigos.</div>}
      <form onSubmit={(e) => void crear(e)} className="formGrid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
        <label>Cliente<input value={cliente} onChange={(e) => setCliente(e.target.value)} placeholder="PILADORA SAN JOSÉ" required /></label>
        <label>WhatsApp del cliente<input value={telefono} onChange={(e) => setTelefono(e.target.value)} placeholder="0991234567" inputMode="tel" /></label>
        <label>Código de la tablet<input value={tablet} onChange={(e) => setTablet(e.target.value.toUpperCase())} placeholder="ABCD-EF23" required maxLength={12} style={{ fontFamily: "monospace", letterSpacing: 1 }} /></label>
        <label>Vale por
          <select value={plazo} onChange={(e) => setPlazo(e.target.value)}>
            <option value="1">1 mes</option>
            <option value="3">3 meses</option>
            <option value="6">6 meses</option>
            <option value="12">1 año</option>
            <option value="sin">Sin vencimiento</option>
            <option value="fecha">Hasta una fecha…</option>
          </select>
        </label>
        {plazo === "fecha" && <label>Vence el<input type="date" value={fecha} min={hoyEc()} onChange={(e) => setFecha(e.target.value)} /></label>}
        <label>Notas<input value={notas} onChange={(e) => setNotas(e.target.value)} placeholder="Pagó $… / prueba extendida" /></label>
        <div style={{ alignSelf: "end" }}>
          <button type="submit" className="btnPrimary" disabled={busy || !datos.llave_lista}>{busy ? "…" : "Sacar código de activación"}</button>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{vence ? `Vencerá el ${fechaCorta(vence)}` : plazo === "sin" ? "No vence nunca" : ""}</div>
        </div>
      </form>

      {nueva && (
        <div className="successBox" style={{ marginTop: 12 }}>
          <strong>Código para {nueva.cliente}</strong> · tablet {tabletBonita(nueva.codigo_tablet)} · {nueva.vence ? `vale hasta ${fechaCorta(nueva.vence)}` : "sin vencimiento"}
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 15, background: "var(--surface, #fff)", padding: 10, borderRadius: 8, margin: "8px 0" }}>{nueva.codigo}</pre>
          <button type="button" className="btnSecondary" onClick={() => void copiar(nueva.codigo)}>Copiar código</button>{" "}
          <button type="button" className="btnSecondary" onClick={() => whatsapp(nueva)}>Mandar por WhatsApp</button>
        </div>
      )}

      <h3 style={{ marginBottom: 6 }}>Licencias entregadas ({datos.items.length})</h3>
      {datos.items.length === 0 ? <p className="muted">Todavía ninguna.</p> : (
        <div className="tableWrap">
          <table>
            <thead><tr><th>Fecha</th><th>Cliente</th><th>Tablet</th><th>Vence</th><th>Notas</th><th></th></tr></thead>
            <tbody>
              {datos.items.map((l) => (
                <tr key={l.id} style={l.anulada_at ? { opacity: 0.5 } : undefined}>
                  <td>{new Date(l.created_at).toLocaleDateString("es-EC")}</td>
                  <td>{l.cliente}{l.telefono ? <div className="muted">{l.telefono}</div> : null}</td>
                  <td style={{ fontFamily: "monospace" }}>{tabletBonita(l.codigo_tablet)}</td>
                  <td>{l.anulada_at ? "Anulada" : l.vence ? fechaCorta(l.vence) : "Sin vencimiento"}</td>
                  <td>{l.notas ?? ""}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button type="button" className="btnGhost" onClick={() => void copiar(l.codigo)}>Copiar</button>
                    <button type="button" className="btnGhost" onClick={() => whatsapp(l)}>WhatsApp</button>
                    {!l.anulada_at && <button type="button" className="btnGhost" onClick={() => void anular(l)}>Anular</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
