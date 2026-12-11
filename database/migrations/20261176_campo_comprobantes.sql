-- 📎 Nota de venta / factura de un gasto de Transporte (dueño 2026-12-11): foto o PDF OPCIONAL. Un archivo puede
-- colgar de varias filas (la hoja de vida, el egreso y la Cuenta por Pagar de la misma nota): una fila por cada una.
CREATE TABLE IF NOT EXISTS campo_comprobantes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_id       UUID NOT NULL,
  archivo_url  TEXT NOT NULL,
  nombre       TEXT,
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campo_comprobantes_ref_idx ON campo_comprobantes (ref_id);
