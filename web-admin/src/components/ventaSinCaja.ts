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
  a_cuenta: "AGRICULTOR" | "FOMENTO" | "FIADO" | "DUENO" | "POR_ASIGNAR" | "SOCIO" | string;
  fomento_de: string | null;
  /** ⏳ Su cuenta sigue por confirmar (nadie dijo todavía si pagó). */
  sin_confirmar?: boolean;
};

/** La nota de la fila: por qué no entró plata. Lógica pura. */
export function notaVentaSinCaja(v: VentaSinCaja): string {
  // ⏳ 2026-12-08: dijo que pagó; queda en Por Cobrar del dueño hasta que el encargado confirme a qué caja entró.
  if (v.a_cuenta === "POR_CONFIRMAR" || v.a_cuenta === "POR_ASIGNAR_PC") {
    const debe = v.total - v.pagado > 0.005 ? ` · fiado ${money(v.total - v.pagado)}` : "";
    const estado = v.a_cuenta === "POR_ASIGNAR_PC" ? " (se asigna el arroz después)"
      : v.sin_confirmar ? "" : v.saldo < 0.005 ? " · ✅ ya confirmado" : " · ✅ revisado";
    return `⏳ Dijo que pagó ${money(v.pagado)}${v.dueno ? ` (arroz de ${v.dueno})` : ""}: por confirmar en Por Cobrar · no entra a la gaveta${debe}${estado}`;
  }
  if (v.a_cuenta === "POR_ASIGNAR_FO") return "🌱 Al fomento · el dueño del arroz se asigna al cierre · no entra plata";
  if (v.a_cuenta === "AGRICULTOR") return `🌾 A su cuenta de agricultor (arroz de ${v.dueno}) · no entra plata`;
  if (v.a_cuenta === "DUENO") return `💵 La plata la recibió ${v.dueno}: entró a su caja, no a esta`;
  // 🤝 Venta a otro socio (2026-12-18): lo que quedó debiendo está en su Por Pagar (y en el Por Cobrar de esta cuenta).
  if (v.a_cuenta === "SOCIO") {
    const abono = v.pagado > 0.005 ? `pagó ${money(v.pagado)} al llevarlo (está en otra fila) y ` : "";
    const hoy = v.saldo < 0.005 ? " · ya pagó todo" : v.saldo < v.amount - 0.005 ? ` · hoy debe ${money(v.saldo)}` : "";
    return `🤝 Venta a otro socio (${v.cliente ?? "socio"}): ${abono}quedó debiendo ${money(v.amount)}${hoy} · no entra plata`;
  }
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
