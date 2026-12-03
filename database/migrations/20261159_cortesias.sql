-- 🎁 Cortesías (pedido del dueño 2026-12-02): arroz que se regala. Baja el stock del dueño del arroz (CEYRO o un socio),
-- NO mueve la caja y queda anotado con su valor al precio de venta como gasto «Cortesías» de ese dueño.
-- La salida de inventario es un inventory_movements con reference_type 'cortesia' y reference_id = cortesias.id.
-- Aditiva e idempotente.
CREATE TABLE IF NOT EXISTS cortesias (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  accionista_id UUID NOT NULL REFERENCES accionistas(id),          -- dueño del arroz (a quien se le carga el gasto)
  registrado_en UUID REFERENCES accionistas(id),                   -- caja/accionista desde donde se anotó
  product_id UUID NOT NULL REFERENCES products(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  quantity_qq NUMERIC(14,3) NOT NULL CHECK (quantity_qq > 0),
  unidad TEXT NOT NULL DEFAULT 'QQ' CHECK (unidad IN ('QQ', 'LIBRA')),
  cantidad NUMERIC(14,3) NOT NULL,                                 -- lo que se escribió (QQ o libras)
  precio_libra NUMERIC(14,4) NOT NULL DEFAULT 0,
  valor NUMERIC(14,2) NOT NULL DEFAULT 0,                          -- quantity_qq × 100 × precio_libra
  a_quien TEXT NOT NULL,
  motivo TEXT,
  fecha DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'America/Guayaquil')::date),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  anulada_at TIMESTAMPTZ,
  anulada_por UUID,
  anulada_motivo TEXT
);
CREATE INDEX IF NOT EXISTS cortesias_dueno_fecha_idx ON cortesias (accionista_id, fecha);
CREATE INDEX IF NOT EXISTS cortesias_fecha_idx ON cortesias (fecha);
