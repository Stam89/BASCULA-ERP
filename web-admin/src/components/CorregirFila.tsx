import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { cuenta, leer, norm, type Bloque } from "./cajaDiaLeer";
import { SOLO_MATRIZ, clavePersona, guardarRenglon, resolver, type ApoyoDia, type Borrador, type ContextoDia, type Flujo, type Pago, type Plan } from "./cajaDiaGuardar";
import { FLUJOS, PlanCampos, armarApoyo, uuid, type DatosHoja } from "./cajaDiaComun";
import { VentaCampos, cambiosDeVenta, guardarVenta, ventaVacia, type VentaForm } from "./CorregirVenta";
import type { PersonaVentaDetalle } from "./VentaDetalleCard";
import "./cajaDia.css";

// ✏️ CORREGIR UNA FILA DE LA CAJA con todo lo que se puede corregir (dueño 2026-12-17): fecha, quién, qué se hizo, valor,
// efectivo o banco, qué es, de quién, a qué cuenta, de qué máquina, cómo se pagó; y en una venta el cliente, los productos,
// el dueño del arroz, la forma de pago y quién recibió la plata. La abren la Hoja del día y la Hoja de siempre.
//   · solo el texto o la fecha → se cambian en la misma fila;
//   · lo demás → el servidor deshace la fila vieja y escribe la nueva en su mismo lugar, todo junto (o no cambia nada).

export type Abierta = {
  fila: { clave: string; bloque: Bloque; quien: string; detalle: string; monto: number; fecha: string; flujo: string };
  caja: { id: string; tipo: string; es_matriz: boolean; abierta: string }; hoy: string;
  sel: {
    flujo: Flujo | null; tal_como: string; pago: string; medio: "EFECTIVO" | "BANCO"; cuentas: string[]; fomento?: string; farmer?: string; socio?: string; staff?: string; periodo?: string; clave?: string;
    maquina?: string; clase?: string; activo?: string | null; cat_transporte?: string; operador?: string; categoria?: string; categoria_nombre?: string | null; fecha_trabajo?: string; persona?: string; ajuste?: boolean; venta?: VentaForm;
  };
  /** Por qué no se puede rehacer: entonces solo cambian la fecha y el texto. */
  solo: string | null; directo_valor: boolean; ctx: ContextoDia;
};
const COMO_ESTA = "como-esta";
export type Estado = { bloque: Bloque; que: Flujo | typeof COMO_ESTA; b: Borrador; fecha: string; venta: VentaForm };

/** Lo que ya estaba elegido en la fila, con los nombres que usa la captura. */
export function inicial(a: Abierta): Estado {
  const { sel, fila, ctx } = a;
  const b: Borrador = { q: sel.persona ?? fila.quien, d: fila.detalle, m: fila.monto.toFixed(2), pago: (sel.pago as Pago) || "", medio: sel.medio === "BANCO" ? "BANCO" : "", flujo: sel.flujo ?? undefined, fechaTrabajo: sel.fecha_trabajo };
  if (sel.flujo === "cobro" || sel.flujo === "pago") {
    const x = (sel.flujo === "cobro" ? ctx.cobros : ctx.pagos).find((p) => p.cuentas.some((c) => sel.cuentas.includes(c.id)));
    if (x) {
      const suyas = x.cuentas.filter((c) => sel.cuentas.includes(c.id)).map((c) => c.id);
      b.personaId = clavePersona(x); b.cuentaIds = suyas.length < x.cuentas.length ? suyas : undefined;
    }
  } else if (sel.flujo === "fomento" || sel.flujo === "fomento_dev") b.personaId = sel.fomento;
  else if (sel.flujo === "agricultor") { b.personaId = sel.farmer; b.socioId = sel.socio; }
  else if (sel.flujo === "nomina") b.personaId = sel.clave;
  else if (sel.flujo === "sueldo") { b.personaId = sel.staff; b.ajuste = sel.ajuste || undefined; }
  else if (sel.flujo === "maquina") { b.maquinaId = sel.maquina; b.clase = sel.clase; }
  else if (sel.flujo === "transporte") { b.activoId = sel.activo ?? "-"; b.catTransporte = sel.cat_transporte; }
  else if (sel.flujo === "operador") b.operador = sel.operador;
  else if (sel.flujo === "socio") { b.socioId = sel.socio; b.categoria = sel.categoria; }
  else if (sel.flujo === "otro" || sel.flujo === "fondo") b.categoria = sel.categoria;
  return { bloque: fila.bloque, que: sel.flujo ?? COMO_ESTA, b, fecha: fila.fecha, venta: sel.venta ?? ventaVacia(fila.quien, fila.monto) };
}

/** Lo que obliga a rehacer la fila si cambia (todo menos el texto y la fecha). */
export function firma(e: Estado, p: Plan | null, conValor: boolean): string {
  const { b } = e;
  const esPersona = e.que === "anticipo" || e.que === "prestamo" || e.que === "fondo" || p?.pago === "CREDITO" || p?.pago === "PERSONA";
  return JSON.stringify([e.bloque, e.que, p?.personaId ?? b.personaId, (b.cuentaIds ?? []).join(), p?.socioId, p?.maquinaId, p?.maquinaId && p.clase, p?.activoId, p?.flujo === "transporte" && p.catTransporte, p?.operador, p?.categoria, p?.pago,
    b.medio || "", !!b.ajuste, esPersona && norm(b.q), conValor && cuenta(b.m).toFixed(2)]);
}

export function planDeEstado(x: Estado, apoyo: ApoyoDia): Plan | null {
  if (x.que === COMO_ESTA || x.que === "venta") return null;
  const { b } = x;
  return resolver(x.bloque, { ...b, flujo: x.que }, leer(x.bloque, { cliente: b.d.trim() ? b.q : x.bloque === "TRANSPORTE" ? "" : b.q, detalle: b.d, monto: cuenta(b.m) }, apoyo.lector), apoyo);
}

export function CorregirFila({ clave, cajaId, datos, personas, otrasCajas, onCerrar, onListo }: {
  /** `r:` renglón de la Hoja del día · `m:` movimiento · `v:` venta detalle que no movió esta caja. */
  clave: string; cajaId: string; datos: DatosHoja; personas: PersonaVentaDetalle[]; otrasCajas: Array<{ id: string; name: string }>;
  onCerrar: () => void; onListo: (mensaje: string, tipo: "success" | "warn") => void;
}) {
  const [a, setA] = useState<Abierta | null>(null);
  const [e, setE] = useState<Estado | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const caja = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let vivo = true;
    apiGet<Abierta>(`/cash/dia/${cajaId}/corregir/${clave}`)
      .then((x) => { if (vivo) { setA(x); setE(inicial(x)); } })
      .catch((x) => { if (vivo) setError(x instanceof Error ? x.message : "No se pudo abrir la fila"); });
    return () => { vivo = false; };
  }, [cajaId, clave]);

  // La categoría que tenía se ofrece siempre, aunque hoy ya no salga en la lista de la caja.
  const apoyo = useMemo<ApoyoDia | null>(() => {
    if (!a) return null;
    const { categoria, categoria_nombre: nombre } = a.sel;
    const categorias = categoria && !datos.categorias.some((c) => c.codigo === categoria)
      ? [...datos.categorias, { codigo: categoria, nombre: nombre ?? categoria, tipo: a.fila.bloque === "INGRESO" ? "INGRESO" as const : "EGRESO" as const }] : datos.categorias;
    return armarApoyo(a.ctx, a.caja, { ...datos, categorias });
  }, [a, datos]);
  const planDe = (x: Estado) => (apoyo ? planDeEstado(x, apoyo) : null);
  const origen = useMemo(() => (a ? inicial(a) : null), [a]);
  const plan = e ? planDe(e) : null;

  const cerrar = () => { if (!busy) onCerrar(); };
  const tecla = (ev: KeyboardEvent) => { if (ev.key === "Escape") cerrar(); };
  const marco = (contenido: React.ReactNode) => (
    <div className="cjd-edit-fondo" role="dialog" aria-modal="true" aria-label="Corregir la fila" onKeyDown={tecla}><div className="cjd cjd-edit" ref={caja}>{contenido}</div></div>
  );
  if (error && !a) return marco(<><h4>✏️ Corregir</h4><p className="cjd-edit__no" role="alert">{error}</p><div className="cjd-edit-bot"><button type="button" autoFocus onClick={cerrar}>Cerrar</button></div></>);
  if (!a || !e || !apoyo || !origen) return marco(<p className="cjd-tenue">Abriendo la fila…</p>);

  const { fila, sel, solo } = a;
  const mixta = a.caja.tipo === "MIXTO";
  const ventaAqui = e.que === "venta";
  const poner = (x: Partial<Borrador>) => setE({ ...e, b: { ...e.b, ...x } });
  // Al cambiar «Quién», si el nombre es de otra cuenta, fomento o trabajador, pasa a esa; si no se reconoce, se queda la que estaba.
  const ponerQuien = (q: string) => {
    const b = { ...e.b, q };
    if (!solo && ["cobro", "pago", "fomento", "fomento_dev", "agricultor", "nomina", "sueldo"].includes(e.que)) {
      const otra = planDe({ ...e, b: { ...b, d: "", personaId: undefined, cuentaIds: undefined, socioId: undefined } })?.personaId;
      if (otra && otra !== e.b.personaId && norm(q).length >= 4) { b.personaId = otra; b.cuentaIds = undefined; b.socioId = undefined; }
    }
    setE({ ...e, b });
  };
  const ponerQue = (v: string) => {
    const [bloque, que] = v.split("|") as [Bloque, Estado["que"]];
    // Volver a lo que era recupera lo que estaba elegido; a otra cosa se lleva solo lo escrito.
    if (que === origen.que && bloque === origen.bloque) { setE({ ...origen, fecha: e.fecha, b: { ...origen.b, q: e.b.q, d: e.b.d, m: e.b.m } }); return; }
    setE({ ...e, bloque, que, b: { q: e.b.q, d: e.b.d, m: e.b.m, medio: e.b.medio, pago: "", fechaTrabajo: e.b.fechaTrabajo, flujo: que === COMO_ESTA ? undefined : que } });
  };

  const cambiaTexto = !ventaAqui && (e.b.q.trim() !== origen.b.q.trim() || e.b.d.trim() !== origen.b.d.trim());
  const cambiaFecha = e.fecha !== fila.fecha;
  const planOrigen = planDe(origen);
  const cambiaTrabajo = !ventaAqui && (plan?.pide.includes("fecha") ?? false) && !!e.b.fechaTrabajo && e.b.fechaTrabajo !== origen.b.fechaTrabajo;
  const cambiaValor = !ventaAqui && Math.abs(cuenta(e.b.m) - fila.monto) >= 0.005;
  const cambiaQue = e.que !== origen.que || e.bloque !== origen.bloque;
  const deVenta = ventaAqui ? cambiosDeVenta(cambiaQue ? null : origen.venta, e.venta) : null;
  const cambiaResto = !ventaAqui && firma(e, plan, false) !== firma(origen, planOrigen, false);
  const rehace = ventaAqui ? !!deVenta!.algo : cambiaResto || (cambiaValor && !a.directo_valor);
  const nada = !rehace && !cambiaTexto && !cambiaFecha && !cambiaTrabajo && !cambiaValor;
  const falta = ventaAqui ? (rehace ? deVenta!.falta : null)
    : !(cuenta(e.b.m) > 0) ? "Escribe un valor mayor a cero." : rehace ? (e.que === COMO_ESTA ? "Elige qué es para cambiar el valor o cómo se pagó." : plan?.falta ?? null)
      : `${e.b.q}${e.b.d}`.trim().length < 2 ? "Escribe quién o qué se hizo." : null;

  const guardar = async () => {
    if (busy) return;
    if (nada) { onCerrar(); return; }
    if (falta) { setError(falta); return; }
    setBusy(true); setError("");
    const hecho: string[] = [];
    const directo = async (cuerpo: object) => { const r = await apiPost<{ resumen: string }>("/cash/dia/filas/editar", { clave: fila.clave, ...cuerpo }); hecho.push(r.resumen); };
    try {
      if (ventaAqui && rehace) {
        await guardarVenta({ clave: fila.clave, fecha: e.fecha, fechaAntes: fila.fecha, antes: cambiaQue ? null : origen.venta, v: e.venta, apoyo, personas, solo, hecho, directo });
      } else if (rehace) {
        const apodo = plan!.apodo && e.b.q.trim() && cambiaResto ? plan!.apodo : null;
        await guardarRenglon({ id: uuid(), fecha: e.fecha, bloque: e.bloque, b: { ...e.b, flujo: e.que as Flujo }, plan: plan!, apoyo, reemplaza: fila.clave });
        hecho.push([cambiaFecha ? "fecha" : "", cambiaValor ? `valor ${money(fila.monto)} → ${money(cuenta(e.b.m))}` : "", cambiaResto ? "qué es o a quién va" : "", cambiaTexto ? "texto" : ""].filter(Boolean).join(" · "));
        if (apodo) apiPost("/cash/dia/apodos", { tipo: apodo.tipo, apodo: e.b.q.trim(), nombre: apodo.nombre }).catch(() => undefined);
      } else if (fila.clave.startsWith("v:")) {
        // Una venta que no movió esta caja no tiene movimiento que fechar: se vuelve a escribir en el otro día.
        await guardarVenta({ clave: fila.clave, fecha: e.fecha, fechaAntes: fila.fecha, antes: null, v: e.venta, apoyo, personas, solo, hecho, directo });
      } else {
        await directo({
          ...(e.b.q.trim() !== origen.b.q.trim() ? { quien: e.b.q.trim().toUpperCase() } : {}), ...(e.b.d.trim() !== origen.b.d.trim() ? { detalle: e.b.d.trim().toUpperCase() } : {}), ...(cambiaValor ? { monto: cuenta(e.b.m) } : {}), ...(cambiaFecha ? { fecha: e.fecha } : {}), ...(cambiaTrabajo ? { fecha_trabajo: e.b.fechaTrabajo } : {})
        });
      }
      onListo(`✏️ Corregido: ${hecho.filter(Boolean).join(" · ")}`, "success");
    } catch (x) {
      const m = x instanceof Error ? x.message : "No se pudo corregir";
      if (hecho.length) onListo(`✏️ Se corrigió ${hecho.join(" · ")}, pero lo demás no: ${m}`, "warn");
      else { setError(m); setBusy(false); }
    }
  };

  const opciones = (bl: Bloque) => FLUJOS[bl].filter(([v]) => (a.caja.es_matriz || !SOLO_MATRIZ.includes(v)) && (v !== "banco" || mixta)).map(([v, n]) => <option key={`${bl}|${v}`} value={`${bl}|${v}`}>{n}</option>);
  const bloqueado = !!solo;
  const valorFijo = bloqueado || (e.que === COMO_ESTA && !a.directo_valor);
  const titulo = [fila.quien, fila.detalle].filter(Boolean).join(" · ");
  return marco(
    <form onSubmit={(ev) => { ev.preventDefault(); void guardar(); }}>
      <h4>✏️ Corregir <small>{titulo.slice(0, 90)} · {money(fila.monto)}</small></h4>
      {solo && <p className="cjd-edit__no">🔒 {ventaAqui ? "De esta venta" : "Aquí"} solo cambia{ventaAqui ? " lo que esté encendido" : "n la fecha y el texto"}. {solo}</p>}
      <div className="cjd-edit__dos">
        <label>📅 Fecha<input type="date" min={a.caja.abierta} max={a.hoy} value={e.fecha} disabled={bloqueado && fila.clave.startsWith("v:")} onChange={(ev) => { if (ev.target.value) setE({ ...e, fecha: ev.target.value }); }} /></label>
        <label>¿Qué es?
          <select value={`${e.bloque}|${e.que}`} disabled={bloqueado} onChange={(ev) => ponerQue(ev.target.value)}>
            {sel.flujo === null && <option value={`${origen.bloque}|${COMO_ESTA}`}>Tal como está ({sel.tal_como})</option>}
            <optgroup label="⬇ Entró a la caja">{opciones("INGRESO")}</optgroup>
            <optgroup label="⬆ Salió · piladora y socios">{opciones("EGRESO")}</optgroup>
            <optgroup label="🚜 Salió · transporte y cosechadora">{opciones("TRANSPORTE")}</optgroup>
          </select>
        </label>
      </div>
      {ventaAqui ? (
        <VentaCampos v={e.venta} antes={cambiaQue ? null : origen.venta} poner={(x) => setE({ ...e, venta: { ...e.venta, ...x } })} apoyo={apoyo} productos={datos.productos} personas={personas} otrasCajas={otrasCajas} mixta={mixta} esMatriz={a.caja.es_matriz} solo={bloqueado} />
      ) : (
        <>
          <div className="cjd-edit__dos">
            <label>¿Quién?<input value={e.b.q} list="cjd-edit-quienes" autoComplete="off" onChange={(ev) => ponerQuien(ev.target.value)} /></label>
            <label>Valor<input inputMode="decimal" value={e.b.m} disabled={valorFijo} onChange={(ev) => poner({ m: ev.target.value })} /></label>
          </div>
          <label>¿Qué se hizo?<input value={e.b.d} autoComplete="off" onChange={(ev) => poner({ d: ev.target.value })} /></label>
          <datalist id="cjd-edit-quienes">{[...new Set([...a.ctx.cobros, ...a.ctx.pagos, ...a.ctx.fomentos, ...a.ctx.agricultores, ...a.ctx.trabajadores].map((x) => x.nombre))].sort().map((x) => <option key={x} value={x} />)}</datalist>
          {mixta && e.que !== "banco" && e.que !== COMO_ESTA && (
            <div className="cjd-medio" role="group" aria-label="¿Efectivo o banco?">
              <button type="button" disabled={bloqueado} aria-pressed={e.b.medio !== "BANCO"} onClick={() => poner({ medio: "", pago: e.b.pago === "BANCO" ? "" : e.b.pago })}>💵 Efectivo</button>
              <button type="button" disabled={bloqueado} aria-pressed={e.b.medio === "BANCO"} onClick={() => poner({ medio: "BANCO" })}>🏦 Banco</button>
            </div>
          )}
          {plan && !bloqueado && (
            <div className="cjd-plan" aria-live="polite">
              <div className="cjd-plan__op"><PlanCampos id="corregir" plan={plan} b={e.b} poner={poner} apoyo={apoyo} hoy={a.hoy} fecha={e.fecha} /></div>
              <div className="cjd-plan__txt">{plan.chips.map((c, i) => <span key={i} className={`cjd-t ${c.tono ?? ""}`}>{c.t}</span>)}{plan.falta && rehace && <span className="cjd-t av">{plan.falta}</span>}</div>
            </div>
          )}
          {bloqueado && plan?.pide.includes("fecha") && <label>📅 Se hizo el<input type="date" max={a.hoy} value={e.b.fechaTrabajo ?? e.fecha} onChange={(ev) => poner({ fechaTrabajo: ev.target.value })} /></label>}
        </>
      )}
      {rehace && !falta && <p className="cjd-tenue">Se deshace lo que había hecho esta fila (cuentas, fomento, nómina, inventario) y queda como si se hubiera escrito bien desde el principio, en su mismo lugar.</p>}
      {error && <p className="cjd-edit__no" role="alert">{error}</p>}
      <div className="cjd-edit-bot">
        <button type="button" disabled={busy} onClick={cerrar}>Cancelar</button>
        <button type="submit" className="ok" disabled={busy || nada}>{busy ? "Guardando…" : nada ? "Sin cambios" : "Guardar corrección"}</button>
      </div>
    </form>
  );
}
