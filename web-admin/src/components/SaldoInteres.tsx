import { useState } from "react";
import { money } from "../format";

// 📈 Saldo arrastrado de la cosecha anterior (Fomentos › Estado de Cuenta): FIJO (sin interés o sus meses fijos) o
// CORRE INTERÉS por días con la tasa del fomento (pedido del dueño 2026-12-15). El servidor calcula; aquí solo se estima.
type Saldo = { valor: number; fecha: string; corre_interes?: boolean; fecha_interes?: string | null; interes_hasta?: string | null; meses_interes_fijo?: number | null };

const alReves = (iso: string) => iso.split("-").reverse().join("/");

export function SaldoInteresChip({ corre, editable, onClick }: { corre: boolean; editable: boolean; onClick: () => void }) {
  const clase = `saldoChip ${corre ? "saldoChip--corre" : "saldoChip--fijo"}`;
  const texto = corre ? "📈 CORRE" : "🔒 FIJO";
  if (!editable) return <span className={clase}>{texto}</span>;
  return (
    <button type="button" className={clase} onClick={onClick}
      title={corre ? "Corre interés por días. Toca para cambiar la fecha o dejarlo FIJO" : "FIJO: no sube. Toca para que corra interés"}>
      {texto} ▾
    </button>
  );
}

export function SaldoInteresModal({ entrega, renta, hoy, manual, conAbonos, dias, onCerrar, onGuardar }: {
  entrega: Saldo; renta: number; hoy: string;
  /** El gasto adm. del fomento está puesto a mano: el total no cambia hasta volver al calculado. */
  manual: boolean;
  conAbonos: boolean;
  dias: (desde: string, hasta: string) => number;
  onCerrar: () => void;
  /** desde = null: la misma fecha de la fila. Si falla, lanza el error (se muestra aquí). */
  onGuardar: (corre: boolean, desde: string | null) => Promise<void>;
}) {
  const fecha = (entrega.fecha ?? "").slice(0, 10);
  const [corre, setCorre] = useState(!!entrega.corre_interes);
  const [desde, setDesde] = useState((entrega.fecha_interes ?? "").slice(0, 10) || fecha);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState("");
  const valor = Number(entrega.valor) || 0;
  const tope = (entrega.interes_hasta ?? "").slice(0, 10);
  const fin = tope && tope < hoy ? tope : hoy;
  const valida = /^\d{4}-\d{2}-\d{2}$/.test(desde) && desde >= "2000-01-01" && desde <= fin;
  const n = valida ? dias(desde, fin) : 0;
  const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
  const porDias = r2((valor * renta * n) / 30);
  const mesesFijos = Number(entrega.meses_interes_fijo ?? 0);
  const fijo = r2(valor * renta * mesesFijos);

  const guardar = async () => {
    setGuardando(true); setError("");
    try { await onGuardar(corre, corre && desde !== fecha ? desde : null); }
    catch (e) { setError(e instanceof Error ? e.message : "No se pudo guardar."); setGuardando(false); }
  };

  return (
    <div className="modalOverlay" onClick={() => !guardando && onCerrar()}>
      <form className="modalCard saldoModal" role="dialog" aria-modal="true" aria-label="Interés del saldo arrastrado"
        onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (!corre || valida) void guardar(); }}>
        <h3 style={{ margin: 0 }}>Interés del saldo arrastrado</h3>
        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>Saldo de <b>{money(valor)}</b> del {alReves(fecha)} · tasa {(renta * 100).enReal(0, 2)} % mensual</p>
        <label className={`saldoModal__op${!corre ? " saldoModal__op--on" : ""}`}>
          <input type="radio" name="saldo-interes" checked={!corre} onChange={() => setCorre(false)} />
          <span><b>🔒 FIJO</b><small>{mesesFijos > 0 ? `${mesesFijos} ${mesesFijos === 1 ? "mes fijo" : "meses fijos"}, no sube` : "Sin interés, no sube"}</small></span>
          <strong>{money(fijo)}</strong>
        </label>
        <label className={`saldoModal__op${corre ? " saldoModal__op--on" : ""}`}>
          <input type="radio" name="saldo-interes" checked={corre} onChange={() => setCorre(true)} />
          <span><b>📈 CORRE INTERÉS</b><small>Sube cada día con la tasa del fomento</small></span>
          <strong>{money(porDias)}</strong>
        </label>
        {corre && (
          <label className="saldoModal__fecha">Corre desde
            <input type="date" required value={desde} min="2000-01-01" max={fin} onChange={(e) => setDesde(e.target.value)} />
            <small className="muted">{valida ? `${n} ${n === 1 ? "día" : "días"} hasta el ${alReves(fin)}` : `Elige una fecha hasta el ${alReves(fin)}`}</small>
          </label>
        )}
        {corre && valida && desde < fecha && <p className="cfgAviso" style={{ margin: 0 }}>Antes del {alReves(fecha)} este saldo estaba en la cuenta anterior, que ya pudo cobrar su interés. Revisa que no se cobre dos veces.</p>}
        {corre && conAbonos && <p className="muted" style={{ margin: 0, fontSize: 12 }}>Este fomento tiene abonos: el valor final lo calcula el sistema descontándolos.</p>}
        {manual && <p className="cfgAviso" style={{ margin: 0 }}>El gasto adm. de este fomento está puesto a mano: el total no cambia hasta que lo vuelvas al calculado.</p>}
        {error && <div className="alertBox" role="alert">{error}</div>}
        <div className="buttonRow">
          <button type="button" disabled={guardando} onClick={onCerrar}>Cancelar</button>
          <button type="submit" className="primary" disabled={guardando || (corre && !valida)}>{guardando ? "Guardando…" : "Guardar"}</button>
        </div>
      </form>
    </div>
  );
}
