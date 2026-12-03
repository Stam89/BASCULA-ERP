-- 🏷️ Marca del saco en PRODUCCIÓN (pedido del dueño 2026-12-02: «10 y 25 LB van siempre en marca»).
-- El renglón SACO del pilado lleva la marca del saco: el arroz entra como bultos llenos de la marca
-- (inventory_movements.sack_weight_lb) y los sacos vacíos bajan en ese momento, una sola vez.
--  · sack_movements.ref_draft: sacos que bajó un «Proceso guardado» (túnel o lote); vuelven al finalizar o descartar.
--  · processing_outputs.sack_id: con qué saco de marca salió cada renglón del pilado.
--  · empacados_adelantados.sin_sacos: «Bultos que ya estaban llenos» (antes del conteo): pasan a llenos sin bajar sacos.
-- Aditiva e idempotente.
ALTER TABLE sack_movements ADD COLUMN IF NOT EXISTS ref_draft UUID;
CREATE INDEX IF NOT EXISTS sack_movements_ref_draft_idx ON sack_movements (ref_draft) WHERE ref_draft IS NOT NULL;

ALTER TABLE processing_outputs ADD COLUMN IF NOT EXISTS sack_id UUID REFERENCES sack_inventory(id);

ALTER TABLE empacados_adelantados ADD COLUMN IF NOT EXISTS sin_sacos BOOLEAN NOT NULL DEFAULT false;
