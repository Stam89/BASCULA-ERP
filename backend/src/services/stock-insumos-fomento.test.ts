import { describe, expect, it } from "vitest";
import { faltanteDeStock, totalRenglones } from "./stock-insumos-fomento.js";

describe("stock de insumos de fomento", () => {
  it("total = cantidad × precio de cada renglón, redondeado", () => {
    expect(totalRenglones([{ cantidad: 12, precio: 38 }, { cantidad: 2.5, precio: 7.1 }])).toBe(473.75);
    expect(totalRenglones([{ cantidad: -3, precio: 38 }])).toBe(114);
  });
  it("avisa qué producto no alcanza y cuánto hay", () => {
    expect(faltanteDeStock([{ nombre: "N38", unidad: "LITRO", cantidad: 3, stock: 12 }])).toBeNull();
    expect(faltanteDeStock([{ nombre: "N38", unidad: "LITRO", cantidad: 13, stock: 12 }])).toBe("No alcanza el stock: N38 (hay 12 litro, pides 13).");
  });
});
