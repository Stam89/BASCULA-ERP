import { describe, expect, it } from "vitest";
import { repartirRedondeo, totalBajada } from "./redondeo-bajada.js";
import * as pantalla from "../../../web-admin/src/utils/redondeoBajada.js";

describe("redondeo de la bajada de carro", () => {
  it("redondea solo el total: $28.36 + $0.35 = $28.70 (caso real del 11/12)", () => {
    expect(repartirRedondeo([{ nombre: "SN", exacto: 0.35 }, { nombre: "VARON", exacto: 28.36 }])).toEqual({ total: 28.7, montos: [0.35, 28.35] });
  });
  it("el recibo siempre suma el total y los centavos chicos no se pierden", () => {
    const r = repartirRedondeo([{ nombre: "A", exacto: 11.68 }, { nombre: "B", exacto: 1.73 }, { nombre: "C", exacto: 5.55 }]);
    expect(r.total).toBe(19);
    expect(r.montos.reduce((a, x) => a + x, 0)).toBeCloseTo(19, 5);
    expect(totalBajada(0.04)).toBe(0.04);
    expect(repartirRedondeo([])).toEqual({ total: 0, montos: [] });
  });
  it("un recibo ya hecho muestra lo que de verdad salió de la caja", () => {
    expect(repartirRedondeo([{ nombre: "SN", exacto: 12.95 }], 12.95)).toEqual({ total: 12.95, montos: [12.95] });
  });
  it("la pantalla calcula igual que el servidor", () => {
    const casos = [[28.36, 0.35], [5, 5], [1.11, 2.22, 3.33], [0.04]];
    for (const c of casos) {
      const p = c.map((exacto, i) => ({ nombre: "ZYX"[i], exacto }));
      expect(pantalla.repartirRedondeo(p)).toEqual(repartirRedondeo(p));
    }
  });
});
