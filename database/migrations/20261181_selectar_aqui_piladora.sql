-- 🔁 Selectar AQUÍ en la piladora (pedido del dueño 2026-12-18): el rechazo (u otro producto) se vuelve a pasar por la
-- selectora de JACOBO MACIAS que está en la piladora, con el pilador y el estibador de la planta. Es un lote de Selección
-- que entra y sale el mismo día (COMPLETED): proveedor = el dueño de la selectora, cuenta 'selectora_servicio' a su tarifa,
-- y los pagos del pilador y el estibador en nómina (worker_payments.reference_type = 'selection_batch').
-- Aditiva e idempotente: los lotes que ya existen quedan como envíos a un proveedor de afuera.
ALTER TABLE selection_batches ADD COLUMN IF NOT EXISTS en_piladora BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE selection_batches ADD COLUMN IF NOT EXISTS pilador_name TEXT;
ALTER TABLE selection_batches ADD COLUMN IF NOT EXISTS estibador_name TEXT;
-- El cobro de la selectora queda en selectora_cargos como el de Producción (así lo ve Por Pagar con el nombre del dueño de
-- la selectora y se le puede descontar su préstamo): sin pilada, apunta al lote de Selección.
ALTER TABLE selectora_cargos ALTER COLUMN processing_batch_id DROP NOT NULL;
ALTER TABLE selectora_cargos ADD COLUMN IF NOT EXISTS selection_batch_id UUID REFERENCES selection_batches(id);
CREATE UNIQUE INDEX IF NOT EXISTS selectora_cargos_por_seleccion ON selectora_cargos (selection_batch_id);
