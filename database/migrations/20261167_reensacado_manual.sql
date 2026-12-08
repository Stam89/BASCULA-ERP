-- 🔁 Volver a ensacar A MANO (paso 3 del arreglo de pedidos, dueño 2026-12-08: «cuando está en otro saco y se necesita
-- armar un pedido se reensaca»). En Inventario › Sacos se abren N bultos llenos de una marca y peso (Oso 100 lb…) y ese
-- arroz vuelve a suelto (0.11 / Corriente) o se llena en otra marca y peso (Flor 10 lb…), sin esperar un pedido.
--  · Los sacos abiertos de 50 lb o más vuelven como «Saco Usado (Arrocillo)»; los chicos quedan para la venta por libra.
--  · Si se llena otra marca, bajan sus sacos vacíos (como «Empacar adelantado»).
-- Movimientos con reference_type 'reensacado_manual' y reference_id = reensacados_manuales.id; los de sacos llevan
-- «[reensacado-manual:<id>]» en el concepto. Aditiva e idempotente.
CREATE TABLE IF NOT EXISTS reensacados_manuales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  accionista_id UUID NOT NULL REFERENCES accionistas(id),     -- dueño del arroz
  product_id UUID NOT NULL REFERENCES products(id),           -- la marca que se abre
  peso_lb NUMERIC(10,2) NOT NULL,
  bultos INTEGER NOT NULL CHECK (bultos > 0),
  qq NUMERIC(14,3) NOT NULL,
  base_product_id UUID NOT NULL REFERENCES products(id),      -- 0.11 o Corriente
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  destino_sack_id UUID REFERENCES sack_inventory(id),         -- NULL = queda suelto
  destino_product_id UUID REFERENCES products(id),
  destino_peso_lb NUMERIC(10,2),
  destino_bultos INTEGER,
  destino_qq NUMERIC(14,3),
  sacos_usados INTEGER NOT NULL DEFAULT 0,                    -- los que fueron a «Saco Usado (Arrocillo)»
  nota TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  anulado_at TIMESTAMPTZ,
  anulado_por UUID
);
CREATE INDEX IF NOT EXISTS reensacados_manuales_fecha_idx ON reensacados_manuales (created_at DESC);
