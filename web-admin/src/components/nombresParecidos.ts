// 👥 Nombres parecidos en el directorio de clientes (pedido del dueño 2026-12-07: LENI y LENIN eran la misma persona y
// quedaron como dos clientes). Al escribir un nombre que no está, se ofrecen los que se le parecen para no crear otro.

/** Sin tildes, en mayúsculas y con un solo espacio: «Lenin  Pérez» → «LENIN PEREZ». Lógica pura. */
export const normalizarNombre = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/\s+/g, " ").trim();

/** Personas cuyo nombre se parece a lo escrito: el nombre o una de sus palabras empieza con lo escrito, o al revés
 *  («LENI» → LENIN; «JUAN CARLOS P» → JUAN CARLOS). Desde 3 letras. Lógica pura. */
export function parecidos<T extends { full_name: string }>(texto: string, personas: T[], max = 3): T[] {
  const t = normalizarNombre(texto);
  if (t.length < 3) return [];
  return personas.filter((p) => {
    const n = normalizarNombre(p.full_name);
    return n !== t && (n.startsWith(t) || t.startsWith(n) || n.split(" ").some((w) => w.length >= 3 && (w.startsWith(t) || t.startsWith(w))));
  }).slice(0, max);
}
