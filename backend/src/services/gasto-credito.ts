/**
 * GASTO A CRÉDITO = COSTO DEL MES EN QUE SE CONSUME (devengado, pedido del dueño 2026-12-17: facturas de KIN GAS).
 *  · Al registrarlo nace la Cuenta por Pagar ('gasto_credito'): ese día entra COMPLETO al costo, sin tocar la caja.
 *  · El abono o pago posterior saca la plata de la caja y baja la deuda, pero NO vuelve a sumar al costo (sea del mes
 *    que sea, lo pague esta cuenta u otro socio, o se cruce sin plata).
 * Lo usan Costos Operativos (Consolidado y Resultado mensual) y el Estado de Resultados. El flujo de caja y las hojas
 * de Caja siguen contando solo el dinero que se movió.
 */
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** SQL: cuánto de un egreso de caja fue a pagar gastos a crédito (su costo ya se contó al registrarlos).
 *  Un pago de varias cuentas a la vez trae su desglose; el de una sola cuenta apunta directo a ella. */
export const pagoDeGastoCredito = (m: string) => `COALESCE(
  (SELECT SUM(x.monto) FROM cash_movement_cuentas x JOIN accounts_payable g ON g.id = x.cuenta_id
    WHERE x.cash_movement_id = ${m}.id AND x.tabla = 'accounts_payable' AND g.reference_type = 'gasto_credito'),
  (SELECT ${m}.amount FROM accounts_payable g
    WHERE ${m}.reference_type = 'accounts_payable' AND g.id = ${m}.reference_id AND g.reference_type = 'gasto_credito'
      AND NOT EXISTS (SELECT 1 FROM cash_movement_cuentas x WHERE x.cash_movement_id = ${m}.id)),
  0)`;

/** SQL: lo que un egreso de caja sí suma al costo del período (sin lo que pagó gastos a crédito). */
export const costoDelEgreso = (m: string) => `GREATEST(0, ${m}.amount - ${pagoDeGastoCredito(m)})`;

export type EstadoCosto = "PAGADO" | "ABONADO" | "PENDIENTE";

/** Pagado, abonado en parte o todavía sin pagar, por lo que falta de la cuenta. */
export function estadoDelCosto(monto: number, porPagar: number): EstadoCosto {
  if (r2(porPagar) <= 0) return "PAGADO";
  return r2(porPagar) >= r2(monto) ? "PENDIENTE" : "ABONADO";
}
