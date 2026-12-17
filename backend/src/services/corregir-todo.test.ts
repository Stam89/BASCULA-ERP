import { describe, expect, it } from "vitest";
import { resumenCorreccion } from "./caja-renglon.js";
import { quienYQue } from "./caja-dia.js";
import { textoCorregido } from "./editar-caja-dia.js";
import { losDeEstePago, type FilaNomina } from "./nomina-reabrir.js";

describe("texto de una fila corregida", () => {
  it("lo suelto se escribe entero, sin perder a quién", () => {
    expect(textoCorregido("VIVERES · ALMUERZO", { quien: "VIVERES", detalle: "ALMUERZO" }, { quien: "VIVERES", detalle: "MERIENDA" }, true)).toBe("VIVERES · MERIENDA");
    expect(textoCorregido(null, { quien: "", detalle: "Alimentación" }, { quien: "PEPE", detalle: "PAN" }, true)).toBe("PEPE · PAN");
  });
  it("un cobro o un pago sigue diciendo de quién es: el detalle queda como comentario", () => {
    expect(textoCorregido("Pago a GOYA", { quien: "GOYA", detalle: "pago de cuenta" }, { quien: "GOYA", detalle: "SACOS" }, false)).toBe("Pago a GOYA · 💬 SACOS");
    expect(textoCorregido("Pago a GOYA · 💬 SACOS", { quien: "GOYA", detalle: "SACOS" }, { quien: "GOYA", detalle: "PIOLAS" }, false)).toBe("Pago a GOYA · 💬 PIOLAS");
  });
  it("lo escrito en la hoja cambia dentro del texto más largo", () => {
    expect(textoCorregido("Fomento de ROVINSON entregado a POLLA · ALQUILER", { quien: "POLLA", detalle: "ALQUILER" }, { quien: "POLLA", detalle: "CAMION" }, false)).toBe("Fomento de ROVINSON entregado a POLLA · CAMION");
  });
  it("el nombre solo no cambia el texto de una nómina (lo lee para saber de quién es)", () => {
    const d = "Pago semana estibador TINTON";
    expect(textoCorregido(d, { quien: "TINTON", detalle: "SEMANA" }, { quien: "TINTÓN", detalle: "SEMANA" }, false)).toBe(d);
  });
});

describe("quién y qué de un pago con comentario", () => {
  it("separa el comentario del nombre", () => {
    expect(quienYQue("Pago a LUIS LOZANO · 💬 TRANSFIERE", null)).toEqual(["LUIS LOZANO", "TRANSFIERE"]);
    expect(quienYQue("Pago por OPERACION STALYN: LUIS MACIAS · 💬 abono por arroz", null)).toEqual(["LUIS MACIAS", "abono por arroz"]);
    expect(quienYQue("Cobro crédito: DANIELA", null)).toEqual(["DANIELA", "cobro de cuenta"]);
  });
});

describe("anular el pago de UNA persona de la semana", () => {
  const filas: FilaNomina[] = [
    { id: "1", rol: "ESTIBADOR", nombre: "TINTON", origen: null }, { id: "2", rol: "PILADOR", nombre: "CUCA", origen: null },
    { id: "3", rol: "CUADRILLA", nombre: "AMILTON", origen: "MANUAL" }, { id: "4", rol: "CUADRILLA", nombre: "AMILTON", origen: "BASCULA" }
  ];
  const ids = (d: string) => losDeEstePago(d, filas)?.map((x) => x.id) ?? null;
  it("solo toca lo de esa persona", () => {
    expect(ids("Pago semana estibador TINTON")).toEqual(["1"]);
    expect(ids("Pago cuadrilla AMILTON")).toEqual(["3"]);
    expect(ids("Pago bajada de carro · 4 ticket(s): AMILTON $6.00")).toEqual(["4"]);
    expect(ids("Pago semana pilador CUCA · 💬 CON BONO")).toEqual(["2"]);
  });
  it("si el texto no dice de quién es, no adivina", () => { expect(ids("Pago semana estibador OTRO")).toBeNull(); });
});

describe("bitácora de una corrección", () => {
  const v = { fecha: "2026-12-17", quien: "LENIN", detalle: "QUINCENA", monto: 40 };
  it("dice el antes y el después", () => {
    expect(resumenCorreccion(v, { ...v, fecha: "2026-12-16", monto: 45, flujo: "sueldo" })).toContain("fecha 17/12/2026 → 16/12/2026 · valor $40.00 → $45.00");
  });
  it("si solo cambió la cuenta, también lo dice", () => { expect(resumenCorreccion(v, { ...v, flujo: "pago" })).toContain("qué es o a qué cuenta va"); });
});

describe("cambiar el texto de un pago de nómina no borra de quién es", () => {
  it("lo escrito va como comentario y se puede volver a cambiar", () => {
    const d = "Pago semana estibador JOSE";
    const [quien, detalle] = quienYQue(d, null);
    expect([quien, detalle]).toEqual(["JOSE", "semana estibador"]);
    const uno = textoCorregido(d, { quien, detalle }, { quien, detalle: "CON BONO" }, false, true);
    expect(uno).toBe("Pago semana estibador JOSE · 💬 CON BONO");
    expect(quienYQue(uno, null)).toEqual(["JOSE", "CON BONO"]);
    expect(textoCorregido(uno, { quien, detalle: "CON BONO" }, { quien, detalle: "OTRO" }, false, true)).toBe("Pago semana estibador JOSE · 💬 OTRO");
  });
  it("si la fila muestra todo el texto, tampoco", () => {
    const d = "Descuento de nómina de varios";
    expect(textoCorregido(d, { quien: "", detalle: d }, { quien: "", detalle: "X" }, false, true)).toBe(`${d} · 💬 X`);
    expect(textoCorregido(`${d} · 💬 X`, { quien: "", detalle: `${d} · 💬 X` }, { quien: "", detalle: `${d} · 💬 Y` }, false, true)).toBe(`${d} · 💬 Y`);
  });
});
