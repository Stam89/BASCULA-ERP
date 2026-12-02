// 📟 Licencias de PesaYa (la app de báscula para vender a otras piladoras; pedido del dueño 2026-12-01).
//
// La tablet del comprador muestra su «código de la tablet» (8 letras). Aquí el dueño escribe ese código, el cliente y
// hasta cuándo vale, y el ERP firma una licencia con su LLAVE PRIVADA (ECDSA P-256). La app trae solo la llave PÚBLICA:
// puede comprobar el código sin internet, pero nadie puede fabricar códigos sin esta llave.
//
// La llave privada vive SOLO en backend/.pesaya-licencias.pem (fuera de git, con copia en C:\BASCULA-Respaldos). Si se
// pierde, las tablets ya activadas siguen andando, pero no se pueden sacar códigos nuevos para esa versión de la app.

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const backendDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ARCHIVO_LLAVE = path.join(backendDir, ".pesaya-licencias.pem");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let valor = 0;
  let salida = "";
  for (const b of bytes) {
    valor = (valor << 8) | b;
    bits += 8;
    while (bits >= 5) {
      salida += B32[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) salida += B32[(valor << (5 - bits)) & 31];
  return salida;
}

/** El código que muestra la tablet: 8 letras/números de base32, sin guiones ni espacios. */
export function normalizarCodigoTablet(texto: string): string {
  // En base32 no hay 0, 1 ni 8: si los escriben es la O, la I o la B (en la tablet «6AO2» se lee como «6A02»).
  const limpio = String(texto ?? "").toUpperCase().replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B").replace(/[^A-Z2-7]/g, "");
  if (limpio.length !== 8) throw new Error("El código de la tablet tiene 8 letras o números (por ejemplo ABCD-EF23).");
  return limpio;
}

/** Lo que se firma. La app arma exactamente el mismo texto para comprobar. */
export function mensajeLicencia(codigoTablet: string, vence: string | null): string {
  return `PESAYA1|${codigoTablet}|${vence ? vence.replace(/-/g, "") : "00000000"}`;
}

/** Código para escribir/pegar en la tablet: fecha (o 00000000 = sin vencimiento) + firma, en grupos de 5. */
export function armarCodigo(vence: string | null, firma: Uint8Array): string {
  const todo = (vence ? vence.replace(/-/g, "") : "00000000") + base32(firma);
  return todo.match(/.{1,5}/g)!.join("-");
}

export function firmar(mensaje: string, llavePrivadaPem: string): Uint8Array {
  return crypto.sign("sha256", Buffer.from(mensaje, "utf8"), { key: llavePrivadaPem, dsaEncoding: "ieee-p1363" });
}

export function leerLlavePrivada(): string | null {
  try {
    const pem = fs.readFileSync(ARCHIVO_LLAVE, "utf8");
    return pem.includes("PRIVATE KEY") ? pem : null;
  } catch {
    return null;
  }
}

/** Llave pública (base64 DER) para comprobar que la app trae la misma. */
export function llavePublicaDe(pem: string): string {
  return crypto.createPublicKey(pem).export({ type: "spki", format: "der" }).toString("base64");
}

export function generarCodigoLicencia(codigoTablet: string, vence: string | null, llavePrivadaPem: string): string {
  const tablet = normalizarCodigoTablet(codigoTablet);
  if (vence !== null && !/^\d{4}-\d{2}-\d{2}$/.test(vence)) throw new Error("Fecha de vencimiento no válida.");
  return armarCodigo(vence, firmar(mensajeLicencia(tablet, vence), llavePrivadaPem));
}
