import { describe, expect, it } from "vitest";
import { cambiarNombreEnTexto, porQueNoCambiaElMonto, type IngresoParaMonto } from "./corregir-ingreso.js";

describe("cambiarNombreEnTexto", () => {
  it("cambia el nombre solo como palabra completa: LENI no toca LENIN", () => {
    expect(cambiarNombreEnTexto("Venta detalle 0.11 · LENI (fiado)", "LENI", "LENIN")).toBe("Venta detalle 0.11 · LENIN (fiado)");
    expect(cambiarNombreEnTexto("Pago a LENIN", "LENI", "LENIN")).toBe("Pago a LENIN");
  });

  it("no distingue mayúsculas y respeta los espacios del nombre", () => {
    expect(cambiarNombreEnTexto("Abono de Juan  Perez para CEYRO", "JUAN PEREZ", "JUAN PÉREZ")).toBe("Abono de JUAN PÉREZ para CEYRO");
  });

  it("no toca el nombre de un socio que contiene el nombre viejo", () => {
    const socios = ["OPERACION STALYN", "CEYRO"];
    expect(cambiarNombreEnTexto("Venta detalle de OPERACION STALYN: 0.11 · STALYN (se lo debes)", "STALYN", "STALYN MARIN", socios))
      .toBe("Venta detalle de OPERACION STALYN: 0.11 · STALYN MARIN (se lo debes)");
  });

  it("deja el texto igual si el nombre no está o es muy corto", () => {
    expect(cambiarNombreEnTexto("Venta detalle 0.11 · CONSUMIDOR FINAL", "LENI", "LENIN")).toBe("Venta detalle 0.11 · CONSUMIDOR FINAL");
    expect(cambiarNombreEnTexto("A · B", "A", "Z")).toBe("A · B");
  });

  it("acepta nombres con signos sin romper la búsqueda", () => {
    expect(cambiarNombreEnTexto("Venta · MARÍA (HIJA)", "MARÍA (HIJA)", "MARÍA JOSÉ")).toBe("Venta · MARÍA JOSÉ");
  });
});

describe("porQueNoCambiaElMonto", () => {
  const suelto: IngresoParaMonto = { movement: "INCOME", reference_type: null, reversal_of: null, reversed_at: null, renglon_id: null, es_fondo: false, por_cuenta_de: null };

  it("un ingreso suelto con la caja abierta sí se corrige", () => {
    expect(porQueNoCambiaElMonto(suelto, true, false)).toBeNull();
  });

  it("no se cambia el monto de lo que viene de una venta, de la Hoja del día, de una cuenta o de una caja cerrada", () => {
    expect(porQueNoCambiaElMonto({ ...suelto, reference_type: "sales" }, true, false)).toMatch(/anúlalo y hazlo de nuevo/);
    expect(porQueNoCambiaElMonto({ ...suelto, renglon_id: "r1" }, true, false)).toMatch(/Hoja del día/);
    expect(porQueNoCambiaElMonto(suelto, true, true)).toMatch(/ligado/);
    expect(porQueNoCambiaElMonto({ ...suelto, por_cuenta_de: "s1" }, true, false)).toMatch(/ligado/);
    expect(porQueNoCambiaElMonto(suelto, false, false)).toMatch(/ya se cerró/);
  });
});
