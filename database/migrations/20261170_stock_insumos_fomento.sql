-- 🧪 Stock de insumos de fomento por nombre (dueño 2026-12-09): líquidos e insumos que un socio compra con su plata
-- personal (p. ej. «Rovinson Insumo Personal») para entregar como fomento. La compra SUMA al stock de cada producto y
-- crea la Por Pagar a favor de quien los compró (sin caja); la entrega a un fomento RESTA del stock y se carga al
-- agricultor (sin nueva deuda: ya se debe desde la compra). El stock es la suma de los movimientos.

CREATE TABLE IF NOT EXISTS fomento_insumos (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  accionista_id uuid NOT NULL REFERENCES accionistas(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  nombre text NOT NULL,
  unidad text NOT NULL DEFAULT 'UNIDAD',
  precio numeric(14,2) NOT NULL DEFAULT 0,
  activo boolean NOT NULL DEFAULT true,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_fomento_insumos_nombre
  ON fomento_insumos (accionista_id, supplier_id, upper(btrim(nombre)));

CREATE TABLE IF NOT EXISTS fomento_insumo_movs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  insumo_id uuid NOT NULL REFERENCES fomento_insumos(id),
  fecha date NOT NULL,
  -- COMPRA (+), ENTREGA (−), AJUSTE (±, conteo físico sin deuda).
  tipo text NOT NULL CHECK (tipo IN ('COMPRA', 'ENTREGA', 'AJUSTE')),
  cantidad numeric(14,3) NOT NULL,           -- con signo: + entra, − sale
  precio numeric(14,2) NOT NULL DEFAULT 0,   -- por unidad
  valor numeric(14,2) NOT NULL DEFAULT 0,    -- |cantidad| × precio
  payable_id uuid NULL REFERENCES accounts_payable(id),
  -- Al borrar la entrega del fomento, su salida se va con ella y el stock vuelve solo.
  fomento_entrega_id uuid NULL REFERENCES fomento_entregas(id) ON DELETE CASCADE,
  fomento_id uuid NULL,
  agricultor text NULL,
  cultivo text NULL,
  notas text NULL,
  anulado_at timestamptz NULL,
  anulado_motivo text NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_fomento_insumo_movs_insumo ON fomento_insumo_movs (insumo_id, fecha);
CREATE INDEX IF NOT EXISTS ix_fomento_insumo_movs_payable ON fomento_insumo_movs (payable_id);
