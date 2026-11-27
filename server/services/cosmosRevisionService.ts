import { eq } from "drizzle-orm";
import { cosmosStrategicContexts } from "@shared/schema";
import {
  cosmosAssistantConfigSchema,
  type CosmosAssistantConfigResponse,
} from "@shared/cosmosAssistantConfig";
import {
  cosmosContextSnapshotSchema,
  type CosmosRevisionSummary,
} from "@shared/cosmosKnowledgeArchive";
import type { CosmosStrategicContext } from "@shared/cosmosStrategicContexts";
import { cosmosRuleSnapshotSchema, type CosmosAssistantRule } from "@shared/cosmosAssistantRules";
import { db } from "../db";
import { NotFoundError } from "../errors/AppError";
import { setCosmosAssistantConfig } from "./cosmosAssistantConfigService";
import {
  getCosmosRevision,
  listContextSaveRevisions,
  listCosmosConfigRevisions,
  listDeletedCosmosContexts,
} from "./cosmosKnowledgeArchive";
import {
  invalidateCosmosStrategicContextsCache,
  updateCosmosStrategicContext,
} from "./cosmosStrategicContextService";
import { restoreCosmosAssistantRule } from "./cosmosAssistantRulesService";

export async function listCosmosConfigHistory(): Promise<CosmosRevisionSummary[]> {
  return listCosmosConfigRevisions();
}

export async function listCosmosContextHistory(entityId: string): Promise<CosmosRevisionSummary[]> {
  return listContextSaveRevisions(entityId);
}

export async function listCosmosContextTrash(): Promise<CosmosRevisionSummary[]> {
  return listDeletedCosmosContexts();
}

async function insertContextSnapshot(snapshot: {
  id: string;
  name: string;
  kind: "destination" | "activity";
  content: string;
  destinationId: string | null;
  pinned: boolean;
}): Promise<void> {
  const values = {
    id: snapshot.id,
    name: snapshot.name,
    kind: snapshot.kind,
    content: snapshot.content,
    destinationId: snapshot.destinationId,
    pinned: snapshot.pinned,
  };
  try {
    await db.insert(cosmosStrategicContexts).values(values);
  } catch (err: unknown) {
    const code = (err as { code?: string; cause?: { code?: string } })?.code
      ?? (err as { cause?: { code?: string } })?.cause?.code;
    if (code === "23503" && values.destinationId) {
      await db.insert(cosmosStrategicContexts).values({ ...values, destinationId: null });
      return;
    }
    throw err;
  }
}

export async function restoreCosmosRevision(id: string): Promise<
  | { scope: "config"; config: CosmosAssistantConfigResponse }
  | { scope: "context"; context: CosmosStrategicContext }
  | { scope: "rule"; rule: CosmosAssistantRule }
> {
  const revision = await getCosmosRevision(id);
  if (!revision) throw new NotFoundError("Versión");

  if (revision.scope === "config") {
    const parsed = cosmosAssistantConfigSchema.parse(JSON.parse(revision.payload));
    const config = await setCosmosAssistantConfig(parsed);
    return { scope: "config", config };
  }

  if (revision.scope === "rule") {
    const snapshot = cosmosRuleSnapshotSchema.parse(JSON.parse(revision.payload));
    const rule = await restoreCosmosAssistantRule(snapshot);
    return { scope: "rule", rule };
  }

  const snapshot = cosmosContextSnapshotSchema.parse(JSON.parse(revision.payload));
  const [live] = await db
    .select({ id: cosmosStrategicContexts.id })
    .from(cosmosStrategicContexts)
    .where(eq(cosmosStrategicContexts.id, snapshot.id))
    .limit(1);

  if (live) {
    const context = await updateCosmosStrategicContext(snapshot.id, snapshot);
    return { scope: "context", context };
  }

  await insertContextSnapshot(snapshot);
  const [row] = await db
    .select()
    .from(cosmosStrategicContexts)
    .where(eq(cosmosStrategicContexts.id, snapshot.id))
    .limit(1);
  if (!row) throw new NotFoundError("Contexto");
  invalidateCosmosStrategicContextsCache();
  return {
    scope: "context",
    context: {
      id: row.id,
      name: row.name,
      kind: row.kind === "activity" ? "activity" : "destination",
      content: row.content ?? "",
      destinationId: row.destinationId ?? null,
      pinned: row.pinned,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}
