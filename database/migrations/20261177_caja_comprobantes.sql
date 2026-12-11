-- 📎 Foto de la nota de venta o factura en Compra / Gasto de la Caja (dueño 2026-12-11). Opcional.
-- ref_id = id del egreso (cash_movements) o de la Cuenta por Pagar (accounts_payable) que dejó el gasto.
CREATE TABLE IF NOT EXISTS caja_comprobantes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_id UUID NOT NULL,
  archivo_url TEXT NOT NULL,
  nombre TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_caja_comprobantes_ref ON caja_comprobantes (ref_id);
