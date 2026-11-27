import type { Pool } from "pg";
import { logger } from "./logger";

/** Columna de día transatlántico en cotizaciones (migración 0039, idempotente). */
export async function ensureQuoteTransatlanticDayColumn(
  pool: InstanceType<typeof Pool>,
): Promise<void> {
  try {
    await pool.query(
      `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS transatlantic_extra_day boolean`,
    );
    logger.info("✅ Columna de día transatlántico en cotizaciones lista");
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string };
    logger.warn("⚠️ No se pudo asegurar la columna de día transatlántico", {
      code: e?.code,
      message: e?.message,
    });
  }
}
