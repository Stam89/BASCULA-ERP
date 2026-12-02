-- 💵 Gasto administrativo de fomentos con ABONOS (pedido del dueño 2026-12-01).
-- Antes el interés corría sobre cada entrega completa hasta la cuenta, aunque el agricultor ya hubiera abonado.
-- Ahora cada abono resta primero a la entrega por días MÁS VIEJA y, desde la fecha del abono, esa parte ya no cobra.
-- Se puede editar a mano:
--   · fomento_pagos.baja_interes: si ese abono baja o no el gasto administrativo (viene marcado).
--   · fomentos.gasto_adm_manual: el gasto administrativo del fomento puesto a mano (NULL = el calculado).
-- Los pagos de una liquidación (liquidation_id) y los «Traspaso a fomento nuevo» son la cuenta misma: no cuentan.
-- Las entregas de «meses fijos» (saldo anterior) cobran sus meses y no reciben abonos aquí.
-- Una sola fórmula para todo el sistema: fomento_interes_entregas / fomento_gasto_adm (antes estaba copiada en 8 sitios).

ALTER TABLE fomento_pagos ADD COLUMN IF NOT EXISTS baja_interes BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE fomentos ADD COLUMN IF NOT EXISTS gasto_adm_manual NUMERIC(14,2);

CREATE OR REPLACE FUNCTION fomento_interes_entregas(p_fomento UUID, p_corte DATE)
RETURNS TABLE (entrega_id UUID, dias INT, interes NUMERIC)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_renta NUMERIC;
  ids UUID[] := '{}';
  fechas DATE[] := '{}';
  fines DATE[] := '{}';
  restante NUMERIC[] := '{}';
  cobrado NUMERIC[] := '{}';   -- suma de (monto abonado × días que alcanzó a correr)
  n INT := 0;
  i INT;
  credito NUMERIC := 0;
  monto NUMERIC;
  toma NUMERIC;
  ab RECORD;
  e RECORD;
BEGIN
  SELECT f.renta INTO v_renta FROM fomentos f WHERE f.id = p_fomento;
  IF v_renta IS NULL THEN RETURN; END IF;

  FOR e IN
    SELECT fe.id, fe.fecha, LEAST(p_corte, COALESCE(fe.interes_hasta, p_corte)) AS fin, fe.valor
      FROM fomento_entregas fe
     WHERE fe.fomento_id = p_fomento AND NOT fe.es_saldo_anterior
     ORDER BY fe.fecha, fe.created_at, fe.id
  LOOP
    n := n + 1;
    ids[n] := e.id; fechas[n] := e.fecha; fines[n] := e.fin; restante[n] := e.valor; cobrado[n] := 0;
  END LOOP;

  FOR ab IN
    SELECT fp.fecha::date AS fecha, fp.valor
      FROM fomento_pagos fp
     WHERE fp.fomento_id = p_fomento AND fp.baja_interes AND fp.liquidation_id IS NULL
       AND (fp.concepto IS NULL OR fp.concepto NOT LIKE 'Traspaso a fomento nuevo%')
     ORDER BY fp.fecha, fp.created_at, fp.id
  LOOP
    -- Un abono que sobró antes (crédito) se come las entregas que llegaron después, sin cobrarles días.
    IF credito > 0 THEN
      FOR i IN 1..n LOOP
        EXIT WHEN credito <= 0;
        IF fechas[i] <= ab.fecha AND restante[i] > 0 THEN
          toma := LEAST(credito, restante[i]);
          restante[i] := restante[i] - toma; credito := credito - toma;
        END IF;
      END LOOP;
    END IF;
    monto := ab.valor;
    FOR i IN 1..n LOOP
      EXIT WHEN monto <= 0;
      IF fechas[i] <= ab.fecha AND restante[i] > 0 THEN
        toma := LEAST(monto, restante[i]);
        cobrado[i] := cobrado[i] + toma * GREATEST(LEAST(ab.fecha, fines[i]) - fechas[i], 0);
        restante[i] := restante[i] - toma; monto := monto - toma;
      END IF;
    END LOOP;
    credito := credito + GREATEST(monto, 0);
  END LOOP;
  IF credito > 0 THEN
    FOR i IN 1..n LOOP
      EXIT WHEN credito <= 0;
      IF restante[i] > 0 THEN
        toma := LEAST(credito, restante[i]);
        restante[i] := restante[i] - toma; credito := credito - toma;
      END IF;
    END LOOP;
  END IF;

  FOR i IN 1..n LOOP
    entrega_id := ids[i];
    dias := GREATEST(fines[i] - fechas[i], 0);
    interes := (cobrado[i] + restante[i] * GREATEST(fines[i] - fechas[i], 0)) * v_renta / 30.0;
    RETURN NEXT;
  END LOOP;

  -- Saldo anterior: sus meses fijos, como siempre.
  RETURN QUERY
    SELECT fe.id, GREATEST(LEAST(p_corte, COALESCE(fe.interes_hasta, p_corte)) - fe.fecha, 0)::int,
           fe.valor * v_renta * COALESCE(fe.meses_interes_fijo, 0)
      FROM fomento_entregas fe
     WHERE fe.fomento_id = p_fomento AND fe.es_saldo_anterior;
END;
$$;

-- Gasto administrativo del fomento al corte: el puesto a mano o la suma por entrega.
CREATE OR REPLACE FUNCTION fomento_gasto_adm(p_fomento UUID, p_corte DATE)
RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT f.gasto_adm_manual FROM fomentos f WHERE f.id = p_fomento),
    (SELECT SUM(x.interes) FROM fomento_interes_entregas(p_fomento, p_corte) x),
    0)
$$;

-- El corte de siempre: el día de la cuenta si ya se cerró; si no, hoy.
CREATE OR REPLACE FUNCTION fomento_corte(p_status TEXT, p_liquidado_at TIMESTAMPTZ)
RETURNS DATE
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_status = 'CERRADO_LIQUIDACION' AND p_liquidado_at IS NOT NULL THEN p_liquidado_at::date ELSE CURRENT_DATE END
$$;
