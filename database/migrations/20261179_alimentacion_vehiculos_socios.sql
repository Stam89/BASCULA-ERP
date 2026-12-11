-- 🍽️🚗 Alimentación y vehículos también en las cajas de los socios (dueño 2026-12-11: «sí, habilítalo y muévelo»).
-- Aditiva e idempotente: solo amplía a AMBOS si sigue en MATRIZ.
UPDATE cash_categories SET aplicable_a = 'AMBOS' WHERE codigo IN ('ALIMENTACION', 'GASTOS_FIAT') AND aplicable_a = 'MATRIZ';
