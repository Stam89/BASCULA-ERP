-- 📈 Saldo arrastrado de la cosecha anterior: FIJO (como siempre, $0.00 o sus meses fijos) o CORRE INTERÉS por días
-- (pedido del dueño 2026-12-15). La fila sigue siendo «saldo anterior» (es_saldo_anterior): informes y anulaciones no cambian.
--   · corre_interes: true = gasto administrativo por días con la tasa del fomento, igual que una entrega normal.
--   · fecha_interes (20261124, estaba sin uso): desde qué día corre; NULL = la fecha de la fila. Solo vale en el saldo anterior.
-- Aditiva e idempotente: todas las filas existentes quedan en FIJO, sin cambiar ninguna cuenta.
ALTER TABLE fomento_entregas ADD COLUMN IF NOT EXISTS corre_interes BOOLEAN NOT NULL DEFAULT false;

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
    SELECT fe.id, CASE WHEN fe.es_saldo_anterior THEN COALESCE(fe.fecha_interes, fe.fecha) ELSE fe.fecha END AS fecha,
           LEAST(p_corte, COALESCE(fe.interes_hasta, p_corte)) AS fin, fe.valor
      FROM fomento_entregas fe
     WHERE fe.fomento_id = p_fomento AND (NOT fe.es_saldo_anterior OR fe.corre_interes)
     ORDER BY 2, fe.created_at, fe.id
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

  -- Saldo anterior en FIJO: sus meses fijos (sin meses = $0.00), como siempre.
  RETURN QUERY
    SELECT fe.id, GREATEST(LEAST(p_corte, COALESCE(fe.interes_hasta, p_corte)) - fe.fecha, 0)::int,
           fe.valor * v_renta * COALESCE(fe.meses_interes_fijo, 0)
      FROM fomento_entregas fe
     WHERE fe.fomento_id = p_fomento AND fe.es_saldo_anterior AND NOT fe.corre_interes;
END;
$$;
