-- 🔥 RECALENTAR arroz ya seco (pedido del dueño 2026-12-04): un lote seco vuelve al tendal o a un túnel.
-- Es OTRO registro de secado del MISMO lote (recalentado = true): no crea lote, no suma inventario y conserva el
-- peso. Cuenta para el combustible del motor, el secador y la cuadrilla (túnel: llenado y botada; tendal: tarifa
-- «RECALENTADO TENDAL»). Producción sigue pilando el lote por su secado original (recalentado_de) o por el lote.
ALTER TABLE drying_tunnel_reports ADD COLUMN IF NOT EXISTS recalentado BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE drying_tunnel_reports ADD COLUMN IF NOT EXISTS recalentado_de UUID REFERENCES drying_tunnel_reports(id);
CREATE INDEX IF NOT EXISTS idx_drying_recalentado_lot ON drying_tunnel_reports (lot_id) WHERE recalentado;

-- Cobro al cliente de servicio por recalentar ($ por QQ). En 0 no se cobra (el dueño la pone cuando la sepa).
ALTER TABLE labor_rates ADD COLUMN IF NOT EXISTS recalentado_servicio_per_qq NUMERIC(10,4) NOT NULL DEFAULT 0;

-- Tarifa de la cuadrilla por recalentar en tendal (ya venía en la lista de actividades; se asegura).
INSERT INTO cuadrilla_activities (name, unit_rate, is_active)
SELECT 'RECALENTADO TENDAL', 1, true
WHERE NOT EXISTS (SELECT 1 FROM cuadrilla_activities WHERE upper(btrim(name)) = 'RECALENTADO TENDAL');
