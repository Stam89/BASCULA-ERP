-- ✏️ Historial de lo que la TABLET cambió en un ticket que el ERP ya tenía (pedido del dueño 2026-11-30).
-- Caso que lo originó: el #577 nació para LUIS LOZANO (PFB-722, 9,280 kg en espera) y 31 minutos después llegó como
-- LIBERATO (GHK-553, 3,710 kg): el ticket en espera se sobrescribió con otro camión y no quedaba rastro del primero.
-- «grave» = cambió el cliente, la placa o un peso que ya tenía valor (completar el 2º pesaje NO es cambio).
CREATE TABLE IF NOT EXISTS bascula_ticket_cambios (
  id               BIGSERIAL PRIMARY KEY,
  mobile_ticket_id UUID NOT NULL REFERENCES mobile_synced_tickets(id) ON DELETE CASCADE,
  numero           TEXT,
  antes            JSONB NOT NULL,
  despues          JSONB NOT NULL,
  campos           TEXT[] NOT NULL,
  grave            BOOLEAN NOT NULL DEFAULT false,
  device_id        TEXT,
  cambiado_en      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  visto_at         TIMESTAMPTZ,
  visto_por        TEXT
);
CREATE INDEX IF NOT EXISTS idx_bascula_ticket_cambios_ticket ON bascula_ticket_cambios (mobile_ticket_id);
CREATE INDEX IF NOT EXISTS idx_bascula_ticket_cambios_pend ON bascula_ticket_cambios (created_at DESC) WHERE grave AND visto_at IS NULL;
