import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { CLAVE_VALIDA, firmarPaseCorregir, tienePaseCorregir } from "./clave-corregir.js";

const req = (pase: string | undefined, userId: string | undefined) =>
  ({ header: (n: string) => (n === "X-Clave-Corregir" ? pase : undefined), user: userId ? { id: userId } : undefined }) as never;

describe("clave para corregir", () => {
  it("el pase sirve solo al usuario que escribió la clave", () => {
    const { pase } = firmarPaseCorregir("u1");
    expect(tienePaseCorregir(req(pase, "u1"))).toBe(true);
    expect(tienePaseCorregir(req(pase, "u2"))).toBe(false);
    expect(tienePaseCorregir(req(undefined, "u1"))).toBe(false);
    expect(tienePaseCorregir(req(pase, undefined))).toBe(false);
  });

  it("un token de sesión no sirve como pase, ni uno vencido", () => {
    const sesion = jwt.sign({ t: "corregir", uid: "u1" }, env.jwtSecret, { expiresIn: "10m" });
    expect(tienePaseCorregir(req(sesion, "u1"))).toBe(false);
    const vencido = jwt.sign({ t: "corregir", uid: "u1", exp: Math.floor(Date.now() / 1000) - 5 }, `${env.jwtSecret}:clave-corregir`);
    expect(tienePaseCorregir(req(vencido, "u1"))).toBe(false);
  });

  it("la clave es de 4 a 8 números", () => {
    expect(CLAVE_VALIDA.test("1234")).toBe(true);
    expect(CLAVE_VALIDA.test("12345678")).toBe(true);
    expect(CLAVE_VALIDA.test("123")).toBe(false);
    expect(CLAVE_VALIDA.test("12a4")).toBe(false);
  });
});
