-- 📝 Venta detalle FIADA (y la que cobró el dueño del arroz en su caja): la plata no entra (toda) a la caja donde se
-- anotó, pero igual se ve en la hoja de esa sesión, como las de a cuenta (pedido del dueño 2026-12-07: «no me aparecen
-- los movimientos de las ventas a detalle»). pagado_al_vender = lo que pagó al llevarla (ese abono ya es otra fila).
ALTER TABLE sales ADD COLUMN IF NOT EXISTS pagado_al_vender numeric(14,2);

-- Las fiadas ya hechas desde Caja › Venta detalle: la caja y lo que pagó salen de la bitácora de la petición.
UPDATE sales s
   SET caja_origen_id = (al.new_data->>'cash_register_id')::uuid,
       venta_a_cuenta = 'FIADO',
       pagado_al_vender = LEAST(s.total_amount, GREATEST(0, (al.new_data->>'pagado')::numeric))
  FROM audit_logs al
 WHERE al.record_id = s.id AND al.path LIKE '%/sales/retail' AND s.caja_origen_id IS NULL
   AND al.new_data->>'cash_register_id' ~ '^[0-9a-f-]{36}$'
   AND al.new_data->>'a_cuenta' IS NULL
   AND COALESCE(al.new_data->>'por_asignar', 'false') <> 'true'
   AND CASE WHEN jsonb_typeof(al.new_data->'pagado') = 'number'
            THEN (al.new_data->>'pagado')::numeric < s.total_amount - 0.005 ELSE false END;

-- Las que cobró el dueño del arroz: se ven en la hoja de la caja donde se anotaron.
UPDATE sales s
   SET caja_origen_id = (al.new_data->>'cash_register_id')::uuid,
       venta_a_cuenta = 'DUENO'
  FROM audit_logs al
 WHERE al.record_id = s.id AND al.path LIKE '%/sales/retail' AND s.caja_origen_id IS NULL
   AND al.new_data->>'cash_register_id' ~ '^[0-9a-f-]{36}$'
   AND al.new_data->>'cobra_dueno' = 'true';

-- «Decidir después» fiadas que ya se asignaron: la caja y lo que pagó están en su fila.
UPDATE sales s
   SET caja_origen_id = v.cash_register_id,
       venta_a_cuenta = 'FIADO',
       pagado_al_vender = LEAST(s.total_amount, v.pagado)
  FROM ventas_detalle_por_asignar v
 WHERE v.sale_id = s.id AND s.caja_origen_id IS NULL
   AND v.pagado IS NOT NULL AND v.pagado < v.total - 0.005;

-- Fiadas cargadas sin bitácora (la caja del 02/12 se cargó con un script el 03/12): el aviso que recibió el dueño del
-- arroz dice quién la vendió; la caja es la de ese socio que estaba abierta ese momento (solo si hay una). Solo las que
-- no pagaron nada al llevarla.
UPDATE sales s
   SET caja_origen_id = cr.id,
       venta_a_cuenta = 'FIADO',
       pagado_al_vender = 0
  FROM notificaciones n, accionistas a, cash_registers cr
 WHERE n.referencia_tipo = 'sales' AND n.referencia_id = s.id AND s.caja_origen_id IS NULL
   AND n.titulo LIKE '% vendió arroz tuyo fiado' AND n.mensaje NOT LIKE '%Pagó %'
   AND a.name = left(n.titulo, length(n.titulo) - length(' vendió arroz tuyo fiado'))
   AND cr.accionista_id = a.id AND cr.opened_at <= s.created_at AND (cr.closed_at IS NULL OR cr.closed_at >= s.created_at)
   AND (SELECT count(*) FROM cash_registers x
         WHERE x.accionista_id = a.id AND x.opened_at <= s.created_at AND (x.closed_at IS NULL OR x.closed_at >= s.created_at)) = 1;
