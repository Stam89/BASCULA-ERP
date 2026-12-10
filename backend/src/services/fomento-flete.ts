import type { PoolClient } from "pg";
import { ApiError } from "../http/error-handler.js";
import { round2 } from "../utils/rice-formulas.js";
import { cruzarMatrizConTransporte } from "./campo-compensar.js";

// 🚚 FLETE AL FOMENTADO (dueño 2026-12-10): un carro de Transporte y Cosechadora le lleva al agricultor fomentado los
// insumos (cuando llega el informe del agroquímico) o semilla/arroz. Valor fijo por viaje y cada agricultor paga su
// flete completo. Un solo registro mueve tres cuentas, sin caja:
//  · fomento_entregas: el flete se suma al fomento del agricultor (se le descuenta al liquidar, como un insumo).
//  · campo_servicios tipo 'flete', origen 'fomento_flete' = la entrega → CxC de Transporte contra el socio dueño.
//  · accounts_payable 'campo_servicio' → Por Pagar espejo del socio a Transporte.
// Borrar la entrega del fomento quita el flete (si Transporte todavía no cobró nada).

export const MOTIVOS_FLETE = { INSUMOS: "llevada de insumos", SEMILLA: "llevada de semilla/arroz" } as const;
export type MotivoFlete = keyof typeof MOTIVOS_FLETE;

export type FleteFomento = {
  fomentoId: string; fecha: string; activoId: string; monto: number; motivo: MotivoFlete;
  nota?: string | null; userId?: string | null;
};

export async function registrarFleteFomento(client: PoolClient, f: FleteFomento) {
  const monto = round2(Number(f.monto));
  if (!(monto > 0.005)) throw new ApiError(400, "Indica el valor del flete.");
  if (monto > 1000) throw new ApiError(400, `Un flete de $${monto.toFixed(2)} por un viaje no puede ser: revisa el valor.`);
  if (!f.activoId) throw new ApiError(400, "Elige el carro de Transporte y Cosechadora que hizo el viaje.");

  const fo = (await client.query(
    `SELECT f.id, f.farmer_name, f.accionista_id, f.liquidado_at, a.name AS socio
       FROM fomentos f JOIN accionistas a ON a.id = f.accionista_id WHERE f.id = $1 FOR UPDATE OF f`, [f.fomentoId]
  )).rows[0];
  if (!fo) throw new ApiError(404, "Fomento no encontrado.");
  if (fo.liquidado_at) throw new ApiError(409, `Al fomento de ${fo.farmer_name} ya se le hizo la cuenta.`);

  const activo = (await client.query(
    "SELECT id, nombre, tipo FROM campo_activos WHERE id = $1 AND activo = true", [f.activoId]
  )).rows[0];
  if (!activo) throw new ApiError(404, "El carro elegido no existe o está inactivo en Transporte y Cosechadora.");
  if (String(activo.tipo).toLowerCase() === "cosechadora") throw new ApiError(400, "Elige un camión o vehículo de transporte, no una cosechadora.");

  const motivo = MOTIVOS_FLETE[f.motivo] ?? MOTIVOS_FLETE.INSUMOS;
  const nota = f.nota?.trim() ? ` · ${f.nota.trim()}` : "";
  const entrega = (await client.query(
    "INSERT INTO fomento_entregas (fomento_id, fecha, valor, concepto) VALUES ($1, $2::date, $3, $4) RETURNING id",
    [fo.id, f.fecha, monto, `🚚 Flete · ${motivo} · ${activo.nombre}${nota}`.slice(0, 450)]
  )).rows[0];
  await client.query("UPDATE fomentos SET status = 'ACTIVOS' WHERE id = $1 AND status = 'APROBADOS'", [fo.id]);

  const cli = (await client.query(
    `INSERT INTO campo_clientes (nombre, tipo) VALUES ($1, 'piladora')
     ON CONFLICT (lower(trim(nombre))) DO UPDATE SET tipo = 'piladora' RETURNING id`, [fo.socio]
  )).rows[0];
  const servicio = (await client.query(
    `INSERT INTO campo_servicios (fecha, cliente_id, activo_id, tipo, qq, precio_unitario, valor, notas, created_by, origen_tipo, origen_id)
     VALUES ($1, $2, $3, 'flete', NULL, NULL, $4, $5, $6, 'fomento_flete', $7) RETURNING id`,
    [f.fecha, cli.id, activo.id, monto, `Flete al fomentado ${fo.farmer_name} · ${motivo}${nota}`.slice(0, 450), f.userId ?? null, entrega.id]
  )).rows[0];
  await client.query(
    `INSERT INTO accounts_payable (accionista_id, reference_type, reference_id, description, amount, balance, status)
     VALUES ($1, 'campo_servicio', $2, $3, $4, $4, 'CONFIRMED')`,
    [fo.accionista_id, servicio.id, `Transporte y Cosechadora · Flete al fomentado ${fo.farmer_name} (${motivo})`.slice(0, 450), monto]
  );
  await cruzarMatrizConTransporte(client, fo.accionista_id, f.userId ?? null);
  return { entrega_id: entrega.id as string, servicio_id: servicio.id as string, agricultor: fo.farmer_name as string, socio: fo.socio as string, monto, carro: activo.nombre as string };
}

/** Al borrar una entrega del fomento: si era un flete, se va su CxC de Transporte y su Por Pagar espejo. */
export async function quitarFleteDeEntrega(client: PoolClient, entregaId: string): Promise<void> {
  const servicios = (await client.query(
    "SELECT id FROM campo_servicios WHERE origen_tipo = 'fomento_flete' AND origen_id = $1 FOR UPDATE", [entregaId]
  )).rows.map((r: { id: string }) => r.id);
  if (!servicios.length) return;
  const abonos = Number((await client.query(
    "SELECT COUNT(*)::int AS n FROM campo_movimientos WHERE servicio_id = ANY($1::uuid[])", [servicios]
  )).rows[0].n);
  if (abonos > 0) throw new ApiError(409, "Ese flete ya tiene cobros en Transporte y Cosechadora. Reversa esos cobros primero.");
  const pagado = (await client.query(
    `SELECT 1 FROM accounts_payable WHERE reference_type = 'campo_servicio' AND reference_id = ANY($1::uuid[])
        AND balance + 0.005 < amount LIMIT 1`, [servicios]
  )).rowCount;
  if (pagado) throw new ApiError(409, "Ese flete ya tiene abonos en Por Pagar. Regularízalos primero.");
  await client.query("DELETE FROM accounts_payable WHERE reference_type = 'campo_servicio' AND reference_id = ANY($1::uuid[])", [servicios]);
  await client.query("DELETE FROM campo_servicios WHERE id = ANY($1::uuid[])", [servicios]);
}
