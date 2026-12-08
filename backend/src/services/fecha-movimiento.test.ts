import { describe, expect, it } from "vitest";
import { porQueNoFecha } from "./fecha-movimiento.js";

const base = { antes: "2026-12-08", hoy: "2026-12-08", abiertas: [{ nombre: "CEYRO", abierta: "2026-12-01", cerrada: null }], mesesCerrados: [] };

describe("porQueNoFecha", () => {
  it("acepta un día dentro de la caja", () => {
    expect(porQueNoFecha({ ...base, fecha: "2026-12-05" })).toBeNull();
  });
  it("no acepta la misma fecha, una futura ni antes de abrir la caja", () => {
    expect(porQueNoFecha({ ...base, fecha: "2026-12-08" })).toMatch(/ya es su fecha/);
    expect(porQueNoFecha({ ...base, fecha: "2026-12-09" })).toMatch(/futura/);
    expect(porQueNoFecha({ ...base, fecha: "2026-11-30" })).toMatch(/se abrió el 01\/12\/2026/);
  });
  it("no pasa de cuando se cerró la caja del otro socio ni entra a un mes cerrado", () => {
    expect(porQueNoFecha({ ...base, fecha: "2026-12-07", abiertas: [...base.abiertas, { nombre: "STALYN", abierta: "2026-12-01", cerrada: "2026-12-06" }] })).toMatch(/STALYN se cerró/);
    expect(porQueNoFecha({ ...base, fecha: "2026-12-05", mesesCerrados: ["12/2026"] })).toMatch(/cierre/);
  });
});
