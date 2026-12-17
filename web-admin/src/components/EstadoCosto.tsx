// Etiqueta «¿ya salió la plata?» de Costos Operativos: un gasto a crédito es costo del mes en que se registró
// aunque siga en Por Pagar. Lo que salió de la caja sale como Pagado.
import { money } from "../format";

/** Texto corto del estado (también para imprimir y para el Excel). */
export function textoEstadoCosto(monto: number, porPagar: number | undefined): string {
  const debe = Math.round((Number(porPagar) || 0) * 100) / 100;
  if (debe <= 0) return "Pagado";
  return debe >= Math.round((Number(monto) || 0) * 100) / 100 ? "A crédito · Pendiente" : `A crédito · falta ${money(debe)}`;
}

export function EstadoCosto({ monto, porPagar }: { monto: number; porPagar?: number }) {
  const pendiente = (Number(porPagar) || 0) > 0.004;
  return (
    <span className={`chip ${pendiente ? "warning" : "success"}`} style={{ whiteSpace: "normal", fontSize: 11.5 }}
      title={pendiente ? "Ya cuenta como costo del mes; la plata todavía no ha salido de la caja (está en Por Pagar)." : "La plata ya salió o la deuda ya está saldada."}>
      {pendiente ? "⏳" : "✅"} {textoEstadoCosto(monto, porPagar)}
    </span>
  );
}

/** Resumen del mes: cuánto del costo ya se pagó y cuánto falta. */
export function ResumenPagoCosto({ pagado, porPagar }: { pagado: number; porPagar: number }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "10px 0 0", fontSize: 13 }}>
      <span className="chip success">✅ Ya pagado: <strong>{money(pagado)}</strong></span>
      <span className={`chip ${porPagar > 0.004 ? "warning" : "success"}`}>⏳ A crédito, falta pagar: <strong>{money(porPagar)}</strong></span>
      <span className="muted" style={{ fontSize: 12, flex: "1 1 260px" }}>Lo comprado a crédito cuenta en el mes en que se registró; cuando lo pagas sale de la caja, pero no se vuelve a sumar aquí.</span>
    </div>
  );
}
