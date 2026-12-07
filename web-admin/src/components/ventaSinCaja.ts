import { money } from "../format";

// 📋 Ventas detalle anotadas en esta caja cuya plata no entra (toda) a ella (GET /cash/registers/:id/sin-caja): se ven
// en la hoja de la sesión sin mover el saldo. Pedido del dueño 2026-12-07: «no me aparecen los movimientos de las ventas
// a detalle» (las fiadas no salían).
export type VentaSinCaja = {
  id: string;
  sale_number: string | null;
  /** Lo que no entró a esta caja: en una fiada, lo que quedó debiendo al llevarla. */
  amount: number;
  total: number;
  /** Fiada: lo que pagó al llevarla (ya es otra fila de la caja). */
  pagado: number;
  /** Fiada: lo que debe hoy (baja con los cobros de Por Cobrar). */
  saldo: number;
  created_at: string;
  dueno: string | null;
  cliente: string | null;
  productos: string | null;
  a_cuenta: "AGRICULTOR" | "FOMENTO" | "FIADO" | "DUENO" | "POR_ASIGNAR" | string;
  fomento_de: string | null;
};

/** La nota de la fila: por qué no entró plata. Lógica pura. */
export function notaVentaSinCaja(v: VentaSinCaja): string {
  if (v.a_cuenta === "AGRICULTOR") return `🌾 A su cuenta de agricultor (arroz de ${v.dueno}) · no entra plata`;
  if (v.a_cuenta === "DUENO") return `💵 La plata la recibió ${v.dueno}: entró a su caja, no a esta`;
  if (v.a_cuenta === "FIADO" || v.a_cuenta === "POR_ASIGNAR") {
    const abono = v.pagado > 0.005 ? `pagó ${money(v.pagado)} al llevarlo (está en otra fila) y ` : "";
    const aQuien = v.a_cuenta === "FIADO" ? ` a ${v.dueno}` : " (se asigna el arroz después)";
    const hoy = v.a_cuenta !== "FIADO" ? ""
      : v.saldo < 0.005 ? " · ya pagó todo"
      : v.saldo < v.amount - 0.005 ? ` · hoy debe ${money(v.saldo)}` : "";
    return `📝 Fiado: ${abono}quedó debiendo ${money(v.amount)}${aQuien}${hoy} · no entra plata`;
  }
  return `🌱 Al fomento${v.fomento_de ? ` de ${v.fomento_de}` : ""} (arroz de ${v.dueno}) · no entra plata`;
}
