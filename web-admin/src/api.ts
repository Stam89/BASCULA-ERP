// En desarrollo (Vite en :5173) apuntamos al backend en :4000.
import { confirmar } from "./components/Dialogo";
import { guardar, leer } from "./offline/almacen";
import { marcarConConexion, marcarSinConexion } from "./offline/conexion";
import { paseCorregir } from "./correccion";
// En producción la web se sirve desde el propio backend, así que usamos rutas
// relativas al mismo origen — esto permite entrar desde cualquier PC de la red
// por http://IP-del-servidor:4000 sin configurar nada.
//
// PARA EMPAQUETAR COMO APP (PC con Electron o Android con Capacitor): la app
// carga sus archivos localmente, así que las rutas relativas ya no apuntan al
// servidor. Hay que compilar con la variable definida, por ejemplo:
//   VITE_API_URL=http://192.168.1.50:4000 npm run build
// y el resto funciona igual (token, accionista y sync usan esta misma base).
const API_URL = import.meta.env.VITE_API_URL ?? (import.meta.env.DEV ? "http://localhost:4000" : "");
/** Base del servidor (para comprobar si responde: /health). */
export const API_BASE = API_URL;

const authStorageKey = "bascula-erp:auth";
const activeAccionistaKey = "bascula-erp:active-accionista";

/** ¿La sesión es del ADMINISTRADOR? Solo él ve anular / eliminar / reabrir / revertir (el backend también lo exige). */
export function esAdministrador(): boolean {
  try {
    const raw = localStorage.getItem(authStorageKey);
    return (raw ? (JSON.parse(raw) as { user?: { role_name?: string | null } }).user?.role_name : null) === "ADMINISTRADOR";
  } catch {
    return false;
  }
}

export function getActiveAccionistaId(): string | null {
  return localStorage.getItem(activeAccionistaKey);
}

export function setActiveAccionistaId(accionistaId: string): void {
  localStorage.setItem(activeAccionistaKey, accionistaId);
}

/**
 * Opciones por llamada. `accionistaId` manda la petición en nombre de OTRO
 * accionista (al que el usuario tenga acceso) sin cambiar el activo: la sesión
 * de venta de un socio y las acciones sobre un pedido de la cola global.
 */
export type OpcionesApi = {
  accionistaId?: string | null;
  /** 📴 No mostrar el aviso rojo de «sin conexión» (el envío se guarda en el celular y se manda después). */
  silencioSinConexion?: boolean;
  /** 📒 Renglón de la Caja del día: viaja en la cabecera y queda en la misma transacción (backend http/caja-contexto.ts). */
  renglon?: unknown;
};

// Identifica a esta pantalla abierta: el servidor no le avisa de lo que ella misma guardó (backend services/cambios.ts).
const EQUIPO = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(36)).join("");

function authHeaders(opts?: OpcionesApi): Record<string, string> {
  const headers: Record<string, string> = { "X-Equipo": EQUIPO };
  try {
    const raw = localStorage.getItem(authStorageKey);
    const token = raw ? (JSON.parse(raw) as { token?: string }).token : undefined;
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch {
    // Sesión inválida o corrupta: se manda sin token, el backend responderá 401.
  }
  const accionistaId = opts?.accionistaId || getActiveAccionistaId();
  if (accionistaId) headers["X-Accionista-Id"] = accionistaId;
  // 🔒 Corrección abierta con la clave del administrador (correccion.ts).
  const pase = paseCorregir();
  if (pase) headers["X-Clave-Corregir"] = pase;
  return headers;
}

/** Sin internet o el servidor se estaba reiniciando (502/503/504 del túnel): no se guardó nada. */
export const SIN_CONEXION = "No hubo conexión con el servidor (sin internet o se estaba reiniciando). Vuelve a intentar en un momento: si ya se había guardado, no se repite.";
const conConexion = (p: Promise<Response>) => p.catch(() => { throw new Error(SIN_CONEXION); });

function handleUnauthorized(response: Response) {
  // Solo cerramos sesión si había una sesión guardada (un 401 en /auth/login
  // por clave incorrecta no debe recargar la página).
  if (response.status === 401 && localStorage.getItem(authStorageKey)) {
    localStorage.removeItem(authStorageKey);
    // El motivo (cambió la clave, un administrador cerró la sesión, usuario desactivado) se muestra al volver a entrar.
    response.clone().json()
      .then((j: { error?: string }) => { if (j?.error) sessionStorage.setItem(AVISO_SESION, j.error); })
      .catch(() => undefined)
      .finally(() => window.location.reload());
  }
}

const AVISO_SESION = "bascula-erp:aviso-sesion";
/** Por qué se cerró la sesión; se muestra una sola vez en la pantalla de entrada. */
export function leerAvisoDeSesion(): string | null {
  try {
    const aviso = sessionStorage.getItem(AVISO_SESION);
    if (aviso) sessionStorage.removeItem(AVISO_SESION);
    return aviso;
  } catch { return null; }
}

/** Al cambiar mi clave se cierran las demás sesiones y esta sigue con un token nuevo. */
export function guardarTokenDeSesion(token: string): void {
  try {
    const raw = localStorage.getItem(authStorageKey);
    if (raw) localStorage.setItem(authStorageKey, JSON.stringify({ ...JSON.parse(raw), token }));
  } catch { /* sin almacenamiento: a la siguiente petición pedirá entrar otra vez */ }
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    handleUnauthorized(response);
    const text = await response.text();
    // 502/503/504 y 520–530 (Cloudflare: la PC del servidor apagada o hibernando) o una página HTML = sin conexión.
    if ([502, 503, 504].includes(response.status) || (response.status >= 520 && response.status <= 530) || /^\s*</.test(text)) throw new Error(SIN_CONEXION);
    let message = text || `API error ${response.status}`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string; code?: string };
      message = parsed.error || parsed.message || message;
      code = parsed.code;
    } catch {
      // Keep raw text when the backend does not return JSON.
    }
    throw Object.assign(new Error(message), { code });
  }
  // 🧵 Marcas de saco que quedaron en su mínimo con este guardado (backend http/avisos-sacos.ts): la App muestra el aviso.
  const avisosSacos = response.headers.get("X-Avisos-Sacos");
  if (avisosSacos && typeof window !== "undefined") {
    try { window.dispatchEvent(new CustomEvent("avisos-sacos", { detail: JSON.parse(decodeURIComponent(avisosSacos)) })); } catch { /* aviso opcional */ }
  }
  return response.json() as Promise<T>;
}

/** fetch con token para llamadas que necesitan control manual de la respuesta. */
export function apiFetch(path: string, init: RequestInit = {}, opts?: OpcionesApi): Promise<Response> {
  return fetch(`${API_URL}/api/v1${path}`, {
    ...init,
    headers: { ...authHeaders(opts), ...(init.headers ?? {}) }
  }).then((response) => {
    handleUnauthorized(response);
    return response;
  });
}

/**
 * Como apiFetch, pero si el servidor rechaza (4xx/5xx) LANZA un error con su mensaje. apiFetch solo devuelve la
 * respuesta: quien no revisaba `.ok` mostraba «eliminado correctamente» aunque el servidor hubiera dicho que no.
 */
export async function apiOk(path: string, init: RequestInit = {}, opts?: OpcionesApi): Promise<Response> {
  const response = await apiFetch(path, init, opts);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let message = text;
    try { message = (JSON.parse(text) as { error?: string; message?: string }).error || (JSON.parse(text) as { message?: string }).message || text; } catch { /* texto plano */ }
    throw new Error(message || `No se pudo completar (error ${response.status})`);
  }
  return response;
}

// Lecturas IGUALES al mismo tiempo (misma ruta y misma sesión/accionista) comparten una sola consulta al servidor:
// varias partes de una pantalla pedían lo mismo 2 o 3 veces al abrirla (auditoría fase 5). Cada quien lee su propia
// copia de la respuesta, así que nadie comparte objetos. Al terminar, la siguiente lectura vuelve a ir al servidor.
const lecturasEnCamino = new Map<string, Promise<Response>>();

// 📴 Lecturas que se guardan en el celular (pedido del dueño 2026-10-22): lo que se necesita para TOMAR PEDIDOS y ver
// la cola cuando el servidor no responde (apagón o PC hibernando). Si no hay conexión se devuelve la última copia.
// «sales» también: la pantalla de Ventas la pide junto con los clientes (pedido del dueño 2026-11-18, cortes de luz).
const SE_GUARDA_SIN_CONEXION = /^\/(customers|inventory\/|products|productos|orders|sales(\?|$|\/)|sacks|settings|catalogs|receivable|farmers|fomentos|dashboard|notificaciones|cash\/registers\/current)/;

export async function apiGet<T>(path: string, opts?: OpcionesApi): Promise<T> {
  const url = `${API_URL}/api/v1${path}`;
  const headers = authHeaders(opts);
  const clave = `${url} ${JSON.stringify(headers)}`;
  const claveCopia = `${headers["X-Accionista-Id"] ?? ""}|${path}`;
  const seGuarda = SE_GUARDA_SIN_CONEXION.test(path);
  try {
    let compartida = lecturasEnCamino.get(clave);
    if (!compartida) {
      const nueva = conConexion(fetch(url, { headers }));
      compartida = nueva;
      lecturasEnCamino.set(clave, nueva);
      const quitar = () => { if (lecturasEnCamino.get(clave) === nueva) lecturasEnCamino.delete(clave); };
      nueva.then(quitar, quitar);
    }
    const response = (await compartida).clone();
    const datos = await parseResponse<T>(response);
    marcarConConexion();
    if (seGuarda) void guardar("lecturas", claveCopia, { t: Date.now(), datos });
    return datos;
  } catch (e) {
    if (e instanceof Error && e.message === SIN_CONEXION) {
      const copia = seGuarda ? await leer<{ t: number; datos: T }>("lecturas", claveCopia) : undefined;
      marcarSinConexion(copia?.t ?? null);
      if (copia) return copia.datos;
    }
    throw e;
  }
}

// Envío JSON con AVISOS CONFIRMABLES: cuando el servidor responde 409 con `confirmable: true` (o el código
// «SOBREGIRO»), no escribió nada y solo pide confirmación: caja que quedaría en negativo, quintales de más en una
// liquidación… Aquí se le pregunta a la persona y, si acepta, se reenvía la misma petición con
// «X-Confirmar: CODIGO». Si hay varios avisos seguidos se preguntan uno a uno (máximo 4).
// UN ENVÍO A LA VEZ: el mismo envío (método + ruta + datos) mientras el primero sigue en camino se rechaza.
// En el celular un segundo toque (o el doble toque de una pantalla lenta) duplicaba pagos, secados, ingresos…
const enCamino = new Set<string>();
export const YA_SE_ESTA_GUARDANDO = "Ya se está guardando… espera la respuesta (no toques otra vez).";

// 🔁 REINTENTO SEGURO: con datos móviles el servidor puede guardar y la respuesta perderse. Cada envío lleva un id
// (`X-Envio-Id`); si no hubo respuesta, repetir lo mismo usa el MISMO id y el servidor contesta lo de la primera vez en
// vez de guardar otra (ver backend http/envio-unico.ts). Con respuesta, el id se olvida: dos registros iguales hechos
// a propósito siguen siendo dos.
const enviosSinRespuesta = new Map<string, { id: string; t: number }>();
const VIGENCIA_REINTENTO = 30 * 60 * 1000;
// Una conexión colgada no da error por sí sola: sin esto el botón quedaba en «Guardando…» varios minutos.
const ESPERA_MAXIMA_ENVIO = 90 * 1000;

function idDeEnvio(clave: string): string {
  const previo = enviosSinRespuesta.get(clave);
  if (previo && Date.now() - previo.t < VIGENCIA_REINTENTO) return previo.id;
  // getRandomValues y no randomUUID: este último no existe entrando por http://IP-del-servidor:4000.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Avisa a la pantalla de un envío que falló (para mostrarlo en rojo aunque esa pantalla no lo muestre). */
function avisarFallo(mensaje: string) {
  try { window.dispatchEvent(new CustomEvent("erp:envio-fallido", { detail: mensaje })); } catch { /* sin ventana */ }
}

async function enviarJson<T>(method: "POST" | "PUT" | "PATCH", path: string, body: unknown, opts?: OpcionesApi): Promise<T> {
  const clave = `${method} ${path} ${opts?.accionistaId ?? ""} ${JSON.stringify(body ?? null)}`;
  if (enCamino.has(clave)) throw new Error(YA_SE_ESTA_GUARDANDO);
  enCamino.add(clave);
  const envioId = idDeEnvio(clave);
  try {
    const r = await enviarJsonUnaVez<T>(method, path, body, opts, envioId);
    enviosSinRespuesta.delete(clave);
    marcarConConexion();
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === SIN_CONEXION || (e as { code?: string }).code === "ENVIO_EN_CURSO") enviosSinRespuesta.set(clave, { id: envioId, t: Date.now() });
    else enviosSinRespuesta.delete(clave);
    if (msg === SIN_CONEXION) marcarSinConexion();
    if (msg !== "No se registró: cancelaste el aviso." && !(msg === SIN_CONEXION && opts?.silencioSinConexion)) avisarFallo(msg);
    throw e;
  } finally {
    enCamino.delete(clave);
  }
}

async function enviarJsonUnaVez<T>(method: "POST" | "PUT" | "PATCH", path: string, body: unknown, opts: OpcionesApi | undefined, envioId: string): Promise<T> {
  const confirmados: string[] = [];
  const enviar = () => {
    const extra: Record<string, string> = { "X-Envio-Id": envioId };
    if (confirmados.length) extra["X-Confirmar"] = confirmados.join(",");
    if (opts?.renglon) extra["X-Caja-Renglon"] = btoa(Array.from(new TextEncoder().encode(JSON.stringify(opts.renglon)), (b) => String.fromCharCode(b)).join(""));
    if (confirmados.includes("SOBREGIRO")) extra["X-Confirmar-Sobregiro"] = "1";
    return conConexion(fetch(`${API_URL}/api/v1${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...authHeaders(opts), ...extra },
      body: JSON.stringify(body),
      ...(typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(ESPERA_MAXIMA_ENVIO) } : {})
    }));
  };
  let response = await enviar();
  for (let intento = 0; intento < 4 && response.status === 409; intento++) {
    let aviso: { code: string; texto: string } | null = null;
    try {
      const j = (await response.clone().json()) as { code?: string; error?: string; confirmable?: boolean };
      if (j.code && (j.confirmable || j.code === "SOBREGIRO") && !confirmados.includes(j.code)) {
        aviso = { code: j.code, texto: j.error ?? "¿Continuar de todos modos?" };
      }
    } catch {
      // No era un JSON de aviso: sigue el manejo normal del error.
    }
    if (!aviso) break;
    if (!(await confirmar(`⚠️ ${aviso.texto}`))) throw new Error("No se registró: cancelaste el aviso.");
    confirmados.push(aviso.code);
    response = await enviar();
  }
  return parseResponse<T>(response);
}

export function apiPost<T>(path: string, body: unknown, opts?: OpcionesApi): Promise<T> {
  return enviarJson<T>("POST", path, body, opts);
}

export function apiPut<T>(path: string, body: unknown, opts?: OpcionesApi): Promise<T> {
  return enviarJson<T>("PUT", path, body, opts);
}

export function apiPatch<T>(path: string, body: unknown, opts?: OpcionesApi): Promise<T> {
  return enviarJson<T>("PATCH", path, body, opts);
}

// ── Consulta SRI (Cédula/RUC) ────────────────────────────────────────────────
// Resuelve la razón social y dirección de un contribuyente por su identificación.
export type SriResult = {
  identificacion: string;
  tipo: "CEDULA" | "RUC" | "DESCONOCIDO";
  razonSocial: string | null;
  direccion: string | null;
  encontrado: boolean;
  success?: boolean;
  origen?: string | null;
  message?: string;
  mensaje?: string;
};

/**
 * Consulta al backend la razón social/dirección de una identificación (10 dígitos
 * = cédula, 13 = RUC). El backend valida y hace la búsqueda en el SRI; si no hay
 * red o no existe, devuelve `encontrado: false` para que la UI siga funcionando
 * con ingreso manual. Solo dígitos se envían.
 */
export async function apiGetSRI(identificacion: string): Promise<SriResult> {
  const id = String(identificacion ?? "").replace(/\D/g, "");
  return apiGet<SriResult>(`/sri/consultar/${id}`);
}

// ── Estado de la sincronización directa por WiFi (tablet → ERP) ──────────────
// Alimenta el mini-dashboard de la pestaña Báscula. Pega a /api/bascula/status,
// que va montado APARTE de /api/v1 (por eso no usa apiGet, que antepone /api/v1).
// Convive con la importación desde Firebase; es solo lectura.
export type BasculaSyncStatus = {
  ok: boolean;
  pendientes: number;
  ultimoEnvio: string | null;
  /** La tablet que se comunicó de último (la versión y los pendientes los informa la app v11.58 o posterior). */
  tablet?: { modelo: string | null; app_version: string | null; pendientes: number | null; last_seen_at: string | null } | null;
  deviceKeyRequerida: boolean;
};

export async function apiGetBasculaStatus(): Promise<BasculaSyncStatus> {
  const response = await fetch(`${API_URL}/api/bascula/status`, { headers: authHeaders() });
  return parseResponse<BasculaSyncStatus>(response);
}

export type BasculaDevice = {
  device_id: string;
  modelo: string | null;
  activo: boolean;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
  app_version?: string | null;
  pendientes?: number | null;
};

export async function apiGetBasculaDevices(): Promise<BasculaDevice[]> {
  const response = await fetch(`${API_URL}/api/bascula/devices`, { headers: authHeaders() });
  return parseResponse<BasculaDevice[]>(response);
}

export async function apiSetBasculaDeviceActive(deviceId: string, activo: boolean): Promise<BasculaDevice> {
  const response = await fetch(`${API_URL}/api/bascula/devices/${encodeURIComponent(deviceId)}`, {
    method: "PATCH",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ activo })
  });
  return parseResponse<BasculaDevice>(response);
}

export async function checkHealth(): Promise<boolean> {
  try {
    const response = await fetch(`${API_URL}/health`);
    return response.ok;
  } catch {
    return false;
  }
}
