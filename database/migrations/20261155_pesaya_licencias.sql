-- 📟 Licencias de PesaYa (app de báscula para vender; pedido del dueño 2026-12-01). Registro de cada código entregado:
-- a quién, para qué tablet y hasta cuándo. El código se firma con la llave privada de backend/.pesaya-licencias.pem.
CREATE TABLE IF NOT EXISTS pesaya_licencias (
  id            BIGSERIAL PRIMARY KEY,
  cliente       TEXT NOT NULL,
  telefono      TEXT,
  codigo_tablet TEXT NOT NULL,
  vence         DATE,                      -- NULL = sin vencimiento
  codigo        TEXT NOT NULL,
  notas         TEXT,
  creado_por    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  anulada_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pesaya_licencias_tablet ON pesaya_licencias (codigo_tablet);
