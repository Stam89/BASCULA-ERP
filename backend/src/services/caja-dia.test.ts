import { describe, expect, it } from "vitest";
import { armarFilas, detalleVentaSinPlata, flujoDeMovimiento, marcarBorrados, quienYQue, type VentaSinPlata } from "./caja-dia.js";

// 📝 Hoja del día: las ventas detalle hechas en Caja › Venta detalle que no movieron la gaveta (fiadas, a su cuenta, las
// cobró el dueño) se ven en su hora, sin sumar (pedido del dueño 2026-12-07).

type Movs = Parameters<typeof armarFilas>[1];
const DIA = "2026-12-07";
const mov = (quien: string, registro: number, hora: string, amount: number) => ({
  id: quien, movement: "INCOME", category: "VENTA", categoria_nombre: "Venta", amount, description: `Venta detalle 0.11 · ${quien}`,
  reference_type: "sales", reference_id: null, created_at: new Date(hora), reversal_of: null, reversed_at: null, reversed_reason: null,
  medio: "EFECTIVO", renglon_id: null, registro, maq_activo: null, area: null, por: null, socio: null, original_dia: DIA, anulado_dia: null
});
const venta = (cliente: string, hora: string, extra: Partial<VentaSinPlata> = {}): VentaSinPlata => ({
  id: cliente, tipo: "FIADO", cliente, dueno: "OPERACION STALYN", propia: false, productos: "POLVILLO", monto: 10, pagado: 0, created_at: new Date(hora), ...extra
});
const dos = () => [mov("A", 100, "2026-12-07T15:00:00Z", 5), mov("B", 101, "2026-12-07T19:00:00Z", 7)] as unknown as Movs;

describe("Hoja del día · ventas detalle sin plata", () => {
  it("la fiada se ve en su hora y no mueve la gaveta", () => {
    const { filas } = armarFilas(DIA, dos(), [], [venta("LENIN", "2026-12-07T18:25:00Z")]);
    expect(filas.map((f) => f.quien)).toEqual(["A", "LENIN", "B"]);
    expect(filas.find((f) => f.k === "v:LENIN")).toMatchObject({
      origen: "otro", bloque: "INGRESO", flujo: "venta", monto: 10, efecto: 0, sin_gaveta: "fiado", detalle: "POLVILLO (de OPERACION STALYN)"
    });
    expect(filas.reduce((s, f) => s + f.efecto, 0)).toBe(12);
  });

  it("varias entre los mismos dos movimientos quedan en su orden, sin pasar al siguiente", () => {
    const { filas } = armarFilas(DIA, dos(), [], [
      venta("V1", "2026-12-07T16:00:00Z"), venta("V2", "2026-12-07T17:00:00Z"), venta("V3", "2026-12-07T18:00:00Z")
    ]);
    expect(filas.map((f) => f.quien)).toEqual(["A", "V1", "V2", "V3", "B"]);
  });

  it("la que fue antes que todo lo del día va primero", () => {
    const { filas } = armarFilas(DIA, dos(), [], [venta("TEMPRANO", "2026-12-07T13:00:00Z")]);
    expect(filas.map((f) => f.quien)).toEqual(["TEMPRANO", "A", "B"]);
  });

  it("cada tipo dice por qué no movió la gaveta", () => {
    const { filas } = armarFilas(DIA, [] as unknown as Movs, [], [
      venta("F", "2026-12-07T10:00:00Z"), venta("D", "2026-12-07T11:00:00Z", { tipo: "DUENO" }),
      venta("G", "2026-12-07T12:00:00Z", { tipo: "AGRICULTOR" }), venta("P", "2026-12-07T13:00:00Z", { tipo: "POR_ASIGNAR", dueno: null, propia: true })
    ]);
    expect(filas.map((f) => [f.quien, f.sin_gaveta])).toEqual([["F", "fiado"], ["D", "dueno"], ["G", "cuenta"], ["P", "fiado"]]);
  });

  it("el detalle dice de quién es el arroz, lo que pagó aparte y a dónde fue", () => {
    const h = "2026-12-07T12:00:00Z";
    expect(detalleVentaSinPlata(venta("x", h, { pagado: 2, monto: 3 }))).toBe("POLVILLO (de OPERACION STALYN) · pagó $2.00 aparte");
    expect(detalleVentaSinPlata(venta("x", h, { propia: true }))).toBe("POLVILLO");
    expect(detalleVentaSinPlata(venta("x", h, { tipo: "POR_ASIGNAR", dueno: null, propia: true }))).toBe("POLVILLO · de quién es el arroz se decide después");
    expect(detalleVentaSinPlata(venta("x", h, { tipo: "AGRICULTOR" }))).toBe("POLVILLO (de OPERACION STALYN) · a su cuenta de agricultor");
    expect(detalleVentaSinPlata(venta("x", h, { tipo: "FOMENTO" }))).toBe("POLVILLO (de OPERACION STALYN) · a su fomento");
    expect(detalleVentaSinPlata(venta("x", h, { tipo: "DUENO" }))).toBe("POLVILLO (de OPERACION STALYN)");
    expect(detalleVentaSinPlata(venta("x", h, { productos: null }))).toBe("venta detalle (de OPERACION STALYN)");
  });
});

// 🔄 Traslado efectivo ↔ banco (dueño 2026-12-08): una sola fila con lo que movió la gaveta y lo que movió el banco.
describe("Hoja del día · traslado efectivo ↔ banco", () => {
  const pata = (id: string, movement: string, medio: string, reference_id: string | null) => ({
    ...mov(id, 200, "2026-12-07T20:00:00Z", 300), movement, medio, category: "TRASPASO_INTERNO", reference_type: "traspaso_interno", reference_id,
    description: "Depósito del efectivo al banco"
  });
  it("el depósito es una fila: −300 en la gaveta y +300 en el banco, marcada como traslado", () => {
    const movs = [pata("SALE", "EXPENSE", "EFECTIVO", null), pata("ENTRA", "INCOME", "BANCO", "SALE")] as unknown as Movs;
    const { filas } = armarFilas(DIA, movs, []);
    expect(filas).toHaveLength(1);
    expect(filas[0]).toMatchObject({ k: "m:SALE", efecto: -300, banco: 300, traslado: true, sin_gaveta: "" });
  });
  it("un pago por el banco no mueve la gaveta pero sí el banco", () => {
    const m = { ...mov("TRANSF", 300, "2026-12-07T21:00:00Z", 50), medio: "BANCO" };
    const { filas } = armarFilas(DIA, [m] as unknown as Movs, []);
    expect(filas[0]).toMatchObject({ efecto: 0, banco: 50, traslado: false, sin_gaveta: "banco" });
  });
});

describe("Hoja del día · lo anulado OTRO día es como borrar la fila", () => {
  const original = () => ({ ...mov("CUCA", 100, "2026-12-07T15:00:00Z", 11), reversed_at: new Date("2026-12-08T15:00:00Z"), reversed_reason: "error", anulado_dia: "2026-12-08", borrado: true });
  const contra = () => ({ ...mov("X", 200, "2026-12-08T15:00:00Z", 11), movement: "EXPENSE", reversal_of: "CUCA", original_dia: "2026-12-07", borrado: true });

  it("en su día sale entre los anulados y no suma", () => {
    const { filas, anulados } = armarFilas(DIA, marcarBorrados([original()], DIA) as unknown as Movs, []);
    expect(filas).toEqual([]);
    expect(anulados.map((f) => [f.quien, f.efecto])).toEqual([["CUCA", 0]]);
  });
  it("el día en que se anuló no aparece la devolución", () => {
    const { filas, anulados } = armarFilas("2026-12-08", marcarBorrados([contra()], "2026-12-08") as unknown as Movs, []);
    expect([...filas, ...anulados]).toEqual([]);
  });
  it("anulado en otro mes (o en otra caja) sigue en las dos fechas", () => {
    const { filas } = armarFilas("2026-12-08", marcarBorrados([{ ...contra(), borrado: false }], "2026-12-08") as unknown as Movs, []);
    expect(filas.map((f) => f.efecto)).toEqual([-11]);
  });
});

// 🤝 Venta a otro socio (2026-12-18): la venta se ve sin sumar (lo que quedó debiendo) y lo pagado al momento con el otro socio.
describe("Hoja del día · venta a otro socio", () => {
  it("lo que quedó debiendo se ve en su hora, sin mover la gaveta", () => {
    const v = venta("OPERACION ROVINSON", "2026-12-07T18:25:00Z", { tipo: "SOCIO", productos: "Flor", monto: 30, pagado: 10, dueno: "OPERACION STALYN", propia: true });
    expect(detalleVentaSinPlata(v)).toBe("Flor · 🤝 venta a otro socio · pagó $10.00 aparte · lo demás queda debiendo");
    const { filas } = armarFilas(DIA, dos(), [], [v]);
    expect(filas.find((f) => f.k === "v:OPERACION ROVINSON")).toMatchObject({ quien: "OPERACION ROVINSON", monto: 30, efecto: 0, sin_gaveta: "venta_socio" });
    expect(filas.reduce((s, f) => s + f.efecto, 0)).toBe(12);
  });

  it("si no pagó nada, no dice «pagó aparte»", () => {
    expect(detalleVentaSinPlata(venta("CEYRO", "2026-12-07T18:25:00Z", { tipo: "SOCIO", productos: "Rechazo", propia: true })))
      .toBe("Rechazo · 🤝 venta a otro socio · lo demás queda debiendo");
  });

  it("el cobro y el pago al momento dicen con qué socio fue y qué se vendió", () => {
    expect(quienYQue("🤝 Venta a OPERACION ROVINSON: Flor 1.00 QQ (venta VEN-1) · «para su pedido»", "Cobro entre socios"))
      .toEqual(["OPERACION ROVINSON", "🤝 le vendió Flor 1.00 QQ (venta VEN-1) · «para su pedido»"]);
    expect(quienYQue("🤝 Compra a OPERACION STALYN: Flor 1.00 QQ (venta VEN-1)", "Pago entre socios"))
      .toEqual(["OPERACION STALYN", "🤝 le compró Flor 1.00 QQ (venta VEN-1)"]);
    // Lo escrito al corregir sigue siendo el «qué se hizo».
    expect(quienYQue("🤝 Venta a CEYRO: Flor 1.00 QQ (venta VEN-1) · 💬 era para la tienda", null)).toEqual(["CEYRO", "era para la tienda"]);
  });

  it("el cobro de la cuenta entre socios es un cobro, y su pago un pago", () => {
    expect(flujoDeMovimiento({ category: "COBRO_ENTRE_SOCIOS", reference_type: "accounts_receivable" })).toBe("cobro");
    expect(flujoDeMovimiento({ category: "PAGO_ENTRE_SOCIOS", reference_type: "accounts_payable" })).toBe("pago");
  });
});
