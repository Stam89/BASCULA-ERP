import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";

/**
 * 🧵 AVISOS DE SACOS POR ACABARSE (dueño 2026-12-03). Cualquier guardado que baje sacos (Producción, Empacar adelantado,
 * preparar un pedido, servicio de pilada) anota aquí la marca que quedó en su mínimo o por debajo (services/sacos-alerta.ts).
 * Al responder con éxito, la lista viaja en la cabecera `X-Avisos-Sacos` (JSON en URI) y la pantalla muestra el aviso
 * amarillo sin que cada ruta tenga que devolverlo.
 */
export type AvisoSaco = { sack_id: string; tipo: string; quedan: number; minimo: number };
const contexto = new AsyncLocalStorage<{ avisos: AvisoSaco[] }>();

export function anotarAvisoSaco(a: AvisoSaco): void {
  const store = contexto.getStore();
  if (!store) return;
  const i = store.avisos.findIndex((x) => x.sack_id === a.sack_id);
  if (i >= 0) store.avisos[i] = a; else store.avisos.push(a);
}

export function avisosSacosMiddleware(_req: Request, res: Response, next: NextFunction) {
  const store = { avisos: [] as AvisoSaco[] };
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    if (store.avisos.length && res.statusCode < 400 && !res.headersSent) {
      res.setHeader("X-Avisos-Sacos", encodeURIComponent(JSON.stringify(store.avisos)));
      res.setHeader("Access-Control-Expose-Headers", "X-Avisos-Sacos");
    }
    return json(body);
  };
  contexto.run(store, () => next());
}
