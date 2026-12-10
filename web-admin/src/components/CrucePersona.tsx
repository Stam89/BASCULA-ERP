import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar } from "./Dialogo";

// ⇄ Cruce A MANO con la misma persona (dueño 2026-12-10, JACOBO MACIAS): si me debe y yo le debo, se descuenta lo que
// el usuario escriba —nunca solo—. Bajan las dos deudas en ese monto y no entra ni sale plata de la caja.
// 🔗 Y si la persona quedó como dos clientes («JACOBO» y «JACOBO MACIAS»), se unen en uno.

type Pendiente = { id: string; concepto: string; saldo: number; fecha: string };
type Info = { nombre: string; me_debe: number; le_debo: number; maximo: number; por_cobrar: Pendiente[]; por_pagar: Pendiente[];
  cruces: Array<{ lote: string; fecha: string; monto: number; nota: string | null }> };
type Avisar = (msg: string, tipo?: "success" | "error" | "warn") => void;

export function CrucePersona(p: { nombre: string; recarga?: string | number; puedeAnular: boolean; avisar: Avisar; onCambio: () => unknown }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [abierto, setAbierto] = useState(false);
  const [monto, setMonto] = useState("");
  const [nota, setNota] = useState("");
  const [busy, setBusy] = useState(false);
  const cargar = useCallback(() => {
    apiGet<Info>(`/estado-cuenta/cruce?nombre=${encodeURIComponent(p.nombre)}`).then(setInfo).catch(() => setInfo(null));
  }, [p.nombre]);
  useEffect(() => { cargar(); }, [cargar, p.recarga]);
  if (!info || (info.maximo < 0.005 && info.cruces.length === 0)) return null;
  const valor = Number(monto);
  const guardar = async () => {
    if (!(valor > 0)) { p.avisar("Escribe cuánto vas a descontar.", "warn"); return; }
    if (valor > info.maximo + 0.001) { p.avisar(`Lo más que se puede es ${money(info.maximo)}.`, "warn"); return; }
    setBusy(true);
    try {
      await apiPost("/estado-cuenta/cruce", { nombre: info.nombre, monto: valor, nota: nota.trim() || undefined });
      p.avisar(`⇄ Descontado ${money(valor)}: ${info.nombre} te debe ${money(info.me_debe - valor)} y tú le debes ${money(info.le_debo - valor)}. No movió caja.`, "success");
      setAbierto(false); setMonto(""); setNota("");
      cargar(); await p.onCambio();
    } catch (e) { p.avisar(e instanceof Error ? e.message : "No se pudo descontar", "error"); }
    finally { setBusy(false); }
  };
  const anular = async (lote: string, m: number) => {
    if (!(await confirmar(`¿Deshacer el descuento de ${money(m)}? Las dos deudas vuelven a quedar como estaban.`))) return;
    try { await apiPost(`/estado-cuenta/cruce/${lote}/anular`, {}); p.avisar("Descuento deshecho.", "success"); cargar(); await p.onCambio(); }
    catch (e) { p.avisar(e instanceof Error ? e.message : "No se pudo deshacer", "error"); }
  };
  return (
    <div className="crucePersona">
      {info.maximo >= 0.005 && (
        <>
          <p style={{ margin: 0 }}>
            ⇄ <b>{info.nombre}</b> te debe <b>{money(info.me_debe)}</b> y tú le debes <b>{money(info.le_debo)}</b>.
          </p>
          <button type="button" className="btnSecondary" onClick={() => setAbierto(true)}>⇄ Descontar una deuda con la otra (a mano)</button>
        </>
      )}
      {info.cruces.length > 0 && (
        <small className="muted" style={{ display: "block" }}>
          Descuentos hechos: {info.cruces.map((c) => (
            <span key={c.lote} style={{ marginRight: 8 }}>
              {c.fecha.slice(8, 10)}/{c.fecha.slice(5, 7)} {money(c.monto)}
              {p.puedeAnular && <button type="button" className="vdTarifaLink" onClick={() => void anular(c.lote, c.monto)}> deshacer</button>}
            </span>
          ))}
        </small>
      )}
      {abierto && (
        <div className="modalOverlay" onClick={() => setAbierto(false)}>
          <div className="modalCard" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 560, width: "100%" }}>
            <h3 style={{ margin: "0 0 6px" }}>⇄ Descontar · {info.nombre}</h3>
            <p className="muted" style={{ margin: "0 0 10px" }}>
              Baja lo que te debe <b>y</b> lo que le debes en el mismo monto. No entra ni sale plata de la caja.
              Se aplica de la cuenta más vieja a la más nueva.
            </p>
            <div className="crucePersona__lados">
              <div><small>Te debe</small><strong>{money(info.me_debe)}</strong>
                {info.por_cobrar.map((x) => <small key={x.id} className="muted">{x.fecha.slice(0, 10)} · {x.concepto.slice(0, 110)} · {money(x.saldo)}</small>)}</div>
              <div><small>Le debes</small><strong>{money(info.le_debo)}</strong>
                {info.por_pagar.map((x) => <small key={x.id} className="muted">{x.fecha.slice(0, 10)} · {x.concepto.slice(0, 110)} · {money(x.saldo)}</small>)}</div>
            </div>
            <label style={{ display: "block", margin: "10px 0" }}>
              <span style={{ display: "block", fontWeight: 600 }}>¿Cuánto descuentas? <small className="muted">(máximo {money(info.maximo)})</small></span>
              <input type="number" min="0.01" step="0.01" inputMode="decimal" value={monto} autoFocus placeholder="0.00" onChange={(e) => setMonto(e.target.value)} />
            </label>
            <label style={{ display: "block", marginBottom: 10 }}>
              <span style={{ display: "block", fontWeight: 600 }}>Nota <small className="muted">(opcional)</small></span>
              <input value={nota} maxLength={200} placeholder="Ej.: se le descontó el arroz que llevó" onChange={(e) => setNota(e.target.value)} />
            </label>
            {valor > 0 && valor <= info.maximo + 0.001 && (
              <p style={{ margin: "0 0 10px" }}>Queda: te debe <b>{money(info.me_debe - valor)}</b> · le debes <b>{money(info.le_debo - valor)}</b></p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="primary" disabled={busy} onClick={() => void guardar()} style={{ flex: 1 }}>⇄ Descontar</button>
              <button type="button" className="btnGhost" onClick={() => setAbierto(false)}>Cancelar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type Cliente = { id: string; full_name: string; phone?: string | null; identification?: string | null };

/** 🔗 Unir este cliente con otro que es la misma persona (solo con la clave para corregir). */
export function UnirCliente(p: { customerId: string; nombre: string; avisar: Avisar; onUnido: () => unknown }) {
  const [abierto, setAbierto] = useState(false);
  const [lista, setLista] = useState<Cliente[]>([]);
  const [buscar, setBuscar] = useState("");
  const [elegido, setElegido] = useState<Cliente | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!abierto || lista.length) return;
    apiGet<Cliente[]>("/customers").then(setLista).catch(() => undefined);
  }, [abierto, lista.length]);
  const sinT = (x: string) => x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const primera = sinT(p.nombre).split(/\s+/)[0] ?? "";
  const vista = lista.filter((c) => c.id !== p.customerId && (buscar.trim() ? sinT(c.full_name).includes(sinT(buscar.trim())) : primera.length >= 3 && sinT(c.full_name).includes(primera))).slice(0, 12);
  const unir = async () => {
    if (!elegido) return;
    if (!(await confirmar(`¿«${p.nombre}» y «${elegido.full_name}» son la misma persona? Todo lo de «${p.nombre}» (ventas, deudas, pedidos) pasa a «${elegido.full_name}» y «${p.nombre}» se borra.`))) return;
    setBusy(true);
    try {
      await apiPost(`/customers/${p.customerId}/unir`, { destino_id: elegido.id });
      p.avisar(`🔗 Listo: «${p.nombre}» ahora es «${elegido.full_name}».`, "success");
      setAbierto(false); await p.onUnido();
    } catch (e) { p.avisar(e instanceof Error ? e.message : "No se pudo unir", "error"); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button type="button" className="btnGhost" onClick={() => setAbierto(true)} title="Si esta persona quedó como dos clientes, júntalos en uno">🔗 Es la misma persona que otro cliente</button>
      {abierto && (
        <div className="modalOverlay" onClick={() => setAbierto(false)}>
          <div className="modalCard" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520, width: "100%" }}>
            <h3 style={{ margin: "0 0 6px" }}>🔗 Unir «{p.nombre}» con…</h3>
            <p className="muted" style={{ margin: "0 0 10px" }}>Elige el nombre que se queda. Lo de «{p.nombre}» pasa a ese cliente y su estado de cuenta queda en uno solo.</p>
            <input value={buscar} placeholder="🔍 Buscar cliente…" onChange={(e) => { setBuscar(e.target.value); setElegido(null); }} autoFocus />
            <div className="unirCliente__lista">
              {vista.map((c) => (
                <button key={c.id} type="button" className={elegido?.id === c.id ? "is-on" : ""} onClick={() => setElegido(c)}>
                  {c.full_name}{c.identification ? <small> · {c.identification}</small> : null}
                </button>
              ))}
              {vista.length === 0 && <small className="muted">Escribe el nombre del otro cliente.</small>}
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button type="button" className="primary" disabled={!elegido || busy} onClick={() => void unir()} style={{ flex: 1 }}>
                {elegido ? `🔗 Unir con «${elegido.full_name}»` : "Elige el cliente"}
              </button>
              <button type="button" className="btnGhost" onClick={() => setAbierto(false)}>Cancelar</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
