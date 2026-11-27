import type { Pool } from "pg";
import { logger } from "./logger";

/** Reglas editables de Cosmos (idempotente). */
export async function ensureCosmosAssistantRulesTable(pool: InstanceType<typeof Pool>): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cosmos_assistant_rules (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        body text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        position integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS cosmos_assistant_rules_position_idx
        ON cosmos_assistant_rules (position);
      ALTER TABLE cosmos_assistant_rules ENABLE ROW LEVEL SECURITY;
    `);
    logger.info("✅ Tabla cosmos_assistant_rules lista");
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string };
    logger.warn("⚠️ No se pudo asegurar cosmos_assistant_rules", {
      code: e?.code,
      message: e?.message,
    });
  }
}
