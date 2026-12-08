-- ⏳ TODA venta va primero a Por Cobrar del dueño del arroz «por confirmar» (pedido del dueño 2026-12-08): la plata entra a
-- una caja recién cuando el encargado de Cuentas confirma «✅ Pagó · entró a la caja de ___». Aquí queda lo que dijo el
-- cajero al vender, para proponerlo al confirmar. Aditiva e idempotente.

-- accounts_receivable.por_confirmar (20261107) ya guarda el tipo: 'TRANSFER' / 'CHECK' (pedidos) y ahora también
-- 'EFECTIVO' y 'MIXTO' (parte efectivo + parte banco).
ALTER TABLE accounts_receivable ADD COLUMN IF NOT EXISTS pc_efectivo NUMERIC(14,2);   -- lo que dijo que pagó en efectivo
ALTER TABLE accounts_receivable ADD COLUMN IF NOT EXISTS pc_banco NUMERIC(14,2);      -- lo que dijo que pagó por transferencia/cheque
ALTER TABLE accounts_receivable ADD COLUMN IF NOT EXISTS pc_caja_id UUID;             -- la caja donde dijo que entró
ALTER TABLE accounts_receivable ADD COLUMN IF NOT EXISTS pc_dia DATE;                 -- el día en que pagó (el de la venta)

-- «Decidir después»: lo que dijo que pagó espera a que se sepa de quién es el arroz (sin ingreso a la caja).
ALTER TABLE ventas_detalle_por_asignar ADD COLUMN IF NOT EXISTS pc_banco NUMERIC(14,2);
ALTER TABLE ventas_detalle_por_asignar ADD COLUMN IF NOT EXISTS pc_medio TEXT;
