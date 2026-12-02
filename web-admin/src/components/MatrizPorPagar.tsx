import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost, apiPut } from "../api";
import { hoyLocal, money } from "../format";

// 📊 MATRIZ MENSUAL DE CUENTAS POR PAGAR A AGRICULTORES (pedido del dueño 2026-11-12: «como mi Excel, mes a mes»;
// 2026-11-26: pestañas por mes como las hojas del Excel, orden por lote, tipo de operación y a quién se le debe el flete,
// la cosechadora y la báscula). Una fila por liquidación o deuda del mes: QQ, precio, descuentos, neto, abonos y saldo.
// Los cálculos de neto, abonos y saldo son los de la cuenta por pagar. 2026-12-02: cada fila se puede pagar/abonar (con
// impresión del recibo con el saldo que queda) y, con la clave para corregir, editar sus rubros (el servidor recalcula
// neto y saldo y ajusta los cruces con Transporte, la Matriz, fomentos y anticipos).

type Abono = { fecha: string; monto: number; medio: string; detalle: string | null };
type Fila = {
  id: string; fecha: string; farmer_id: string; agricultor: string; reference_type: string | null; description: string | null;
  monto: number; saldo: number; estado: string; liquidation_number: string | null; tipo_cascara: string | null; lot_code: string | null;
  operation_type: string | null; liquidation_id: string | null;
  qq: number | null; precio_qq: number | null; bruto: number | null; flete: number; cosecha: number; bascula: number; fomento: number;
  anticipos: number; otros_descuentos: number; neto: number; abonos: Abono[]; abonado_caja: number; otros_abonos: number;
  flete_tr: number; flete_tr_saldo: number; cosecha_tr: number; cosecha_tr_saldo: number;
  flete_3: number; flete_3_saldo: number; cosecha_3: number; cosecha_3_saldo: number; bascula_mz: number; bascula_mz_saldo: number;
};
type Mes = { mes: string; filas: number; saldo: number };
/** Adónde fue un descuento y cuánto falta cruzar o pagar de él. */
type Rubro = { monto: number; destino: string; falta: number; conCuenta: boolean };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const dia = (iso: string) => iso.slice(8, 10) + "/" + iso.slice(5, 7);
const NOMBRE_MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const CORTO_MES = ["ENE", "FEB", "MAR", "ABR", "MAY", "JUN", "JUL", "AGO", "SEPT", "OCT", "NOV", "DIC"];
const ABONOS = 3;
/** Lo que no es flete, cosecha, báscula ni fomento dentro de «otros descuentos». */
const otrosDe = (f: Fila) => Math.max(0, r2(f.otros_descuentos - f.flete - f.cosecha - f.bascula - f.fomento));
/** Abonos 4.º en adelante + lo que bajó sin caja: va todo en «Otros abonos». */
const otrosAbonosDe = (f: Fila) => r2(f.otros_abonos + f.abonos.slice(ABONOS).reduce((s, a) => s + Number(a.monto), 0));
const numLote = (codigo: string | null) => (codigo ? codigo.split("-")[0].replace(/^0+/, "") || "0" : "");

function tipoDe(f: Fila): string {
  if (f.liquidation_id) return f.operation_type === "COMPRA" ? "Compra" : f.lot_code ? "Lote" : "Liq";
  if (f.reference_type === "saldo_inicial") return "Deuda anterior";
  if (f.reference_type === "deuda_manual") return "Préstamo";
  if (f.reference_type === "purchase") return "Compra";
  return "Otro";
}

function rubroFlete(f: Fila): Rubro {
  if (f.flete_tr > 0.004) return { monto: f.flete, destino: "Transporte", falta: f.flete_tr_saldo, conCuenta: true };
  if (f.flete_3 > 0.004) return { monto: f.flete, destino: "Chofer de afuera", falta: f.flete_3_saldo, conCuenta: true };
  return { monto: f.flete, destino: "", falta: 0, conCuenta: false };
}
function rubroCosecha(f: Fila): Rubro {
  const tr = f.cosecha_tr > 0.004, terc = f.cosecha_3 > 0.004;
  if (!tr && !terc) return { monto: f.cosecha, destino: "", falta: 0, conCuenta: false };
  return { monto: f.cosecha, destino: tr && terc ? "Transporte y de afuera" : tr ? "Transporte" : "Cosechadora de afuera", falta: r2(f.cosecha_tr_saldo + f.cosecha_3_saldo), conCuenta: true };
}
function rubroBascula(f: Fila, esMatriz: boolean): Rubro {
  if (f.bascula_mz > 0.004) return { monto: f.bascula, destino: "Matriz", falta: f.bascula_mz_saldo, conCuenta: true };
  return { monto: f.bascula, destino: esMatriz ? "Queda en la Matriz" : "", falta: 0, conCuenta: false };
}

export function MatrizPorPagar({ activoId, esMatriz = false, avisar, onVerDetalle, recarga, cajaAbierta, puedeCorregir = false, imprimirFila, onCambio }: {
  activoId: string | null;
  /** La cuenta activa es la Matriz: la báscula se queda en casa (no hay a quién pagarla). */
  esMatriz?: boolean;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void;
  /** 📄 «Ver detalle y pagar» del agricultor (estado de cuenta, pagos y hoja de liquidación). */
  onVerDetalle?: (agricultor: string) => void;
  /** Cambia cuando cambian las cuentas por pagar (p. ej. tras un pago): se recarga sin perder filtros. */
  recarga?: string | number;
  /** Caja abierta de la cuenta activa: de ahí salen los abonos de la fila. */
  cajaAbierta?: { id: string; tipo: string } | null;
  /** Clave para corregir abierta (o administrador): aparece «✏️ Editar» en las filas de liquidación. */
  puedeCorregir?: boolean;
  /** Hoja de liquidación (o recibo de la deuda) con el saldo que le queda. */
  imprimirFila?: (f: { id: string; liquidation_id: string | null; agricultor: string }) => Promise<void> | void;
  /** Tras pagar o editar: refresca caja y cuentas en el resto de la pantalla. */
  onCambio?: () => Promise<unknown> | void;
}) {
  const actual = hoyLocal().slice(0, 7);
  const [meses, setMeses] = useState<Mes[]>([]);
  const [mes, setMes] = useState(actual);
  const [filas, setFilas] = useState<Fila[] | null>(null);
  const [agricultor, setAgricultor] = useState("");
  const [tipo, setTipo] = useState("");
  const [estado, setEstado] = useState<"" | "debe" | "pagado">("");
  const [abierta, setAbierta] = useState<string | null>(null);
  const [pagando, setPagando] = useState<Fila | null>(null);
  const [editando, setEditando] = useState<Fila | null>(null);

  const cargarMeses = useCallback(async () => {
    try { setMeses(await apiGet<Mes[]>("/cash/payables/matriz-meses")); } catch { setMeses([{ mes: actual, filas: 0, saldo: 0 }]); }
  }, [actual]);
  const cargar = useCallback(async () => {
    setFilas(null);
    try { setFilas(await apiGet<Fila[]>(`/cash/payables/matriz-mensual?mes=${mes}`)); }
    catch (e) { setFilas([]); avisar(e instanceof Error ? e.message : "No se pudo cargar la matriz", "error"); }
  }, [mes, avisar]);
  useEffect(() => { void cargarMeses(); }, [cargarMeses, activoId]);
  useEffect(() => { void cargar(); }, [cargar, activoId]);
  /** Tras un abono o una corrección: recarga sin «Cargando…» y avisa al resto de la pantalla. */
  const recargarTodo = useCallback(async () => {
    void cargarMeses();
    await apiGet<Fila[]>(`/cash/payables/matriz-mensual?mes=${mes}`).then(setFilas).catch(() => undefined);
    await Promise.resolve(onCambio?.()).catch(() => undefined);
  }, [cargarMeses, mes, onCambio]);
  // Tras un pago o abono: se actualiza sin «Cargando…» ni perder mes, filtros ni la fila abierta.
  const primeraRecarga = useRef(true);
  useEffect(() => {
    if (primeraRecarga.current) { primeraRecarga.current = false; return; }
    void cargarMeses();
    apiGet<Fila[]>(`/cash/payables/matriz-mensual?mes=${mes}`).then(setFilas).catch(() => undefined);
  }, [recarga]); // eslint-disable-line react-hooks/exhaustive-deps
  // Los filtros se quedan al cambiar de mes (como en el Excel); al cambiar de cuenta, empiezan de cero.
  useEffect(() => { setAgricultor(""); setTipo(""); setEstado(""); setAbierta(null); }, [activoId]);

  // «Liq 1, Liq 2…»: en el orden del mes (por lote y fecha, como llega del servidor).
  const numeroLiq = useMemo(() => {
    const m = new Map<string, number>();
    let i = 0;
    for (const f of filas ?? []) if (f.liquidation_id) m.set(f.id, ++i);
    return m;
  }, [filas]);
  const detalleDe = (f: Fila) => f.liquidation_id
    ? [`Liq ${numeroLiq.get(f.id) ?? ""}`, f.lot_code ? `lote ${numLote(f.lot_code)}` : "", f.tipo_cascara ? (f.tipo_cascara === "CORRIENTE" ? "corriente" : f.tipo_cascara) : ""].filter(Boolean).join(" · ")
    : (f.description ?? "").replace(/^Saldo inicial al \d{2}\/\d{2}\/\d{4} · /, "").replace(/^Deuda manual · /, "").slice(0, 70) || "Deuda";

  const agricultores = useMemo(() => {
    const m = new Map<string, { id: string; nombre: string; n: number; saldo: number }>();
    for (const f of filas ?? []) {
      const a = m.get(f.farmer_id) ?? { id: f.farmer_id, nombre: f.agricultor, n: 0, saldo: 0 };
      a.n++; a.saldo = r2(a.saldo + f.saldo); m.set(f.farmer_id, a);
    }
    return [...m.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
  }, [filas]);
  const tipos = useMemo(() => [...new Set((filas ?? []).map(tipoDe))], [filas]);
  const vista = useMemo(() => (filas ?? []).filter((f) =>
    (!agricultor || f.farmer_id === agricultor) && (!tipo || tipoDe(f) === tipo)
    && (!estado || (estado === "debe" ? f.saldo > 0.005 : f.saldo <= 0.005))), [filas, agricultor, tipo, estado]);
  const suma = (g: (f: Fila) => number) => r2(vista.reduce((s, f) => s + g(f), 0));
  const tot = {
    qq: suma((f) => f.qq ?? 0), bruto: suma((f) => f.bruto ?? 0), flete: suma((f) => f.flete), cosecha: suma((f) => f.cosecha), bascula: suma((f) => f.bascula),
    fomento: suma((f) => f.fomento), anticipos: suma((f) => f.anticipos), otros: suma(otrosDe), neto: suma((f) => f.neto),
    abonos: Array.from({ length: ABONOS }, (_, i) => suma((f) => Number(f.abonos[i]?.monto ?? 0))),
    otrosAb: suma(otrosAbonosDe), abonado: suma((f) => f.abonado_caja), saldo: suma((f) => f.saldo),
    faltaRubros: suma((f) => rubroFlete(f).falta + rubroCosecha(f).falta + rubroBascula(f, esMatriz).falta)
  };
  const [anio, m] = mes.split("-").map(Number);
  const titulo = `${NOMBRE_MES[m - 1]} de ${anio}`;
  const n = (v: number | null | undefined) => (v && Math.abs(v) > 0.004 ? money(v) : "—");
  const neg = (v: number) => (Math.abs(v) > 0.004 ? `−${money(v)}` : "—");
  const etiquetaMes = (x: string) => { const [a, mm] = x.split("-").map(Number); return `${CORTO_MES[mm - 1]}${a !== Number(actual.slice(0, 4)) ? ` ${String(a).slice(2)}` : ""}`; };
  const nombreAgr = agricultor ? agricultores.find((a) => a.id === agricultor)?.nombre : "";

  async function exportar() {
    const XLSX = await import("xlsx");
    const cab = ["Fecha", "Agricultor", "Detalle", "Tipo", "QQ", "Precio/QQ", "Bruto", "Flete", "Flete a", "Flete falta", "Cosechadora", "Cosechadora a", "Cosechadora falta",
      "Báscula", "Báscula a", "Báscula falta", "Fomento", "Anticipos", "Otros desc.", "Neto a pagar",
      ...Array.from({ length: ABONOS }, (_, i) => [`Abono ${i + 1}`, `Fecha abono ${i + 1}`, `Medio ${i + 1}`]).flat(), "Otros abonos", "Saldo", "Estado"];
    const datos = vista.map((f) => {
      const fl = rubroFlete(f), co = rubroCosecha(f), ba = rubroBascula(f, esMatriz);
      return [f.fecha, f.agricultor, detalleDe(f), tipoDe(f), f.qq ?? "", f.precio_qq ?? "", f.bruto ?? "",
        f.flete, fl.destino, fl.falta, f.cosecha, co.destino, co.falta, f.bascula, ba.destino, ba.falta, f.fomento, f.anticipos, otrosDe(f), f.neto,
        ...Array.from({ length: ABONOS }, (_, i) => { const a = f.abonos[i]; return a ? [a.monto, a.fecha, a.medio === "BANCO" ? "Banco" : "Efectivo"] : ["", "", ""]; }).flat(),
        otrosAbonosDe(f), f.saldo, f.saldo > 0.005 ? (f.saldo + 0.005 < f.monto ? "Abonado" : "Pendiente") : "Pagado"];
    });
    const hoja = XLSX.utils.aoa_to_sheet([cab, ...datos]);
    const libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hoja, etiquetaMes(mes));
    XLSX.writeFile(libro, `por-pagar-agricultores-${mes}.xlsx`);
  }

  /** Celda de flete / cosechadora / báscula: lo descontado y, debajo, a quién se le debe y si falta. */
  const celdaRubro = (r: Rubro, que: string) => {
    if (Math.abs(r.monto) <= 0.004) return <td className="num">—</td>;
    const clase = !r.conCuenta ? "is-casa" : r.falta > 0.005 ? "is-falta" : "is-listo";
    const linea = !r.conCuenta ? (r.destino || "descontado") : r.falta > 0.005 ? `${r.destino} · falta ${money(r.falta)}` : `${r.destino} ✓`;
    const ayuda = !r.conCuenta
      ? `${que} descontado al agricultor${r.destino ? ` · ${r.destino}` : ""}.`
      : r.falta > 0.005 ? `${que} descontado al agricultor. Se le debe a ${r.destino}: falta ${money(r.falta)} por cruzar o pagar.`
        : `${que} descontado al agricultor y ya cruzado o pagado a ${r.destino}.`;
    return <td className={`num mz__rubro ${clase}`} title={ayuda}>{neg(r.monto)}<small>{linea}</small></td>;
  };

  const columnas = 12 + ABONOS + 2;
  return (
    <div className="tablePanel mz" style={{ gridColumn: "1 / -1" }}>
      <div className="mz__cab">
        <div>
          <h2 style={{ margin: 0 }}>📊 Por pagar a agricultores · mes a mes</h2>
          <p className="muted" style={{ margin: "2px 0 0", fontSize: 13 }}>Cada liquidación o deuda del mes, por lote, con sus descuentos, sus abonos y lo que falta.</p>
        </div>
        <button type="button" className="btnSecondary" disabled={!vista.length} onClick={() => { exportar().catch((e) => avisar(e instanceof Error ? e.message : "No se pudo exportar", "error")); }}>⬇️ Excel</button>
      </div>

      {/* Pestañas por mes, como las hojas del Excel. La del mes nuevo aparece sola. */}
      <div className="mz__hojas" role="tablist" aria-label="Mes">
        {meses.map((x) => (
          <button key={x.mes} type="button" role="tab" aria-selected={x.mes === mes} className={x.mes === mes ? "is-on" : ""}
            title={`${NOMBRE_MES[Number(x.mes.slice(5)) - 1]} ${x.mes.slice(0, 4)} · ${x.filas} fila(s)${x.saldo > 0.005 ? ` · saldo ${money(x.saldo)}` : ""}`}
            onClick={() => { setMes(x.mes); setAbierta(null); }}>
            {etiquetaMes(x.mes)}
            {x.saldo > 0.005 ? <i className="mz__punto" aria-label="con saldo" /> : x.filas > 0 ? <small> ✓</small> : null}
          </button>
        ))}
      </div>

      <div className="mz__filtros">
        <label><span>Agricultor</span>
          <select value={agricultor} onChange={(e) => setAgricultor(e.target.value)}>
            <option value="">Todos ({agricultores.length})</option>
            {agricultor && !agricultores.some((a) => a.id === agricultor) && <option value={agricultor}>(sin filas este mes)</option>}
            {agricultores.map((a) => <option key={a.id} value={a.id}>{a.nombre}{a.n > 1 ? ` (${a.n})` : ""}{a.saldo > 0.005 ? ` · debe ${money(a.saldo)}` : " · ✓"}</option>)}
          </select>
        </label>
        {onVerDetalle && nombreAgr && (
          <button type="button" className="primary mz__pagarAgr" onClick={() => onVerDetalle(nombreAgr)}>📄 Ver detalle y pagar a {nombreAgr}</button>
        )}
        <div className="mz__seg" role="group" aria-label="Tipo de operación">
          <button type="button" className={tipo === "" ? "is-on" : ""} onClick={() => setTipo("")}>Todo</button>
          {tipos.map((t) => <button key={t} type="button" className={tipo === t ? "is-on" : ""} onClick={() => setTipo(tipo === t ? "" : t)}>{t}</button>)}
        </div>
        <div className="mz__seg" role="group" aria-label="Estado">
          <button type="button" className={estado === "" ? "is-on" : ""} onClick={() => setEstado("")}>Todos</button>
          <button type="button" className={estado === "debe" ? "is-on" : ""} onClick={() => setEstado("debe")}>Por pagar</button>
          <button type="button" className={estado === "pagado" ? "is-on" : ""} onClick={() => setEstado("pagado")}>Pagados</button>
        </div>
      </div>

      {filas === null ? <p className="muted">Cargando…</p> : filas.length === 0 ? (
        <p className="muted">No hay liquidaciones ni deudas con agricultores en {titulo}.</p>
      ) : (
        <>
          <div className="mz__kpis">
            <span><small>Neto a pagar</small><strong>{money(tot.neto)}</strong></span>
            <span><small>Abonado (caja y banco)</small><strong>{money(tot.abonado)}</strong></span>
            {tot.otrosAb > 0.005 && <span><small>Otros abonos</small><strong>{money(tot.otrosAb)}</strong></span>}
            <span className={tot.saldo > 0.005 ? "is-debe" : "is-ok"}><small>Saldo {nombreAgr ? `de ${nombreAgr}` : ""}</small><strong>{money(tot.saldo)}</strong></span>
            <span className={tot.faltaRubros > 0.005 ? "is-rubro" : "is-ok"} title="Flete, cosechadora y báscula descontados que todavía no se cruzan o pagan a quien corresponde">
              <small>Flete · cosecha · báscula por cruzar</small><strong>{money(tot.faltaRubros)}</strong>
            </span>
          </div>
          <div className="mz__scroll">
            <table className="mz__tabla">
              <thead>
                <tr>
                  <th>Fecha</th><th>Agricultor</th><th className="num">QQ</th><th className="num">Precio/QQ</th><th className="num">Bruto</th>
                  <th className="num mz__th-rubro">Flete</th><th className="num mz__th-rubro">Cosechadora</th><th className="num mz__th-rubro">Báscula</th>
                  <th className="num">Fomento</th><th className="num">Anticipos</th><th className="num">Otros</th>
                  <th className="num mz__neto">Neto a pagar</th>
                  {Array.from({ length: ABONOS }, (_, i) => <th key={i} className="num">Abono {i + 1}</th>)}
                  <th className="num">Otros abonos</th><th className="num mz__saldo">Saldo</th>
                </tr>
              </thead>
              <tbody>
                {vista.length === 0 && <tr><td colSpan={columnas} className="muted" style={{ textAlign: "center", padding: 14 }}>Nada con esos filtros en {titulo}.</td></tr>}
                {vista.map((f) => {
                  const fl = rubroFlete(f), co = rubroCosecha(f), ba = rubroBascula(f, esMatriz);
                  const abierto = abierta === f.id;
                  return (
                    <Fragment key={f.id}>
                      <tr className={`${f.saldo > 0.005 ? "" : "is-pagada"} ${abierto ? "is-abierta" : ""}`}>
                        <td>{dia(f.fecha)}</td>
                        <td>
                          <button type="button" className="mz__nombre" aria-expanded={abierto} title={`${detalleDe(f)} · ${tipoDe(f)} — toque para ver el detalle`}
                            onClick={() => setAbierta(abierto ? null : f.id)}>{f.agricultor} <span aria-hidden="true">{abierto ? "▾" : "▸"}</span></button>
                          <span className="mz__accionesFila">
                            {f.saldo > 0.005
                              ? <button type="button" className="primary mz__pagarFila" onClick={() => setPagando(f)} title={`Pagar o abonar esta fila de ${f.agricultor} e imprimir con el saldo que queda`}>💵 Pagar / abonar</button>
                              : <button type="button" className="btnGhost mz__pagarFila" onClick={() => setPagando(f)} title={`Abonos e impresión de ${f.agricultor}`}>📒 Historial</button>}
                            {puedeCorregir && f.liquidation_id && (
                              <button type="button" className="btnSecondary mz__pagarFila" onClick={() => setEditando(f)} title="Editar flete, cosechadora, báscula, fomento, anticipos u otros de esta liquidación">✏️ Editar</button>
                            )}
                          </span>
                        </td>
                        <td className="num">{f.qq ? f.qq.toFixed(2) : "—"}</td>
                        <td className="num">{f.precio_qq ? money(f.precio_qq) : "—"}</td>
                        <td className="num">{n(f.bruto)}</td>
                        {celdaRubro(fl, "Flete")}{celdaRubro(co, "Cosechadora")}{celdaRubro(ba, "Báscula")}
                        <td className="num">{Math.abs(f.fomento) > 0.004 ? neg(f.fomento) : "—"}</td>
                        <td className="num">{Math.abs(f.anticipos) > 0.004 ? neg(f.anticipos) : "—"}</td>
                        <td className="num">{otrosDe(f) > 0.004 ? neg(otrosDe(f)) : "—"}</td>
                        <td className="num mz__neto">{money(f.neto)}</td>
                        {Array.from({ length: ABONOS }, (_, i) => {
                          const a = f.abonos[i];
                          return <td key={i} className="num mz__abono" title={a?.detalle ?? ""}>{a ? <>{money(a.monto)}<small>{dia(a.fecha)} · {a.medio === "BANCO" ? "banco" : "efectivo"}</small></> : "—"}</td>;
                        })}
                        <td className="num" title="Abonos desde el 4.º y lo que bajó sin caja: anticipo aplicado, cruce o saldado a mano">{n(otrosAbonosDe(f))}</td>
                        <td className="num mz__saldo">{f.saldo > 0.005 ? money(f.saldo) : <span className="mz__ok">✓ Pagado</span>}</td>
                      </tr>
                      {abierto && (
                        <tr className="mz__detalle">
                          <td colSpan={columnas}>
                            <div className="mz__ficha">
                              <div>
                                <h4>{f.agricultor} · {tipoDe(f)}</h4>
                                <p>{f.liquidation_number ? `Liquidación ${f.liquidation_number}` : f.description}{f.lot_code ? ` · lote ${f.lot_code}` : ""}{f.tipo_cascara ? ` · ${f.tipo_cascara === "CORRIENTE" ? "corriente" : f.tipo_cascara}` : ""}</p>
                                <p>{f.qq ? `${f.qq.toFixed(2)} QQ × ${money(f.precio_qq ?? 0)} = ${money(f.bruto ?? 0)} · ` : ""}Neto {money(f.neto)} · Saldo {f.saldo > 0.005 ? money(f.saldo) : "✓ pagado"}</p>
                              </div>
                              <div>
                                <h4>Lo descontado, ¿a quién se le debe?</h4>
                                <ul>
                                  {[["Flete", fl], ["Cosechadora", co], ["Báscula", ba]].filter(([, r]) => Math.abs((r as Rubro).monto) > 0.004).map(([que, r]) => {
                                    const x = r as Rubro;
                                    return <li key={que as string}><b>{que as string}</b> {money(x.monto)} → {x.conCuenta ? `${x.destino}: ${x.falta > 0.005 ? `falta ${money(x.falta)}` : "✓ cruzado o pagado"}` : (x.destino || "quedó descontado (sin cuenta aparte)")}</li>;
                                  })}
                                  {Math.abs(f.fomento) > 0.004 && <li><b>Fomento</b> {money(f.fomento)} → se cobró del préstamo del agricultor</li>}
                                  {Math.abs(f.anticipos) > 0.004 && <li><b>Anticipos</b> {money(f.anticipos)} → se descontaron sus anticipos</li>}
                                  {Math.abs(f.flete) + Math.abs(f.cosecha) + Math.abs(f.bascula) + Math.abs(f.fomento) + Math.abs(f.anticipos) <= 0.004 && <li className="muted">Sin descuentos.</li>}
                                </ul>
                              </div>
                              <div>
                                <h4>Abonos</h4>
                                <ul>
                                  {f.abonos.map((a, i) => <li key={i}>{dia(a.fecha)} · {money(a.monto)} · {a.medio === "BANCO" ? "banco" : "efectivo"}{a.detalle ? ` · ${a.detalle}` : ""}</li>)}
                                  {f.otros_abonos > 0.005 && <li>{money(f.otros_abonos)} sin caja (anticipo aplicado, cruce o saldado a mano)</li>}
                                  {!f.abonos.length && f.otros_abonos <= 0.005 && <li className="muted">Todavía nada.</li>}
                                </ul>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <th colSpan={2}>Total {nombreAgr || titulo} · {vista.length} fila(s)</th>
                  <th className="num">{tot.qq ? tot.qq.toFixed(2) : "—"}</th><th /><th className="num">{n(tot.bruto)}</th>
                  <th className="num">{tot.flete ? neg(tot.flete) : "—"}</th><th className="num">{tot.cosecha ? neg(tot.cosecha) : "—"}</th><th className="num">{tot.bascula ? neg(tot.bascula) : "—"}</th>
                  <th className="num">{tot.fomento ? neg(tot.fomento) : "—"}</th><th className="num">{tot.anticipos ? neg(tot.anticipos) : "—"}</th><th className="num">{tot.otros ? neg(tot.otros) : "—"}</th>
                  <th className="num mz__neto">{money(tot.neto)}</th>
                  {tot.abonos.map((v, i) => <th key={i} className="num">{n(v)}</th>)}
                  <th className="num">{n(tot.otrosAb)}</th><th className="num mz__saldo">{money(tot.saldo)}</th>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
      {pagando && (
        <PagarFilaModal fila={pagando} detalle={detalleDe(pagando)} cajaAbierta={cajaAbierta ?? null} avisar={avisar}
          onCerrar={() => setPagando(null)} imprimir={imprimirFila}
          onVerTodo={onVerDetalle ? () => { const nombre = pagando.agricultor; setPagando(null); onVerDetalle(nombre); } : undefined}
          onPagado={recargarTodo} />
      )}
      {editando && (
        <EditarRubrosModal fila={editando} detalle={detalleDe(editando)} esMatriz={esMatriz} avisar={avisar}
          onCerrar={() => setEditando(null)} onGuardado={recargarTodo} />
      )}
    </div>
  );
}

const medioInicial = (caja: { tipo: string } | null): "EFECTIVO" | "BANCO" => (caja?.tipo === "BANCO" ? "BANCO" : "EFECTIVO");

/** 💵 Pagar / abonar UNA fila (liquidación o deuda) desde la caja o el banco, y 🖨️ imprimir con el saldo que queda. */
function PagarFilaModal({ fila: f, detalle, cajaAbierta, avisar, onCerrar, imprimir, onVerTodo, onPagado }: {
  fila: Fila; detalle: string; cajaAbierta: { id: string; tipo: string } | null;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void; onCerrar: () => void;
  imprimir?: (f: { id: string; liquidation_id: string | null; agricultor: string }) => Promise<void> | void;
  onVerTodo?: () => void; onPagado: () => Promise<void>;
}) {
  const [monto, setMonto] = useState("");
  const [medio, setMedio] = useState<"EFECTIVO" | "BANCO">(medioInicial(cajaAbierta));
  const [comentario, setComentario] = useState("");
  const [imprimirAl, setImprimirAl] = useState(true);
  const [ocupado, setOcupado] = useState(false);
  const valor = r2(Number(monto) || 0);
  const queda = r2(Math.max(0, f.saldo - valor));
  const abonos = [
    ...f.abonos.slice(0, ABONOS).map((a, i) => ({ t: `Abono ${i + 1}`, a })),
    ...f.abonos.slice(ABONOS).map((a) => ({ t: "Otro abono", a }))
  ];

  async function guardar() {
    if (!cajaAbierta) { avisar("Abre una caja para poder pagar o abonar.", "error"); return; }
    if (!(valor > 0)) { avisar("Escribe cuánto se le paga o abona.", "error"); return; }
    if (valor > f.saldo + 0.005) { avisar(`El abono pasa del saldo (${money(f.saldo)}).`, "error"); return; }
    setOcupado(true);
    try {
      await apiPost("/cash/payables/pay-group", {
        payable_ids: [f.id], cash_register_id: cajaAbierta.id, amount: valor, medio_pago: medio,
        comentario: comentario.trim() || undefined
      });
      avisar(`${queda <= 0.005 ? "Pagado completo" : `Abono de ${money(valor)} registrado · quedan ${money(queda)}`}${medio === "BANCO" ? " (🏦 banco)" : ""}`, "success");
      await onPagado();
      if (imprimirAl && imprimir) {
        await Promise.resolve(imprimir(f)).catch((e) => avisar(e instanceof Error ? e.message : "No se pudo imprimir", "error"));
      }
      onCerrar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo registrar el pago", "error");
    } finally { setOcupado(false); }
  }

  return (
    <div className="modalOverlay" role="dialog" aria-modal="true" aria-label={`Pagar o abonar a ${f.agricultor}`} onClick={ocupado ? undefined : onCerrar}>
      <div className="modalCard formPanel mzModal" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>💵 {f.saldo > 0.005 ? "Pagar / abonar" : "Abonos"} · {f.agricultor}</h3>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>{dia(f.fecha)} · {detalle}{f.liquidation_number ? ` · ${f.liquidation_number}` : ""}</p>
        <div className="mzModal__resumen">
          <span><small>Neto a pagar</small><strong>{money(f.neto)}</strong></span>
          <span><small>Abonado</small><strong>{money(r2(f.monto - f.saldo))}</strong></span>
          <span className={f.saldo > 0.005 ? "is-debe" : "is-ok"}><small>Saldo</small><strong>{f.saldo > 0.005 ? money(f.saldo) : "✓ Pagado"}</strong></span>
        </div>
        {(abonos.length > 0 || f.otros_abonos > 0.005) && (
          <ul className="mzModal__abonos">
            {abonos.map(({ t, a }, i) => <li key={i}><b>{t}</b> · {dia(a.fecha)} · {money(a.monto)} · {a.medio === "BANCO" ? "banco" : "efectivo"}</li>)}
            {f.otros_abonos > 0.005 && <li><b>Otros abonos</b> · {money(f.otros_abonos)} sin caja (anticipo aplicado, cruce o saldado a mano)</li>}
          </ul>
        )}
        {f.saldo > 0.005 && (
          <>
            <div className="mzModal__fila">
              <label><span>Monto ($)</span>
                <input type="number" min="0" step="0.01" inputMode="decimal" value={monto} placeholder="0.00" autoFocus
                  onChange={(e) => setMonto(e.target.value)} />
              </label>
              <button type="button" className="btnSecondary" onClick={() => setMonto(f.saldo.toFixed(2))}>Todo ({money(f.saldo)})</button>
              <div className="mz__seg" role="group" aria-label="Origen del pago">
                <button type="button" className={medio === "EFECTIVO" ? "is-on" : ""} onClick={() => setMedio("EFECTIVO")}>💵 Caja</button>
                <button type="button" className={medio === "BANCO" ? "is-on" : ""} onClick={() => setMedio("BANCO")}>🏦 Banco</button>
              </div>
            </div>
            <label><span>Comentario (opcional)</span>
              <input type="text" maxLength={200} value={comentario} placeholder="p. ej. abono por transferencia" onChange={(e) => setComentario(e.target.value)} />
            </label>
            {valor > 0.005 && (
              <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                {valor > f.saldo + 0.005 ? `⚠️ Pasa del saldo (${money(f.saldo)}).` : queda <= 0.005 ? "Queda pagado completo." : `Después del abono le quedan ${money(queda)}.`}
              </p>
            )}
            {imprimir && (
              <label className="mzModal__check"><input type="checkbox" checked={imprimirAl} onChange={(e) => setImprimirAl(e.target.checked)} /> 🖨️ Imprimir el recibo con el saldo que queda</label>
            )}
            {!cajaAbierta && <div className="alertBox">Abre una caja para poder pagar o abonar.</div>}
          </>
        )}
        <div className="mzModal__botones">
          {f.saldo > 0.005 && (
            <button type="button" className="primary" disabled={ocupado || !cajaAbierta || !(valor > 0)} onClick={() => { void guardar(); }}>
              {ocupado ? "Guardando…" : valor > 0 && valor >= f.saldo - 0.005 ? "💵 Pagar todo" : "💵 Guardar abono"}
            </button>
          )}
          {imprimir && (
            <button type="button" className="btnSecondary" disabled={ocupado}
              onClick={() => { Promise.resolve(imprimir(f)).catch((e) => avisar(e instanceof Error ? e.message : "No se pudo imprimir", "error")); }}>
              🖨️ Imprimir ahora
            </button>
          )}
          {onVerTodo && <button type="button" className="btnGhost" disabled={ocupado} onClick={onVerTodo}>📄 Estado de cuenta completo</button>}
          <button type="button" className="btnGhost" disabled={ocupado} onClick={onCerrar}>Cerrar</button>
        </div>
      </div>
    </div>
  );
}

type Destino = "transporte" | "tercero" | "ninguno";
type Clave = "flete" | "cosecha" | "bascula" | "fomento" | "anticipos" | "otros";

/** ✏️ Editar los rubros de una liquidación: el servidor recalcula neto y saldo y ajusta cada cruce. */
function EditarRubrosModal({ fila: f, detalle, esMatriz, avisar, onCerrar, onGuardado }: {
  fila: Fila; detalle: string; esMatriz: boolean;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void; onCerrar: () => void; onGuardado: () => Promise<void>;
}) {
  const ini: Record<Clave, number> = { flete: f.flete, cosecha: f.cosecha, bascula: f.bascula, fomento: f.fomento, anticipos: f.anticipos, otros: otrosDe(f) };
  const [v, setV] = useState<Record<Clave, string>>(() => {
    const out = {} as Record<Clave, string>;
    for (const k of Object.keys(ini) as Clave[]) out[k] = Math.abs(ini[k]) > 0.004 ? r2(ini[k]).toFixed(2) : "";
    return out;
  });
  const [fleteDest, setFleteDest] = useState<Destino>("transporte");
  const [fletePrest, setFletePrest] = useState("");
  const [cosechaDest, setCosechaDest] = useState<Destino>("transporte");
  const [cosechaPrest, setCosechaPrest] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const num = (k: Clave) => r2(Number(v[k]) || 0);
  const cambio = (k: Clave) => Math.abs(num(k) - r2(ini[k])) > 0.004;
  const bruto = r2(f.bruto ?? 0);
  const desc = r2(num("flete") + num("cosecha") + num("bascula") + num("fomento") + num("anticipos") + num("otros"));
  const neto = r2(bruto - desc);
  const abonado = r2(Math.max(0, f.monto - f.saldo));
  const saldo = r2(Math.max(0, neto - abonado));
  const fl = rubroFlete(f), co = rubroCosecha(f), ba = rubroBascula(f, esMatriz);
  const pideDestFlete = !fl.conCuenta && ini.flete <= 0.004 && num("flete") > 0.004;
  const pideDestCosecha = !co.conCuenta && ini.cosecha <= 0.004 && num("cosecha") > 0.004;
  const hayCambio = (Object.keys(ini) as Clave[]).some(cambio);
  const nota = (r: Rubro, k: Clave) => {
    if (!r.conCuenta) return r.destino || "Solo se descuenta";
    const cobrado = r2(r.monto - r.falta);
    return `Se le debe a ${r.destino}${cobrado > 0.005 ? ` · ya cobró ${money(cobrado)} (no baja de eso)` : ""}${cambio(k) ? " · se ajusta su cuenta" : ""}`;
  };

  async function guardar() {
    if (neto < -0.005) { avisar(`Los descuentos (${money(desc)}) pasan del bruto (${money(bruto)}).`, "error"); return; }
    if (neto < abonado - 0.005) { avisar(`Ya se le abonaron ${money(abonado)}: el neto no puede quedar en ${money(neto)}. Reversa el abono primero.`, "error"); return; }
    setOcupado(true);
    try {
      const r = await apiPut<{ neto: number; saldo: number; fomento_no_aplicado: number }>(`/liquidations/${f.liquidation_id}/rubros`, {
        flete: num("flete"), cosecha: num("cosecha"), bascula: num("bascula"), fomento: num("fomento"), anticipos: num("anticipos"), otros: num("otros"),
        ...(pideDestFlete ? { flete_destino: fleteDest, flete_prestador: fletePrest.trim() || undefined } : {}),
        ...(pideDestCosecha ? { cosecha_destino: cosechaDest, cosecha_prestador: cosechaPrest.trim() || undefined } : {})
      });
      avisar(`Liquidación corregida · neto ${money(r.neto)} · saldo ${money(r.saldo)}`, "success");
      if (r.fomento_no_aplicado > 0.005) avisar(`El fomento debía menos: ${money(r.fomento_no_aplicado)} no se descontaron y quedaron en el neto.`, "warn");
      await onGuardado();
      onCerrar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo corregir la liquidación", "error");
    } finally { setOcupado(false); }
  }

  const campo = (k: Clave, titulo: string, ayuda?: string) => (
    <label className="mzEdit__campo">
      <span>{titulo}{cambio(k) && <small className="mzEdit__antes"> · antes {money(ini[k])}</small>}</span>
      <input type="number" min="0" step="0.01" inputMode="decimal" value={v[k]} placeholder="0.00"
        onChange={(e) => setV({ ...v, [k]: e.target.value })} />
      {ayuda && <small className="muted">{ayuda}</small>}
    </label>
  );
  const destino = (valor: Destino, set: (d: Destino) => void, prest: string, setPrest: (x: string) => void, afuera: string) => (
    <label className="mzEdit__campo mzEdit__destino">
      <span>¿A quién se le debe?</span>
      <select value={valor} onChange={(e) => set(e.target.value as Destino)}>
        <option value="transporte">🚚 Transporte y Cosechadora</option>
        <option value="tercero">{afuera}</option>
        <option value="ninguno">Solo descontar</option>
      </select>
      {valor === "tercero" && <input type="text" maxLength={120} value={prest} placeholder="Nombre (opcional)" onChange={(e) => setPrest(e.target.value)} />}
    </label>
  );

  return (
    <div className="modalOverlay" role="dialog" aria-modal="true" aria-label={`Editar liquidación de ${f.agricultor}`} onClick={ocupado ? undefined : onCerrar}>
      <div className="modalCard formPanel mzModal mzEdit" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>✏️ Editar liquidación · {f.agricultor}</h3>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          {dia(f.fecha)} · {detalle}{f.liquidation_number ? ` · ${f.liquidation_number}` : ""} · {f.qq ? `${f.qq.toFixed(2)} QQ × ${money(f.precio_qq ?? 0)} = ` : ""}bruto {money(bruto)}
        </p>
        <div className="mzEdit__grid">
          {campo("flete", "Flete", pideDestFlete ? "Nuevo: elija abajo a quién se le debe" : nota(fl, "flete"))}
          {pideDestFlete && destino(fleteDest, setFleteDest, fletePrest, setFletePrest, "🚛 Chofer de afuera")}
          {campo("cosecha", "Cosechadora", pideDestCosecha ? "Nuevo: elija abajo a quién se le debe" : nota(co, "cosecha"))}
          {pideDestCosecha && destino(cosechaDest, setCosechaDest, cosechaPrest, setCosechaPrest, "🌾 Cosechadora de afuera")}
          {campo("bascula", "Báscula", ba.conCuenta ? nota(ba, "bascula") : esMatriz ? "Queda en la Matriz" : "Se cruza con la Matriz")}
          {campo("fomento", "Fomento", "Se vuelve a abonar a sus fomentos con la fecha de la liquidación")}
          {campo("anticipos", "Anticipos", "Se devuelve o se aplica la diferencia a sus anticipos")}
          {campo("otros", "Otros descuentos")}
        </div>
        <div className="mzModal__resumen">
          <span><small>Descuentos</small><strong>−{money(desc)}</strong></span>
          <span><small>Neto a pagar</small><strong>{money(neto)}</strong>{Math.abs(neto - f.neto) > 0.004 && <small className="mzEdit__antes">antes {money(f.neto)}</small>}</span>
          <span><small>Abonado</small><strong>{money(abonado)}</strong></span>
          <span className={saldo > 0.005 ? "is-debe" : "is-ok"}><small>Saldo</small><strong>{money(saldo)}</strong></span>
        </div>
        {neto < -0.005 && <div className="alertBox">Los descuentos pasan del bruto.</div>}
        {neto >= -0.005 && neto < abonado - 0.005 && <div className="alertBox">Ya se le abonaron {money(abonado)}: el neto no puede bajar de eso.</div>}
        <div className="mzModal__botones">
          <button type="button" className="primary" disabled={ocupado || !hayCambio || neto < abonado - 0.005 || neto < -0.005} onClick={() => { void guardar(); }}>
            {ocupado ? "Guardando…" : "💾 Guardar cambios"}
          </button>
          <button type="button" className="btnGhost" disabled={ocupado} onClick={onCerrar}>Cancelar</button>
        </div>
      </div>
    </div>
  );
}

