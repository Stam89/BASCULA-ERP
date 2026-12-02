-- 💵🏦 Pedido pagado una parte en EFECTIVO y el resto por transferencia o cheque (pedido del dueño 2026-12-02).
-- Lo anota quien toma el pedido en Ventas; al despachar, esa parte entra a la caja y el resto queda «por confirmar».
-- NULL = sin parte en efectivo. Aditiva e idempotente.
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS efectivo_parte NUMERIC(14,2);
