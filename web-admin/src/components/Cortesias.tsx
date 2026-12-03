import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPost } from "../api";
import { money } from "../format";
import { confirmar } from "./Dialogo";

// 🎁 CORTESÍAS (pedido del dueño 2026-12-02): arroz que se regala. Se elige de quién es el arroz, el producto, cuánto
// (QQ o libras), a quién y por qué. Baja el stock del dueño, NO mueve la caja y queda como gasto «Cortesías» de ese
// dueño, valorado al precio de venta. Abajo, el reporte del mes.

type Producto = { id: string; label: string; precioLibra: number };
type Dueno = { id: string; name: string };
type Fila = {
  id: string; fecha: string; accionista_id: string; dueno: string; producto: string; unidad: "QQ" | "LIBRA";
  cantidad: number; qq: number; precio_libra: number; valor: number; a_quien: string; motivo: string | null;
  registrado_por: string | null; anulada_at: string | null;
};
type Reporte = { mes: string; cortesias: Fila[]; por_dueno: Array<{ accionista_id: string; dueno: string; qq: number; valor: number; n: number }>; total_qq: number; total_valor: number };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
// QQ con 2 decimales; si es menos de 0.01 se muestran 3 para que no parezca 0.
const fmtQQ = (q: number) => (q > 0 && q < 0.01 ? q.toFixed(3) : q.toFixed(2));
const mesHoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Guayaquil" }).slice(0, 7);
const nombreMes = (m: string) => {
  const [y, mm] = m.split("-").map(Number);
  const t = new Date(y, mm - 1, 1).toLocaleDateString("es-EC", { month: "long", year: "numeric" });
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export function Cortesias({ productos, duenos, duenoPropio, warehouseId, avisar, onCambio }: {
  productos: Producto[];
  /** Socios cuyo arroz se puede regalar desde aquí (solo en la Matriz). */
  duenos: Dueno[];
  duenoPropio: string;
  warehouseId: string | null;
  avisar: (m: string, tipo?: "success" | "error" | "warn") => void;
  onCambio?: () => void;
}) {
  const [dueno, setDueno] = useState("");
  const [productoId, setProductoId] = useState("");
  // QQ primero: el inventario se lleva en QQ (el 02/12 se escribió «0.3» con Libras y salió 0.003 QQ, casi nada).
  const [unidad, setUnidad] = useState<"QQ" | "LIBRA">("QQ");
  const [cantidad, setCantidad] = useState("");
  const [precio, setPrecio] = useState("");
  const [aQuien, setAQuien] = useState("");
  const [motivo, setMotivo] = useState("");
  const [busy, setBusy] = useState(false);
  const [mes, setMes] = useState(mesHoy());
  const [rep, setRep] = useState<Reporte | null>(null);

  const prod = productos.find((p) => p.id === productoId);
  // Al elegir el producto se pone su precio de venta por libra (se puede cambiar).
  useEffect(() => { if (prod) setPrecio(prod.precioLibra > 0 ? String(prod.precioLibra) : ""); }, [productoId]); // eslint-disable-line react-hooks/exhaustive-deps

  const cant = Number(cantidad.replace(",", "."));
  const qq = unidad === "LIBRA" ? cant / 100 : cant;
  const precioN = Number(precio.replace(",", "."));
  const valor = cant > 0 && precioN >= 0 ? r2(qq * 100 * precioN) : 0;
  const nombreDueno = dueno ? duenos.find((d) => d.id === dueno)?.name ?? "socio" : duenoPropio;

  const cargar = useCallback(async () => {
    try { setRep(await apiGet<Reporte>(`/sales/cortesias?mes=${mes}`)); } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo leer las cortesías", "error"); }
  }, [mes, avisar]);
  useEffect(() => { void cargar(); }, [cargar]);

  async function guardar() {
    if (!warehouseId) { avisar("No está configurada la bodega de producto terminado", "error"); return; }
    if (!prod) { avisar("Elige el producto", "error"); return; }
    if (!(cant > 0)) { avisar(`Escribe cuántas ${unidad === "LIBRA" ? "libras" : "QQ"}`, "error"); return; }
    if (!(precioN >= 0) || precio.trim() === "") { avisar("Escribe el precio por libra (para saber cuánto vale la cortesía)", "error"); return; }
    if (aQuien.trim().length < 2) { avisar("Escribe a quién se le dio", "error"); return; }
    const cuanto = unidad === "LIBRA" ? `${cant} lb (${fmtQQ(qq)} QQ)` : `${cant} QQ (${r2(qq * 100)} lb)`;
    if (unidad === "LIBRA" && cant < 5 &&
      !(await confirmar(`¿Seguro que son ${cant} LIBRAS?\n\nEso es solo ${fmtQQ(qq)} QQ: del inventario casi no baja nada.\nSi quiso decir ${cant} QQ, toque «Cancelar» y elija QQ.`))) return;
    if (!(await confirmar(`🎁 Cortesía de ${prod.label}: ${cuanto} a ${aQuien.trim()}.\n\nSale del stock de ${nombreDueno}, no toca la caja y queda como gasto «Cortesías» de ${nombreDueno} por ${money(valor)}.`))) return;
    setBusy(true);
    try {
      const r = await apiPost<{ en_negativo: boolean; stock_queda: number }>("/sales/cortesias", {
        product_id: prod.id, warehouse_id: warehouseId, dueno_id: dueno || undefined, unidad, cantidad: cant,
        precio_libra: precioN, a_quien: aQuien.trim(), motivo: motivo.trim() || undefined
      });
      avisar(`🎁 Cortesía anotada: ${cuanto} de ${prod.label} (${money(valor)})`, "success");
      if (r.en_negativo) avisar(`Ojo: a ${nombreDueno} no le alcanzaba; su stock de ${prod.label} quedó en ${r.stock_queda.toFixed(2)} QQ`, "warn");
      setCantidad(""); setAQuien(""); setMotivo("");
      if (mes !== mesHoy()) setMes(mesHoy()); else await cargar();
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo guardar", "error"); } finally { setBusy(false); }
  }

  async function anular(f: Fila) {
    if (!(await confirmar(`¿Anular la cortesía de ${f.producto} a ${f.a_quien} (${money(f.valor)})?\n\nEl arroz vuelve al stock de ${f.dueno} y sale del gasto.`))) return;
    setBusy(true);
    try {
      await apiPost(`/sales/cortesias/${f.id}/anular`, {});
      avisar("Cortesía anulada: el arroz volvió al stock", "success");
      await cargar();
      onCambio?.();
    } catch (e) { avisar(e instanceof Error ? e.message : "No se pudo anular", "error"); } finally { setBusy(false); }
  }

  const meses = useMemo(() => {
    const out: string[] = [];
    const [y, m] = mesHoy().split("-").map(Number);
    for (let i = 0; i < 12; i++) { const d = new Date(y, m - 1 - i, 1); out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
    return out;
  }, []);

  return (
    <div className="cort">
      <div className="cort__form cj-card">
        <div className="cort__cab"><strong>🎁 Cortesía</strong><small>Arroz regalado: baja el stock y <b>no toca la caja</b>. Queda como gasto «Cortesías» del dueño del arroz.</small></div>

        {duenos.length > 0 && (
          <div className="cort__campo">
            <span>¿De quién es el arroz?</span>
            <div className="cort__chips">
              <button type="button" className={dueno === "" ? "is-on" : ""} onClick={() => setDueno("")}>🏭 {duenoPropio}</button>
              {duenos.map((d) => <button key={d.id} type="button" className={dueno === d.id ? "is-on" : ""} onClick={() => setDueno(d.id)}>🤝 {d.name}</button>)}
            </div>
          </div>
        )}

        <label className="cort__campo">
          <span>Producto</span>
          <select value={productoId} onChange={(e) => setProductoId(e.target.value)}>
            <option value="">— Elegir —</option>
            {productos.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>

        <div className="cort__fila">
          <label className="cort__campo">
            <span>Cantidad</span>
            <div className="cort__cant">
              <input type="number" inputMode="decimal" min="0" step="0.01" value={cantidad} onChange={(e) => setCantidad(e.target.value)} placeholder="0" />
              <div className="cort__chips">
                <button type="button" className={unidad === "QQ" ? "is-on" : ""} onClick={() => setUnidad("QQ")}>QQ</button>
                <button type="button" className={unidad === "LIBRA" ? "is-on" : ""} onClick={() => setUnidad("LIBRA")}>Libras</button>
              </div>
            </div>
          </label>
          <label className="cort__campo">
            <span>Precio por libra</span>
            <input type="number" inputMode="decimal" min="0" step="0.01" value={precio} onChange={(e) => setPrecio(e.target.value)} placeholder="0.00" />
          </label>
        </div>

        <div className="cort__fila">
          <label className="cort__campo">
            <span>¿A quién se le dio?</span>
            <input value={aQuien} onChange={(e) => setAQuien(e.target.value)} placeholder="Nombre" maxLength={180} />
          </label>
          <label className="cort__campo">
            <span>¿Por qué? <small>(opcional)</small></span>
            <input value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Ej.: regalo a cliente, muestra, donación" maxLength={300} />
          </label>
        </div>

        <div className="cort__total">
          {cant > 0 ? <span>{unidad === "LIBRA" ? `${cant} lb = ${fmtQQ(qq)} QQ` : `${cant} QQ = ${r2(qq * 100)} lb`} · vale <b>{money(valor)}</b> · de {nombreDueno}</span> : <span className="muted">Escriba la cantidad</span>}
          <button type="button" className="primary" disabled={busy} onClick={() => { void guardar(); }}>🎁 Guardar cortesía</button>
        </div>
      </div>

      <div className="cort__rep cj-card">
        <div className="cort__cab">
          <strong>Cortesías de</strong>
          <select value={mes} onChange={(e) => setMes(e.target.value)}>
            {meses.map((m) => <option key={m} value={m}>{nombreMes(m)}</option>)}
          </select>
          {rep && <span className="cort__suma">{r2(rep.total_qq).toFixed(2)} QQ · <b>{money(rep.total_valor)}</b></span>}
        </div>
        {rep && rep.por_dueno.length > 1 && (
          <div className="cort__duenos">
            {rep.por_dueno.map((d) => <span key={d.accionista_id}>{d.dueno}: {d.n} · {d.qq.toFixed(2)} QQ · <b>{money(d.valor)}</b></span>)}
          </div>
        )}
        {rep && rep.cortesias.length === 0 && <p className="muted">No hay cortesías en {nombreMes(mes).toLowerCase()}.</p>}
        {rep && rep.cortesias.length > 0 && (
          <div className="cort__tabla">
            <table>
              <thead><tr><th>Fecha</th><th>Dueño</th><th>Producto</th><th>Cantidad</th><th>A quién</th><th>Por qué</th><th className="num">Valor</th><th /></tr></thead>
              <tbody>
                {rep.cortesias.map((f) => (
                  <tr key={f.id} className={f.anulada_at ? "is-anulada" : ""}>
                    <td>{f.fecha.split("-").reverse().join("/")}</td>
                    <td>{f.dueno}</td>
                    <td>{f.producto}</td>
                    <td>{f.unidad === "LIBRA" ? `${f.cantidad} lb (${fmtQQ(f.qq)} QQ)` : `${f.cantidad} QQ`}</td>
                    <td>{f.a_quien}</td>
                    <td>{f.motivo ?? ""}</td>
                    <td className="num">{f.anulada_at ? "anulada" : money(f.valor)}</td>
                    <td>{!f.anulada_at && <button type="button" className="btnGhost" disabled={busy} onClick={() => { void anular(f); }}>Anular</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
