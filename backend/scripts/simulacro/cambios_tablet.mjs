// ✏️ Historial de lo que la tablet le cambia a un ticket (2026-11-30, caso #577: un ticket en espera de LUIS LOZANO pasó a
// ser de LIBERATO con otro camión y otro peso, sin rastro). Completar el 2º pesaje no es cambio; otro cliente/placa/peso
// sí («grave», sale arriba en Báscula hasta «Visto»); la calificación sola queda en el historial. SOLO copia.
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { montar, check, resumen } from "./sim_base.mjs";
import { revisar } from "./consistencia.mjs";
const S = await montar({ copiar: process.argv[2] !== "nocopia" });
const { api, q } = S;
const DIST = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist")).href;
const mostrar = (r) => `${r.status} ${JSON.stringify(r.data).slice(0, 260)}`;
const ultimo = (await q("SELECT max(regexp_replace(raw_payload->>'numeroTicket','[^0-9]','','g')::bigint) n FROM mobile_synced_tickets WHERE regexp_replace(raw_payload->>'numeroTicket','[^0-9]','','g')::bigint < 900000"))[0].n;
const N = Number(ultimo) + 20;
const fmt = (n) => `${String(n).padStart(6, "0").slice(0, 3)} ${String(n).padStart(6, "0").slice(3)}`;
const DEV = "bascula-SIM-cambios";
const tk = (n, extra = {}) => ({ numeroTicket: fmt(n), modo: "principal", cliente: "SIM LOZANO", placa: "PFB-722", calidad: "GRANO 0.11", calificacion: 0, pesoBruto: 9280, pesoTara: 0, pesoNeto: 9280, totalQQ: 0, fecha: "27/11/2026 15:57", ...extra });
const cambios = async (n) => q(`SELECT c.campos, c.grave, c.antes, c.despues, c.visto_at FROM bascula_ticket_cambios c JOIN mobile_synced_tickets t ON t.id = c.mobile_ticket_id
  WHERE regexp_replace(t.raw_payload->>'numeroTicket','[^0-9]','','g')::bigint = $1 ORDER BY c.id`, [n]);
try {
  const { importBasculaTickets } = await import(`${DIST}/routes/modules/mobile-tickets.js`);
  const { cambiosDeTablet } = await import(`${DIST}/services/tablet-cambios.js`);
  const t0 = Date.now() - 600000;

  // A. Reglas (función pura)
  const v = { cliente: "LUIS", placa: "PFB-722", bruto: 9280, tara: 0, calificacion: 0, calidad: "GRANO 0.11", enEspera: true, fecha: "" };
  check(cambiosDeTablet(v, { ...v, tara: 3600, calificacion: 225, enEspera: false }) === null, "A1. completar el 2º pesaje no es cambio");
  check(cambiosDeTablet(v, { ...v, cliente: " luis ", placa: "pfb 722" }) === null, "A2. mayúsculas, espacios y guion no cuentan");
  const g = cambiosDeTablet(v, { ...v, cliente: "LIBERATO", placa: "GHK-553", bruto: 3710 });
  check(g?.grave && g.campos.join() === "cliente,placa,bruto", "A3. otro cliente, placa y peso = grave", g);
  const c = cambiosDeTablet({ ...v, calificacion: 225 }, { ...v, calificacion: 227 });
  check(c && !c.grave && c.campos.join() === "calificacion", "A4. solo la calificación: se anota, no es grave", c);

  // B. Caso #577: en espera, y 31 min después llega otro camión con el mismo número
  await importBasculaTickets([tk(N, { actualizadoEn: t0 })], DEV, { enEspera: true });
  check((await cambios(N)).length === 0, "B1. ticket nuevo: sin historial");
  await importBasculaTickets([tk(N, { cliente: "SIM LIBERATO", placa: "GHK-553", pesoBruto: 3710, pesoNeto: 3710, fecha: "27/11/2026 16:28", actualizadoEn: t0 + 1860000 })], DEV, { enEspera: true });
  let h = await cambios(N);
  check(h.length === 1 && h[0].grave && h[0].antes.cliente === "SIM LOZANO" && Number(h[0].antes.bruto) === 9280 && h[0].despues.cliente === "SIM LIBERATO",
    "B2. queda anotado: antes SIM LOZANO 9,280 kg → SIM LIBERATO 3,710 kg (grave)", h);
  // la copia de Firebase de la misma versión no anota otra vez
  await importBasculaTickets([tk(N, { cliente: "SIM LIBERATO", placa: "GHK-553", pesoBruto: 3710, pesoNeto: 3710, fecha: "27/11/2026 16:28", actualizadoEn: t0 + 1860000 })], "firebase-auto:sim", { enEspera: true });
  check((await cambios(N)).length === 1, "B3. la copia de Firebase (misma versión) no repite el cambio");
  // completa el 2º pesaje: no es cambio
  await importBasculaTickets([tk(N, { cliente: "SIM LIBERATO", placa: "GHK-553", pesoBruto: 3710, pesoTara: 1900, pesoNeto: 1810, calificacion: 225, totalQQ: 17.7, actualizadoEn: t0 + 2000000 })], DEV, { enEspera: false });
  check((await cambios(N)).length === 1, "B4. el 2º pesaje no se anota como cambio");
  // corrige la calificación: se anota, no grave
  await importBasculaTickets([tk(N, { cliente: "SIM LIBERATO", placa: "GHK-553", pesoBruto: 3710, pesoTara: 1900, pesoNeto: 1810, calificacion: 227, totalQQ: 17.5, actualizadoEn: t0 + 2100000 })], DEV, { enEspera: false });
  h = await cambios(N);
  check(h.length === 2 && !h[1].grave && h[1].campos.join() === "calificacion", "B5. la calificación corregida queda en el historial (no grave)", h[1]);
  // un dato más viejo no entra ni se anota
  await importBasculaTickets([tk(N, { cliente: "OTRO VIEJO", actualizadoEn: t0 + 5 })], DEV, { enEspera: true });
  check((await cambios(N)).length === 2, "B6. un envío más viejo no se guarda ni se anota");

  // C. Lo que ve el ERP
  const id = (await q("SELECT id FROM mobile_synced_tickets WHERE regexp_replace(raw_payload->>'numeroTicket','[^0-9]','','g')::bigint = $1", [N]))[0].id;
  let pend = await api("GET", "/tickets/cambios-tablet");
  const mio = pend.ok && pend.data.find((x) => x.ticket_id === id);
  check(!!mio && pend.data.filter((x) => x.ticket_id === id).length === 1 && mio.antes.cliente === "SIM LOZANO", "C1. arriba en Báscula sale el grave (solo ese)", mostrar(pend));
  const hist = await api("GET", `/tickets/${id}/cambios-tablet`);
  check(hist.ok && hist.data.length === 2, "C2. el historial del ticket tiene los 2 cambios", mostrar(hist));
  const lista = await api("GET", "/tickets?status=pending");
  const fila = lista.ok && lista.data.find((x) => x.id === id);
  check(fila && fila.cambios_tablet === 2 && fila.cambio_grave === true, "C3. la lista de tickets marca que tuvo cambios", fila && { c: fila.cambios_tablet, g: fila.cambio_grave });
  check((await api("POST", "/tickets/cambios-tablet/abc/visto", {})).status === 400, "C4. id no válido → 400");
  const visto = await api("POST", `/tickets/cambios-tablet/${mio.id}/visto`, {});
  check(visto.ok && visto.data.ok, "C5. «Visto»", mostrar(visto));
  pend = await api("GET", "/tickets/cambios-tablet");
  check(pend.ok && !pend.data.some((x) => x.ticket_id === id), "C6. ya no sale arriba");
  check((await cambios(N))[0].visto_at !== null, "C7. queda quién y cuándo lo vio");

  const hall = await revisar(q);
  check(hall.length === 0, "Z. consistencia entre módulos", hall.slice(0, 3));
} catch (e) { console.log("⛔", e.message, e.stack?.split("\n")[1]); check(false, "excepción"); } finally { const f = resumen(); await S.cerrar(); process.exit(f ? 1 : 0); }
