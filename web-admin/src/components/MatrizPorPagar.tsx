import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost, apiPut } from "../api";
import { hoyLocal, money } from "../format";
import { htmlLiquidacionAgricultor } from "./hojaAgricultor";

// 📊 MATRIZ MENSUAL DE CUENTAS POR PAGAR A AGRICULTORES (pedido del dueño 2026-11-12: «como mi Excel, mes a mes»;
// 2026-11-26: pestañas por mes como las hojas del Excel, orden por lote, tipo de operación y a quién se le debe el flete,
// la cosechadora y la báscula). Una fila por liquidación o deuda del mes: QQ, precio, descuentos, neto, abonos y saldo.
// Los cálculos de neto, abonos y saldo son los de la cuenta por pagar. 2026-12-02: cada fila se puede pagar/abonar (con
// impresión del recibo con el saldo que queda) y, con la clave para corregir, editar sus rubros (el servidor recalcula
// neto y saldo y ajusta los cruces con Transporte, la Matriz, fomentos y anticipos).

type Abono = { fecha: string; monto: number; medio: string; detalle: string | null; movimiento_id?: string; solo?: boolean };
/** ✏️ Lo que se está escribiendo en una fila (2026-12-02: descuentos y abonos editables en la misma tabla). */
type Borrador = { r: Partial<Record<Clave, string>>; ab: Record<number, string> };
type Fila = {
  id: string; fecha: string; farmer_id: string; agricultor: string; reference_type: string | null; description: string | null;
  monto: number; saldo: number; estado: string; liquidation_number: string | null; tipo_cascara: string | null; lot_code: string | null;
  operation_type: string | null; liquidation_id: string | null;
  qq: number | null; precio_qq: number | null; bruto: number | null; flete: number; cosecha: number; bascula: number; fomento: number;
  anticipos: number; otros_descuentos: number; neto: number; abonos: Abono[]; abonado_caja: number; otros_abonos: number;
  flete_tr: number; flete_tr_saldo: number; cosecha_tr: number; cosecha_tr_saldo: number;
  flete_3: number; flete_3_saldo: number; cosecha_3: number; cosecha_3_saldo: number; bascula_mz: number; bascula_mz_saldo: number;
  /** Lo «abonado» que traía la fila del Excel (deuda cargada como saldo inicial): va dentro de «otros abonos». */
  abonado_excel?: number;
};
/** Datos del negocio para la hoja de liquidación del agricultor. */
type Negocio = { nombre: string; ruc?: string | null; telefono?: string | null; pie?: string | null };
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
/** Deuda cargada del Excel (saldo inicial) con su QQ × precio: sus descuentos se ponen a mano (2026-12-03). */
const esExcel = (f: Fila) => !f.liquidation_id && f.reference_type === "saldo_inicial" && f.bruto != null;
/** Fila con descuentos editables: una liquidación o una deuda del Excel. */
const conRubros = (f: Fila) => (!!f.liquidation_id && f.bruto != null) || esExcel(f);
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

export function MatrizPorPagar({ activoId, esMatriz = false, avisar, onVerDetalle, recarga, cajaAbierta, puedeCorregir = false, imprimirFila, onCambio, otrosPagadores = [],
  negocio, socioCorto, imprimirHtml }: {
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
  /** 🧾 Hoja única del agricultor (todos sus lotes pendientes): datos del negocio, socio y cómo imprimir el HTML. */
  negocio?: Negocio;
  socioCorto?: string;
  imprimirHtml?: (html: string) => void;
  /** 🤝 Socios que pueden pagar una parte (la Matriz u otro socio): para el pago en dos partes. */
  otrosPagadores?: Array<{ id: string; name: string }>;
}) {
  const actual = hoyLocal().slice(0, 7);
  const [meses, setMeses] = useState<Mes[]>([]);
  const [mes, setMes] = useState(actual);
  const [filas, setFilas] = useState<Fila[] | null>(null);
  const [agricultor, setAgricultor] = useState("");
  const [tipo, setTipo] = useState("");
  // 👁 Por defecto solo lo que se debe (dueño 2026-12-04): los pagados se ven con «Pagados» o «Todos».
  const [estado, setEstado] = useState<"" | "debe" | "pagado">("debe");
  const [abierta, setAbierta] = useState<string | null>(null);
  const [pagando, setPagando] = useState<Fila | null>(null);
  const [editando, setEditando] = useState<{ fila: Fila; inicial?: Partial<Record<Clave, number>> } | null>(null);
  // ✏️ Edición directa en la tabla (con la clave para corregir): borradores por fila, sin guardar todavía.
  const [borr, setBorr] = useState<Record<string, Borrador>>({});
  const [guardandoFila, setGuardandoFila] = useState<string | null>(null);
  const [medioNuevo, setMedioNuevo] = useState<Record<string, "EFECTIVO" | "BANCO">>({});
  // 🧾 Liquidación única del agricultor (todos sus lotes pendientes): se paga y se imprime junta.
  const [liquidando, setLiquidando] = useState<{ farmerId: string; agricultor: string } | null>(null);
  const hojaUnica = !!imprimirHtml && !!negocio;
  /** Imprime la hoja con todos los lotes dados (los pendientes del agricultor, o los que entraron en un pago). */
  const imprimirLotes = useCallback((agricultorNombre: string, lotes: Fila[]) => {
    if (!imprimirHtml || !negocio) return;
    if (!lotes.length) { avisar(`${agricultorNombre} no tiene lotes por pagar.`, "warn"); return; }
    imprimirHtml(htmlLiquidacionAgricultor({ agricultor: agricultorNombre, lotes, negocio, socioCorto }));
  }, [imprimirHtml, negocio, socioCorto, avisar]);
  const imprimirPendientes = useCallback(async (farmerId: string, agricultorNombre: string) => {
    try { imprimirLotes(agricultorNombre, await apiGet<Fila[]>(`/cash/payables/matriz-agricultor?farmer_id=${farmerId}`)); }
    catch (e) { avisar(e instanceof Error ? e.message : "No se pudo armar la liquidación", "error"); }
  }, [imprimirLotes, avisar]);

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
  useEffect(() => { setAgricultor(""); setTipo(""); setEstado("debe"); setAbierta(null); }, [activoId]);
  useEffect(() => { setBorr({}); }, [activoId, mes]);

  // ── Valores de la fila con lo que se está escribiendo (vivo: neto, saldo, totales e indicadores) ──
  const iniRubros = (f: Fila): Record<Clave, number> => ({ flete: f.flete, cosecha: f.cosecha, bascula: f.bascula, fomento: f.fomento, anticipos: f.anticipos, otros: otrosDe(f) });
  const rub = (f: Fila, k: Clave) => { const t = borr[f.id]?.r[k]; return t !== undefined ? r2(Number(t) || 0) : r2(iniRubros(f)[k]); };
  const abo = (f: Fila, i: number) => { const t = borr[f.id]?.ab[i]; return t !== undefined ? r2(Number(t) || 0) : r2(Number(f.abonos[i]?.monto ?? 0)); };
  const CLAVES: Clave[] = ["flete", "cosecha", "bascula", "fomento", "anticipos", "otros"];
  const calc = (f: Fila) => {
    const desc = r2(CLAVES.reduce((t, k) => t + rub(f, k), 0));
    // Liquidación: bruto − descuentos. Deuda del Excel: su neto baja (o sube) lo que cambien los descuentos.
    const neto = f.liquidation_id && f.bruto != null ? r2(Number(f.bruto) - desc)
      : esExcel(f) ? r2(f.neto - (desc - r2(CLAVES.reduce((t, k) => t + r2(iniRubros(f)[k]), 0)))) : f.neto;
    const difAb = r2(Array.from({ length: ABONOS }, (_, i) => abo(f, i) - Number(f.abonos[i]?.monto ?? 0)).reduce((t, x) => t + x, 0));
    // Lo abonado: aquí (caja, banco, cruces) y, en una deuda del Excel, lo que ya traía abonado allá.
    const abonado = r2(f.monto - f.saldo + (f.abonado_excel ?? 0) + difAb);
    const netoBase = conRubros(f) ? neto : f.monto;
    return { neto, saldo: r2(netoBase - abonado), abonadoCaja: r2(f.abonado_caja + difAb), difAb };
  };
  const sucia = (f: Fila) => {
    const b = borr[f.id];
    if (!b) return false;
    return CLAVES.some((k) => b.r[k] !== undefined && Math.abs(rub(f, k) - r2(iniRubros(f)[k])) > 0.004)
      || Object.keys(b.ab).some((i) => Math.abs(abo(f, Number(i)) - Number(f.abonos[Number(i)]?.monto ?? 0)) > 0.004);
  };
  const escribir = (f: Fila, cambio: (b: Borrador) => Borrador) =>
    setBorr((x) => ({ ...x, [f.id]: cambio(x[f.id] ?? { r: {}, ab: {} }) }));
  const descartar = (id: string) => setBorr((x) => { const y = { ...x }; delete y[id]; return y; });

  /** ✓ Guardar la fila: primero bajan los abonos, luego los descuentos y al final suben los abonos (o entra uno nuevo). */
  async function guardarFila(f: Fila) {
    const c = calc(f);
    if (c.neto < -0.005) { avisar(`Los descuentos pasan del bruto (${money(f.bruto ?? 0)}).`, "error"); return; }
    if (c.saldo < -0.005) { avisar(`Los abonos pasan del neto a pagar (${money(c.neto)}).`, "error"); return; }
    const ini = iniRubros(f);
    const cambioRubros = CLAVES.some((k) => Math.abs(rub(f, k) - r2(ini[k])) > 0.004);
    // Flete o cosechadora NUEVOS (sin cuenta): hay que decir a quién se le debe → se termina en la ventana de editar.
    const nuevoFlete = !rubroFlete(f).conCuenta && ini.flete <= 0.004 && rub(f, "flete") > 0.004;
    const nuevaCosecha = !rubroCosecha(f).conCuenta && ini.cosecha <= 0.004 && rub(f, "cosecha") > 0.004;
    if (cambioRubros && (nuevoFlete || nuevaCosecha)) {
      if (Object.keys(borr[f.id]?.ab ?? {}).length) { avisar("Primero guarda los abonos de esta fila y luego el flete o la cosechadora nuevos.", "warn"); return; }
      setEditando({ fila: f, inicial: Object.fromEntries(CLAVES.map((k) => [k, rub(f, k)])) as Record<Clave, number> });
      return;
    }
    const cambiosAb = Array.from({ length: ABONOS }, (_, i) => ({ i, a: f.abonos[i], antes: r2(Number(f.abonos[i]?.monto ?? 0)), ahora: abo(f, i) }))
      .filter((x) => Math.abs(x.ahora - x.antes) > 0.004);
    const nuevos = cambiosAb.filter((x) => !x.a);
    if (nuevos.length && !cajaAbierta) { avisar("Abre la caja para registrar el abono nuevo.", "error"); return; }
    setGuardandoFila(f.id);
    let noAplicado = 0;
    try {
      for (const x of cambiosAb.filter((y) => y.a && y.ahora < y.antes)) {
        await apiPost(`/cash/payables/${f.id}/corregir-abono`, { movimiento_id: x.a!.movimiento_id, monto: x.ahora });
      }
      if (cambioRubros && f.liquidation_id) {
        const r = await apiPut<{ fomento_no_aplicado?: number }>(`/liquidations/${f.liquidation_id}/rubros`, Object.fromEntries(CLAVES.map((k) => [k, rub(f, k)])));
        noAplicado = r2(r?.fomento_no_aplicado ?? 0);
      } else if (cambioRubros && esExcel(f)) {
        // Deuda del Excel: sin anticipos (esos van en las liquidaciones).
        const r = await apiPut<{ fomento_no_aplicado?: number }>(`/cash/payables/${f.id}/rubros`, Object.fromEntries(CLAVES.filter((k) => k !== "anticipos").map((k) => [k, rub(f, k)])));
        noAplicado = r2(r?.fomento_no_aplicado ?? 0);
      }
      for (const x of cambiosAb.filter((y) => y.a && y.ahora > y.antes)) {
        await apiPost(`/cash/payables/${f.id}/corregir-abono`, { movimiento_id: x.a!.movimiento_id, monto: x.ahora });
      }
      const totalNuevo = r2(nuevos.reduce((t, x) => t + x.ahora, 0));
      if (totalNuevo > 0.004 && cajaAbierta) {
        await apiPost("/cash/payables/pay-group", { payable_ids: [f.id], cash_register_id: cajaAbierta.id, amount: totalNuevo,
          medio_pago: medioNuevo[f.id] ?? medioInicial(cajaAbierta), comentario: "abono desde Por pagar · mes a mes" });
      }
      if (noAplicado > 0.004) avisar(`${f.agricultor}: guardado, pero el fomento debía menos: ${money(noAplicado)} no se descontaron y quedaron en el neto.`, "warn");
      else avisar(`${f.agricultor}: guardado · neto ${money(c.neto)} · saldo ${money(Math.max(0, c.saldo))}`, "success");
      descartar(f.id);
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo guardar la fila", "error");
      descartar(f.id);
    } finally {
      setGuardandoFila(null);
      await recargarTodo();
    }
  }

  // «Liq 1, Liq 2…»: en el orden del mes (por lote y fecha, como llega del servidor).
  const numeroLiq = useMemo(() => {
    const m = new Map<string, number>();
    let i = 0;
    for (const f of filas ?? []) if (f.liquidation_id) m.set(f.id, ++i);
    return m;
  }, [filas]);
  const detalleDe = (f: Fila) => f.liquidation_id
    ? [`Liq ${numeroLiq.get(f.id) ?? ""}`, f.lot_code ? `lote ${numLote(f.lot_code)}` : "", f.tipo_cascara ? (f.tipo_cascara === "CORRIENTE" ? "corriente" : f.tipo_cascara) : ""].filter(Boolean).join(" · ")
    // Del Excel: el QQ × precio ya sale en sus columnas; queda «Por pagar de octubre, lista del Excel».
    : (f.description ?? "").replace(/^Saldo inicial al \d{2}\/\d{2}\/\d{4} · /, "").replace(/^Deuda manual · /, "")
        .replace(/ · \d+(?:\.\d+)? QQ × \$.*$/, "").slice(0, 70) || "Deuda";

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
  const conteo = useMemo(() => {
    const base = (filas ?? []).filter((f) => (!agricultor || f.farmer_id === agricultor) && (!tipo || tipoDe(f) === tipo));
    const debe = base.filter((f) => f.saldo > 0.005).length;
    return { debe, pagado: base.length - debe, todos: base.length };
  }, [filas, agricultor, tipo]);
  const suma = (g: (f: Fila) => number) => r2(vista.reduce((s, f) => s + g(f), 0));
  const tot = {
    qq: suma((f) => f.qq ?? 0), bruto: suma((f) => f.bruto ?? 0), flete: suma((f) => rub(f, "flete")), cosecha: suma((f) => rub(f, "cosecha")), bascula: suma((f) => rub(f, "bascula")),
    fomento: suma((f) => rub(f, "fomento")), anticipos: suma((f) => rub(f, "anticipos")), otros: suma((f) => rub(f, "otros")), neto: suma((f) => calc(f).neto),
    abonos: Array.from({ length: ABONOS }, (_, i) => suma((f) => abo(f, i))),
    otrosAb: suma(otrosAbonosDe), abonado: suma((f) => calc(f).abonadoCaja), saldo: suma((f) => Math.max(0, calc(f).saldo)),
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

  /** Campo numérico de la tabla (descuento o abono). */
  const entrada = (f: Fila, valor: number, texto: string | undefined, poner: (t: string) => void, etiqueta: string, placeholder = "—") => (
    <input className="mz__in" type="number" inputMode="decimal" min="0" step="0.01"
      aria-label={`${etiqueta} de ${f.agricultor}`} disabled={guardandoFila === f.id}
      value={texto !== undefined ? texto : Math.abs(valor) > 0.004 ? r2(valor).toFixed(2) : ""} placeholder={placeholder}
      onChange={(e) => poner(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void guardarFila(f); } if (e.key === "Escape") descartar(f.id); }} />
  );
  const tdRubro = (f: Fila, k: Clave, r: Rubro | null, que: string) => {
    const t = borr[f.id]?.r[k];
    const cambiado = t !== undefined && Math.abs(rub(f, k) - r2(iniRubros(f)[k])) > 0.004;
    const clase = r ? (!r.conCuenta ? "is-casa" : r.falta > 0.005 ? "is-falta" : "is-listo") : "";
    const linea = r && Math.abs(r.monto) > 0.004 ? (!r.conCuenta ? (r.destino || "") : r.falta > 0.005 ? `${r.destino} · falta ${money(r.falta)}` : `${r.destino} ✓`) : "";
    return (
      <td className={`num mz__rubro mz__edit ${clase} ${cambiado ? "is-cambio" : ""}`} title={`${que}: escribe el valor y toca ✓ Guardar (o Enter)`}>
        {entrada(f, iniRubros(f)[k], t, (v) => escribir(f, (b) => ({ ...b, r: { ...b.r, [k]: v } })), que)}
        {linea && <small>{linea}</small>}
      </td>
    );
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
            onClick={() => { setMes(x.mes); setAbierta(null); setEstado("debe"); }}>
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
        {hojaUnica && nombreAgr && (
          <button type="button" className="primary mz__pagarAgr" onClick={() => setLiquidando({ farmerId: agricultor, agricultor: nombreAgr })}
            title="Todos sus lotes que se le deben (de cualquier mes) en una sola liquidación: pagar o abonar e imprimir">🧾 Liquidación de {nombreAgr}</button>
        )}
        {onVerDetalle && nombreAgr && (
          <button type="button" className={`${hojaUnica ? "btnSecondary" : "primary"} mz__pagarAgr`} onClick={() => onVerDetalle(nombreAgr)}>
            📄 {hojaUnica ? "Estado de cuenta de" : "Ver detalle y pagar a"} {nombreAgr}</button>
        )}
        <div className="mz__seg" role="group" aria-label="Tipo de operación">
          <button type="button" className={tipo === "" ? "is-on" : ""} onClick={() => setTipo("")}>Todo</button>
          {tipos.map((t) => <button key={t} type="button" className={tipo === t ? "is-on" : ""} onClick={() => setTipo(tipo === t ? "" : t)}>{t}</button>)}
        </div>
        <div className="mz__seg" role="group" aria-label="Estado">
          <button type="button" className={estado === "debe" ? "is-on" : ""} onClick={() => setEstado("debe")} title="Solo los que tienen saldo por pagar">Por pagar ({conteo.debe})</button>
          <button type="button" className={estado === "pagado" ? "is-on" : ""} onClick={() => setEstado("pagado")} title="Solo los ya pagados">✓ Pagados ({conteo.pagado})</button>
          <button type="button" className={estado === "" ? "is-on" : ""} onClick={() => setEstado("")} title="Pendientes y pagados">Todos ({conteo.todos})</button>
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
          {puedeCorregir
            ? <p className="mz__ayudaEdit">✏️ Escribe los descuentos y abonos en la misma tabla: el neto, el saldo y los totales cambian al momento. Toca <b>✓ Guardar</b> en la fila (o Enter) para que quede; <b>↩︎</b> deshace. Un abono en 0 se anula.</p>
            : <p className="mz__ayudaEdit is-candado">🔒 Para corregir descuentos y abonos aquí mismo, pon la <b>clave para corregir</b> (arriba de la pantalla).</p>}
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
                {vista.length === 0 && (
                  <tr><td colSpan={columnas} className="muted" style={{ textAlign: "center", padding: 14 }}>
                    {estado === "debe" && conteo.pagado > 0
                      ? <>✓ Todo está pagado en {titulo}. <button type="button" className="vdTarifaLink" onClick={() => setEstado("pagado")}>Ver los {conteo.pagado} pagado(s)</button></>
                      : <>Nada con esos filtros en {titulo}.</>}
                  </td></tr>
                )}
                {vista.map((f) => {
                  const fl = rubroFlete(f), co = rubroCosecha(f), ba = rubroBascula(f, esMatriz);
                  const abierto = abierta === f.id;
                  const editable = puedeCorregir && conRubros(f);
                  const c = calc(f);
                  const cambiada = sucia(f);
                  const hayNuevo = Object.keys(borr[f.id]?.ab ?? {}).some((i) => !f.abonos[Number(i)] && abo(f, Number(i)) > 0.004);
                  return (
                    <Fragment key={f.id}>
                      <tr className={`${f.saldo > 0.005 ? "" : "is-pagada"} ${abierto ? "is-abierta" : ""} ${cambiada ? "is-cambiada" : ""}`}>
                        <td>{dia(f.fecha)}</td>
                        <td>
                          <button type="button" className="mz__nombre" aria-expanded={abierto} title={`${detalleDe(f)} · ${tipoDe(f)} — toque para ver el detalle`}
                            onClick={() => setAbierta(abierto ? null : f.id)}>{f.agricultor} <span aria-hidden="true">{abierto ? "▾" : "▸"}</span></button>
                          <span className="mz__accionesFila">
                            {cambiada && (
                              <>
                                <button type="button" className="primary mz__pagarFila mz__guardar" disabled={guardandoFila === f.id} onClick={() => { void guardarFila(f); }}
                                  title="Guardar los descuentos y abonos de esta fila">{guardandoFila === f.id ? "Guardando…" : "✓ Guardar"}</button>
                                <button type="button" className="btnGhost mz__pagarFila" disabled={guardandoFila === f.id} onClick={() => descartar(f.id)} title="Deshacer lo escrito en esta fila">↩︎</button>
                                {hayNuevo && (
                                  <select className="mz__medio" aria-label="Medio del abono nuevo" value={medioNuevo[f.id] ?? medioInicial(cajaAbierta ?? null)}
                                    onChange={(e) => setMedioNuevo((x) => ({ ...x, [f.id]: e.target.value as "EFECTIVO" | "BANCO" }))}>
                                    <option value="EFECTIVO">💵 Caja</option><option value="BANCO">🏦 Banco</option>
                                  </select>
                                )}
                              </>
                            )}
                            {f.saldo > 0.005
                              ? <button type="button" className="primary mz__ico" aria-label={`Pagar o abonar a ${f.agricultor}`} onClick={() => (hojaUnica ? setLiquidando({ farmerId: f.farmer_id, agricultor: f.agricultor }) : setPagando(f))}
                                  title={hojaUnica ? `Pagar / abonar · liquidación de ${f.agricultor}: todos sus lotes pendientes juntos, e imprimir` : `Pagar / abonar esta fila de ${f.agricultor} e imprimir con el saldo que queda`}>💵</button>
                              : <button type="button" className="btnGhost mz__ico" aria-label={`Historial de ${f.agricultor}`} onClick={() => setPagando(f)} title={`Historial: abonos e impresión de ${f.agricultor}`}>📒</button>}
                            {hojaUnica && f.saldo > 0.005 ? (
                              <button type="button" className="btnGhost mz__ico" aria-label={`Imprimir la liquidación de ${f.agricultor}`} onClick={() => { void imprimirPendientes(f.farmer_id, f.agricultor); }}
                                title={`Imprimir la liquidación de ${f.agricultor} con TODOS sus lotes pendientes`}>🖨️</button>
                            ) : imprimirFila && (
                              <button type="button" className="btnGhost mz__ico" aria-label={`Imprimir la hoja de ${f.agricultor}`} onClick={() => { void imprimirFila(f); }} title={`Imprimir la hoja de ${f.agricultor} con su saldo`}>🖨️</button>
                            )}
                            {puedeCorregir && (f.liquidation_id || esExcel(f)) && (
                              <button type="button" className="btnGhost mz__ico" aria-label={`Editar a ${f.agricultor}`} onClick={() => setEditando({ fila: f })} title="Editar en ventana (para elegir a quién se le debe un flete o cosechadora nuevos)">✏️</button>
                            )}
                          </span>
                        </td>
                        <td className="num">{puedeCorregir && esExcel(f) && (f.qq ?? 0) > 0
                          ? <button type="button" className="btnGhost" style={{ padding: "2px 6px" }} onClick={() => setEditando({ fila: f })} title="Cambiar el peso (QQ): recalcula bruto, neto y saldo">{(f.qq ?? 0).toFixed(2)} ✏️</button>
                          : f.qq ? f.qq.toFixed(2) : "—"}</td>
                        <td className="num">{puedeCorregir && (f.liquidation_id || esExcel(f)) && (f.qq ?? 0) > 0
                          ? <button type="button" className="btnGhost" style={{ padding: "2px 6px" }} onClick={() => setEditando({ fila: f })} title="Cambiar el precio por QQ (recalcula bruto, neto y saldo)">{f.precio_qq ? money(f.precio_qq) : "—"} ✏️</button>
                          : f.precio_qq ? money(f.precio_qq) : "—"}</td>
                        <td className="num">{n(f.bruto)}</td>
                        {editable ? <>{tdRubro(f, "flete", fl, "Flete")}{tdRubro(f, "cosecha", co, "Cosechadora")}{tdRubro(f, "bascula", ba, "Báscula")}
                          {tdRubro(f, "fomento", null, "Fomento")}
                          {esExcel(f) ? <td className="num" title="Las deudas del Excel no llevan anticipos (esos se descuentan en una liquidación)">—</td> : tdRubro(f, "anticipos", null, "Anticipos")}
                          {tdRubro(f, "otros", null, "Otros")}</> : <>
                          {celdaRubro(fl, "Flete")}{celdaRubro(co, "Cosechadora")}{celdaRubro(ba, "Báscula")}
                          <td className="num">{Math.abs(f.fomento) > 0.004 ? neg(f.fomento) : "—"}</td>
                          <td className="num">{Math.abs(f.anticipos) > 0.004 ? neg(f.anticipos) : "—"}</td>
                          <td className="num">{otrosDe(f) > 0.004 ? neg(otrosDe(f)) : "—"}</td></>}
                        <td className={`num mz__neto ${Math.abs(c.neto - f.neto) > 0.004 ? "is-cambio" : ""}`}>{money(c.neto)}{Math.abs(c.neto - f.neto) > 0.004 && <small>antes {money(f.neto)}</small>}</td>
                        {Array.from({ length: ABONOS }, (_, i) => {
                          const a = f.abonos[i];
                          const t = borr[f.id]?.ab[i];
                          const cambiado = t !== undefined && Math.abs(abo(f, i) - Number(a?.monto ?? 0)) > 0.004;
                          // Con la clave: un abono propio de esta fila se corrige aquí; el siguiente vacío es un abono nuevo.
                          const corregible = puedeCorregir && !!a && !!a.movimiento_id && a.solo !== false;
                          const nuevo = puedeCorregir && !a && i === f.abonos.length && (f.saldo > 0.005 || t !== undefined);
                          if (corregible || nuevo) {
                            return (
                              <td key={i} className={`num mz__abono mz__edit ${cambiado ? "is-cambio" : ""}`} title={a ? `${a.detalle ?? ""} · cambia el monto y toca ✓ Guardar (0 = anular el abono)` : "Abono nuevo: escribe el monto y toca ✓ Guardar"}>
                                {entrada(f, Number(a?.monto ?? 0), t, (v) => escribir(f, (b) => ({ ...b, ab: { ...b.ab, [i]: v } })), `Abono ${i + 1}`, a ? "0.00" : "nuevo")}
                                {a ? <small>{dia(a.fecha)} · {a.medio === "BANCO" ? "banco" : "efectivo"}</small> : cambiado ? <small>sale de {(medioNuevo[f.id] ?? medioInicial(cajaAbierta ?? null)) === "BANCO" ? "banco" : "caja"} hoy</small> : null}
                              </td>
                            );
                          }
                          return <td key={i} className="num mz__abono" title={a ? `${a.detalle ?? ""}${puedeCorregir && a.solo === false ? " · pagó varias cuentas a la vez: se corrige en Caja" : ""}` : ""}>{a ? <>{money(a.monto)}<small>{dia(a.fecha)} · {a.medio === "BANCO" ? "banco" : "efectivo"}</small></> : "—"}</td>;
                        })}
                        <td className="num" title="Abonos desde el 4.º y lo que bajó sin caja: anticipo aplicado, cruce o saldado a mano">{n(otrosAbonosDe(f))}</td>
                        <td className={`num mz__saldo ${cambiada ? "is-cambio" : ""}`}>{c.saldo < -0.005 ? <span className="mz__malo">pasa por {money(-c.saldo)}</span> : c.saldo > 0.005 ? money(c.saldo) : <span className="mz__ok">✓ Pagado</span>}</td>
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
        <EditarRubrosModal fila={editando.fila} inicial={editando.inicial} detalle={detalleDe(editando.fila)} esMatriz={esMatriz} avisar={avisar}
          onCerrar={() => setEditando(null)} onGuardado={async () => { descartar(editando.fila.id); await recargarTodo(); }} />
      )}
      {liquidando && (
        <PagarAgricultorModal farmerId={liquidando.farmerId} agricultor={liquidando.agricultor} cajaAbierta={cajaAbierta ?? null} avisar={avisar}
          otrosPagadores={otrosPagadores} puedeCorregir={puedeCorregir}
          onCerrar={() => setLiquidando(null)} onPagado={recargarTodo}
          imprimir={hojaUnica ? (lotes) => imprimirLotes(liquidando.agricultor, lotes) : undefined}
          onVerTodo={onVerDetalle ? () => { const nombre = liquidando.agricultor; setLiquidando(null); onVerDetalle(nombre); } : undefined} />
      )}
    </div>
  );
}

/** 🧾 Liquidación del agricultor: TODOS sus lotes pendientes (de cualquier mes) en una sola hoja; se paga o abona de una
 *  vez (del lote más viejo al más nuevo, igual que el servidor) y se imprime con el saldo que queda. */
function PagarAgricultorModal({ farmerId, agricultor, cajaAbierta, avisar, onCerrar, onPagado, imprimir, onVerTodo, otrosPagadores = [], puedeCorregir = false }: {
  farmerId: string; agricultor: string; cajaAbierta: { id: string; tipo: string } | null;
  otrosPagadores?: Array<{ id: string; name: string }>; puedeCorregir?: boolean;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void; onCerrar: () => void; onPagado: () => Promise<void>;
  imprimir?: (lotes: Fila[]) => void; onVerTodo?: () => void;
}) {
  const [lotes, setLotes] = useState<Fila[] | null>(null);
  const [fuera, setFuera] = useState<Set<string>>(new Set());
  const [monto, setMonto] = useState("");
  const [medio, setMedio] = useState<"EFECTIVO" | "BANCO">(medioInicial(cajaAbierta));
  const [comentario, setComentario] = useState("");
  const [imprimirAl, setImprimirAl] = useState(true);
  const [ocupado, setOcupado] = useState(false);
  // 🧾 «Ya estaba pagado»: baja la deuda sin mover ninguna caja (pagos de antes que no se anotaron).
  const [yaPagado, setYaPagado] = useState(false);
  // 🤝 Pago en dos partes: otra parte la pagó otro socio (p. ej. la Matriz transfirió una parte).
  const [conOtro, setConOtro] = useState(false);
  const [otroId, setOtroId] = useState(otrosPagadores[0]?.id ?? "");
  const [otroMonto, setOtroMonto] = useState("");
  const [otroMedio, setOtroMedio] = useState<"EFECTIVO" | "BANCO">("BANCO");
  useEffect(() => {
    let vivo = true;
    apiGet<Fila[]>(`/cash/payables/matriz-agricultor?farmer_id=${farmerId}`)
      .then((x) => { if (vivo) setLotes(x); })
      .catch((e) => { if (vivo) { setLotes([]); avisar(e instanceof Error ? e.message : "No se pudo cargar la liquidación", "error"); } });
    return () => { vivo = false; };
  }, [farmerId, avisar]);
  const todos = lotes ?? [];
  const elegidos = todos.filter((l) => !fuera.has(l.id));
  const suma = (g: (l: Fila) => number, lista = elegidos) => r2(lista.reduce((s, l) => s + g(l), 0));
  const saldo = suma((l) => l.saldo);
  const propio = r2(Number(monto) || 0);
  const otro = conOtro && !yaPagado ? r2(Number(otroMonto) || 0) : 0;
  const otroNombre = otrosPagadores.find((a) => a.id === otroId)?.name ?? "el otro socio";
  // Todo lo que se le paga ahora (de esta caja + lo que pagó el otro socio).
  const valor = r2(propio + otro);
  const queda = r2(Math.max(0, saldo - valor));
  // Cuánto le toca a cada lote de este pago: del más viejo al más nuevo (así lo reparte el servidor).
  const reparto = useMemo(() => {
    let resta = valor;
    const m = new Map<string, number>();
    for (const l of [...elegidos].sort((a, b) => a.fecha.localeCompare(b.fecha))) {
      const x = r2(Math.max(0, Math.min(resta, l.saldo)));
      m.set(l.id, x);
      resta = r2(resta - x);
    }
    return m;
  }, [elegidos, valor]); // eslint-disable-line react-hooks/exhaustive-deps
  const alternar = (id: string) => setFuera((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function guardar() {
    if (!elegidos.length) { avisar("Marca al menos un lote.", "error"); return; }
    if (!(valor > 0)) { avisar("Escribe cuánto se le paga o abona.", "error"); return; }
    if (valor > saldo + 0.005) { avisar(`El pago pasa de lo que se le debe (${money(saldo)}).`, "error"); return; }
    if (yaPagado) {
      if (!puedeCorregir) { avisar("«Ya estaba pagado» necesita la 🔒 clave para corregir.", "error"); return; }
      if (comentario.trim().length < 3) { avisar("Escribe cuándo o cómo se pagó (p. ej. «transferencia del 28/11»).", "error"); return; }
    } else {
      if (propio > 0 && !cajaAbierta) { avisar("Abre una caja para poder pagar o abonar.", "error"); return; }
      if (conOtro && !(otro > 0)) { avisar(`Escribe cuánto pagó ${otroNombre}.`, "error"); return; }
      if (conOtro && !otroId) { avisar("Elige qué socio pagó la otra parte.", "error"); return; }
    }
    setOcupado(true);
    try {
      if (yaPagado) {
        await apiPost("/cash/payables/ya-pagado", { payable_ids: elegidos.map((l) => l.id), amount: valor, comentario: comentario.trim() });
      } else {
        await apiPost("/cash/payables/pay-group", {
          payable_ids: elegidos.map((l) => l.id), cash_register_id: cajaAbierta?.id, amount: propio, medio_pago: medio,
          comentario: comentario.trim() || undefined,
          ...(otro > 0 ? { otra_parte: { pagado_por: otroId, amount: otro, medio_pago: otroMedio } } : {})
        });
      }
      avisar(`${agricultor}: ${queda <= 0.005 ? "pagado completo" : `abono de ${money(valor)} · quedan ${money(queda)}`}` +
        (yaPagado ? " · 🧾 ya estaba pagado: no movió la caja" : `${propio > 0 && medio === "BANCO" ? " (🏦 banco)" : ""}${otro > 0 ? ` · ${money(otro)} los pagó ${otroNombre}${propio > 0 ? ` y ${money(propio)} esta caja` : ""}` : ""}`), "success");
      await onPagado();
      if (imprimirAl && imprimir) {
        // Los mismos lotes que estaban pendientes (también los que este pago dejó en cero), con el saldo de ahora.
        const ids = new Set(todos.map((l) => l.id));
        const ahora = await apiGet<Fila[]>(`/cash/payables/matriz-agricultor?farmer_id=${farmerId}&todas=1`).catch(() => null);
        if (ahora) imprimir(ahora.filter((l) => ids.has(l.id)));
        else avisar("El pago quedó registrado, pero no se pudo armar la hoja para imprimir.", "warn");
      }
      onCerrar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : "No se pudo registrar el pago", "error");
    } finally { setOcupado(false); }
  }

  return (
    <div className="modalOverlay" role="dialog" aria-modal="true" aria-label={`Liquidación de ${agricultor}`} onClick={ocupado ? undefined : onCerrar}>
      <div className="modalCard formPanel mzModal mzLiq" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>🧾 Liquidación · {agricultor}</h3>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          Todos los lotes que se le deben, de cualquier mes, en una sola hoja. Quita el ✓ al lote que no entra en este pago.
        </p>
        {lotes === null ? <p className="muted">Cargando…</p> : !todos.length ? (
          <div className="alertBox">{agricultor} no tiene lotes por pagar en esta cuenta.</div>
        ) : (
          <>
            <div className="mzLiq__scroll">
              <table className="mzLiq__tabla">
                <thead>
                  <tr><th /><th>Fecha</th><th>Lote</th><th className="num">QQ × precio</th><th className="num">Neto</th><th className="num">Abonado</th><th className="num">Saldo</th>{valor > 0 && <th className="num">Este pago</th>}</tr>
                </thead>
                <tbody>
                  {todos.map((l) => {
                    const dentro = !fuera.has(l.id);
                    const abonado = r2(l.neto - l.saldo);
                    const x = reparto.get(l.id) ?? 0;
                    return (
                      <tr key={l.id} className={dentro ? "" : "is-fuera"} onClick={() => alternar(l.id)}>
                        <td><input type="checkbox" checked={dentro} onChange={() => alternar(l.id)} onClick={(e) => e.stopPropagation()} aria-label={`Lote del ${dia(l.fecha)}`} /></td>
                        <td>{dia(l.fecha)}</td>
                        <td>{l.liquidation_id ? (l.lot_code ? `Lote ${numLote(l.lot_code)}` : "Liquidación") : l.reference_type === "saldo_inicial" ? "Del Excel" : tipoDe(l)}
                          {l.tipo_cascara && <small> · {l.tipo_cascara === "CORRIENTE" ? "corriente" : l.tipo_cascara}</small>}</td>
                        <td className="num">{l.qq && l.precio_qq ? `${l.qq.toFixed(2)} × ${money(l.precio_qq)}` : "—"}</td>
                        <td className="num">{money(l.neto)}</td>
                        <td className="num">{abonado > 0.004 ? money(abonado) : "—"}</td>
                        <td className="num"><b>{money(l.saldo)}</b></td>
                        {valor > 0 && <td className="num mzLiq__pago">{dentro && x > 0.004 ? money(x) : ""}</td>}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr><th colSpan={3}>{elegidos.length} de {todos.length} {todos.length === 1 ? "lote" : "lotes"}</th>
                    <th className="num">{suma((l) => (l.qq && l.precio_qq ? l.qq : 0)).toFixed(2)} QQ</th>
                    <th className="num">{money(suma((l) => l.neto))}</th><th className="num">{money(suma((l) => r2(l.neto - l.saldo)))}</th>
                    <th className="num">{money(saldo)}</th>{valor > 0 && <th className="num">{money(Math.min(valor, saldo))}</th>}</tr>
                </tfoot>
              </table>
            </div>
            <div className="mzModal__resumen">
              <span className={saldo > 0.005 ? "is-debe" : "is-ok"}><small>TOTAL A PAGAR</small><strong>{money(saldo)}</strong></span>
              {valor > 0.004 && <span className={queda > 0.005 ? "is-debe" : "is-ok"}><small>Le queda después de este pago</small><strong>{queda > 0.005 ? money(queda) : "✓ Pagado"}</strong></span>}
            </div>
            <div className="mz__seg" role="group" aria-label="Cómo se paga">
              <button type="button" className={!yaPagado ? "is-on" : ""} onClick={() => setYaPagado(false)}>💵 Se paga ahora</button>
              <button type="button" className={yaPagado ? "is-on" : ""} disabled={!puedeCorregir}
                title={puedeCorregir ? "Un pago de antes que no se anotó: baja la deuda sin mover ninguna caja" : "Necesita la 🔒 clave para corregir"}
                onClick={() => { setYaPagado(true); setConOtro(false); }}>🧾 Ya estaba pagado (no mueve caja)</button>
            </div>
            <div className="mzModal__fila">
              <label><span>{yaPagado ? "Lo que ya se le había pagado ($)" : conOtro ? "Parte de esta caja ($)" : "Monto ($)"}</span>
                <input type="number" min="0" step="0.01" inputMode="decimal" value={monto} placeholder="0.00" autoFocus
                  onChange={(e) => setMonto(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void guardar(); } }} />
              </label>
              <button type="button" className="btnSecondary" onClick={() => setMonto(r2(Math.max(0, saldo - otro)).toFixed(2))}>{conOtro ? `El resto (${money(r2(Math.max(0, saldo - otro)))})` : `Todo (${money(saldo)})`}</button>
              {!yaPagado && (
                <div className="mz__seg" role="group" aria-label="Origen del pago">
                  <button type="button" className={medio === "EFECTIVO" ? "is-on" : ""} onClick={() => setMedio("EFECTIVO")}>💵 Caja</button>
                  <button type="button" className={medio === "BANCO" ? "is-on" : ""} onClick={() => setMedio("BANCO")}>🏦 Banco</button>
                </div>
              )}
            </div>
            {!yaPagado && otrosPagadores.length > 0 && (
              <label className="mzModal__check"><input type="checkbox" checked={conOtro} onChange={(e) => setConOtro(e.target.checked)} /> 🤝 Otra parte la pagó otro socio</label>
            )}
            {conOtro && !yaPagado && (
              <div className="mzModal__fila">
                <label><span>Socio</span>
                  <select value={otroId} onChange={(e) => setOtroId(e.target.value)}>
                    {otrosPagadores.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </label>
                <label><span>Cuánto pagó {otroNombre} ($)</span>
                  <input type="number" min="0" step="0.01" inputMode="decimal" value={otroMonto} placeholder="0.00"
                    onChange={(e) => setOtroMonto(e.target.value)} />
                </label>
                <div className="mz__seg" role="group" aria-label={`Cómo pagó ${otroNombre}`}>
                  <button type="button" className={otroMedio === "EFECTIVO" ? "is-on" : ""} onClick={() => setOtroMedio("EFECTIVO")}>💵 Su caja</button>
                  <button type="button" className={otroMedio === "BANCO" ? "is-on" : ""} onClick={() => setOtroMedio("BANCO")}>🏦 Transferencia</button>
                </div>
              </div>
            )}
            {conOtro && !yaPagado && otro > 0 && (
              <small className="muted">Sale {otroMedio === "BANCO" ? "del banco" : "de la caja"} de <b>{otroNombre}</b> y queda como deuda de esta cuenta con {otroNombre} (primero se descuenta de lo que {otroNombre} le debía).</small>
            )}
            {yaPagado && (
              <small className="muted">La deuda baja <b>sin mover ninguna caja ni banco</b> y queda anotado en la cuenta con el comentario.</small>
            )}
            <label><span>Comentario {yaPagado ? "(obligatorio: cuándo o cómo se pagó)" : "(opcional)"}</span>
              <input type="text" maxLength={200} value={comentario} placeholder={yaPagado ? "p. ej. pagado en noviembre, faltaba bajarlo" : "p. ej. transferencia 1533"} onChange={(e) => setComentario(e.target.value)} />
            </label>
            {valor > saldo + 0.005 && <div className="alertBox">El pago pasa de lo que se le debe ({money(saldo)}).</div>}
            {imprimir && (
              <label className="mzModal__check"><input type="checkbox" checked={imprimirAl} onChange={(e) => setImprimirAl(e.target.checked)} /> 🖨️ Imprimir la liquidación con el saldo que queda</label>
            )}
            {!cajaAbierta && !yaPagado && propio > 0 && <div className="alertBox">Abre una caja para poder pagar o abonar.</div>}
          </>
        )}
        <div className="mzModal__botones">
          {todos.length > 0 && (
            <button type="button" className="primary" disabled={ocupado || (!yaPagado && propio > 0 && !cajaAbierta) || !(valor > 0) || !elegidos.length || valor > saldo + 0.005} onClick={() => { void guardar(); }}>
              {ocupado ? "Guardando…" : yaPagado ? "🧾 Bajar sin caja" : valor > 0 && valor >= saldo - 0.005 ? "💵 Pagar todo" : "💵 Guardar abono"}
            </button>
          )}
          {imprimir && todos.length > 0 && (
            <button type="button" className="btnSecondary" disabled={ocupado || !elegidos.length} onClick={() => imprimir(elegidos)}>🖨️ Imprimir liquidación</button>
          )}
          {onVerTodo && <button type="button" className="btnGhost" disabled={ocupado} onClick={onVerTodo}>📄 Estado de cuenta</button>}
          <button type="button" className="btnGhost" disabled={ocupado} onClick={onCerrar}>Cerrar</button>
        </div>
      </div>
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

/** ✏️ Editar los rubros de una liquidación (o de una deuda del Excel): el servidor recalcula neto y saldo y ajusta cada cruce. */
function EditarRubrosModal({ fila: f, inicial, detalle, esMatriz, avisar, onCerrar, onGuardado }: {
  fila: Fila; inicial?: Partial<Record<Clave, number>>; detalle: string; esMatriz: boolean;
  avisar: (msg: string, tipo?: "success" | "error" | "warn") => void; onCerrar: () => void; onGuardado: () => Promise<void>;
}) {
  const ini: Record<Clave, number> = { flete: f.flete, cosecha: f.cosecha, bascula: f.bascula, fomento: f.fomento, anticipos: f.anticipos, otros: otrosDe(f) };
  const [v, setV] = useState<Record<Clave, string>>(() => {
    const out = {} as Record<Clave, string>;
    for (const k of Object.keys(ini) as Clave[]) { const x = inicial?.[k] ?? ini[k]; out[k] = Math.abs(x) > 0.004 ? r2(x).toFixed(2) : ""; }
    return out;
  });
  const [fleteDest, setFleteDest] = useState<Destino>("transporte");
  const [fletePrest, setFletePrest] = useState("");
  const [cosechaDest, setCosechaDest] = useState<Destino>("transporte");
  const [cosechaPrest, setCosechaPrest] = useState("");
  const [ocupado, setOcupado] = useState(false);
  // 💲 Precio por QQ (solo liquidaciones con QQ): cambia el bruto.
  const [precio, setPrecio] = useState(() => (f.precio_qq ? String(f.precio_qq) : ""));
  const num = (k: Clave) => r2(Number(v[k]) || 0);
  const cambio = (k: Clave) => Math.abs(num(k) - r2(ini[k])) > 0.004;
  const excel = esExcel(f);
  // ⚖️ En una deuda del Excel también el peso (dueño 2026-12-18: «no es 8.20 sino 8.21… hacerlo uno mismo»).
  const [qqTxt, setQqTxt] = useState(() => (f.qq ? String(f.qq) : ""));
  const conPrecio = (excel || !!f.liquidation_id) && (f.qq ?? 0) > 0;
  const precioNum = Number(precio);
  const qqNum = excel ? Number(qqTxt) : (f.qq ?? 0);
  const cambiaPrecio = conPrecio && precioNum > 0 && Math.abs(precioNum - (f.precio_qq ?? 0)) > 0.00005;
  const cambiaQq = excel && conPrecio && qqNum > 0 && Math.abs(qqNum - (f.qq ?? 0)) > 0.00005;
  const bruto = cambiaPrecio || cambiaQq ? r2(qqNum * (cambiaPrecio ? precioNum : f.precio_qq ?? 0)) : r2(f.bruto ?? 0);
  const desc = r2(num("flete") + num("cosecha") + num("bascula") + num("fomento") + num("anticipos") + num("otros"));
  const desc0 = r2((Object.keys(ini) as Clave[]).reduce((t, k) => t + r2(ini[k]), 0));
  const neto = excel ? r2(f.neto - (desc - desc0) + (bruto - r2(f.bruto ?? 0))) : r2(bruto - desc);
  // Deuda del Excel: lo que ya traía abonado allá también cuenta como abonado.
  const abonado = r2(Math.max(0, f.monto - f.saldo + (excel ? f.abonado_excel ?? 0 : 0)));
  const saldo = r2(Math.max(0, neto - abonado));
  const fl = rubroFlete(f), co = rubroCosecha(f), ba = rubroBascula(f, esMatriz);
  const pideDestFlete = !fl.conCuenta && ini.flete <= 0.004 && num("flete") > 0.004;
  const pideDestCosecha = !co.conCuenta && ini.cosecha <= 0.004 && num("cosecha") > 0.004;
  const hayCambio = cambiaPrecio || cambiaQq || (Object.keys(ini) as Clave[]).some(cambio);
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
      const r = await apiPut<{ neto: number; saldo: number; fomento_no_aplicado: number }>(excel ? `/cash/payables/${f.id}/rubros` : `/liquidations/${f.liquidation_id}/rubros`, {
        flete: num("flete"), cosecha: num("cosecha"), bascula: num("bascula"), fomento: num("fomento"), ...(excel ? {} : { anticipos: num("anticipos") }), otros: num("otros"),
        ...(cambiaPrecio ? { precio_qq: precioNum } : {}),
        ...(cambiaQq ? { qq: qqNum } : {}),
        ...(pideDestFlete ? { flete_destino: fleteDest, flete_prestador: fletePrest.trim() || undefined } : {}),
        ...(pideDestCosecha ? { cosecha_destino: cosechaDest, cosecha_prestador: cosechaPrest.trim() || undefined } : {})
      });
      avisar(`${excel ? "Deuda del Excel" : "Liquidación"} corregida · neto ${money(r.neto)} · saldo ${money(r.saldo)}`, "success");
      if (r.fomento_no_aplicado > 0.005) avisar(`El fomento debía menos: ${money(r.fomento_no_aplicado)} no se descontaron y quedaron en el neto.`, "warn");
      await onGuardado();
      onCerrar();
    } catch (e) {
      avisar(e instanceof Error ? e.message : excel ? "No se pudo corregir la deuda" : "No se pudo corregir la liquidación", "error");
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
    <div className="modalOverlay" role="dialog" aria-modal="true" aria-label={`${excel ? "Descuentos de la deuda del Excel" : "Editar liquidación"} de ${f.agricultor}`} onClick={ocupado ? undefined : onCerrar}>
      <div className="modalCard formPanel mzModal mzEdit" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ margin: 0 }}>✏️ {excel ? "Corregir la deuda del Excel" : "Editar liquidación"} · {f.agricultor}</h3>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          {dia(f.fecha)} · {detalle}{f.liquidation_number ? ` · ${f.liquidation_number}` : ""} · {f.qq ? `${f.qq.toFixed(2)} QQ × ${money(f.precio_qq ?? 0)} = ` : ""}bruto {money(bruto)}
        </p>
        {excel && (
          <p className="mzEdit__nota">
            Corrija el peso o el precio como están en su hoja, o ponga lo que se le pasó descontar en el Excel: cada descuento se cruza (Transporte, la Matriz o sus fomentos).
            {(f.abonado_excel ?? 0) > 0.004 && <> En el Excel esta fila ya traía <b>{money(f.abonado_excel ?? 0)}</b> abonado: si eso era la báscula, no la vuelva a poner.</>}
          </p>
        )}
        <div className="mzEdit__grid">
          {conPrecio && excel && (
            <label className="mzEdit__campo">
              <span>⚖️ Peso (QQ){cambiaQq && <small className="mzEdit__antes"> · antes {(f.qq ?? 0).toFixed(2)}</small>}</span>
              <input type="number" min="0" step="0.01" inputMode="decimal" value={qqTxt} placeholder="0.00" onChange={(e) => setQqTxt(e.target.value)} />
              <small className="muted">Como está en su hoja</small>
            </label>
          )}
          {conPrecio && (
            <label className="mzEdit__campo">
              <span>💲 Precio por QQ{cambiaPrecio && <small className="mzEdit__antes"> · antes {money(f.precio_qq ?? 0)}</small>}</span>
              <input type="number" min="0" step="0.01" inputMode="decimal" value={precio} placeholder="0.00" onChange={(e) => setPrecio(e.target.value)} />
              <small className="muted">{(qqNum > 0 ? qqNum : 0).toFixed(2)} QQ × {money(precioNum > 0 ? precioNum : f.precio_qq ?? 0)} = bruto {money(bruto)}</small>
            </label>
          )}
          {campo("flete", "Flete", pideDestFlete ? "Nuevo: elija abajo a quién se le debe" : nota(fl, "flete"))}
          {pideDestFlete && destino(fleteDest, setFleteDest, fletePrest, setFletePrest, "🚛 Chofer de afuera")}
          {campo("cosecha", "Cosechadora", pideDestCosecha ? "Nuevo: elija abajo a quién se le debe" : nota(co, "cosecha"))}
          {pideDestCosecha && destino(cosechaDest, setCosechaDest, cosechaPrest, setCosechaPrest, "🌾 Cosechadora de afuera")}
          {campo("bascula", "Báscula", ba.conCuenta ? nota(ba, "bascula") : esMatriz ? "Queda en la Matriz" : "Se cruza con la Matriz")}
          {campo("fomento", "Fomento", excel ? `Se abona a sus fomentos con la fecha del lote (${dia(f.fecha)})` : "Se vuelve a abonar a sus fomentos con la fecha de la liquidación")}
          {!excel && campo("anticipos", "Anticipos", "Se devuelve o se aplica la diferencia a sus anticipos")}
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

