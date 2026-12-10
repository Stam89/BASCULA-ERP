-- 🌱 Venta detalle «asignar después» cargada al FOMENTO (dueño 2026-12-09): desde la caja de CEYRO no se elige de quién
-- es el arroz ni para el fomento. La entrega al fomento se registra al vender; al asignar el arroz a su dueño sale de su
-- inventario y, si el fomento es de otro socio, ese socio le debe el arroz al dueño.
ALTER TABLE ventas_detalle_por_asignar ADD COLUMN IF NOT EXISTS fomento_id UUID REFERENCES fomentos(id) ON DELETE SET NULL;
ALTER TABLE ventas_detalle_por_asignar ADD COLUMN IF NOT EXISTS fomento_entrega_id UUID;
