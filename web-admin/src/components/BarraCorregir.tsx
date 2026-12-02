import { useState } from "react";
import { apiPost, apiPut } from "../api";
import { confirmar } from "./Dialogo";
import { cerrarCorreccion, guardarPaseCorregir, marcarClaveConfigurada, msCorreccion } from "../correccion";

type Avisar = (msg: string, tipo?: "success" | "error" | "warn") => void;

// 🔒 Clave para corregir (pedido del dueño 2026-12-01): «un espacio donde se pueda poner el código y salgan esas
// opciones para corregir o modificar». 2026-12-02: va en la FRANJA DE ARRIBA (la que se queda fija), junto a
// «Actualizar» y «Buscar», en la PC y en el celular. Cerrada: un botón. Abierta: cuántos minutos le quedan y «Cerrar».
export function BarraCorregir({ configurada, isAdmin, avisar, onIrAConfig }: {
  configurada: boolean | null;
  isAdmin: boolean;
  avisar: Avisar;
  onIrAConfig: () => void;
}) {
  const [escribiendo, setEscribiendo] = useState(false);
  const [clave, setClave] = useState("");
  const [busy, setBusy] = useState(false);
  const ms = msCorreccion();

  if (configurada === null) return null;
  if (configurada === false) {
    if (!isAdmin) return null;
    return (
      <button type="button" className="btnSecondary corrTop" onClick={onIrAConfig}
        title="Para que solo usted pueda corregir, anular o eliminar, ponga una clave para corregir">
        🔒 <span className="topbarBtnTxt">Poner clave</span>
      </button>
    );
  }

  if (ms > 0) {
    const min = Math.ceil(ms / 60_000);
    return (
      <button type="button" className="btnSecondary corrTop corrTop--abierta" onClick={() => cerrarCorreccion()}
        title={`Corrección abierta en este equipo: se cierra sola en ${min} min. Toque para cerrarla ya.`}>
        🔓 <span>{min} min</span>
      </button>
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
      <button type="button" className="btnSecondary corrTop" onClick={() => setEscribiendo(true)}
        title="Escriba la clave del administrador para que aparezcan los botones de corregir, anular y eliminar">
        🔒 <span className="topbarBtnTxt">Corregir</span>
      </button>
    );
  }
  return (
    <form className="corrTopForm" onSubmit={abrir}>
      <span aria-hidden="true">🔒</span>
      <input type="password" inputMode="numeric" autoComplete="off" autoFocus maxLength={8} className="corrTopForm__clave"
        placeholder="Clave" value={clave} onChange={(e) => setClave(e.target.value.replace(/\D/g, ""))}
        onKeyDown={(e) => { if (e.key === "Escape") { setEscribiendo(false); setClave(""); } }} aria-label="Clave para corregir" />
      <button type="submit" className="primary" disabled={busy || clave.length < 4}>{busy ? "…" : "Abrir"}</button>
      <button type="button" className="btnSecondary" disabled={busy} aria-label="Cancelar" onClick={() => { setEscribiendo(false); setClave(""); }}>✕</button>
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
      avisar("🔒 Clave para corregir guardada. Los botones de corregir quedan escondidos hasta escribirla en la franja de arriba.", "success");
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
        Ventas, Báscula…). En la franja de arriba, junto a «Actualizar», sale <b>«🔒 Clave para corregir»</b>: se escribe ahí y los botones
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
