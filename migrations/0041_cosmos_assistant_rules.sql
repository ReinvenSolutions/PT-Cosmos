-- Reglas editables de Cosmos, una por fila. Solo esquema.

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

ALTER TABLE cosmos_knowledge_revisions DROP CONSTRAINT IF EXISTS cosmos_knowledge_revisions_scope_check;
ALTER TABLE cosmos_knowledge_revisions ADD CONSTRAINT cosmos_knowledge_revisions_scope_check
  CHECK (scope IN ('config', 'context', 'rule'));
