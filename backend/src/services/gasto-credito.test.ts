import { describe, expect, it } from "vitest";
import { costoDelEgreso, estadoDelCosto, pagoDeGastoCredito } from "./gasto-credito.js";

describe("estadoDelCosto (gasto a crédito)", () => {
  it("sin abonos queda pendiente; con abono parcial, abonado; saldado, pagado", () => {
    expect(estadoDelCosto(233.92, 233.92)).toBe("PENDIENTE");
    expect(estadoDelCosto(233.92, 133.92)).toBe("ABONADO");
    expect(estadoDelCosto(233.92, 0)).toBe("PAGADO");
  });
  it("los restos de centavo no cuentan como deuda", () => {
    expect(estadoDelCosto(174.93, 0.004)).toBe("PAGADO");
    expect(estadoDelCosto(174.93, 174.9299999)).toBe("PENDIENTE");
  });
});

describe("costoDelEgreso", () => {
  it("resta del egreso solo lo que pagó gastos a crédito, nunca por debajo de cero", () => {
    const sql = costoDelEgreso("cm");
    expect(sql.startsWith("GREATEST(0, cm.amount - ")).toBe(true);
    expect(sql).toContain(pagoDeGastoCredito("cm"));
    expect(sql).toContain("'gasto_credito'");
  });
});
