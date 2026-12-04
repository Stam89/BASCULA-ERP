-- 👷 Anticipos al personal (pedido del dueño 2026-12-03): plata que se le adelanta a un trabajador o empleado
-- (ANGIE, JOSE, TINTO, DANIELA…). No es gasto: queda en Por Cobrar › «Anticipos al personal» a nombre de la persona
-- hasta que la devuelva o se le descuente del sueldo. No se elige en Caja como rubro suelto (tiene su propio botón).
INSERT INTO cash_categories (codigo, nombre, tipo, aplicable_a, activo)
SELECT 'ANTICIPO_PERSONAL', 'Anticipo al personal', 'EGRESO', 'AMBOS', false
WHERE NOT EXISTS (SELECT 1 FROM cash_categories c WHERE c.codigo = 'ANTICIPO_PERSONAL');
