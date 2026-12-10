-- 🧵 CAMBIO DE SACO: además del saco viejo recuperado, el saco NUEVO que se le pone al arroz (dueño 2026-12-10).
-- Opcional: registros anteriores quedan con NULL y no se tocan. La SALIDA del saco nuevo va en sack_movements con
-- ref_cuadrilla = el registro (igual que la ENTRADA del recuperado); al editar se ajusta solo la diferencia.
ALTER TABLE cuadrilla_entries ADD COLUMN IF NOT EXISTS saco_nuevo_id UUID;
ALTER TABLE cuadrilla_entries ADD COLUMN IF NOT EXISTS marca_saco_nuevo TEXT;
