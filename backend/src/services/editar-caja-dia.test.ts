import { describe, expect, it } from "vitest";
import { porQueNoCambiaValor, type MovEditable } from "./editar-caja-dia.js";

const mov = (o: Partial<MovEditable> = {}): MovEditable => ({ id: "a", reference_type: null, es_fondo: false, por_cuenta_de: null, ligado: false, ...o });

describe("✏️ corregir en la Hoja del día", () => {
  it("lo suelto con la caja abierta sí cambia de valor", () => {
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
});
