-- ✏️ Descuentos puestos a mano en una cuenta por pagar a un agricultor que NO viene de una liquidación
-- (lo cargado del Excel como saldo inicial). Pedido del dueño 2026-12-03: «que en Por Pagar pueda colocar flete,
-- cosechadora, báscula y fomento en caso que se me haya pasado por alto».
-- La cuenta baja por lo descontado (monto = monto_base − descuentos) y cada descuento lleva su cruce:
--   · flete / cosechadora → Transporte (campo_servicios origen 'cuenta_flete' / 'cuenta_cosechadora' = esta cuenta)
--     o el de afuera (accounts_payable 'flete_tercero' / 'cosechadora_tercero' con reference_id = esta cuenta);
--   · báscula → la pareja socio ↔ Matriz ('retencion_matriz' con reference_id = esta cuenta);
--   · fomento → abono a los fomentos del agricultor (fomento_pagos.payable_id = esta cuenta).
CREATE TABLE IF NOT EXISTS cxp_rubros (
  payable_id UUID PRIMARY KEY REFERENCES accounts_payable(id) ON DELETE CASCADE,
  monto_base NUMERIC(14,2) NOT NULL,
  flete NUMERIC(14,2) NOT NULL DEFAULT 0,
  cosecha NUMERIC(14,2) NOT NULL DEFAULT 0,
  bascula NUMERIC(14,2) NOT NULL DEFAULT 0,
  fomento NUMERIC(14,2) NOT NULL DEFAULT 0,
  otros NUMERIC(14,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID
);

ALTER TABLE fomento_pagos ADD COLUMN IF NOT EXISTS payable_id UUID REFERENCES accounts_payable(id);
CREATE INDEX IF NOT EXISTS fomento_pagos_payable_idx ON fomento_pagos (payable_id) WHERE payable_id IS NOT NULL;
