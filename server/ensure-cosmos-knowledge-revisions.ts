import type { Pool } from "pg";
import { logger } from "./logger";

/** Historial recuperable de reglas y contextos de Cosmos (idempotente). */
export async function ensureCosmosKnowledgeRevisionsTable(pool: InstanceType<typeof Pool>): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cosmos_knowledge_revisions (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        scope text NOT NULL,
        action text NOT NULL,
        entity_id text NOT NULL,
        label text NOT NULL,
        payload text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT cosmos_knowledge_revisions_scope_check CHECK (scope IN ('config', 'context')),
        CONSTRAINT cosmos_knowledge_revisions_action_check CHECK (action IN ('save', 'delete'))
      );
      CREATE INDEX IF NOT EXISTS cosmos_knowledge_revisions_entity_idx
        ON cosmos_knowledge_revisions (scope, entity_id, created_at DESC);
      ALTER TABLE cosmos_knowledge_revisions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE cosmos_knowledge_revisions DROP CONSTRAINT IF EXISTS cosmos_knowledge_revisions_scope_check;
      ALTER TABLE cosmos_knowledge_revisions ADD CONSTRAINT cosmos_knowledge_revisions_scope_check
        CHECK (scope IN ('config', 'context', 'rule'));
    `);
    logger.info("✅ Tabla cosmos_knowledge_revisions lista");
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string };
    logger.warn("⚠️ No se pudo asegurar cosmos_knowledge_revisions", {
      code: e?.code,
      message: e?.message,
    });
  }
}
