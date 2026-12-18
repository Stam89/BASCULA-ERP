import { describe, expect, it } from "vitest";
import { brutoNuevoExcel, rubrosCuentaSchema } from "./editar-rubros-cuenta.js";

const DET = "Saldo inicial al 30/11/2026 · Por pagar de noviembre, lista del Excel · 8.2 QQ × $44.00 = $360.80 · abonado $2.50";

describe("⚖️ peso y precio de una deuda del Excel", () => {
  it("8.20 → 8.21 QQ: bruto $361.24 y lo que se debe sube $0.44", () => {
    const n = brutoNuevoExcel(DET, 8.21, undefined)!;
    expect(n.bruto).toBe(361.24);
    expect(n.diferencia).toBe(0.44);
    expect(n.description).toBe("Saldo inicial al 30/11/2026 · Por pagar de noviembre, lista del Excel · 8.21 QQ × $44.00 = $361.24 · abonado $2.50");
  });
  it("precio nuevo con el mismo peso", () => {
    const n = brutoNuevoExcel(DET, undefined, 45)!;
    expect(n.bruto).toBe(369);
    expect(n.diferencia).toBe(8.2);
  });
  it("sin cambio o sin QQ × precio en el detalle: nada", () => {
    expect(brutoNuevoExcel(DET, 8.2, 44)).toBeNull();
    expect(brutoNuevoExcel("Deuda anterior", 5, 40)).toBeNull();
  });
  it("el esquema acepta qq y precio opcionales", () => {
    const d = rubrosCuentaSchema.parse({ flete: 0, cosecha: 0, bascula: 0, fomento: 0, otros: 0, qq: 8.21 });
    expect(d.qq).toBe(8.21);
    expect(d.precio_qq).toBeUndefined();
  });
});
