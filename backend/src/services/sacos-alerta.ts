import type { PoolClient } from "pg";
import { anotarAvisoSaco } from "../http/avisos-sacos.js";
import { getMatrizId } from "./matriz.js";
import { notificar } from "./notificaciones.js";

/**
 * 🧵 Después de BAJAR sacos: si la marca quedó en su mínimo o por debajo, la pantalla avisa (cabecera X-Avisos-Sacos)
 * y, solo cuando CRUZA el mínimo con esta bajada (antes estaba arriba), llega a la campanita del dueño de los sacos
 * (o de la Matriz). Sin mínimo (0) no avisa. Va dentro de la misma transacción: si se deshace, no queda notificación.
 */
export async function revisarMinimoSaco(client: Pick<PoolClient, "query">, sackId: string, bajados: number): Promise<void> {
  if (!(bajados > 0)) return;
  const s = (await client.query(
    "SELECT id, tipo, stock::float AS stock, stock_minimo::float AS minimo, accionista_id FROM sack_inventory WHERE id = $1", [sackId]
  )).rows[0] as { id: string; tipo: string; stock: number; minimo: number; accionista_id: string | null } | undefined;
  if (!s || !(s.minimo > 0) || s.stock > s.minimo) return;
  anotarAvisoSaco({ sack_id: s.id, tipo: s.tipo, quedan: s.stock, minimo: s.minimo });
  if (s.stock + bajados <= s.minimo) return; // ya estaba bajo: la campanita avisó cuando cruzó
  const quien = s.accionista_id ?? await getMatrizId(client as PoolClient);
  await notificar(client as PoolClient, {
    accionistaId: quien, tipo: "SACOS",
    titulo: `Sacos por acabarse: ${s.tipo}`,
    mensaje: `Quedan ${s.stock} sacos ${s.tipo} (mínimo ${s.minimo}). Bajaron ${bajados}. Hay que comprar.`,
    referenciaTipo: "sack_inventory", referenciaId: s.id
  });
}
