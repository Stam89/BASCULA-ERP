import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar, pedirTexto } from "./Dialogo";

// ⏳ VENTAS POR CONFIRMAR (pedido del dueño 2026-12-08): «quiero que todas las ventas vayan directo a CxC del socio; si esa
// plata fue cancelada, el encargado le da de baja si ya pagó y a dónde entró». Toda venta con plata queda en Por Cobrar
// del dueño del arroz con lo que dijo el cajero; aquí el encargado confirma ✅ Pagó (💵/🏦, a la caja de quién, qué día),
// 📝 No pagó (queda debiendo) o 🗑️ la anula si se anotó mal.

type Venta = {
  id: string; monto: number; total: number; por_confirmar: string; por_confirmar_desde: string | null; description: string | null;
  cliente: string | null; order_number: string | null; sale_number: string | null; sale_id: string | null;
  pc_efectivo: number | null; pc_banco: number | null; pc_caja_id: string | null; pc_dia: string | null;
  caja_de_id: string | null; caja_de: string | null; productos: string | null;
};
type Socio = { id: string; name: string; tipo: string; caja_abierta: boolean };
type Form = { id: string; efectivo: string; banco: string; recibido: string; fecha: string };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const num = (t: string) => r2(Number(String(t).replace(",", ".")) || 0);
const fechaCorta = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("es-EC", { day: "2-digit", month: "2-digit" }) : "");

/** Lo que dijo el cajero (las de antes de 2026-12-08 solo eran transferencias o cheques: todo por banco). */
function reclamo(v: Venta): { efectivo: number; banco: number } {
  if (v.pc_efectivo == null && v.pc_banco == null) return { efectivo: 0, banco: r2(v.monto) };
  const efectivo = r2(v.pc_efectivo ?? 0);
  const banco = r2(v.pc_banco ?? 0);
  // Si ya se confirmó una parte, no se puede pedir más de lo que debe.
  const total = efectivo + banco;
  if (total <= v.monto + 0.005) return { efectivo, banco };
  const f = v.monto / total;
  return { efectivo: r2(efectivo * f), banco: r2(v.monto - r2(efectivo * f)) };
}

export function VentasPorConfirmar({ activoId, avisar, onCambio, recargar = 0, titulo = true, vacio }: {
  activoId: string | null;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void;
  onCambio?: () => unknown;
  recargar?: number;
  titulo?: boolean;
  /** Texto cuando no hay nada; sin él, no se muestra nada. */
  vacio?: string;
}) {
  const [datos, setDatos] = useState<{ ventas: Venta[]; socios: Socio[] } | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    try { setDatos(await apiGet<{ ventas: Venta[]; socios: Socio[] }>("/receivable/por-confirmar")); }
    catch { setDatos({ ventas: [], socios: [] }); }
  }, []);
  useEffect(() => { void cargar(); }, [cargar, recargar, activoId]);

  if (!datos) return null;
  if (!datos.ventas.length) return vacio ? <p className="muted">{vacio}</p> : null;
  const total = r2(datos.ventas.reduce((s, v) => { const r = reclamo(v); return s + r.efectivo + r.banco; }, 0));

  function abrirPago(v: Venta) {
    const r = reclamo(v);
    setForm({
      id: v.id, efectivo: r.efectivo ? String(r.efectivo) : "", banco: r.banco ? String(r.banco) : "",
      recibido: v.caja_de_id ?? activoId ?? "", fecha: v.pc_dia ?? ""
    });
  }

  async function hecho() { setForm(null); await cargar(); await onCambio?.(); }

  async function pagar(v: Venta) {
    if (!form) return;
    const efectivo = num(form.efectivo);
    const banco = num(form.banco);
    if (efectivo + banco < 0.005) { avisar("Escribe cuánto pagó (💵 y/o 🏦). Si no pagó nada, usa «📝 No pagó».", "error"); return; }
    if (efectivo + banco > v.monto + 0.005) { avisar(`No puede ser más de lo que debe (${money(v.monto)}).`, "error"); return; }
    setBusy(v.id);
    try {
      const r = await apiPost<{ cliente: string; efectivo: number; banco: number; receptor: string; es_del_dueno: boolean; dia: string; queda: number; aviso: string | null }>(
        `/receivable/${v.id}/confirmar-pago`, { efectivo, banco, recibido_por: form.recibido || undefined, fecha: form.fecha || undefined });
      avisar(`✅ ${r.cliente}: entró ${money(r.efectivo + r.banco)} a la caja de ${r.receptor}` +
        (r.es_del_dueno ? "" : ` · ${r.receptor} te lo debe (Por Cobrar)`) +
        (r.queda > 0.005 ? ` · todavía debe ${money(r.queda)}` : "") + (r.aviso ? ` · ${r.aviso}` : ""), r.aviso ? "warn" : "success");
      await hecho();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo confirmar", "error"); } finally { setBusy(null); }
  }

  async function noPago(v: Venta) {
    if (!(await confirmar({
      titulo: "¿No pagó?", tono: "peligro", confirmar: "No pagó",
      mensaje: `${v.cliente ?? "Cliente"} · ${money(v.monto)}\nDeja de estar por confirmar y queda en Por Cobrar como deuda del cliente.`
    }))) return;
    setBusy(v.id);
    try {
      await apiPost(`/receivable/${v.id}/no-llego`, {});
      avisar(`📝 ${v.cliente ?? "El cliente"} queda debiendo ${money(v.monto)} (Por Cobrar).`, "warn");
      await hecho();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo registrar", "error"); } finally { setBusy(null); }
  }

  async function anular(v: Venta) {
    if (!v.sale_id) return;
    const motivo = await pedirTexto({
      titulo: `¿Anular la venta ${v.sale_number ?? ""}?`, tono: "peligro", confirmar: "Anular venta",
      mensaje: `${v.cliente ?? "Cliente"} · ${money(v.total)}${v.productos ? `\n${v.productos}` : ""}\nSe anula la venta, vuelve el arroz al inventario y se quita de Por Cobrar. ¿Por qué?`
    });
    if (!motivo?.trim()) return;
    setBusy(v.id);
    try {
      await apiPost(`/cash/dia/ventas/${v.sale_id}/anular`, { motivo: motivo.trim() });
      avisar(`🗑️ Venta ${v.sale_number ?? ""} anulada.`, "success");
      await hecho();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo anular", "error"); } finally { setBusy(null); }
  }

  const socios = datos.socios;
  return (
    <div className="cjx-confirmar">
      {titulo && <div className="cjx-confirmar__t">⏳ Ventas por confirmar <span>({datos.ventas.length} · {money(total)})</span></div>}
      <small className="muted">Lo que el cajero dijo que pagaron. No está en ninguna caja hasta que confirmes que la plata llegó y a qué caja entró.</small>
      {datos.ventas.map((v) => {
        const r = reclamo(v);
        const abierto = form?.id === v.id;
        const que = v.sale_number ? `venta ${v.sale_number}` : v.order_number ? `pedido ${v.order_number}` : "venta";
        const dijo = [r.efectivo > 0.005 ? `${money(r.efectivo)} 💵` : "", r.banco > 0.005 ? `${money(r.banco)} ${v.por_confirmar === "CHECK" ? "🧾 cheque" : "🏦"}` : ""].filter(Boolean).join(" + ");
        return (
          <div key={v.id} className="cjx-confirmar__fila">
            <span>
              <b>{v.cliente ?? "Cliente"}</b> · dijo que pagó {dijo || money(v.monto)}
              {v.monto > r.efectivo + r.banco + 0.005 && <> · debe {money(v.monto)}</>}
              <small>
                {v.productos ? `${v.productos} · ` : ""}{que}
                {v.caja_de ? ` · en la caja de ${v.caja_de}` : ""}{v.pc_dia ? ` · ${fechaCorta(v.pc_dia)}` : v.por_confirmar_desde ? ` · ${fechaCorta(v.por_confirmar_desde)}` : ""}
              </small>
            </span>
            {!abierto && (
              <span className="cjx-confirmar__btns">
                <button type="button" className="primary" disabled={busy === v.id} onClick={() => abrirPago(v)}>✅ Pagó</button>
                <button type="button" disabled={busy === v.id} onClick={() => void noPago(v)}>📝 No pagó</button>
                {v.sale_id && !v.order_number && (
                  <button type="button" disabled={busy === v.id} title="Se anotó mal: anula la venta (con la clave)" onClick={() => void anular(v)}>🗑️</button>
                )}
              </span>
            )}
            {abierto && form && (
              <div className="vpc-form">
                <label>💵 Efectivo<input inputMode="decimal" value={form.efectivo} onChange={(e) => setForm({ ...form, efectivo: e.target.value })} placeholder="0.00" /></label>
                <label>🏦 Banco<input inputMode="decimal" value={form.banco} onChange={(e) => setForm({ ...form, banco: e.target.value })} placeholder="0.00" /></label>
                <label>¿A qué caja entró?
                  <select value={form.recibido} onChange={(e) => setForm({ ...form, recibido: e.target.value })}>
                    {socios.map((s) => <option key={s.id} value={s.id} disabled={!s.caja_abierta}>{s.name}{s.caja_abierta ? "" : " (caja cerrada)"}</option>)}
                  </select>
                </label>
                <label>Día<input type="date" value={form.fecha} onChange={(e) => setForm({ ...form, fecha: e.target.value })} /></label>
                <small className="muted vpc-form__nota">
                  Total {money(num(form.efectivo) + num(form.banco))}{num(form.efectivo) + num(form.banco) < v.monto - 0.005 ? ` · seguirá debiendo ${money(v.monto - num(form.efectivo) - num(form.banco))}` : ""}
                  {form.recibido && form.recibido !== activoId ? ` · ${socios.find((s) => s.id === form.recibido)?.name ?? "ese socio"} te lo quedará debiendo` : ""}
                </small>
                <span className="cjx-confirmar__btns">
                  <button type="button" className="primary" disabled={busy === v.id} onClick={() => void pagar(v)}>✅ Confirmar</button>
                  <button type="button" disabled={busy === v.id} onClick={() => setForm(null)}>Cancelar</button>
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
