// 📎 Nota de venta / factura (dueño 2026-12-11): la foto se achica aquí (máx. 1600 px, JPG) para que suba rápido con
// datos móviles; un PDF va tal cual si pesa menos de 1.4 MB.
export async function leerComprobante(file: File): Promise<{ dataUrl: string; nombre: string }> {
  const comoDataUrl = (b: Blob) => new Promise<string>((ok, mal) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => mal(new Error("No se pudo leer el archivo")); r.readAsDataURL(b); });
  if (file.type === "application/pdf") {
    if (file.size > 1_400_000) throw new Error("El PDF pesa mucho (máximo 1.4 MB): mejor sube una foto de la nota.");
    return { dataUrl: await comoDataUrl(file), nombre: file.name };
  }
  if (!file.type.startsWith("image/")) throw new Error("Sube una foto o un PDF.");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => mal(new Error("No se pudo abrir la foto")); i.src = url; });
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement("canvas"); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    return { dataUrl: c.toDataURL("image/jpeg", 0.72), nombre: file.name };
  } finally { URL.revokeObjectURL(url); }
}
