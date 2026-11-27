import { z } from "zod";
import type { CosmosAssistantConfig } from "./cosmosAssistantConfig";
import { COSMOS_CONTEXT_CONTENT_MAX, COSMOS_CONTEXT_KINDS, COSMOS_CONTEXT_NAME_MAX } from "./cosmosStrategicContexts";

export const COSMOS_REVISION_KEEP = 30;

export const cosmosRevisionScopes = ["config", "context", "rule"] as const;
export const cosmosRevisionActions = ["save", "delete"] as const;

export type CosmosRevisionScope = (typeof cosmosRevisionScopes)[number];
export type CosmosRevisionAction = (typeof cosmosRevisionActions)[number];

export type CosmosRevisionSummary = {
  id: string;
  scope: CosmosRevisionScope;
  action: CosmosRevisionAction;
  entityId: string;
  label: string;
  createdAt: string;
};

export const cosmosContextSnapshotSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(COSMOS_CONTEXT_NAME_MAX),
  kind: z.enum(COSMOS_CONTEXT_KINDS),
  content: z.string().max(COSMOS_CONTEXT_CONTENT_MAX),
  destinationId: z.string().min(1).nullable(),
  pinned: z.boolean(),
});

export type CosmosContextSnapshot = z.infer<typeof cosmosContextSnapshotSchema>;

/** Texto estable para saber si las reglas cambiaron, sin la fecha de guardado. */
export function cosmosConfigFingerprint(config: CosmosAssistantConfig): string {
  return JSON.stringify({
    identity: config.identity,
    personality: config.personality,
    userGreetingHint: config.userGreetingHint,
    rules: config.rules,
    strategicContext: config.strategicContext,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    voice: config.voice,
  });
}
