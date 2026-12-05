/** Pesaje de salida de un pedido en la tablet de báscula (dueño 2026-12-04). */
import { useState } from "react";
import { FotosTicket } from "./FotosTicket";

export type PesajeSalida = {
  numero: string; estado: "espera" | "completo"; placa: string | null; peso_vacio: number; peso_lleno: number; peso_neto: number; qq: number; fecha: string | null; fotos?: number;
};

const f2 = (n: number) => (Math.round(n * 100) / 100).toLocaleString("es-EC", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const kg = (n: number) => `${Math.round(n).toLocaleString("es-EC")} kg`;

/**
 * ⚖️ Lo que pesó el camión en la báscula al salir con el pedido: QQ = (lleno − vacío) × 2.2046 ÷ 100, comparado con
 * lo pedido. Si todavía está «en espera» (solo se pesó vacío), lo dice.
 */
export function PesoBascula({ pesajes, qqPedido, compacto = false }: { pesajes?: PesajeSalida[] | null; qqPedido: number; compacto?: boolean }) {
  const [verFotos, setVerFotos] = useState<string | null>(null);
  const lista = pesajes ?? [];
  if (!lista.length) return null;
  const conFotos = lista.filter((p) => Number(p.fotos) > 0);
  const completos = lista.filter((p) => p.estado === "completo");
  const enEspera = lista.filter((p) => p.estado === "espera");
  const qq = Math.round(completos.reduce((s, p) => s + Number(p.qq || 0), 0) * 100) / 100;
  const dif = Math.round((qq - qqPedido) * 100) / 100;
  // Tolerancia: medio quintal (los sacos y la báscula no cuadran al gramo).
  const tono = !completos.length ? "espera" : Math.abs(dif) <= 0.5 ? "ok" : dif > 0 ? "mas" : "menos";
  const colores: Record<string, { bg: string; borde: string; texto: string }> = {
    ok: { bg: "#f0fdf4", borde: "#bbf7d0", texto: "#15803d" },
    mas: { bg: "#fff7ed", borde: "#fed7aa", texto: "#c2410c" },
    menos: { bg: "#fef2f2", borde: "#fecaca", texto: "#b91c1c" },
    espera: { bg: "#f8fafc", borde: "#e2e8f0", texto: "#475569" }
  };
  const c = colores[tono];
  const ayuda = lista.map((p) => `Ticket ${p.numero}${p.placa ? ` · ${p.placa}` : ""}: vacío ${kg(p.peso_vacio)}`
    + (p.estado === "completo" ? ` · lleno ${kg(p.peso_lleno)} · neto ${kg(p.peso_neto)} = ${f2(p.qq)} QQ` : " · falta pesarlo lleno")).join("\n");
  return (
    <div title={ayuda} style={{ background: c.bg, border: `1px solid ${c.borde}`, borderRadius: 8, padding: compacto ? "4px 8px" : "8px 12px", fontSize: compacto ? 12 : 13 }}>
      <span style={{ fontWeight: 800, color: c.texto }}>
        ⚖️ Báscula: {completos.length ? `${f2(qq)} QQ` : "en espera"}
      </span>
      {completos.length > 0 && (
        <span style={{ color: c.texto }}>
          {" "}· pedido {f2(qqPedido)} QQ · {tono === "ok" ? "✓ cuadra" : `${dif > 0 ? "sobran" : "faltan"} ${f2(Math.abs(dif))} QQ`}
        </span>
      )}
      {enEspera.length > 0 && (
        <small style={{ display: "block", color: "#64748b" }}>
          {enEspera.length === 1 ? `Ticket ${enEspera[0].numero}: pesado vacío (${kg(enEspera[0].peso_vacio)}), falta pesarlo lleno` : `${enEspera.length} camiones pesados vacíos, falta pesarlos llenos`}
        </small>
      )}
      {conFotos.length > 0 && (
        <span style={{ display: "inline-flex", gap: 4, marginLeft: 6 }}>
          {conFotos.map((p) => (
            <button key={p.numero} type="button" className="btnGhost" style={{ padding: "0 6px", fontSize: 12 }}
              title={`Fotos del camión · ${p.numero}`} onClick={(e) => { e.stopPropagation(); setVerFotos(p.numero); }}>
              📷 {conFotos.length > 1 ? p.numero : ""}{Number(p.fotos) > 1 ? ` ×${p.fotos}` : ""}
            </button>
          ))}
        </span>
      )}
      {verFotos && (
        <FotosTicket ticketId={verFotos} titulo={`Salida ${verFotos}`} onCerrar={() => setVerFotos(null)}
          rutaLista={`/orders/bascula-fotos/${encodeURIComponent(verFotos)}`} rutaFoto={(id) => `/orders/bascula-foto/${id}`} />
      )}
      {!compacto && completos.length > 0 && (
        <small style={{ display: "block", color: "#64748b" }}>
          {completos.map((p) => `${p.numero}${p.placa ? ` ${p.placa}` : ""}: ${kg(p.peso_lleno)} − ${kg(p.peso_vacio)} = ${kg(p.peso_neto)}`).join(" · ")}
        </small>
      )}
    </div>
  );
}
