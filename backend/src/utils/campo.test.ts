import { describe, expect, it } from "vitest";
import { calcularNominaCampo, esSemanaLunesDomingo, pagoOperadorConDias, tipoServicioPorActivo, totalFilaNomina, valeEsDeOperador } from "./campo.js";

describe("reglas de Transporte y Cosechadora", () => {
  it("clasifica cosechadoras como cosecha", () => {
    expect(tipoServicioPorActivo("cosechadora")).toBe("cosecha");
  });

  it("clasifica transporte y vehiculos como flete", () => {
    expect(tipoServicioPorActivo("camion")).toBe("flete");
    expect(tipoServicioPorActivo("vehiculo")).toBe("flete");
    expect(tipoServicioPorActivo("transporte")).toBe("flete");
  });

  it("calcula nomina con la unidad configurada", () => {
    expect(calcularNominaCampo({ unidad: "QQ", qq: 76, viajes: 2, dias: 1, tarifa: 0.25 })).toEqual({ base: 76, total: 19 });
    expect(calcularNominaCampo({ unidad: "VIAJE", qq: 76, viajes: 2, dias: 1, tarifa: 30 })).toEqual({ base: 2, total: 60 });
    expect(calcularNominaCampo({ unidad: "DIA", qq: 76, viajes: 2, dias: 1, tarifa: 30 })).toEqual({ base: 1, total: 30 });
  });

  it("total de la matriz de nomina = base + extras - descuentos", () => {
    expect(totalFilaNomina({ base: 120.5, extras: 20, descuentos: 40.25 })).toBe(100.25);
    expect(totalFilaNomina({ base: 0, extras: 0, descuentos: 0 })).toBe(0);
    expect(totalFilaNomina({ base: 10, extras: 0, descuentos: 15 })).toBe(-5);
  });

  it("reconoce exclusivamente una semana completa de lunes a domingo", () => {
    expect(esSemanaLunesDomingo("2026-10-12", "2026-10-18")).toBe(true);
    expect(esSemanaLunesDomingo("2026-10-13", "2026-10-19")).toBe(false);
    expect(esSemanaLunesDomingo("2026-10-12", "2026-10-17")).toBe(false);
    expect(esSemanaLunesDomingo(undefined, "2026-10-18")).toBe(false);
  });

  it("reconoce el vale de un operador por su nombre (palabra completa, sin tildes)", () => {
    expect(valeEsDeOperador("Anticipo Leonel diésel", "LEONEL")).toBe(true);
    expect(valeEsDeOperador("VALE A ANÍBAL", "Anibal")).toBe(true);
    expect(valeEsDeOperador("Anticipo Leonela", "LEONEL")).toBe(false);
    expect(valeEsDeOperador("Otros gastos", "OTROS")).toBe(false);
    expect(valeEsDeOperador(null, "HUGO")).toBe(false);
  });
});

describe("pago por día del operador (día corto, causa mayor, mantenimiento)", () => {
  const regla = { unidad: "DIA" as const, tarifa: 30, qqMinimo: 20, tarifaDiaCorto: 20, tarifaMantenimiento: 20 };
  it("20 QQ o menos paga $20; más de 20 paga $30 (varios clientes el mismo día se suman)", () => {
    const r = pagoOperadorConDias({ regla, causaMayor: [], mantenimiento: [],
      partes: [{ fecha: "2026-12-01", qq: 20 }, { fecha: "2026-12-02", qq: 12 }, { fecha: "2026-12-02", qq: 10 }] });
    expect(r).toMatchObject({ total: 50, completos: 1, cortos: 1 });
  });
  it("el día corto por causa mayor se paga completo", () => {
    const r = pagoOperadorConDias({ regla, causaMayor: ["2026-12-01"], mantenimiento: [], partes: [{ fecha: "2026-12-01", qq: 8 }] });
    expect(r).toMatchObject({ total: 30, por_causa: 1, cortos: 0 });
    expect(r.desglose).toContain("causa mayor");
  });
  it("el día de mantenimiento paga $20; si ese día también cosechó, cuenta como causa mayor", () => {
    expect(pagoOperadorConDias({ regla, causaMayor: [], mantenimiento: ["2026-12-03"], partes: [] }).total).toBe(20);
    const r = pagoOperadorConDias({ regla, causaMayor: [], mantenimiento: ["2026-12-03"], partes: [{ fecha: "2026-12-03", qq: 5 }] });
    expect(r).toMatchObject({ total: 30, mantenimiento: 0, por_causa: 1 });
  });
  it("sin regla de día corto paga la tarifa por día como antes; sin tarifa de mantenimiento usa la del día corto", () => {
    const sin = { ...regla, qqMinimo: null, tarifaDiaCorto: null, tarifaMantenimiento: null };
    expect(pagoOperadorConDias({ regla: sin, causaMayor: [], mantenimiento: [], partes: [{ fecha: "2026-12-01", qq: 5 }] }).total).toBe(30);
    expect(pagoOperadorConDias({ regla: sin, causaMayor: [], mantenimiento: ["2026-12-04"], partes: [] })).toMatchObject({ total: null, sin_tarifa: true });
    expect(pagoOperadorConDias({ regla: { ...regla, tarifaMantenimiento: null }, causaMayor: [], mantenimiento: ["2026-12-04"], partes: [] }).total).toBe(20);
  });
});
