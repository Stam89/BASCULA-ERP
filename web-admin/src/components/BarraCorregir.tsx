import { useState } from "react";
import { apiPost, apiPut } from "../api";
import { confirmar } from "./Dialogo";
import { cerrarCorreccion, guardarPaseCorregir, marcarClaveConfigurada, msCorreccion } from "../correccion";

type Avisar = (msg: string, tipo?: "success" | "error" | "warn") => void;

// 🔒 Arriba de cada pantalla (pedido del dueño 2026-12-01): «un espacio donde se pueda poner el código y salgan esas
// opciones para corregir o modificar». Cerrada: un botón pequeño. Abierta: cuánto le queda y «Cerrar».
// 2026-12-02: el dueño la pidió en la franja oscura de la izquierda («esa se mantiene fija»): `lateral` la dibuja ahí,
// compacta. En el celular (menú escondido) sigue arriba de la pantalla.
export function BarraCorregir({ configurada, isAdmin, avisar, onIrAConfig, lateral = false }: {
  configurada: boolean | null;
  isAdmin: boolean;
  avisar: Avisar;
  onIrAConfig: () => void;
  lateral?: boolean;
}) {
  const L = lateral ? " corrBarra--lateral" : " corrBarra--arriba";
  const [escribiendo, setEscribiendo] = useState(false);
  const [clave, setClave] = useState("");
  const [busy, setBusy] = useState(false);
  const ms = msCorreccion();

  if (configurada === null) return null;
  if (configurada === false) {
    if (!isAdmin) return null;
    return (
      <div className={"corrBarra" + L} role="status">
        🔒 <span>Para que <b>solo usted</b> pueda corregir, anular o eliminar, ponga una <b>clave para corregir</b>.</span>
        <button type="button" className="btnSecondary" onClick={onIrAConfig}>Poner la clave</button>
      </div>
    );
  }

  if (ms > 0) {
    const min = Math.ceil(ms / 60_000);
    return (
      <div className={"corrBarra corrBarra--abierta" + L} role="status">
        🔓 <span><b>Corrección abierta</b> en este equipo · se cierra en {min} min</span>
        <button type="button" className="btnSecondary" onClick={() => cerrarCorreccion()}>🔒 Cerrar ya</button>
      </div>
    );
  }

  async function abrir(e: React.FormEvent) {
    e.preventDefault();
    if (!clave.trim()) return;
    setBusy(true);
    try {
      const r = await apiPost<{ pase: string; vence: string }>("/correccion/abrir", { clave: clave.trim() });
      guardarPaseCorregir(r.pase, r.vence);
      setClave("");
      setEscribiendo(false);
      avisar("🔓 Ya puede corregir, anular o eliminar en este equipo por unos minutos.", "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "No se pudo abrir";
      if (/todavía no hay clave/i.test(msg)) marcarClaveConfigurada(false);
      avisar(msg, "error");
      setClave("");
    } finally {
      setBusy(false);
    }
  }

  if (!escribiendo) {
    return (
      <div className={"corrBarra corrBarra--cerrada" + L}>
        <button type="button" className="corrBarra__abrir" onClick={() => setEscribiendo(true)}
          title="Escriba la clave del administrador para que aparezcan los botones de corregir, anular y eliminar">
          🔒 Clave para corregir
        </button>
      </div>
    );
  }
  return (
    <form className={"corrBarra" + L} onSubmit={abrir}>
      🔒 <span>Clave del administrador:</span>
      <input type="password" inputMode="numeric" autoComplete="off" autoFocus maxLength={8} className="corrBarra__clave"
        value={clave} onChange={(e) => setClave(e.target.value.replace(/\D/g, ""))} aria-label="Clave para corregir" />
      <button type="submit" className="primary" disabled={busy || clave.length < 4}>{busy ? "…" : "Abrir"}</button>
      <button type="button" className="btnSecondary" disabled={busy} onClick={() => { setEscribiendo(false); setClave(""); }}>Cancelar</button>
    </form>
  );
}

/** Configuración › Respaldos y seguridad: poner, cambiar o quitar la clave (solo el administrador). */
export function ConfigClaveCorregir({ configurada, avisar }: { configurada: boolean | null; avisar: Avisar }) {
  const [nueva, setNueva] = useState("");
  const [repetir, setRepetir] = useState("");
  const [busy, setBusy] = useState(false);
  const limpio = (v: string) => v.replace(/\D/g, "").slice(0, 8);

  async function guardar(e: React.FormEvent) {
    e.preventDefault();
    if (nueva.length < 4) { avisar("La clave debe tener de 4 a 8 números.", "error"); return; }
    if (nueva !== repetir) { avisar("Las dos claves no son iguales.", "error"); return; }
    setBusy(true);
    try {
      await apiPut("/correccion/clave", { clave: nueva });
      cerrarCorreccion();
      marcarClaveConfigurada(true);
      setNueva(""); setRepetir("");
      avisar("🔒 Clave para corregir guardada. Los botones de corregir quedan escondidos hasta escribirla en la barra de la izquierda.", "success");
    } catch (err) {
      avisar(err instanceof Error ? err.message : "No se pudo guardar", "error");
    } finally {
      setBusy(false);
    }
  }

  async function quitar() {
    if (!(await confirmar("¿Quitar la clave para corregir? Usted volverá a ver los botones de corregir sin clave, y nadie más podrá corregir."))) return;
    setBusy(true);
    try {
      await apiPost("/correccion/clave/quitar", {});
      cerrarCorreccion();
      marcarClaveConfigurada(false);
      avisar("Clave para corregir quitada.", "success");
    } catch (err) {
      avisar(err instanceof Error ? err.message : "No se pudo quitar", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={guardar} style={{ display: "grid", gap: 10, maxWidth: 520 }}>
      <p className="muted" style={{ margin: 0 }}>
        Solo con esta clave se pueden <b>corregir, anular, eliminar o reabrir</b> registros (Secadoras, Producción, Caja,
        Ventas, Báscula…). En la barra oscura de la izquierda (en el celular, arriba de la pantalla) sale <b>«🔒 Clave para corregir»</b>: se escribe ahí y los botones
        aparecen unos minutos en ese equipo, aunque sea el celular de un trabajador. Los trabajadores siguen registrando
        lo nuevo sin clave.
      </p>
      <p style={{ margin: 0 }}>Estado: {configurada ? <b style={{ color: "#15803d" }}>✅ Clave puesta</b> : <b style={{ color: "#b45309" }}>Sin clave todavía</b>}</p>
      <label><span>{configurada ? "Clave nueva" : "Clave"} (4 a 8 números)</span>
        <input type="password" inputMode="numeric" autoComplete="new-password" value={nueva} onChange={(e) => setNueva(limpio(e.target.value))} /></label>
      <label><span>Repita la clave</span>
        <input type="password" inputMode="numeric" autoComplete="new-password" value={repetir} onChange={(e) => setRepetir(limpio(e.target.value))} /></label>
      <div className="buttonRow">
        <button type="submit" className="primary" disabled={busy}>{configurada ? "Cambiar la clave" : "Guardar la clave"}</button>
        {configurada && <button type="button" className="btnSecondary" disabled={busy} onClick={() => void quitar()}>Quitar la clave</button>}
      </div>
    </form>
  );
}
