-- ✏️ «Útiles de oficina / papelería» (dueño 2026-12-11: «compré una calculadora y me sale como gasto operativo»).
-- Aditiva e idempotente. Cae en el rubro «Gastos No Deducible» del Resultado mensual, donde ya iba la papelería.
INSERT INTO cash_categories (codigo, nombre, tipo, aplicable_a)
SELECT 'UTILES_OFICINA', 'Útiles de oficina / papelería', 'EGRESO', 'AMBOS'
 WHERE NOT EXISTS (SELECT 1 FROM cash_categories WHERE codigo = 'UTILES_OFICINA');

UPDATE costo_rubros SET categorias = array_append(COALESCE(categorias, '{}'), 'UTILES_OFICINA')
 WHERE nombre = 'Gastos No Deducible' AND NOT ('UTILES_OFICINA' = ANY(COALESCE(categorias, '{}')));

INSERT INTO subcategorias_gastos (nombre, categoria)
SELECT x.nombre, 'UTILES_OFICINA'
  FROM (VALUES ('Calculadora'), ('Papelería (hojas, esferos, cuadernos)'), ('Tinta / impresora'), ('Talonarios / facturas / sellos')) AS x(nombre)
 WHERE NOT EXISTS (SELECT 1 FROM subcategorias_gastos s WHERE s.categoria = 'UTILES_OFICINA' AND lower(s.nombre) = lower(x.nombre));

-- 🎄 «Compras navideñas» (dueño 2026-12-11: «también tengo que ingresar compras navideñas»): canastas, regalos,
-- agasajo del personal. Cae en el rubro «Gastos varios / Donación».
INSERT INTO cash_categories (codigo, nombre, tipo, aplicable_a)
SELECT 'COMPRAS_NAVIDENAS', 'Compras navideñas (canastas, regalos, agasajo)', 'EGRESO', 'AMBOS'
 WHERE NOT EXISTS (SELECT 1 FROM cash_categories WHERE codigo = 'COMPRAS_NAVIDENAS');

UPDATE costo_rubros SET categorias = array_append(COALESCE(categorias, '{}'), 'COMPRAS_NAVIDENAS')
 WHERE nombre = 'Gastos varios / Donación' AND NOT ('COMPRAS_NAVIDENAS' = ANY(COALESCE(categorias, '{}')));

INSERT INTO subcategorias_gastos (nombre, categoria)
SELECT x.nombre, 'COMPRAS_NAVIDENAS'
  FROM (VALUES ('Canastas navideñas'), ('Regalos / juguetes'), ('Agasajo del personal'), ('Adornos navideños')) AS x(nombre)
 WHERE NOT EXISTS (SELECT 1 FROM subcategorias_gastos s WHERE s.categoria = 'COMPRAS_NAVIDENAS' AND lower(s.nombre) = lower(x.nombre));
