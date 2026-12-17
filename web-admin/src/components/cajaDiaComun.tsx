import { useEffect, useState } from "react";
import { money } from "../format";
import { buscarRegla, categoriaPorPalabras, type ProductoHoja, type ReglaCaja } from "./cajaHojaLeer";
import { norm, type Bloque, type CuentaLeida, type DeudorLeido } from "./cajaDiaLeer";
import type { ApoyoDia, Borrador, ContextoDia, Flujo, Pago, Plan } from "./cajaDiaGuardar";

// 📒 Lo que comparten la captura de la Hoja del día y ✏️ Corregir: los mismos «¿Qué es?» y las mismas selecciones.

export const FLUJOS: Record<Bloque, Array<[Flujo, string]>> = {
  INGRESO: [["venta", "🛒 Venta al detalle"], ["cobro", "📥 Cobro de una cuenta"], ["fomento_dev", "🌾 Devuelve fomento"], ["banco", "🏦 Retiro del banco"], ["otro", "Otro ingreso"]],
  EGRESO: [["fomento", "🌾 Fomento"], ["agricultor", "🌾 Arroz a un agricultor"], ["pago", "📤 Pago de una cuenta"], ["sueldo", "💼 Sueldo / quincena"], ["nomina", "🗓️ Nómina pendiente"], ["anticipo", "👷 Anticipo al personal"],
    ["prestamo", "💸 Préstamo a una persona"], ["maquina", "🔧 Máquina o repuesto"], ["socio", "🤝 Gasto de un socio"], ["fondo", "⏳ Fondo a rendir"], ["banco", "🏦 Depósito al banco"], ["otro", "🧾 Otro gasto"]],
  TRANSPORTE: [["transporte", "🚜 Gasto de Transporte"], ["operador", "👷 Anticipo a un operador"]]
};
const CAT_TRANSPORTE: Array<[string, string]> = [["DIESEL", "Diésel"], ["GASOLINA", "Gasolina"], ["VIATICOS", "Viáticos"], ["REPARACION_MANT", "Reparación / repuesto"], ["MATRICULACION", "Matriculación"], ["OTROS", "Otros"]];
export const corta = (f: string) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;
// getRandomValues: randomUUID no existe entrando por http://IP:4000.
export const uuid = () => { const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128; const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };

export type DatosHoja = {
  matriz: { id: string; nombre: string }; productos: ProductoHoja[]; bodegaId: string | null;
  categorias: Array<{ codigo: string; nombre: string; tipo: "INGRESO" | "EGRESO" }>; reglas: ReglaCaja[]; memoria: Array<{ concepto: string; category: string }>;
};
export function armarApoyo(ctx: ContextoDia, caja: ApoyoDia["caja"], { matriz, productos, bodegaId, categorias, reglas, memoria }: DatosHoja): ApoyoDia {
  const apodosDe = (tipo: string, nombre: string) => ctx.apodos.filter((a) => a.tipo === tipo && norm(a.nombre) === norm(nombre)).map((a) => a.apodo);
  const precios: Record<string, number> = {};
  const porClave = new Map<string, ProductoHoja>();
  for (const p of productos) {
    const l = norm(p.label);
    const k = /0[.,]11/.test(l) ? "0.11" : l.includes("3/4") ? "3/4" : ["fino", "polvillo", "corriente", "oso", "conejo", "flor", "lira", "envejecido"].find((w) => l.includes(w))?.toUpperCase();
    if (k && !porClave.has(k)) { porClave.set(k, p); precios[k] = p.precioLibra; }
  }
  return {
    ctx, caja, matriz, bodegaId, categorias, productoPorClave: porClave,
    lector: {
      precios, trabajadores: [...new Set(ctx.trabajadores.flatMap((t) => norm(t.nombre).split(" ").slice(0, 1)))].filter((x) => x.length >= 4),
      fomentos: ctx.fomentos.map((f) => ({ ...f, alias: apodosDe("fomento", f.nombre) })),
      cobros: ctx.cobros.map((p) => ({ ...p, alias: apodosDe("cobro", p.nombre) })) as DeudorLeido[],
      agricultores: ctx.agricultores.map((a) => ({ ...a, alias: [...a.alias, ...apodosDe("agricultor", a.nombre)] }))
    },
    categoriaDe: (q, d, porDefecto) => {
      const txt = [q, d].filter(Boolean).join(" · ");
      const codigos = new Set(categorias.map((c) => c.codigo));
      const val = (x?: string | null) => (x && codigos.has(x) ? x : null);
      const mem = (x: string) => val(memoria.find((m) => norm(m.concepto) === norm(x))?.category);
      return val(buscarRegla(txt, reglas, "ambas")) ?? mem(txt) ?? val(porDefecto) ?? val(buscarRegla(txt, reglas, "quien")) ?? val(buscarRegla(txt, reglas, "palabra")) ?? val(categoriaPorPalabras(txt, codigos));
    }
  };
}

/** Elegir escribiendo: al coincidir con una opción queda elegida. */
export function Elegir({ id, valor, opciones, placeholder, onElegir }: { id: string; valor: string; opciones: Array<{ v: string; t: string }>; placeholder: string; onElegir: (v: string) => void }) {
  const actual = opciones.find((o) => o.v === valor)?.t ?? "";
  const [txt, setTxt] = useState(actual);
  useEffect(() => { setTxt(actual); }, [actual]);
  return <>
    <input className="cjd-elegir" list={id} value={txt} placeholder={placeholder} aria-label={placeholder}
      onChange={(e) => { setTxt(e.target.value); const o = opciones.find((x) => norm(x.t) === norm(e.target.value)); if (o) onElegir(o.v); else if (valor) onElegir(""); }} />
    <datalist id={id}>{opciones.map((o) => <option key={o.v} value={o.t} />)}</datalist>
  </>;
}

/** A quién, a qué cuenta, de qué máquina, qué categoría, cómo se pagó…: lo que pide cada «¿Qué es?». */
export function PlanCampos({ id, plan, b, poner, apoyo, hoy, fecha }: {
  id: string; plan: Plan; b: Borrador; poner: (x: Partial<Borrador>) => void; apoyo: ApoyoDia; hoy: string; fecha: string;
}) {
  const { ctx, matriz, categorias } = apoyo;
  const pide = (x: Plan["pide"][number]) => plan.pide.includes(x);
  // El 🏦 lo da el selector de arriba; aquí quedan fiado, a crédito y «lo pagó un socio».
  const otras = plan.pagos.filter((p) => p.v !== "BANCO" && p.v !== "");
  const varias = (b.cuentaIds?.length ?? 0) > 1 ? b.cuentaIds! : null;
  const idsPersona = plan.cuentas.map((x) => x.id);
  return <>
    {pide("persona") && <Elegir id={`cjd-p-${id}`} valor={plan.personaId ?? ""} placeholder="¿De quién?" opciones={plan.personas} onElegir={(v) => poner({ personaId: v || "-", cuentaIds: undefined, socioId: undefined })} />}
    {pide("cuenta") && (
      <select aria-label="¿Cuál cuenta?" value={(b.cuentaIds ?? []).join(",")} onChange={(e) => poner({ cuentaIds: e.target.value ? e.target.value.split(",") : undefined })}>
        <option value="">Todas ({money(plan.cuentas.reduce((s: number, x: CuentaLeida) => s + x.saldo, 0))}), la más vieja primero</option>
        {varias && varias.every((x) => idsPersona.includes(x)) && <option value={varias.join(",")}>Las mismas {varias.length} cuentas de antes</option>}
        {plan.cuentas.map((x) => <option key={x.id} value={x.id}>{money(x.saldo)} · {corta(x.fecha)} · {x.que}</option>)}
      </select>
    )}
    {pide("socio") && (
      <select aria-label="¿De qué socio?" value={plan.socioId ?? ""} onChange={(e) => poner({ socioId: e.target.value || undefined })}>
        <option value="">¿De qué socio?</option>{ctx.socios.filter((s) => plan.flujo !== "socio" || s.id !== matriz.id).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    )}
    {pide("maquina") && <Elegir id={`cjd-m-${id}`} valor={plan.maquinaId ?? ""} placeholder="¿De qué máquina?" opciones={ctx.maquinas.map((m) => ({ v: m.id, t: `${m.area} · ${m.section}` }))} onElegir={(v) => poner({ maquinaId: v || "-" })} />}
    {pide("clase") && (
      <select aria-label="Tipo de trabajo" value={plan.clase ?? ""} onChange={(e) => poner({ clase: e.target.value })}>
        <option value="REPARACION">Reparación</option><option value="REPUESTO">Repuesto</option><option value="MATERIAL">Material</option>
      </select>
    )}
    {pide("activo") && (
      <select aria-label="¿Cuál máquina de Transporte?" value={plan.activoId ?? ""} onChange={(e) => poner({ activoId: e.target.value || "-" })}>
        <option value="">Transporte general</option>{ctx.transporte.map((a) => <option key={a.id} value={a.id}>{a.nombre}</option>)}
      </select>
    )}
    {pide("catTransporte") && (
      <select aria-label="Categoría de Transporte" value={plan.catTransporte} onChange={(e) => poner({ catTransporte: e.target.value })}>
        {[...CAT_TRANSPORTE, ...(CAT_TRANSPORTE.some(([v]) => v === plan.catTransporte) ? [] : [[plan.catTransporte, plan.catTransporte.replace(/_/g, " ").toLowerCase()] as [string, string]])].map(([v, n]) => <option key={v} value={v}>{n}</option>)}
      </select>
    )}
    {pide("operador") && (
      <select aria-label="¿Cuál operador?" value={plan.operador ?? ""} onChange={(e) => poner({ operador: e.target.value || undefined })}>
        <option value="">¿Cuál operador?</option>{ctx.operadores.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    )}
    {pide("categoria") && (
      <select aria-label="Categoría" value={plan.categoria ?? ""} onChange={(e) => poner({ categoria: e.target.value || undefined })}>
        <option value="">Elige la categoría</option>{categorias.filter((c) => c.tipo === (plan.ingreso ? "INGRESO" : "EGRESO")).map((c) => <option key={c.codigo} value={c.codigo}>{c.nombre}</option>)}
      </select>
    )}
    {pide("fecha") && <label className="cjd-hizo">📅 se hizo el <input type="date" max={hoy} value={b.fechaTrabajo ?? fecha} onChange={(e) => poner({ fechaTrabajo: e.target.value })} /></label>}
    {otras.length > 0 && (
      <select aria-label="¿Cómo se pagó?" value={plan.pago === "BANCO" ? "" : plan.pago} onChange={(e) => poner({ pago: e.target.value as Pago })}>
        <option value="">{b.medio === "BANCO" ? "🏦 Se pagó por el banco" : "💵 Se pagó con la gaveta"}</option>
        {otras.map((p) => <option key={p.v} value={p.v}>{p.t}</option>)}
      </select>
    )}
    {plan.confirmar && <button type="button" className="cjd-btn" onClick={() => poner({ flujo: plan.flujo })}>{plan.confirmar}</button>}
    {plan.sugeridos.map((s) => <button key={s.t} type="button" className="cjd-link" onClick={() => poner({ m: String(s.v) })}>{s.t}</button>)}
    {plan.ajustar && <button type="button" className="cjd-link" onClick={() => poner({ ajuste: true })}>{plan.ajustar}</button>}
  </>;
}
