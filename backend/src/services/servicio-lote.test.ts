import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { cambiarServicioDeLote } from "./servicio-lote.js";

// 🔁 Cambiar el servicio de un arroz ya seco (JOSE PIZA #609, 2026-12-17). Base de mentira: solo lo que cada consulta pide.
function base(o: { tipo?: string; status?: string; pilado?: boolean; liquidado?: boolean; personas?: number; entro?: number; hay?: number; cobro?: { amount: number; balance: number } } = {}) {
  const hechas: Array<{ sql: string; p: unknown[] }> = [];
  const r = (rows: unknown[]) => ({ rows, rowCount: rows.length });
  const client = { query: async (sql: string, p: unknown[] = []) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) { hechas.push({ sql, p }); return r([]); }
    if (sql.includes("FROM lots WHERE")) return r([{ id: "L", lot_code: "00008", operation_type: o.tipo ?? "COMPRA", status: o.status ?? "WEIGHED", saldo_inicial: false }]);
    if (sql.includes("FROM processing_batches")) return r(o.pilado ? [1] : []);
    if (sql.includes("FROM milling_drafts")) return r([]);
    if (sql.includes("FROM liquidations")) return r(o.liquidado ? [1] : []);
    if (sql.includes("count(DISTINCT farmer_id)")) return r([{ n: o.personas ?? 1 }]);
    if (sql.includes("FROM inventory_movements")) return r(o.entro == null ? [] : [{ product_id: "C", warehouse_id: "B", ownership: "OWNED", accionista_id: "S", entro: o.entro, hay: o.hay ?? o.entro }]);
    if (sql.includes("FROM accounts_receivable")) return r(o.cobro ? [{ id: "A", ...o.cobro }] : []);
    throw new Error(`consulta no esperada: ${sql}`);
  } };
  const cambio = (op: "COMPRA" | "SECADO" | "SECADO_PILADO") => cambiarServicioDeLote(client as unknown as PoolClient, "L", op, { nombre: "admin" });
  return { hechas, cambio };
}

describe("Cambiar el servicio de un lote", () => {
  it("compra → servicio: la cáscara sale del stock del socio y queda como maquila", async () => {
    const b = base({ entro: 40.9 });
    expect(await b.cambio("SECADO_PILADO")).toMatchObject({ antes: "COMPRA", operation_type: "SECADO_PILADO", cascara_qq: -40.9 });
    expect(b.hechas.find((h) => h.sql.includes("INSERT INTO inventory_movements"))?.p[3]).toBe(-40.9);
    expect(b.hechas.find((h) => h.sql.startsWith("UPDATE lots"))?.p).toEqual(["L", "SECADO_PILADO", true, "MAQUILA"]);
  });
  it("de vuelta a compra: vuelve justo lo que entró", async () => {
    expect((await base({ tipo: "SECADO_PILADO", entro: 40.9, hay: 0 }).cambio("COMPRA")).cascara_qq).toBe(40.9);
  });
  it("si entró como servicio no puede volverse compra", async () => {
    await expect(base({ tipo: "SECADO" }).cambio("COMPRA")).rejects.toThrow(/nunca estuvo en el stock/);
  });
  it("pilado, liquidado o de varias personas: no se cambia", async () => {
    await expect(base({ pilado: true }).cambio("SECADO_PILADO")).rejects.toThrow(/Producción/);
    await expect(base({ liquidado: true }).cambio("SECADO_PILADO")).rejects.toThrow(/liquidó/);
    await expect(base({ personas: 2 }).cambio("SECADO_PILADO")).rejects.toThrow(/2 personas/);
  });
  it("el cobro de solo secado: sin abonos se quita, con abonos queda en lo abonado", async () => {
    expect(await base({ tipo: "SECADO", cobro: { amount: 71.58, balance: 71.58 } }).cambio("SECADO_PILADO")).toMatchObject({ cobro_anulado: 71.58, abonado: 0 });
    const b = base({ tipo: "SECADO", cobro: { amount: 71.58, balance: 51.58 } });
    expect(await b.cambio("SECADO_PILADO")).toMatchObject({ cobro_anulado: 51.58, abonado: 20 });
    expect(b.hechas.some((h) => h.sql.startsWith("DELETE"))).toBe(false);
  });
});
