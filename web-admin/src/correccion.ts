// 🔒 Clave para corregir (pedido del dueño 2026-12-01): los botones de anular / eliminar / corregir no se ven hasta
// que alguien escribe la clave del administrador arriba de la pantalla. El servidor da un PASE de unos minutos que
// viaja en la cabecera X-Clave-Corregir (api.ts) y es lo que exige para esas acciones (backend auth/clave-corregir.ts).
// Sin clave puesta todavía, el administrador corrige como antes.

const KEY = "bascula-erp:clave-corregir";
export const EVENTO_CORRECCION = "bascula-erp:correccion";

type Pase = { pase: string; vence: string; uid: string };

let configurada: boolean | null = null;

function leer(): Pase | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Pase) : null;
  } catch {
    return null;
  }
}

function usuarioActual(): string | null {
  try {
    const raw = localStorage.getItem("bascula-erp:auth");
    return raw ? ((JSON.parse(raw) as { user?: { id?: string } }).user?.id ?? null) : null;
  } catch {
    return null;
  }
}

function avisar() {
  window.dispatchEvent(new Event(EVENTO_CORRECCION));
}

/** El pase vigente de ESTE usuario, o null. */
export function paseCorregir(): string | null {
  const p = leer();
  if (!p || p.uid !== usuarioActual() || new Date(p.vence).getTime() <= Date.now()) return null;
  return p.pase;
}

/** Milisegundos que le quedan a la corrección abierta (0 = cerrada). */
export function msCorreccion(): number {
  const p = leer();
  if (!p || p.uid !== usuarioActual()) return 0;
  return Math.max(0, new Date(p.vence).getTime() - Date.now());
}

export function guardarPaseCorregir(pase: string, vence: string): void {
  const uid = usuarioActual();
  if (!uid) return;
  try { localStorage.setItem(KEY, JSON.stringify({ pase, vence, uid })); } catch { /* sin almacenamiento */ }
  avisar();
}

export function cerrarCorreccion(): void {
  try { localStorage.removeItem(KEY); } catch { /* nada */ }
  avisar();
}

/** null = todavía no se sabe (se trata como puesta: los botones quedan escondidos). */
export function claveCorregirConfigurada(): boolean | null {
  return configurada;
}

export function marcarClaveConfigurada(valor: boolean): void {
  if (configurada === valor) return;
  configurada = valor;
  avisar();
}

function esAdmin(): boolean {
  try {
    const raw = localStorage.getItem("bascula-erp:auth");
    return (raw ? (JSON.parse(raw) as { user?: { role_name?: string | null } }).user?.role_name : null) === "ADMINISTRADOR";
  } catch {
    return false;
  }
}

/** ¿Se muestran los botones de anular / eliminar / corregir? Con la clave escrita; sin clave puesta, el administrador. */
export function puedeCorregir(): boolean {
  return !!paseCorregir() || (configurada === false && esAdmin());
}

/** Para acciones que el servidor deja SOLO al administrador (además de la clave). */
export function adminPuedeCorregir(): boolean {
  return esAdmin() && puedeCorregir();
}
