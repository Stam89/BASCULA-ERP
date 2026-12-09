-- 🌾 Pago por día del operador de cosechadora (dueño 2026-12-09):
--   · si ese día cosecha «X QQ o menos» se le paga la tarifa de día corto (ej. ≤20 QQ → $20; más → $30);
--   · si el día fue corto por CAUSA MAYOR (botada lejos, máquina dañada, desarmar/revisar…) se le paga completo;
--   · el DÍA DE MANTENIMIENTO (no cosechó, arregló la máquina) se le paga aparte (ej. $20).
ALTER TABLE campo_tarifas_operador ADD COLUMN IF NOT EXISTS qq_minimo numeric(14,2);
ALTER TABLE campo_tarifas_operador ADD COLUMN IF NOT EXISTS tarifa_dia_corto numeric(14,4);
ALTER TABLE campo_tarifas_operador ADD COLUMN IF NOT EXISTS tarifa_mantenimiento numeric(14,4);

-- Días marcados del operador: MANTENIMIENTO (se paga solo) o CAUSA_MAYOR (el día corto se paga completo).
CREATE TABLE IF NOT EXISTS campo_dias_operador (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fecha               date NOT NULL,
  operador            varchar(140) NOT NULL,
  activo_id           uuid REFERENCES campo_activos(id),
  tipo                varchar(20) NOT NULL CHECK (tipo IN ('MANTENIMIENTO', 'CAUSA_MAYOR')),
  motivo              varchar(80),
  nota                text,
  operador_pagado_at  timestamptz,
  operador_pago_monto numeric(14,2),
  operador_pago_id    uuid REFERENCES campo_nomina_pagos(id) ON DELETE SET NULL,
  created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
-- Un solo día marcado por operador y fecha.
CREATE UNIQUE INDEX IF NOT EXISTS campo_dias_operador_uniq ON campo_dias_operador (lower(btrim(operador)), fecha);
CREATE INDEX IF NOT EXISTS campo_dias_operador_pago ON campo_dias_operador (operador_pago_id);

-- ── DOWN ──
--   DROP TABLE IF EXISTS campo_dias_operador;
--   ALTER TABLE campo_tarifas_operador DROP COLUMN IF EXISTS qq_minimo, DROP COLUMN IF EXISTS tarifa_dia_corto, DROP COLUMN IF EXISTS tarifa_mantenimiento;
