// 📊 Resumen de Transporte y Cosechadora (2026-12-09, pedido del dueño: «que se vea más claro todo»).
// Arriba del libro de la caja: el dinero, quién le debe y a quién le debe Transporte, la posición neta, cómo va el
// mes, lo que pagaron CEYRO o los socios por Transporte (se descuenta de lo que deben) y el resultado por máquina.
// Todo sale de GET /campo/resumen (mismas cuentas del Estado de resultados).
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { apiGet } from "../api";
import { money } from "../format";
import type { CampoSeccion } from "./CampoModule";

type Resumen = {
  hoy: string; mes: string; en_curso: boolean;
  dinero: { total: number; cuentas: Array<{ nombre: string; saldo: number }> };
  por_cobrar: { total: number; clientes: Array<{ cliente_id: string; nombre: string; saldo: number; dias: number }> };
  por_pagar: { total: number; acreedores: Array<{ acreedor: string; saldo: number; cuentas: number }> };
  posicion: number;
  del_mes: { ingresos: number; gastos: number; resultado: number };
  pagado_por_socios: { total: number; socios: Array<{ acreedor: string; veces: number; total: number; anticipos: number }> };
  por_maquina: Array<{ activo_id: string | null; activo_nombre: string; ingresos: number; gastos: number; ganancia: number; qq: number }>;
};

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const nombreMes = (ym: string) => `${MESES[Number(ym.slice(5, 7)) - 1] ?? ym} ${ym.slice(0, 4)}`;

const tarjeta: CSSProperties = { border: "1px solid var(--line, #e2e8f0)", borderRadius: 12, padding: "10px 12px", background: "var(--card, #fff)", minWidth: 0 };
const etiqueta: CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--muted, #64748b)" };
const cifra: CSSProperties = { fontSize: 22, fontWeight: 800, margin: "2px 0" };
const fila: CSSProperties = { display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12.5, padding: "2px 0" };
const verde = "#15803d", rojo = "#b91c1c", ambar = "#b45309";

export default function ResumenTransporte({ version, onIr }: { version: number; onIr?: (s: CampoSeccion) => void }) {
  const [d, setD] = useState<Resumen | null>(null);
  const [error, setError] = useState("");
  const [abierto, setAbierto] = useState(() => localStorage.getItem("campo:resumen-cerrado") !== "1");
  useEffect(() => {
    let vivo = true;
    apiGet<Resumen>("/campo/resumen").then((r) => { if (vivo) { setD(r); setError(""); } }).catch((e) => { if (vivo) setError((e as Error).message); });
    return () => { vivo = false; };
  }, [version]);
  const alternar = () => setAbierto((a) => { localStorage.setItem("campo:resumen-cerrado", a ? "1" : "0"); return !a; });
  const ir = (s: CampoSeccion) => onIr?.(s);

  if (error) return <div className="tablePanel" style={{ gridColumn: "1 / -1" }}><span className="muted">Resumen no disponible: {error}</span></div>;
  if (!d) return null;
  const va = d.en_curso ? "va" : "cerró";
  const maquinas = d.por_maquina.filter((m) => m.activo_id);
  const generales = d.por_maquina.find((m) => !m.activo_id);

  return (
    <div className="tablePanel" style={{ gridColumn: "1 / -1" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>📊 ¿Cómo está Transporte?</h2>
        <button type="button" className="btnSecondary" onClick={alternar}>{abierto ? "Ocultar resumen" : "Ver resumen"}</button>
      </div>
      {abierto && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 10, marginTop: 10 }}>
            <div style={tarjeta}>
              <div style={etiqueta}>💵 Dinero de Transporte</div>
              <div style={cifra}>{money(d.dinero.total)}</div>
              {d.dinero.cuentas.filter((c) => Math.abs(c.saldo) >= 0.005).map((c) => (
                <div key={c.nombre} style={fila}><span>{c.nombre === "CAJA" ? "Gaveta" : c.nombre}</span><b>{money(c.saldo)}</b></div>
              ))}
            </div>
            <button type="button" style={{ ...tarjeta, textAlign: "left", cursor: onIr ? "pointer" : "default" }} onClick={() => ir("cxc")}>
              <div style={etiqueta}>📥 Le deben a Transporte</div>
              <div style={{ ...cifra, color: d.por_cobrar.total > 0.005 ? ambar : undefined }}>{money(d.por_cobrar.total)}</div>
              {d.por_cobrar.clientes.slice(0, 4).map((c) => (
                <div key={c.cliente_id} style={fila}><span>{c.nombre}{c.dias > 30 ? <small className="muted"> · {c.dias} días</small> : null}</span><b>{money(c.saldo)}</b></div>
              ))}
              {d.por_cobrar.clientes.length > 4 && <div className="muted" style={{ fontSize: 12 }}>y {d.por_cobrar.clientes.length - 4} más…</div>}
            </button>
            <button type="button" style={{ ...tarjeta, textAlign: "left", cursor: onIr ? "pointer" : "default" }} onClick={() => ir("cxp")}>
              <div style={etiqueta}>📤 Transporte debe</div>
              <div style={{ ...cifra, color: d.por_pagar.total > 0.005 ? rojo : undefined }}>{money(d.por_pagar.total)}</div>
              {d.por_pagar.acreedores.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No debe nada.</div>}
              {d.por_pagar.acreedores.slice(0, 4).map((c) => (
                <div key={c.acreedor} style={fila}><span>{c.acreedor}</span><b>{money(c.saldo)}</b></div>
              ))}
            </button>
            <div style={tarjeta}>
              <div style={etiqueta}>⚖️ Posición neta</div>
              <div style={{ ...cifra, color: d.posicion < 0 ? rojo : verde }}>{money(d.posicion)}</div>
              <div className="muted" style={{ fontSize: 12 }}>Dinero + lo que le deben − lo que debe.</div>
            </div>
            <button type="button" style={{ ...tarjeta, textAlign: "left", cursor: onIr ? "pointer" : "default" }} onClick={() => ir("resultados")}>
              <div style={etiqueta}>📈 {nombreMes(d.mes)} {d.en_curso ? "(en curso)" : ""}</div>
              <div style={{ ...cifra, color: d.del_mes.resultado < 0 ? rojo : verde }}>{money(d.del_mes.resultado)}</div>
              <div style={fila}><span>Facturó</span><b style={{ color: verde }}>{money(d.del_mes.ingresos)}</b></div>
              <div style={fila}><span>Gastó</span><b style={{ color: rojo }}>{money(d.del_mes.gastos)}</b></div>
              <div className="muted" style={{ fontSize: 12 }}>El mes {va} con {d.del_mes.resultado < 0 ? "pérdida" : "ganancia"}.</div>
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 10, marginTop: 10 }}>
            <div style={tarjeta}>
              <div style={etiqueta}>🤝 Pagado por CEYRO o los socios este mes</div>
              {d.pagado_por_socios.socios.length === 0
                ? <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>Nadie pagó gastos de Transporte este mes.</div>
                : <>
                  {d.pagado_por_socios.socios.map((s) => (
                    <div key={s.acreedor} style={fila}>
                      <span>{s.acreedor} <small className="muted">· {s.veces} {s.veces === 1 ? "pago" : "pagos"}{s.anticipos > 0.005 ? ` (anticipos ${money(s.anticipos)})` : ""}</small></span>
                      <b>{money(s.total)}</b>
                    </div>
                  ))}
                  <div style={{ ...fila, borderTop: "1px solid var(--line, #e2e8f0)", marginTop: 4, paddingTop: 4 }}><span>Total</span><b>{money(d.pagado_por_socios.total)}</b></div>
                  <div className="muted" style={{ fontSize: 12 }}>Ese dinero no salió de la caja de Transporte: se descuenta de lo que cada uno le debe (cruce).</div>
                </>}
            </div>
            <div style={tarjeta}>
              <div style={etiqueta}>🚜 Por máquina este mes</div>
              {maquinas.length === 0 && !generales
                ? <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>Sin movimiento de máquinas este mes.</div>
                : <table style={{ width: "100%", fontSize: 12.5, marginTop: 4, borderCollapse: "collapse" }}>
                  <thead><tr className="muted" style={{ fontSize: 11 }}>
                    <th style={{ textAlign: "left" }}>Máquina</th><th style={{ textAlign: "right" }}>Facturó</th><th style={{ textAlign: "right" }}>Gastó</th><th style={{ textAlign: "right" }}>Queda</th>
                  </tr></thead>
                  <tbody>
                    {[...maquinas, ...(generales ? [generales] : [])].map((m) => (
                      <tr key={m.activo_id ?? "gen"}>
                        <td>{m.activo_id ? m.activo_nombre : <i>Sin máquina</i>}{m.qq > 0 ? <small className="muted"> · {m.qq} QQ</small> : null}</td>
                        <td style={{ textAlign: "right" }}>{m.ingresos ? money(m.ingresos) : "—"}</td>
                        <td style={{ textAlign: "right" }}>{m.gastos ? money(m.gastos) : "—"}</td>
                        <td style={{ textAlign: "right", fontWeight: 700, color: m.ganancia < 0 ? rojo : verde }}>{money(m.ganancia)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
