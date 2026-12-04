-- 🌱 Venta detalle a cuenta (fomento / agricultor): no mueve la caja, pero se muestra en la hoja de la sesión donde se hizo.
ALTER TABLE sales ADD COLUMN IF NOT EXISTS caja_origen_id uuid;
CREATE INDEX IF NOT EXISTS idx_sales_caja_origen ON sales (caja_origen_id) WHERE caja_origen_id IS NOT NULL;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS venta_a_cuenta text;
-- Las ventas a cuenta ya hechas: la caja sale de la bitácora de la petición.
UPDATE sales s
   SET caja_origen_id = (al.new_data->>'cash_register_id')::uuid,
       venta_a_cuenta = al.new_data->>'a_cuenta'
  FROM audit_logs al
 WHERE al.record_id = s.id AND al.path LIKE '%/sales/retail' AND al.new_data ? 'a_cuenta'
   AND al.new_data->>'cash_register_id' ~ '^[0-9a-f-]{36}$' AND s.caja_origen_id IS NULL;
