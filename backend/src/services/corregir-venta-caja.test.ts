import { describe, expect, it } from "vitest";
import { porQueNoCorrigeCobro, type CobroVenta } from "./corregir-venta-caja.js";

const base: CobroVenta = { movement: "INCOME", reference_type: "sales", reversed_at: null, reversal_of: null, caja_status: "OPEN", caja_tipo: "MIXTO",
  lineas: 1, tiene_pedido: false, debe_cliente: false, con_transferencia: false };
const ambos = { valor: true, medio: true };

describe("✏️ corregir el cobro de una venta detalle desde la caja", () => {
  it("una venta de contado de un producto con la caja abierta sí", () => {
    expect(porQueNoCorrigeCobro(base, ambos)).toBeNull();
  });
  it("no deja en caja cerrada, pedido, con transferencia partida o anulada", () => {
    expect(porQueNoCorrigeCobro({ ...base, caja_status: "CLOSED" }, ambos)).toMatch(/se cerró/);
    expect(porQueNoCorrigeCobro({ ...base, tiene_pedido: true }, ambos)).toMatch(/pedido/);
    expect(porQueNoCorrigeCobro({ ...base, con_transferencia: true }, ambos)).toMatch(/transferencia/);
    expect(porQueNoCorrigeCobro({ ...base, reversed_at: new Date() }, ambos)).toMatch(/anulado/);
  });
  it("el medio solo en caja mixta; el valor solo con un producto y sin deuda del cliente", () => {
    expect(porQueNoCorrigeCobro({ ...base, caja_tipo: "EFECTIVO" }, { valor: false, medio: true })).toMatch(/no lleva banco/);
    expect(porQueNoCorrigeCobro({ ...base, caja_tipo: "EFECTIVO" }, { valor: true, medio: false })).toBeNull();
    expect(porQueNoCorrigeCobro({ ...base, lineas: 2 }, { valor: true, medio: false })).toMatch(/varios productos/);
    expect(porQueNoCorrigeCobro({ ...base, lineas: 2 }, { valor: false, medio: true })).toBeNull();
    expect(porQueNoCorrigeCobro({ ...base, debe_cliente: true }, { valor: true, medio: false })).toMatch(/Corregir cantidad o precio/);
  });
});
