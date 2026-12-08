import { describe, expect, it } from "vitest";
import { porQueNoCambiaFecha, porQueNoCambiaValor, type MovEditable } from "./editar-caja-dia.js";

const mov = (o: Partial<MovEditable> = {}): MovEditable => ({ id: "a", reference_type: null, es_fondo: false, por_cuenta_de: null, ligado: false, ...o });

describe("✏️ corregir en la Hoja del día", () => {
  it("lo suelto con la caja abierta sí cambia valor y fecha", () => {
    expect(porQueNoCambiaValor([mov()], true)).toBeNull();
  });
  it("un traslado cambia sus dos patas juntas", () => {
    const t = { reference_type: "traspaso_interno" };
    expect(porQueNoCambiaValor([mov(t), mov({ ...t, id: "b" })], true)).toBeNull();
    expect(porQueNoCambiaValor([mov(t)], true)).toMatch(/varias cosas/);
  });
  it("no deja cambiar el valor de lo que viene de otro registro, ligado, sin caja o con la caja cerrada", () => {
    expect(porQueNoCambiaValor([mov({ reference_type: "sale" })], true)).toMatch(/otro registro/);
    expect(porQueNoCambiaValor([mov({ ligado: true })], true)).toMatch(/ligado/);
    expect(porQueNoCambiaValor([], true)).toMatch(/no movió la caja/);
    expect(porQueNoCambiaValor([mov()], false)).toMatch(/se cerró/);
  });
  it("la fecha queda entre la apertura de la caja y hoy", () => {
    expect(porQueNoCambiaFecha("2026-12-05", "2026-12-01", "2026-12-08")).toBeNull();
    expect(porQueNoCambiaFecha("2026-12-09", "2026-12-01", "2026-12-08")).toMatch(/futura/);
    expect(porQueNoCambiaFecha("2026-11-30", "2026-12-01", "2026-12-08")).toMatch(/01\/12\/2026/);
  });
});
