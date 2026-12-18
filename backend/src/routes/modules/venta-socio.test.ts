import { describe, expect, it } from "vitest";
import { detalleVentaSocio, repartoPago, ventaSocioSchema } from "./venta-socio.js";

// 🤝 Venta a otro socio (pedido del dueño 2026-12-18): cualquier producto, se paga de cualquier modo, entre los socios del ERP.

const UUID = "5e805a94-605e-4271-b3a7-90a564e28521";
const item = { product_id: UUID, warehouse_id: UUID, quantity_qq: 1, precio_qq: 40 };

describe("Venta a otro socio · lo que se vendió", () => {
  it("cada producto con sus QQ, unidos con +", () => {
    expect(detalleVentaSocio([{ nombre: "Flor", quantity_qq: 2 }, { nombre: "Arrocillo 3/4", quantity_qq: 1.5 }])).toBe("Flor 2.00 QQ + Arrocillo 3/4 1.50 QQ");
  });
});

describe("Venta a otro socio · cuánto pagó y cuánto queda debiendo", () => {
  it("una parte: el resto queda debiendo", () => { expect(repartoPago(107, 50)).toEqual({ pagado: 50, debe: 57 }); });
  it("todo: no debe nada", () => { expect(repartoPago(48, 48)).toEqual({ pagado: 48, debe: 0 }); });
  it("nada: debe todo", () => { expect(repartoPago(10, 0)).toEqual({ pagado: 0, debe: 10 }); });
  it("no puede pagar más que la venta", () => { expect(repartoPago(30, 31)).toBe("Pagó $31.00, pero la venta es de $30.00."); });
});

describe("Venta a otro socio · lo que se manda desde la pantalla", () => {
  it("sin forma de pago queda debiendo todo, en efectivo", () => {
    const r = ventaSocioSchema.parse({ cash_register_id: UUID, comprador_id: UUID, items: [item] });
    expect(r.pagado).toBe(0);
    expect(r.medio).toBe("EFECTIVO");
  });
  it("hace falta al menos un producto y no más de 20", () => {
    expect(ventaSocioSchema.safeParse({ cash_register_id: UUID, comprador_id: UUID, items: [] }).success).toBe(false);
    expect(ventaSocioSchema.safeParse({ cash_register_id: UUID, comprador_id: UUID, items: Array(21).fill(item) }).success).toBe(false);
  });
  it("QQ y precio tienen que ser más de cero", () => {
    expect(ventaSocioSchema.safeParse({ cash_register_id: UUID, comprador_id: UUID, items: [{ ...item, quantity_qq: 0 }] }).success).toBe(false);
    expect(ventaSocioSchema.safeParse({ cash_register_id: UUID, comprador_id: UUID, items: [{ ...item, precio_qq: -1 }] }).success).toBe(false);
  });
  it("solo efectivo o transferencia", () => {
    expect(ventaSocioSchema.safeParse({ cash_register_id: UUID, comprador_id: UUID, items: [item], medio: "CHEQUE" }).success).toBe(false);
  });
});
