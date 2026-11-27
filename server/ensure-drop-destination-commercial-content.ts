import type { Pool } from "pg";
import { logger } from "./logger";

/** Quita columnas comerciales que el PDF ya no lee (migración 0038, idempotente). */
export async function ensureDropDestinationCommercialContent(
  pool: InstanceType<typeof Pool>,
): Promise<void> {
  try {
    await pool.query(`
      ALTER TABLE destinations DROP COLUMN IF EXISTS pdf_city_stops;
      ALTER TABLE destinations DROP COLUMN IF EXISTS optional_tours;
      ALTER TABLE destinations DROP COLUMN IF EXISTS optional_tour_combos;
      ALTER TABLE destinations DROP COLUMN IF EXISTS policy_sections;
      ALTER TABLE destinations DROP COLUMN IF EXISTS holiday_notices;
    `);
    logger.info("✅ Columnas comerciales sin uso retiradas de destinations");
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string };
    logger.warn("⚠️ No se pudieron retirar las columnas comerciales sin uso", {
      code: e?.code,
      message: e?.message,
    });
  }
}
