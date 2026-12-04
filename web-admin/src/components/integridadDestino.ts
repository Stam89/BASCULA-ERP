// 🩺 A dónde lleva cada control de integridad que falla (pedido del dueño 2026-12-04: «que me envíe directamente
// a lo que está mal»). `sub` que empieza con «cfg:» abre esa tarjeta de Configuración.
export type HallazgoBase = { regla: string; modulo: string };
export type Destino = { tab: string; sub?: string; etiqueta: string };

export function destinoDeHallazgo(h: HallazgoBase): Destino {
  const r = h.regla;
  switch (h.modulo) {
    case "Banco": return { tab: "Estados Financieros", etiqueta: "Estados financieros › Conciliación bancaria" };
    case "Báscula": return { tab: "Bascula", etiqueta: "Báscula" };
    case "Caja / Resultado mensual": return { tab: "Configuracion", sub: "cfg:🏷️ Categorías de caja", etiqueta: "Configuración › Categorías de caja" };
    case "Caja": return { tab: "Caja", etiqueta: "Caja" };
    case "Compras": return { tab: "Compras", etiqueta: "Compras" };
    case "Cuentas":
      if (/^CxP|Pagos que un socio/.test(r)) return { tab: "Por Pagar", etiqueta: "Por Pagar" };
      return { tab: "Por Cobrar", etiqueta: "Por Cobrar" };
    case "Inventario": return { tab: "Inventario", etiqueta: "Inventario" };
    case "Liquidaciones": return { tab: "Liquidaciones", etiqueta: "Liquidaciones" };
    case "Nómina":
      if (/^Tarifas de planta/.test(r)) return { tab: "Configuracion", sub: "cfg:💲 Tarifas de pago", etiqueta: "Configuración › Tarifas de pago" };
      return { tab: "Nomina", etiqueta: "Nómina" };
    case "Préstamos": return { tab: "Por Pagar", sub: "prestamos", etiqueta: "Por Pagar › Préstamos" };
    case "Saldos":
      if (/Excel/.test(r)) return { tab: "Por Pagar", etiqueta: "Por Pagar" };
      return { tab: "Configuracion", sub: "cfg:📥 Saldos iniciales", etiqueta: "Configuración › Saldos iniciales" };
    case "Secadoras": return { tab: "Secadoras", etiqueta: "Secadoras" };
    case "Selección": return { tab: "Seleccion", etiqueta: "Selección" };
    case "Transporte": return { tab: "Caja de Campo", etiqueta: "Transporte / Cosechadora" };
    case "Ventas":
      if (/al detalle/.test(r)) return { tab: "Caja", sub: "venta_detalle", etiqueta: "Caja › Venta detalle" };
      return { tab: "Ventas", etiqueta: "Ventas" };
    default: return { tab: "Configuracion", sub: "integridad", etiqueta: "Control de integridad" };
  }
}
