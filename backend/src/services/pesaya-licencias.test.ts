import crypto from "crypto";
import { describe, expect, it } from "vitest";
import { armarCodigo, base32, generarCodigoLicencia, mensajeLicencia, normalizarCodigoTablet } from "./pesaya-licencias.js";

// Llave de PRUEBA, creada aquí mismo (nunca la real de backend/.pesaya-licencias.pem).
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function base32ABytes(texto: string): Buffer {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let valor = 0;
  const out: number[] = [];
  for (const c of texto) {
    valor = (valor << 5) | A.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

describe("licencias de PesaYa", () => {
  it("base32 como RFC 4648 sin relleno", () => {
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32(Buffer.from("f"))).toBe("MY");
  });

  it("lee el código de la tablet con guion, espacios o minúsculas", () => {
    expect(normalizarCodigoTablet(" abcd-ef23 ")).toBe("ABCDEF23");
    expect(() => normalizarCodigoTablet("ABC")).toThrow();
    expect(normalizarCodigoTablet("XPRE-6A02")).toBe("XPRE6AO2");
    expect(normalizarCodigoTablet("1B8C-DE23")).toBe("IBBCDE23");
  });

  it("el código lleva la fecha y una firma que la llave pública comprueba", () => {
    const codigo = generarCodigoLicencia("ABCD-EF23", "2027-12-31", pem);
    const limpio = codigo.replace(/-/g, "");
    expect(limpio.slice(0, 8)).toBe("20271231");
    const firma = base32ABytes(limpio.slice(8));
    expect(firma.length).toBe(64);
    const ok = crypto.verify("sha256", Buffer.from(mensajeLicencia("ABCDEF23", "2027-12-31")), { key: publicKey, dsaEncoding: "ieee-p1363" }, firma);
    expect(ok).toBe(true);
    // Otra tablet u otra fecha: la misma firma ya no sirve.
    expect(crypto.verify("sha256", Buffer.from(mensajeLicencia("ABCDEF24", "2027-12-31")), { key: publicKey, dsaEncoding: "ieee-p1363" }, firma)).toBe(false);
    expect(crypto.verify("sha256", Buffer.from(mensajeLicencia("ABCDEF23", "2028-12-31")), { key: publicKey, dsaEncoding: "ieee-p1363" }, firma)).toBe(false);
  });

  it("sin vencimiento va con 00000000", () => {
    const codigo = generarCodigoLicencia("ABCDEF23", null, pem);
    expect(codigo.replace(/-/g, "").slice(0, 8)).toBe("00000000");
    expect(armarCodigo(null, new Uint8Array(64)).split("-").every((g) => g.length <= 5)).toBe(true);
  });
});
