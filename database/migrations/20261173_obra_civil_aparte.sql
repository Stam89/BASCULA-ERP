-- 🧱 Obra civil aparte de Gastos generales (dueño 2026-12-09). Aditiva e idempotente.
-- Antes «Obra civil / Gastos generales» era el cajón de todo lo que no tenía categoría (generador, foco, cinta,
-- fumigación, anticipos…) y en pantalla todo se veía como «Obra civil». Ahora:
--   · GASTO_OPERATIVO pasa a llamarse «Gastos generales (otros)» (el código no cambia: los flujos siguen igual).
--   · OBRA_CIVIL nueva, solo para construcción; cae en el mismo rubro del Resultado mensual.
--   · Se quitan de Gastos generales las subcategorías que tienen su propio lugar (diésel, anticipo por cáscara,
--     mano de obra) y se agregan las que el dueño usa (materiales varios, fumigación de la bodega).

-- Solo si el nombre sigue siendo el original (respeta cambios hechos a mano). Conserva «Gastos generales» en el
-- nombre: la Caja pide Subcategoría por ese texto.
UPDATE cash_categories SET nombre = 'Gastos generales (otros)'
 WHERE codigo = 'GASTO_OPERATIVO' AND nombre = 'Obra civil / Gastos generales';

INSERT INTO cash_categories (codigo, nombre, tipo, aplicable_a)
SELECT 'OBRA_CIVIL', 'Obra civil (construcción)', 'EGRESO', 'MATRIZ'
 WHERE NOT EXISTS (SELECT 1 FROM cash_categories WHERE codigo = 'OBRA_CIVIL');

UPDATE costo_rubros SET categorias = array_append(COALESCE(categorias, '{}'), 'OBRA_CIVIL')
 WHERE nombre = 'Obra civil / Gasto operativo' AND NOT ('OBRA_CIVIL' = ANY(COALESCE(categorias, '{}')));

DELETE FROM subcategorias_gastos
 WHERE categoria = 'GASTO_OPERATIVO' AND nombre IN ('Anticipo por cáscara', 'DIESEL', 'Mano de obra');

INSERT INTO subcategorias_gastos (nombre, categoria)
SELECT x.nombre, x.categoria
  FROM (VALUES ('Materiales varios', 'GASTO_OPERATIVO'), ('Fumigación bodega', 'GASTO_OPERATIVO'),
               ('Cemento / bloques / arena', 'OBRA_CIVIL'), ('Maestro / albañil', 'OBRA_CIVIL'), ('Varilla / hierro', 'OBRA_CIVIL')) AS x(nombre, categoria)
 WHERE NOT EXISTS (SELECT 1 FROM subcategorias_gastos s WHERE s.categoria = x.categoria AND lower(s.nombre) = lower(x.nombre));
