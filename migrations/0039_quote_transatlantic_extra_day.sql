-- Día de vuelo elegido en la cotización (día anterior a la salida oficial).
-- NULL conserva las cotizaciones anteriores: el PDF sigue la marca requires_extra_day del plan.
ALTER TABLE "quotes"
  ADD COLUMN IF NOT EXISTS "transatlantic_extra_day" boolean;
