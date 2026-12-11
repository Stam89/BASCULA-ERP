import { Fragment, useMemo, useState, type FormEvent } from "react";
import { apiPost } from "../api";
import { categoryLabel, money } from "../format";
import type { HojaMov } from "./CajaHoja";
import type { PersonaVentaDetalle } from "./VentaDetalleCard";
import type { VentaSinCaja } from "./ventaSinCaja";
import { normalizarNombre, parecidos } from "./nombresParecidos";

// ✏️ Corregir un ingreso mal hecho sin anularlo (pedido del dueño 2026-12-07: «en los movimientos de la caja ¿se podría
// ser editable por algún ingreso mal hecho?», a raíz de LENI y LENIN). Con la clave para corregir, como «Anular»:
//   · el cliente de una venta detalle (cobrada, fiada o la que cobró el dueño): la venta y lo que debe pasan a esa persona;
//   · el detalle de cualquier ingreso;
//   · el monto de un ingreso suelto (no de una venta ni de un cobro) mientras la caja sigue abierta.

export type ACorregir = { tipo: "mov"; mov: HojaMov } | { tipo: "venta"; venta: VentaSinCaja };

// Gastos que se pasan de carpeta sin tocar nada más (igual que TIPOS_EGRESO_CORREGIBLES del servidor).
const TIPOS_EGRESO = [
  "GASTO_OPERATIVO", "GASTOS_VARIOS", "GASTO_NO_DEDUCIBLE", "UTILES_OFICINA", "COMPRAS_NAVIDENAS", "GASTO_OFICINA", "GASTOS_ADMINISTRATIVOS", "OBRA_CIVIL",
  "ALIMENTACION", "COCINERA", "GUARDIANIA", "SERVICIOS_BASICOS", "GASOLINA", "GASOLINA_MONTACARGA", "DIESEL", "GAS",
  "VEHICULO_GERENCIA", "GASTOS_FIAT", "CUADRILLA_GUAYAQUIL"
];
const PASOS_DE_BANCO = new Set(["TRASPASO_INTERNO", "RETIRO_BANCO", "DEPOSITO_BANCO"]);

const normal = normalizarNombre;

/** El cliente que nombra el texto de una venta detalle: «Venta detalle 0.11 · LENI (fiado)» → LENI. Lógica pura. */
export function clienteDelTexto(texto: string | null | undefined): string | null {
  const t = String(texto ?? "");
  const i = t.lastIndexOf(" · ");
  if (i < 0) return null;
  const nombre = t.slice(i + 3).replace(/\s*\(.*$/, "").trim();
  return nombre.length >= 2 ? nombre : null;
}

export function CorregirIngreso({ item, personas, otrasCajas = [], cajaMixta = false, onCerrar, onListo }: {
  item: ACorregir;
  personas: PersonaVentaDetalle[];
  /** 💵 Las otras cajas (socios) que pudieron recibir la plata de una venta de contado (2026-12-10). */
  otrasCajas?: Array<{ id: string; name: string }>;
  /** La caja lleva gaveta y banco: se puede pasar un movimiento de 💵 a 🏦 o al revés. */
  cajaMixta?: boolean;
  onCerrar: () => void;
  /** Se guardó algo: refrescar la hoja y avisar. `tipo` warn = se guardó solo una parte. */
  onListo: (mensaje: string, tipo: "success" | "warn") => void;
}) {
  const mov = item.tipo === "mov" ? item.mov : null;
  const venta = item.tipo === "venta" ? item.venta : null;
  const saleId = venta ? venta.id : mov?.reference_type === "sales" ? mov.reference_id ?? null : null;
  const clienteAhora = venta ? venta.cliente : clienteDelTexto(mov?.description);
  const montoEditable = !!mov && !mov.reference_type;
  // 2026-12-08: el cobro de una venta detalle de contado también cambia de valor y de 💵/🏦 (el servidor dice si no se puede).
  const cobroVenta = !!mov && mov.reference_type === "sales" && mov.movement === "INCOME";
  const medioAntes: "EFECTIVO" | "BANCO" = mov?.medio === "BANCO" ? "BANCO" : "EFECTIVO";
  const [medio, setMedio] = useState<"EFECTIVO" | "BANCO" | "FIADO">(medioAntes);
  const [cliente, setCliente] = useState("");
  const [detalle, setDetalle] = useState(mov?.description ?? "");
  const [monto, setMonto] = useState(mov ? String(Number(mov.amount)) : "");
  // 📅 Fecha (2026-12-08): día de Ecuador del movimiento; cambiarla pasa toda la operación a ese día.
  const fechaAntes = mov ? new Date(mov.created_at).toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }) : "";
  const [fecha, setFecha] = useState(fechaAntes);
  const esIngreso = !mov || mov.movement === "INCOME";
  const [guardando, setGuardando] = useState(false);
  // 💵 La plata la recibió otra caja: el ingreso pasa allá y queda la deuda entre los dos socios.
  const puedeOtraCaja = !!mov && cobroVenta && (mov.category === "VENTA" || mov.category === "COBRO_POR_SOCIO") && otrasCajas.length > 0;
  const [otraCaja, setOtraCaja] = useState("");
  // ✏️ Más correcciones (2026-12-10): 💵/🏦 de cualquier movimiento, tipo de un gasto y valor de una venta «decidir después».
  const puedeMedio = !!mov && cajaMixta && !cobroVenta && !PASOS_DE_BANCO.has(mov.category)
    && !["traspaso_interno", "pagado_con_banco"].includes(String(mov.reference_type)) && !mov.es_fondo;
  const [medioMov, setMedioMov] = useState<"EFECTIVO" | "BANCO">(medioAntes);
  const puedeTipo = !!mov && mov.movement === "EXPENSE" && !mov.reference_type && !mov.es_fondo && TIPOS_EGRESO.includes(mov.category);
  const [tipo, setTipo] = useState(mov?.category ?? "");
  const [sub, setSub] = useState(mov?.subcategoria ?? "");
  const porAsignar = !!mov && mov.movement === "INCOME" && mov.reference_type === "venta_detalle_por_asignar";
  const [error, setError] = useState("");
  const persona = personas.find((p) => normal(p.full_name) === normal(cliente)) ?? null;
  const similares = useMemo(() => (persona ? [] : parecidos(cliente, personas)), [cliente, persona, personas]);

  async function guardar(e: FormEvent) {
    e.preventDefault();
    setError("");
    const nuevoCliente = cliente.trim().replace(/\s+/g, " ");
    const cambiaCliente = !!saleId && nuevoCliente.length >= 2 && normal(nuevoCliente) !== normal(clienteAhora ?? "");
    const cambios: { descripcion?: string; monto?: number } = {};
    const venta2: { monto?: number; medio?: "EFECTIVO" | "BANCO" | "FIADO" } = {};
    if (mov && cobroVenta) {
      const n = Number(monto.replace(",", "."));
      if (!Number.isFinite(n) || n <= 0) { setError("El valor tiene que ser mayor que cero. Si la venta no va, anúlala."); return; }
      if (Math.abs(n - Number(mov.amount)) >= 0.005) venta2.monto = Math.round(n * 100) / 100;
      if (medio !== medioAntes) venta2.medio = medio;
    }
    if (mov) {
      const d = detalle.trim().replace(/\s+/g, " ");
      if (d !== (mov.description ?? "").trim().replace(/\s+/g, " ")) cambios.descripcion = d;
      const n = Number(monto.replace(",", "."));
      if (montoEditable && monto.trim() !== "" && (!Number.isFinite(n) || n <= 0)) {
        setError("El monto tiene que ser mayor que cero. Si el ingreso no va, anúlalo.");
        return;
      }
      if (montoEditable && Math.abs(n - Number(mov.amount)) >= 0.005) cambios.monto = Math.round(n * 100) / 100;
    }
    if (cambios.descripcion !== undefined && cambios.descripcion.length < 2) { setError("Escribe el detalle."); return; }
    const cambiaVenta = venta2.monto !== undefined || venta2.medio !== undefined;
    const cambiaFecha = !!mov && !!fecha && fecha !== fechaAntes;
    const cambiaMedioMov = puedeMedio && medioMov !== medioAntes;
    const cambiaTipo = puedeTipo && (tipo !== mov?.category || sub.trim() !== (mov?.subcategoria ?? "").trim());
    const nAsignar = Number(monto.replace(",", "."));
    const cambiaPorAsignar = porAsignar && Number.isFinite(nAsignar) && Math.abs(nAsignar - Number(mov?.amount ?? 0)) >= 0.005;
    if (porAsignar && !(nAsignar > 0)) { setError("El valor tiene que ser mayor que cero. Si la venta no va, anúlala."); return; }
    if (otraCaja && cambiaVenta) { setError("Primero pasa la plata a la otra caja; el valor o la forma de pago se corrigen después en esa caja."); return; }
    if (!otraCaja && !cambiaMedioMov && !cambiaTipo && !cambiaPorAsignar && !cambiaCliente && !cambiaVenta && !cambiaFecha && cambios.descripcion === undefined && cambios.monto === undefined) { setError("No cambiaste nada."); return; }
    setGuardando(true);
    const hecho: string[] = [];
    try {
      // Primero el detalle y el monto; después el cliente, que también cambia su nombre en el detalle.
      if (mov && (cambios.descripcion !== undefined || cambios.monto !== undefined)) {
        await apiPost(`/cash/movements/${mov.id}/corregir`, cambios);
        if (cambios.monto !== undefined) hecho.push(`monto ${money(Number(mov.amount))} → ${money(cambios.monto)}`);
        if (cambios.descripcion !== undefined) hecho.push("detalle");
      }
      if (cambiaCliente && saleId) {
        const comprador = persona
          ? {
            full_name: persona.full_name,
            ...(persona.customer_id ? { customer_id: persona.customer_id } : {}),
            ...(persona.farmer_id ? { farmer_id: persona.farmer_id } : {}),
            ...(persona.staff_id ? { staff_id: persona.staff_id } : {}),
            ...(persona.worker_key ? { worker_key: persona.worker_key } : {})
          }
          : { full_name: nuevoCliente };
        const r = await apiPost<{ antes: string | null; ahora: string; quitado_del_directorio: boolean }>(`/sales/${saleId}/cambiar-cliente`, { comprador });
        hecho.push(`cliente ${r.antes ?? "—"} → ${r.ahora}${r.quitado_del_directorio ? ` (${r.antes} ya no sale en la lista)` : ""}`);
      }
      // Después del cliente: para dejarla fiada hace falta saber quién quedó debiendo.
      if (mov && cambiaVenta) {
        const r = await apiPost<{ resumen: string }>(`/cash/movements/${mov.id}/corregir-venta`, venta2);
        hecho.push(r.resumen);
      }
      if (mov && cambiaFecha) {
        const r = await apiPost<{ antes: string; ahora: string; otras_cajas: string[] }>(`/cash/movements/${mov.id}/fecha`, { fecha });
        const f = (x: string) => x.split("-").reverse().join("/");
        hecho.push(`fecha ${f(r.antes)} → ${f(r.ahora)}${r.otras_cajas.length ? ` (también en la caja de ${r.otras_cajas.join(", ")})` : ""}`);
      }
      if (mov && cambiaMedioMov) {
        await apiPost(`/cash/movements/${mov.id}/medio`, { medio: medioMov });
        hecho.push(medioMov === "BANCO" ? "💵 → 🏦 banco" : "🏦 → 💵 efectivo");
      }
      if (mov && cambiaTipo) {
        await apiPost(`/cash/movements/${mov.id}/tipo`, { categoria: tipo, subcategoria: sub.trim() || null });
        hecho.push(`tipo ${categoryLabel(mov.category)} → ${categoryLabel(tipo)}${sub.trim() ? ` (${sub.trim()})` : ""}`);
      }
      if (mov && cambiaPorAsignar) {
        await apiPost(`/cash/movements/${mov.id}/valor-por-asignar`, { monto: Math.round(nAsignar * 100) / 100 });
        hecho.push(`valor ${money(Number(mov.amount))} → ${money(nAsignar)}`);
      }
      // Al final: el ingreso se va de esta caja.
      if (mov && otraCaja) {
        const r = await apiPost<{ monto: number; de: string; a: string }>(`/cash/movements/${mov.id}/la-cobro-otra-caja`, { accionista_id: otraCaja });
        hecho.push(`💵 ${money(r.monto)} pasaron a la caja de ${r.a}; ${r.a} se lo debe a ${r.de}`);
      }
      onListo(`✏️ Corregido: ${hecho.join(" · ")}`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "No se pudo corregir";
      if (hecho.length) onListo(`✏️ Se corrigió ${hecho.join(" · ")}, pero lo demás no: ${msg}`, "warn");
      else setError(msg);
    } finally {
      setGuardando(false);
    }
  }

  return (
    <div className="modalOverlay" onClick={guardando ? undefined : onCerrar}>
      <form className="modalCard formPanel" onClick={(e) => e.stopPropagation()} onSubmit={guardar} style={{ maxWidth: 460 }}>
        <h3 style={{ marginTop: 0 }}>✏️ Corregir {esIngreso ? "ingreso" : "egreso"}</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          {venta
            ? `Venta detalle ${venta.productos ?? ""} · ${money(Number(venta.total))}${venta.a_cuenta === "FIADO" ? " · fiado" : ""}`
            : `${mov?.description ?? ""} · ${money(Number(mov?.amount ?? 0))}`}
        </p>
        {saleId && (
          <label>
            <span>👤 Cliente correcto <small className="muted" style={{ fontWeight: 400 }}>(ahora: {clienteAhora ?? "—"})</small></span>
            <input name="cliente" list="corregir-ingreso-personas" value={cliente} autoComplete="off" autoFocus
              placeholder="Busca a la persona en la lista" onChange={(e) => setCliente(e.target.value)} />
            <datalist id="corregir-ingreso-personas">
              {personas.map((p) => <option key={p.key} value={p.full_name} label={p.roles.join(" · ")} />)}
            </datalist>
          </label>
        )}
        {saleId && persona && <p className="vdPersona">{persona.roles.join(" · ")}{persona.phone ? ` · ${persona.phone}` : ""}</p>}
        {saleId && !persona && cliente.trim().length >= 2 && (
          <p className="vdCard__aviso">
            🆕 «{cliente.trim().toUpperCase()}» no está en la lista: se agregará como cliente nuevo.
            {similares.length > 0 && (
              <> ¿Es {similares.map((p, i) => (
                <Fragment key={p.key}>{i ? " o " : ""}<button type="button" className="linkBtn" onClick={() => setCliente(p.full_name)}>{p.full_name}</button></Fragment>
              ))}?</>
            )}
          </p>
        )}
        {mov && (
          <label>
            <span>📝 Detalle</span>
            <textarea name="detalle" rows={3} maxLength={300} value={detalle} autoFocus={!saleId} onChange={(e) => setDetalle(e.target.value)} />
          </label>
        )}
        {mov && (
          <label>
            <span>📅 Fecha <small className="muted" style={{ fontWeight: 400 }}>(pasa a ese día todo lo de esta operación: la venta, la cuenta, el pago…)</small></span>
            <input type="date" name="fecha" value={fecha} max={new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" })} onChange={(e) => setFecha(e.target.value)} />
          </label>
        )}
        {mov && montoEditable && (
          <label>
            <span>💵 Monto <small className="muted" style={{ fontWeight: 400 }}>(solo mientras la caja está abierta)</small></span>
            <input name="monto" inputMode="decimal" value={monto} onChange={(e) => setMonto(e.target.value)} />
          </label>
        )}
        {mov && cobroVenta && (
          <>
            <label>
              <span>💵 Valor de la venta <small className="muted" style={{ fontWeight: 400 }}>(cambia la venta y lo cobrado; solo con la caja abierta)</small></span>
              <input name="valor" inputMode="decimal" value={monto} onChange={(e) => setMonto(e.target.value)} />
            </label>
            <div>
              <span>¿Cómo pagó?</span>
              <div className="buttonRow" style={{ marginTop: 4 }}>
                <button type="button" className={medio === "EFECTIVO" ? "primary" : ""} onClick={() => setMedio("EFECTIVO")}>💵 Efectivo</button>
                <button type="button" className={medio === "BANCO" ? "primary" : ""} onClick={() => setMedio("BANCO")}>🏦 Transferencia</button>
                <button type="button" className={medio === "FIADO" ? "primary" : ""} onClick={() => setMedio("FIADO")}>📝 Fiado (no pagó)</button>
              </div>
              {medio === "FIADO" && (
                <p className="vdCard__aviso" style={{ marginTop: 6 }}>
                  📝 La plata no entró: el cobro se anula en esta caja{mov?.category === "COBRO_POR_SOCIO" ? ", ya no se le debe al socio por este cobro" : ""} y
                  {" "}<b>el cliente queda debiendo {money(Number(monto.replace(",", ".")) || 0)}</b> al dueño del arroz (Por Cobrar). El arroz sí salió.
                  {(clienteAhora ?? "").match(/consumidor\s*final/i) && !cliente.trim() ? <> Escribe arriba el nombre de quien quedó debiendo.</> : null}
                </p>
              )}
            </div>
          </>
        )}
        {puedeTipo && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <label style={{ flex: "1 1 180px" }}>
              <span>🗂️ Tipo de egreso</span>
              <select value={tipo} onChange={(e) => setTipo(e.target.value)}>
                {TIPOS_EGRESO.map((t) => <option key={t} value={t}>{categoryLabel(t)}</option>)}
              </select>
            </label>
            <label style={{ flex: "1 1 140px" }}>
              <span>Sub (opcional)</span>
              <input value={sub} maxLength={120} placeholder="Ej.: Materiales varios" onChange={(e) => setSub(e.target.value)} />
            </label>
          </div>
        )}
        {puedeMedio && (
          <div>
            <span>¿Salió/entró por?</span>
            <div className="buttonRow" style={{ marginTop: 4 }}>
              <button type="button" className={medioMov === "EFECTIVO" ? "primary" : ""} onClick={() => setMedioMov("EFECTIVO")}>💵 Efectivo</button>
              <button type="button" className={medioMov === "BANCO" ? "primary" : ""} onClick={() => setMedioMov("BANCO")}>🏦 Banco</button>
            </div>
          </div>
        )}
        {porAsignar && (
          <label>
            <span>💵 Valor de la venta <small className="muted" style={{ fontWeight: 400 }}>(todavía sin asignar; solo con la caja abierta)</small></span>
            <input name="valor" inputMode="decimal" value={monto} onChange={(e) => setMonto(e.target.value)} />
          </label>
        )}
        {puedeOtraCaja && (
          <label>
            <span>💵 ¿Quién recibió la plata? <small className="muted" style={{ fontWeight: 400 }}>(si la cobró otra caja: el arroz sigue siendo de este socio)</small></span>
            <select value={otraCaja} onChange={(e) => setOtraCaja(e.target.value)}>
              <option value="">{mov?.category === "COBRO_POR_SOCIO" ? "Esta caja (está bien: se le debe al dueño)" : "Esta caja (está bien)"}</option>
              {otrasCajas.map((c) => <option key={c.id} value={c.id}>La recibió {c.name}</option>)}
            </select>
          </label>
        )}
        {puedeOtraCaja && otraCaja && (
          <p className="vdCard__aviso" style={{ marginTop: 0 }}>
            💵 Los {money(Number(mov?.amount ?? 0))} salen de esta caja y entran a la de {otrasCajas.find((c) => c.id === otraCaja)?.name}.
            {mov?.category === "COBRO_POR_SOCIO"
              ? <>Si es el dueño del arroz, la venta pasa a su caja como suya y <b>ya no se le debe nada</b>. No se anula nada.</>
              : <>La venta sigue siendo de este socio y <b>{otrasCajas.find((c) => c.id === otraCaja)?.name} se lo debe</b> (Por Cobrar / Por Pagar). No se anula nada.</>}
          </p>
        )}
        {mov && !montoEditable && !cobroVenta && !porAsignar && (
          <p className="muted" style={{ fontSize: 12 }}>El monto de una venta, un cobro, un pago o una compra no se cambia aquí: si está mal, anúlalo y hazlo de nuevo.</p>
        )}
        {error && <p className="vdCard__aviso" role="alert">{error}</p>}
        <div className="buttonRow">
          <button className="primary" disabled={guardando}>{guardando ? "Guardando…" : "Guardar corrección"}</button>
          <button type="button" onClick={onCerrar} disabled={guardando}>Cancelar</button>
        </div>
      </form>
    </div>
  );
}
