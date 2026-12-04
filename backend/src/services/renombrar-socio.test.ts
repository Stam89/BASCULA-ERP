import { describe, expect, it } from "vitest";
import { cambiarPalabra } from "./renombrar-socio.js";

describe("cambiarPalabra (renombrar socio)", () => {
  const protegidas = ["STALYN MARIN", "JESUS GUERRERO stalyn"];
  it("cambia la palabra completa del socio", () => {
    expect(cambiarPalabra("VENTA · 8 SACOS POLVILLO (de STALYN: se lo debes)", "STALYN", "SOCIO STALYN", protegidas))
      .toBe("VENTA · 8 SACOS POLVILLO (de SOCIO STALYN: se lo debes)");
    expect(cambiarPalabra("Pago por stalyn", "STALYN", "S. MARIN", protegidas)).toBe("Pago por S. MARIN");
  });
  it("no toca a otras personas que contienen el nombre", () => {
    expect(cambiarPalabra("Pago semana secador STALYN MARIN", "STALYN", "SOCIO STALYN", protegidas))
      .toBe("Pago semana secador STALYN MARIN");
    expect(cambiarPalabra("Anticipo JESUS GUERRERO stalyn y STALYN", "STALYN", "X", protegidas))
      .toBe("Anticipo JESUS GUERRERO stalyn y X");
  });
  it("no toca palabras que solo empiezan igual", () => {
    expect(cambiarPalabra("STALYNS y CEYRO2", "STALYN", "X", [])).toBe("STALYNS y CEYRO2");
    expect(cambiarPalabra("CEYRO-ROVINSON", "ROVINSON", "R", [])).toBe("CEYRO-R");
  });
});
