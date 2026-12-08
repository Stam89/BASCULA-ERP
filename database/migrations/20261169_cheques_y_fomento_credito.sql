-- 🧾 Cheques emitidos a proveedores desde «Cuentas → Por Pagar» (pedido del dueño 2026-12-08: «cheques a Gas Elías…»).
-- Un cheque PENDIENTE no baja la deuda ni mueve el banco: solo se anota con su fecha de cobro y avisa cuando llega.
-- Al marcarlo COBRADO se paga la deuda por el banco de la caja (una sola vez). ANULADO = no se usó.
-- Aditiva e idempotente.
CREATE TABLE IF NOT EXISTS cheques_por_pagar (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  accionista_id   UUID NOT NULL REFERENCES accionistas(id),
  payable_ids     UUID[] NOT NULL,
  acreedor        TEXT NOT NULL,
  monto           NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  numero          VARCHAR(40),
  banco           VARCHAR(80),
  fecha_emision   DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'America/Guayaquil')::date),
  fecha_cobro     DATE NOT NULL,
  estado          VARCHAR(12) NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE', 'COBRADO', 'ANULADO')),
  comentario      TEXT,
  cobrado_at      TIMESTAMPTZ,
  cobrado_caja_id UUID REFERENCES cash_registers(id) ON DELETE SET NULL,
  cash_movement_id UUID REFERENCES cash_movements(id) ON DELETE SET NULL,
  anulado_at      TIMESTAMPTZ,
  anulado_motivo  TEXT,
  avisado_at      TIMESTAMPTZ,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cheques_por_pagar_pendientes ON cheques_por_pagar (accionista_id, estado, fecha_cobro);

-- 🌱 Entrega de fomento a CRÉDITO de un proveedor (insumos fiados): la Por Pagar nace con reference_type
-- 'fomento_credito' y reference_id = la entrega. Se recuerda en la entrega para mostrarla y para borrarla junto.
ALTER TABLE fomento_entregas ADD COLUMN IF NOT EXISTS payable_id UUID REFERENCES accounts_payable(id) ON DELETE SET NULL;
