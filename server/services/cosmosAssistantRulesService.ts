import { asc, count, eq, max, sql } from "drizzle-orm";
import { z } from "zod";
import { appSettings, cosmosAssistantRules } from "@shared/schema";
import {
  COSMOS_RULE_BODY_MAX,
  COSMOS_RULE_TITLE_MAX,
  formatCosmosTeamRules,
  splitCosmosRuleBlocks,
  type CosmosAssistantRule,
} from "@shared/cosmosAssistantRules";
import { db } from "../db";
import { NotFoundError } from "../errors/AppError";
import { cache } from "../utils/cache";
import { getCosmosAssistantConfig } from "./cosmosAssistantConfigService";
import { recordCosmosRevision } from "./cosmosKnowledgeArchive";
import type { CosmosRevisionSummary } from "@shared/cosmosKnowledgeArchive";

const CACHE_KEY = "cosmos-assistant-rules";
const IMPORTED_KEY = "cosmos_rules_imported";

export const cosmosAssistantRuleWriteSchema = z.object({
  title: z.string().trim().min(1).max(COSMOS_RULE_TITLE_MAX),
  body: z.string().trim().min(1).max(COSMOS_RULE_BODY_MAX),
  enabled: z.boolean().optional(),
});

export type CosmosAssistantRuleWrite = z.infer<typeof cosmosAssistantRuleWriteSchema>;

function toDto(row: typeof cosmosAssistantRules.$inferSelect): CosmosAssistantRule {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    enabled: row.enabled,
    position: row.position,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function snapshot(rule: CosmosAssistantRule) {
  return {
    id: rule.id,
    title: rule.title,
    body: rule.body,
    enabled: rule.enabled,
    position: rule.position,
  };
}

async function readRows(): Promise<CosmosAssistantRule[]> {
  const rows = await db.select().from(cosmosAssistantRules).orderBy(asc(cosmosAssistantRules.position), asc(cosmosAssistantRules.createdAt));
  return rows.map(toDto);
}

/** Copia una sola vez el bloque actual a filas. Si luego se quitan todas, no las vuelve a crear. */
async function importLegacyRulesIfEmpty(): Promise<CosmosAssistantRule[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(814201)`);
    const markImported = async () => {
      await tx
        .insert(appSettings)
        .values({ key: IMPORTED_KEY, value: "1", updatedAt: new Date() })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { value: "1", updatedAt: new Date() },
        });
    };
    const [row] = await tx.select({ value: count() }).from(cosmosAssistantRules);
    const existingCount = Number(row?.value ?? 0);
    if (existingCount > 0) {
      await markImported();
      const rows = await tx
        .select()
        .from(cosmosAssistantRules)
        .orderBy(asc(cosmosAssistantRules.position), asc(cosmosAssistantRules.createdAt));
      return rows.map(toDto);
    }

    const [flag] = await tx.select({ key: appSettings.key }).from(appSettings).where(eq(appSettings.key, IMPORTED_KEY)).limit(1);
    if (flag) return [];

    const config = await getCosmosAssistantConfig();
    const blocks = splitCosmosRuleBlocks(config.rules);
    if (!blocks.length) {
      await markImported();
      return [];
    }
    const inserted = await tx
      .insert(cosmosAssistantRules)
      .values(blocks.map((block, position) => ({ ...block, enabled: true, position })))
      .returning();
    await markImported();
    return inserted.sort((a, b) => a.position - b.position).map(toDto);
  });
}

export async function listCosmosAssistantRules(): Promise<CosmosAssistantRule[]> {
  const cached = cache.get<CosmosAssistantRule[]>(CACHE_KEY);
  if (cached) return cached;
  const rows = await importLegacyRulesIfEmpty();
  cache.set(CACHE_KEY, rows, 120);
  return rows;
}

export async function cosmosTeamRulesText(): Promise<string> {
  return formatCosmosTeamRules(await listCosmosAssistantRules());
}

export function invalidateCosmosAssistantRulesCache(): void {
  cache.del(CACHE_KEY);
}

async function remember(rule: CosmosAssistantRule, action: "save" | "delete"): Promise<void> {
  await recordCosmosRevision({
    scope: "rule",
    action,
    entityId: rule.id,
    label: rule.title,
    payload: JSON.stringify(snapshot(rule)),
  });
}

export async function createCosmosAssistantRule(input: CosmosAssistantRuleWrite): Promise<CosmosAssistantRule> {
  const data = cosmosAssistantRuleWriteSchema.parse(input);
  await listCosmosAssistantRules();
  const [top] = await db.select({ value: max(cosmosAssistantRules.position) }).from(cosmosAssistantRules);
  const [created] = await db
    .insert(cosmosAssistantRules)
    .values({
      title: data.title,
      body: data.body,
      enabled: data.enabled ?? true,
      position: Number(top?.value ?? -1) + 1,
    })
    .returning();
  invalidateCosmosAssistantRulesCache();
  return toDto(created);
}

export async function updateCosmosAssistantRule(
  id: string,
  input: CosmosAssistantRuleWrite
): Promise<CosmosAssistantRule> {
  const data = cosmosAssistantRuleWriteSchema.parse(input);
  const [existing] = await db.select().from(cosmosAssistantRules).where(eq(cosmosAssistantRules.id, id)).limit(1);
  if (!existing) throw new NotFoundError("Regla");
  const previous = toDto(existing);
  const nextEnabled = data.enabled ?? previous.enabled;
  if (previous.title !== data.title || previous.body !== data.body || previous.enabled !== nextEnabled) {
    await remember(previous, "save");
  }
  const [updated] = await db
    .update(cosmosAssistantRules)
    .set({
      title: data.title,
      body: data.body,
      enabled: nextEnabled,
      updatedAt: new Date(),
    })
    .where(eq(cosmosAssistantRules.id, id))
    .returning();
  if (!updated) throw new NotFoundError("Regla");
  invalidateCosmosAssistantRulesCache();
  return toDto(updated);
}

export async function deleteCosmosAssistantRule(id: string): Promise<void> {
  const [existing] = await db.select().from(cosmosAssistantRules).where(eq(cosmosAssistantRules.id, id)).limit(1);
  if (!existing) throw new NotFoundError("Regla");
  await remember(toDto(existing), "delete");
  await db.delete(cosmosAssistantRules).where(eq(cosmosAssistantRules.id, id));
  invalidateCosmosAssistantRulesCache();
}

export async function restoreCosmosAssistantRule(snapshot: {
  id: string;
  title: string;
  body: string;
  enabled: boolean;
  position: number;
}): Promise<CosmosAssistantRule> {
  const [live] = await db
    .select({ id: cosmosAssistantRules.id })
    .from(cosmosAssistantRules)
    .where(eq(cosmosAssistantRules.id, snapshot.id))
    .limit(1);
  if (live) {
    return updateCosmosAssistantRule(snapshot.id, snapshot);
  }
  const [created] = await db
    .insert(cosmosAssistantRules)
    .values({
      id: snapshot.id,
      title: snapshot.title,
      body: snapshot.body,
      enabled: snapshot.enabled,
      position: snapshot.position,
    })
    .returning();
  invalidateCosmosAssistantRulesCache();
  return toDto(created);
}

export async function listDeletedCosmosAssistantRules(): Promise<CosmosRevisionSummary[]> {
  const result = await db.execute(sql`
    SELECT id, entity_id AS "entityId", label, created_at AS "createdAt"
    FROM (
      SELECT DISTINCT ON (entity_id)
        id, entity_id, label, created_at
      FROM cosmos_knowledge_revisions
      WHERE scope = 'rule'
        AND action = 'delete'
        AND entity_id NOT IN (SELECT id FROM cosmos_assistant_rules)
      ORDER BY entity_id, created_at DESC
    ) latest
    ORDER BY created_at DESC
    LIMIT 40
  `);
  return (result.rows as Array<{
    id: string;
    entityId: string;
    label: string;
    createdAt: Date | string;
  }>).map((row) => ({
    id: row.id,
    scope: "rule" as const,
    action: "delete" as const,
    entityId: row.entityId,
    label: row.label,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
  }));
}
