// ⚠️ Secadoras y Tendal: avisa que hay ingresos sin secar del OTRO tipo de arroz. La lista solo muestra el tipo
// elegido (abre en 0.11) y un ticket de Corriente parecía perdido (caso JOSE PIZA, dueño 2026-12-15).
type Ingreso = { id: string; etiqueta: string; agricultor?: string | null; quintales: number };

const MAX_FILAS = 3;

export function AvisoOtroTipo({ tipo, ingresos, onVer }: { tipo: "0.11" | "CORRIENTE"; ingresos: Ingreso[]; onVer: () => void }) {
  if (ingresos.length === 0) return null;
  const nombre = tipo === "CORRIENTE" ? "Corriente" : "0.11";
  const resto = ingresos.length - MAX_FILAS;
  return (
    <div role="status" style={{ gridColumn: "1 / -1", display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", background: "#fffbeb", border: "1px solid #fcd34d", color: "#92400e", borderRadius: 10, padding: "8px 12px", fontSize: 13 }}>
      <div style={{ flex: "1 1 200px", minWidth: 0 }}>
        <strong>⚠️ También hay {ingresos.length} ingreso{ingresos.length === 1 ? "" : "s"} de {nombre} sin secar</strong>
        {ingresos.slice(0, MAX_FILAS).map((i) => (
          <div key={i.id}>{i.etiqueta} · {i.agricultor ?? "Sin agricultor"} · {i.quintales.enReal()} QQ</div>
        ))}
        {resto > 0 && <div>y {resto} más</div>}
      </div>
      <button type="button" className="btnSecondary" onClick={onVer} style={{ minHeight: 40, padding: "8px 14px", fontWeight: 700 }}>Ver {nombre}</button>
    </div>
  );
}
