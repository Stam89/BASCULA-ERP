import { beforeEach, describe, expect, it, vi } from "vitest";

// Base de mentira: anota cada sentencia y la hace tardar un poco, como el primer CREATE TABLE de verdad.
function baseFalsa(fallarLaPrimera = false) {
  const sentencias: string[] = [];
  let fallar = fallarLaPrimera;
  return {
    sentencias,
    async query(sql: string) {
      sentencias.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
      await new Promise((r) => setTimeout(r, 5));
      if (fallar) {
        fallar = false;
        throw Object.assign(new Error("se cayó la conexión"), { code: "57P01" });
      }
      return { rows: [], rowCount: 0 };
    }
  };
}
const tablasCreadas = (s: string[]) => s.filter((x) => x === "CREATE TABLE").length;

describe("lo pesado contra lo pedido (aviso de la salida del camión)", () => {
  it("medio quintal de tolerancia, igual que la web", async () => {
    const { comparacionConPedido } = await import("./bascula-despachos.js");
    expect(comparacionConPedido(50, 50)).toBe("✓ cuadra");
    expect(comparacionConPedido(50.5, 50)).toBe("✓ cuadra");
    expect(comparacionConPedido(49.5, 50)).toBe("✓ cuadra");
    expect(comparacionConPedido(50.7, 50)).toBe("sobran 0.70 QQ");
    expect(comparacionConPedido(48.8, 50)).toBe("faltan 1.20 QQ");
    // Primer camión de un pedido grande: dice cuánto falta todavía.
    expect(comparacionConPedido(150, 300)).toBe("faltan 150.00 QQ");
  });
});

describe("tablas de la salida de pedidos (ensureBasculaDespachos)", () => {
  // Cada prueba con el módulo recién cargado: la preparación se recuerda por proceso.
  beforeEach(() => vi.resetModules());

  it("varias peticiones a la vez las preparan UNA sola vez (07/12: dos CREATE TABLE juntos chocaron)", async () => {
    const { ensureBasculaDespachos } = await import("./bascula-despachos.js");
    const db = baseFalsa();
    await Promise.all([ensureBasculaDespachos(db), ensureBasculaDespachos(db), ensureBasculaDespachos(db)]);
    expect(tablasCreadas(db.sentencias)).toBe(2);
    expect(db.sentencias).toHaveLength(4);
    await ensureBasculaDespachos(db);
    expect(db.sentencias).toHaveLength(4);
  });

  it("si la preparación falla, la siguiente petición vuelve a intentar", async () => {
    const { ensureBasculaDespachos } = await import("./bascula-despachos.js");
    const db = baseFalsa(true);
    await expect(ensureBasculaDespachos(db)).rejects.toThrow("se cayó la conexión");
    await expect(ensureBasculaDespachos(db)).resolves.toBeUndefined();
    expect(tablasCreadas(db.sentencias)).toBe(3);
  });
});
