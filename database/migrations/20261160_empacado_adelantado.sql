-- 📦 Empacado adelantado (pedido del dueño 2026-12-02): producción llena bultos de una marca SIN pedido.
-- En ese momento bajan los sacos vacíos de la marca y el arroz base (0.11 / Corriente) pasa a bultos llenos de la
-- marca (inventory_movements con sack_weight_lb). Al preparar el pedido esos bultos salen primero sin volver a gastar
-- sacos. Movimientos con reference_type 'empacado_adelantado' y reference_id = empacados_adelantados.id.
-- Aditiva e idempotente.
CREATE TABLE IF NOT EXISTS empacados_adelantados (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  accionista_id UUID NOT NULL REFERENCES accionistas(id),     -- dueño del arroz
  sack_id UUID NOT NULL REFERENCES sack_inventory(id),
  product_id UUID NOT NULL REFERENCES products(id),           -- la marca (Flor, Oso…)
  base_product_id UUID NOT NULL REFERENCES products(id),      -- 0.11 o Corriente
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  bultos INTEGER NOT NULL CHECK (bultos > 0),
  peso_lb NUMERIC(10,2) NOT NULL,
  qq NUMERIC(14,3) NOT NULL,
  nota TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  anulado_at TIMESTAMPTZ,
  anulado_por UUID
);
CREATE INDEX IF NOT EXISTS empacados_adelantados_fecha_idx ON empacados_adelantados (created_at DESC);
