-- Quita columnas que no se usan: el PDF lee itinerario, hoteles, mejoras, términos y recomendaciones.
ALTER TABLE destinations DROP COLUMN IF EXISTS pdf_city_stops;
ALTER TABLE destinations DROP COLUMN IF EXISTS optional_tours;
ALTER TABLE destinations DROP COLUMN IF EXISTS optional_tour_combos;
ALTER TABLE destinations DROP COLUMN IF EXISTS policy_sections;
ALTER TABLE destinations DROP COLUMN IF EXISTS holiday_notices;
