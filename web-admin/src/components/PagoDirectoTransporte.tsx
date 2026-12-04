import { useEffect, useState } from "react";
import { apiGet } from "../api";

type Cxp = { acreedor: string; saldo: number; estado: string };

/**
 * 💸 ¿A dónde fue la plata? Lo que el socio le debe a Transporte puede entrar a la caja de Transporte (lo normal) o
 * pagarse DIRECTO a alguien a quien Transporte le debe (p. ej. REPUESTO LOZANO): baja las dos deudas sin pasar por la
 * caja de Transporte (dueño 2026-12-04).
 */
export function PagoDirectoTransporte({ value, onChange }: { value: string; onChange: (acreedor: string) => void }) {
  const [acreedores, setAcreedores] = useState<Array<{ nombre: string; saldo: number }>>([]);
  useEffect(() => {
    apiGet<{ cuentas: Cxp[] }>("/campo/cxp?estado=pendiente")
      .then(({ cuentas: rows }) => {
        const m = new Map<string, number>();
        for (const r of rows) m.set(r.acreedor, Math.round(((m.get(r.acreedor) ?? 0) + Number(r.saldo)) * 100) / 100);
        setAcreedores([...m].filter(([, s]) => s > 0.005).map(([nombre, saldo]) => ({ nombre, saldo })).sort((a, b) => b.saldo - a.saldo));
      })
      .catch(() => setAcreedores([]));
  }, []);
  if (!acreedores.length) return null;
  return (
    <label style={{ display: "block", margin: "8px 0" }}>
      <span style={{ fontWeight: 700 }}>💸 ¿A quién se le entregó la plata?</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{ width: "100%" }}>
        <option value="">A Transporte (entra a su caja)</option>
        {acreedores.map((a) => (
          <option key={a.nombre} value={a.nombre}>Directo a {a.nombre} — Transporte le debe ${a.saldo.toFixed(2)}</option>
        ))}
      </select>
      {value && (
        <small className="muted" style={{ display: "block", marginTop: 4 }}>
          Sale de esta caja, baja lo que se le debe a Transporte y baja lo que Transporte le debe a {value}. No pasa por la caja de Transporte.
        </small>
      )}
    </label>
  );
}
