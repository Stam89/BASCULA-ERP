import { describe, expect, it } from "vitest";
import { porQueNoConfirma, reclamoDelCajero, textoReclamo, tipoPorConfirmar } from "./venta-por-confirmar.js";

describe("reclamoDelCajero", () => {
  it("todo en efectivo por defecto", () => {
    expect(reclamoDelCajero({ pagado: 25 })).toEqual({ efectivo: 25, banco: 0 });
  });
  it("todo por banco si el medio es BANCO", () => {
    expect(reclamoDelCajero({ pagado: 25, medio: "BANCO" })).toEqual({ efectivo: 0, banco: 25 });
  });
  it("parte efectivo y parte banco", () => {
    expect(reclamoDelCajero({ pagado: 25, banco: 10, medio: "EFECTIVO" })).toEqual({ efectivo: 15, banco: 10 });
  });
  it("el banco nunca pasa de lo pagado", () => {
    expect(reclamoDelCajero({ pagado: 5, banco: 10 })).toEqual({ efectivo: 0, banco: 5 });
  });
});

describe("tipoPorConfirmar", () => {
  it("efectivo, transferencia, cheque y mixto", () => {
    expect(tipoPorConfirmar(10, 0)).toBe("EFECTIVO");
    expect(tipoPorConfirmar(0, 10)).toBe("TRANSFER");
    expect(tipoPorConfirmar(0, 10, true)).toBe("CHECK");
    expect(tipoPorConfirmar(5, 5)).toBe("MIXTO");
  });
});

describe("porQueNoConfirma", () => {
  it("acepta lo pagado hasta el saldo", () => {
    expect(porQueNoConfirma({ saldo: 20, efectivo: 10, banco: 10 })).toBeNull();
    expect(porQueNoConfirma({ saldo: 20, efectivo: 5, banco: 0 })).toBeNull();
  });
  it("no acepta cero, negativos ni más del saldo", () => {
    expect(porQueNoConfirma({ saldo: 20, efectivo: 0, banco: 0 })).toMatch(/No pagó/);
    expect(porQueNoConfirma({ saldo: 20, efectivo: -1, banco: 5 })).toMatch(/negativos/);
    expect(porQueNoConfirma({ saldo: 20, efectivo: 15, banco: 10 })).toMatch(/más de lo que debe/);
  });
});

describe("textoReclamo", () => {
  it("dice cómo pagó", () => {
    expect(textoReclamo(10, 0)).toBe("pagó $10.00 💵");
    expect(textoReclamo(10, 5)).toBe("pagó $10.00 💵 + $5.00 🏦");
    expect(textoReclamo(0, 0)).toBe("no pagó nada");
  });
});
