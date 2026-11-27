import { and, desc, eq, sql } from "drizzle-orm";
import { cosmosKnowledgeRevisions } from "@shared/schema";
import {
  COSMOS_REVISION_KEEP,
  type CosmosRevisionAction,
  type CosmosRevisionScope,
  type CosmosRevisionSummary,
} from "@shared/cosmosKnowledgeArchive";
import { db } from "../db";

type RevisionInput = {
  scope: CosmosRevisionScope;
  action: CosmosRevisionAction;
  entityId: string;
  label: string;
  payload: string;
};

function toSummary(row: {
  id: string;
  scope: string;
  action: string;
  entityId: string;
  label: string;
  createdAt: Date;
}): CosmosRevisionSummary {
  return {
    id: row.id,
    scope: row.scope === "config" ? "config" : row.scope === "rule" ? "rule" : "context",
    action: row.action === "delete" ? "delete" : "save",
    entityId: row.entityId,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
  };
}

async function pruneRevisions(scope: CosmosRevisionScope, entityId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM cosmos_knowledge_revisions
    WHERE id IN (
      SELECT id FROM (
        SELECT id,
               row_number() OVER (
                 PARTITION BY scope, entity_id
                 ORDER BY created_at DESC, id DESC
               ) AS n
        FROM cosmos_knowledge_revisions
        WHERE scope = ${scope} AND entity_id = ${entityId}
      ) ranked
      WHERE ranked.n > ${COSMOS_REVISION_KEEP}
    )
  `);
}

export async function recordCosmosRevision(input: RevisionInput): Promise<void> {
  await db.insert(cosmosKnowledgeRevisions).values({
    scope: input.scope,
    action: input.action,
    entityId: input.entityId,
    label: input.label.slice(0, 200),
    payload: input.payload,
  });
  await pruneRevisions(input.scope, input.entityId);
}

export async function getCosmosRevision(id: string): Promise<{
  id: string;
  scope: CosmosRevisionScope;
  action: CosmosRevisionAction;
  entityId: string;
  label: string;
  payload: string;
  createdAt: string;
} | null> {
  const [row] = await db
    .select()
    .from(cosmosKnowledgeRevisions)
    .where(eq(cosmosKnowledgeRevisions.id, id))
    .limit(1);
  if (!row) return null;
  return {
    ...toSummary(row),
    payload: row.payload,
  };
}

export async function listContextSaveRevisions(entityId: string, limit = 5): Promise<CosmosRevisionSummary[]> {
  const rows = await db
    .select({
      id: cosmosKnowledgeRevisions.id,
      scope: cosmosKnowledgeRevisions.scope,
      action: cosmosKnowledgeRevisions.action,
      entityId: cosmosKnowledgeRevisions.entityId,
      label: cosmosKnowledgeRevisions.label,
      createdAt: cosmosKnowledgeRevisions.createdAt,
    })
    .from(cosmosKnowledgeRevisions)
    .where(
      and(
        eq(cosmosKnowledgeRevisions.scope, "context"),
        eq(cosmosKnowledgeRevisions.entityId, entityId),
        eq(cosmosKnowledgeRevisions.action, "save")
      )
    )
    .orderBy(desc(cosmosKnowledgeRevisions.createdAt))
    .limit(limit);
  return rows.map(toSummary);
}

export async function listCosmosConfigRevisions(limit = 8): Promise<CosmosRevisionSummary[]> {
  const rows = await db
    .select({
      id: cosmosKnowledgeRevisions.id,
      scope: cosmosKnowledgeRevisions.scope,
      action: cosmosKnowledgeRevisions.action,
      entityId: cosmosKnowledgeRevisions.entityId,
      label: cosmosKnowledgeRevisions.label,
      createdAt: cosmosKnowledgeRevisions.createdAt,
    })
    .from(cosmosKnowledgeRevisions)
    .where(eq(cosmosKnowledgeRevisions.scope, "config"))
    .orderBy(desc(cosmosKnowledgeRevisions.createdAt))
    .limit(limit);
  return rows.map(toSummary);
}

/** Último borrado de cada contexto que ya no está en la lista activa. */
export async function listDeletedCosmosContexts(limit = 40): Promise<CosmosRevisionSummary[]> {
  const result = await db.execute(sql`
    SELECT id, scope, action, entity_id AS "entityId", label, created_at AS "createdAt"
    FROM (
      SELECT DISTINCT ON (entity_id)
        id, scope, action, entity_id, label, created_at
      FROM cosmos_knowledge_revisions
      WHERE scope = 'context'
        AND action = 'delete'
        AND entity_id NOT IN (SELECT id FROM cosmos_strategic_contexts)
      ORDER BY entity_id, created_at DESC
    ) latest
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  return (result.rows as Array<{
    id: string;
    scope: string;
    action: string;
    entityId: string;
    label: string;
    createdAt: Date | string;
  }>).map((row) =>
    toSummary({
      ...row,
      createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    })
  );
}
