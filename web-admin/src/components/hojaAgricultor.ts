import { money } from "../format";

// 🧾 UNA SOLA LIQUIDACIÓN POR AGRICULTOR (pedido del dueño 2026-12-03, «como la hoja de JONNY ORTEGA»): todos sus lotes
// pendientes en una hoja, como su Excel: cada lote con QQ × precio, debajo sus descuentos (báscula, flete, cosechadora,
// fomento…), al final los pagos, y el saldo que va quedando en cada renglón hasta el TOTAL A PAGAR.

export type AbonoHoja = { fecha: string; monto: number; medio: string; detalle: string | null; movimiento_id?: string };
export type LoteHoja = {
  id: string; fecha: string; reference_type: string | null; description: string | null; liquidation_number: string | null;
  tipo_cascara: string | null; lot_code: string | null; qq: number | null; precio_qq: number | null; bruto: number | null;
  flete: number; cosecha: number; bascula: number; fomento: number; anticipos: number; otros_descuentos: number;
  neto: number; monto: number; saldo: number; abonos: AbonoHoja[]; otros_abonos: number; abonado_excel?: number;
};
export type RenglonHoja = { fecha: string; desc: string; qq?: number; precio?: number; abono?: number; valor: number; saldo: number; tipo: "lote" | "desc" | "pago" };

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** «0,11», «Corriente» o «Arroz», más el lote o la liquidación. */
export function descripcionLote(l: LoteHoja): string {
  const tipo = !l.tipo_cascara ? "Arroz" : l.tipo_cascara === "CORRIENTE" ? "Corriente" : l.tipo_cascara.replace(".", ",");
  const lote = l.lot_code ? ` · lote ${l.lot_code.split("-")[0].replace(/^0+/, "") || "0"}` : "";
  if (l.reference_type === "saldo_inicial") return `${tipo}${lote} · del Excel`;
  if (!l.qq) return (l.description ?? "Deuda").replace(/^Saldo inicial al \d{2}\/\d{2}\/\d{4} · /, "").replace(/^Deuda manual · /, "").slice(0, 80);
  return `${tipo}${lote}`;
}

/** Los renglones de la hoja, con el saldo corrido. Un mismo pago que tocó varios lotes sale en UN renglón. */
export function renglonesHoja(lotes: LoteHoja[]): RenglonHoja[] {
  const out: RenglonHoja[] = [];
  let saldo = 0;
  const poner = (r: Omit<RenglonHoja, "saldo">) => { saldo = r2(saldo + r.valor); out.push({ ...r, saldo }); };
  const ordenados = [...lotes].sort((a, b) => a.fecha.localeCompare(b.fecha));
  for (const l of ordenados) {
    const conPeso = !!l.qq && !!l.precio_qq;
    const valor = conPeso ? r2(l.bruto ?? r2(Number(l.qq) * Number(l.precio_qq))) : r2(l.neto);
    poner({ fecha: l.fecha, desc: descripcionLote(l), qq: conPeso ? Number(l.qq) : undefined, precio: conPeso ? Number(l.precio_qq) : undefined, valor, tipo: "lote" });
    if (!conPeso) continue;
    const otros = Math.max(0, r2(l.otros_descuentos - l.flete - l.cosecha - l.bascula - l.fomento));
    const desc = (texto: string, monto: number) => { if (monto > 0.004) poner({ fecha: l.fecha, desc: texto, abono: r2(monto), valor: -r2(monto), tipo: "desc" }); };
    desc("Báscula", l.bascula);
    desc("Flete", l.flete);
    desc("Cosechadora", l.cosecha);
    desc("Descuento", otros);
    desc("Fomento", l.fomento);
    desc("Anticipos", l.anticipos);
    desc("Abonado antes (según el Excel)", Number(l.abonado_excel ?? 0));
  }
  // Lo que bajó sin caja en el sistema (anticipo aplicado, cruce o saldado a mano): un renglón por lote, en su fecha.
  for (const l of ordenados) {
    const sinCaja = r2(l.otros_abonos - Number(l.abonado_excel ?? 0));
    if (sinCaja > 0.004) poner({ fecha: l.fecha, desc: "Abono sin caja (cruce o anticipo)", abono: sinCaja, valor: -sinCaja, tipo: "desc" });
  }
  // Pagos de caja o banco: el mismo movimiento que pagó varios lotes se junta en un renglón.
  const pagos = new Map<string, AbonoHoja & { total: number }>();
  for (const l of ordenados) {
    l.abonos.forEach((a, i) => {
      const k = a.movimiento_id ?? `${l.id}-${i}`;
      const p = pagos.get(k);
      if (p) p.total = r2(p.total + Number(a.monto));
      else pagos.set(k, { ...a, total: r2(Number(a.monto)) });
    });
  }
  for (const p of [...pagos.values()].sort((a, b) => a.fecha.localeCompare(b.fecha))) {
    const nota = (p.detalle ?? "").split("💬 ")[1]?.trim();
    poner({ fecha: p.fecha, desc: `${p.medio === "BANCO" ? "Transferencia" : "Pago en efectivo"}${nota ? ` · ${nota}` : ""}`, abono: p.total, valor: -p.total, tipo: "pago" });
  }
  return out;
}

export function htmlLiquidacionAgricultor(o: {
  agricultor: string; lotes: LoteHoja[];
  negocio: { nombre: string; ruc?: string | null; telefono?: string | null; pie?: string | null }; socioCorto?: string;
}): string {
  const filas = renglonesHoja(o.lotes);
  const fCorta = (iso: string) => new Date(iso.slice(0, 10) + "T12:00:00").toLocaleDateString("es-EC", { day: "2-digit", month: "short" }).replace(".", "");
  const qq = r2(o.lotes.reduce((s, l) => s + (l.qq && l.precio_qq ? Number(l.qq) : 0), 0));
  const bruto = r2(filas.filter((f) => f.tipo === "lote").reduce((s, f) => s + f.valor, 0));
  const descuentos = r2(filas.filter((f) => f.tipo === "desc").reduce((s, f) => s - f.valor, 0));
  const pagado = r2(filas.filter((f) => f.tipo === "pago").reduce((s, f) => s - f.valor, 0));
  const total = filas.length ? filas[filas.length - 1].saldo : 0;
  const hoy = new Date().toLocaleDateString("es-EC", { year: "numeric", month: "long", day: "numeric" });
  const n = (v?: number) => (v != null ? money(v) : "");
  const cuerpo = filas.map((f) => `<tr class="${f.tipo}">
      <td>${fCorta(f.fecha)}</td><td>${esc(f.desc)}</td>
      <td class="n peso">${f.qq != null ? f.qq.toFixed(2) : ""}</td>
      <td class="n">${n(f.precio)}</td>
      <td class="n">${n(f.abono)}</td>
      <td class="n ${f.valor < 0 ? "neg" : ""}">${f.valor < 0 ? "-" + money(-f.valor) : money(f.valor)}</td>
      <td class="n">${money(f.saldo)}</td>
    </tr>`).join("");
  const lotes = o.lotes.length;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
    <title>Liquidación ${esc(o.agricultor)}</title>
    <style>
      *{box-sizing:border-box}
      body{font-family:Arial,sans-serif;font-size:12.5px;color:#111;margin:18px 22px}
      .neg{color:#b91c1c}
      .emp{display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:6px;font-size:11.5px;color:#444}
      .emp b{font-size:14px;color:#111}
      .barra{display:flex;align-items:stretch}
      .barra .nom{flex:1;background:#1f6f8b;color:#fff;font-size:24px;font-weight:800;padding:6px 12px;letter-spacing:.5px}
      .barra .soc{background:#f08080;color:#fff;font-size:22px;font-weight:800;padding:6px 14px;min-width:64px;text-align:center}
      table.h{width:100%;border-collapse:collapse}
      table.h th{background:#1f6f8b;color:#fff;font-weight:600;padding:6px 8px;font-size:12px;text-align:left;border:1px solid #1f6f8b}
      table.h td{padding:6px 8px;border:1px solid #9cc3d5;font-size:12.5px}
      table.h tbody tr:nth-child(odd) td{background:#e6f1f6}
      table.h tr.lote td{font-weight:700}
      table.h tr.pago td{background:#fff7e6 !important}
      table.h .n{text-align:right;white-space:nowrap}
      table.h td.peso{background:#a8d8ea !important;font-weight:700}
      .pie{display:flex;justify-content:space-between;gap:10px;margin-top:6px;font-size:12px;color:#1f6f8b}
      .total{display:flex;justify-content:flex-end;align-items:stretch;margin-top:8px}
      .total .t1{background:#d6eaf2;padding:8px 14px;font-weight:800;font-size:14px}
      .total .t2{background:#e53935;color:#fff;padding:8px 14px;font-weight:800;font-size:14px}
      .total .t3{background:#fff;border:2px solid #111;padding:8px 18px;font-weight:800;font-size:16px;min-width:130px;text-align:right}
      .sigs{display:flex;justify-content:space-around;margin-top:46px}
      .sig{text-align:center}
      .sig hr{width:180px;border:none;border-top:1px solid #111;margin:0 auto 4px}
      .sig span{font-size:11.5px}
      @media print{body{margin:8mm}}
    </style></head><body>
    <div class="emp">
      <div><b>${esc(o.negocio.nombre)}</b>${o.negocio.ruc ? ` · RUC ${esc(o.negocio.ruc)}` : ""}${o.negocio.telefono ? ` · Telf ${esc(o.negocio.telefono)}` : ""}</div>
      <div>Liquidación al ${hoy} · ${lotes} ${lotes === 1 ? "lote" : "lotes"}</div>
    </div>
    <div class="barra"><div class="nom">${esc(o.agricultor.toUpperCase())}</div>${o.socioCorto ? `<div class="soc">${esc(o.socioCorto)}</div>` : ""}</div>
    <table class="h">
      <thead><tr><th style="width:62px">Fecha</th><th>Descripción</th><th class="n">Peso (QQ)</th><th class="n">Precio</th><th class="n">Abono</th><th class="n">Valor</th><th class="n">Saldo</th></tr></thead>
      <tbody>${cuerpo}</tbody>
    </table>
    <div class="pie">
      <span>QQ <b>${qq.toFixed(2)}</b></span>
      <span>Bruto ${money(bruto)} · Descuentos ${money(descuentos)}${pagado > 0.004 ? ` · Pagado ${money(pagado)}` : ""}</span>
    </div>
    <div class="total"><div class="t2">TOTAL A PAGAR</div><div class="t3">${money(total)}</div></div>
    <div class="sigs">
      <div class="sig"><hr/><span>Agricultor</span></div>
      <div class="sig"><hr/><span>Responsable</span></div>
    </div>
    ${o.negocio.pie ? `<p style="text-align:center;margin-top:22px;font-size:11px;color:#666">${esc(o.negocio.pie)}</p>` : ""}
  </body></html>`;
}
