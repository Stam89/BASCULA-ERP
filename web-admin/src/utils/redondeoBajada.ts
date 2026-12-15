// 💵 Bajada de carro (dueño 2026-12-15): se redondea a 10 centavos SOLO el total que sale de la caja, no a cada persona
// ($28.36 + $0.35 = $28.71 → $28.70). Los centavos de diferencia van a quien más ganó, para que el recibo sume exacto.
// Mismo cálculo que el servidor: backend/src/services/redondeo-bajada.ts (una prueba los compara).
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function totalBajada(exacto: number): number {
  const t = Math.round(r2(exacto) * 10) / 10;
  return t > 0 ? t : r2(exacto); // $0.04 no se vuelve $0.00
}

/** Devuelve lo que se le paga a cada uno (mismo orden). `pagado` = total que de verdad salió de caja (recibo ya hecho). */
export function repartirRedondeo(personas: Array<{ nombre: string; exacto: number }>, pagado?: number | null): { total: number; montos: number[] } {
  const exacto = r2(personas.reduce((a, p) => a + p.exacto, 0));
  const total = pagado != null ? r2(pagado) : totalBajada(exacto);
  const montos = personas.map((p) => r2(p.exacto));
  let mayor = -1;
  personas.forEach((p, i) => {
    if (mayor < 0 || p.exacto > personas[mayor].exacto || (p.exacto === personas[mayor].exacto && p.nombre < personas[mayor].nombre)) mayor = i;
  });
  if (mayor >= 0) montos[mayor] = r2(montos[mayor] + total - exacto);
  return { total, montos };
}
