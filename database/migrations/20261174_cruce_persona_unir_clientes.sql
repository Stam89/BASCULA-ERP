-- ⇄ Cruce A MANO entre lo que una persona me debe (Por Cobrar) y lo que yo le debo (Por Pagar), y 🔗 unir dos
-- clientes que son la misma persona (dueño 2026-12-10, caso JACOBO / JACOBO MACIAS). Aditiva e idempotente.
-- Nada se cruza solo: el usuario escribe cuánto. No mueve caja (las dos deudas bajan lo mismo).

CREATE TABLE IF NOT EXISTS cruces_persona (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lote         UUID NOT NULL,
  accionista_id UUID NOT NULL REFERENCES accionistas(id),
  nombre       TEXT NOT NULL,
  tabla        TEXT NOT NULL CHECK (tabla IN ('accounts_receivable', 'accounts_payable')),
  cuenta_id    UUID NOT NULL,
  monto        NUMERIC(14,2) NOT NULL CHECK (monto > 0),
  nota         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by   UUID,
  anulado_at   TIMESTAMPTZ,
  anulado_by   UUID
);
CREATE INDEX IF NOT EXISTS idx_cruces_persona_cuenta ON cruces_persona (cuenta_id);
CREATE INDEX IF NOT EXISTS idx_cruces_persona_lote ON cruces_persona (lote);

-- Bitácora de clientes unidos (qué se movió, por si hay que revisarlo).
CREATE TABLE IF NOT EXISTS clientes_unidos (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  origen_id      UUID NOT NULL,
  origen_nombre  TEXT NOT NULL,
  destino_id     UUID NOT NULL,
  destino_nombre TEXT NOT NULL,
  detalle        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     UUID
);
