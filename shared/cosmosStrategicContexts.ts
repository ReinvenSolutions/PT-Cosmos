import { z } from "zod";

export const COSMOS_CONTEXT_KINDS = ["destination", "activity"] as const;
export type CosmosContextKind = (typeof COSMOS_CONTEXT_KINDS)[number];

export const COSMOS_CONTEXT_KIND_LABELS: Record<CosmosContextKind, string> = {
  destination: "Destino",
  activity: "Actividad",
};

/** Tope del documento de cada contexto (HTML). */
export const COSMOS_CONTEXT_CONTENT_MAX = 50000;
export const COSMOS_CONTEXT_NAME_MAX = 120;

export const cosmosStrategicContextSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(COSMOS_CONTEXT_NAME_MAX),
  kind: z.enum(COSMOS_CONTEXT_KINDS),
  content: z.string().max(COSMOS_CONTEXT_CONTENT_MAX),
  destinationId: z.string().min(1).nullable(),
  /** Si es true, Cosmos lo incluye en todas las conversaciones. */
  pinned: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type CosmosStrategicContext = z.infer<typeof cosmosStrategicContextSchema>;

export const cosmosStrategicContextWriteSchema = z.object({
  name: z.string().trim().min(1).max(COSMOS_CONTEXT_NAME_MAX),
  kind: z.enum(COSMOS_CONTEXT_KINDS),
  content: z.string().max(COSMOS_CONTEXT_CONTENT_MAX),
  destinationId: z.string().min(1).nullable().optional(),
  pinned: z.boolean().optional(),
});

export type CosmosStrategicContextWrite = z.infer<typeof cosmosStrategicContextWriteSchema>;

export type CosmosContextMatchInput = {
  id: string;
  name: string;
  kind: CosmosContextKind;
  destinationId: string | null;
  pinned: boolean;
};

export type CosmosContextPlanHint = {
  id: string;
  name: string;
  country: string;
};

/** Contextos que coinciden con la pregunta o el plan. Entran antes que los fijos. */
const MAX_RELEVANT_CONTEXTS = 4;
/** Contextos marcados para todas las consultas que acompañan, sin ocupar los cupos anteriores. */
const MAX_PINNED_CONTEXTS = 2;

const MATCH_STOPWORDS = new Set([
  "para",
  "como",
  "esta",
  "este",
  "esto",
  "estos",
  "estas",
  "con",
  "por",
  "que",
  "una",
  "uno",
  "unos",
  "unas",
  "del",
  "las",
  "los",
  "son",
  "ser",
  "pero",
  "mas",
  "cuando",
  "donde",
  "sobre",
  "entre",
  "desde",
  "hasta",
  "tiene",
  "tienen",
  "hacer",
  "tener",
  "quiere",
  "quiero",
  "muy",
  "todo",
  "toda",
  "todos",
  "todas",
  "solo",
  "cada",
  "tambien",
  "porque",
  "hacia",
  "sin",
  "sus",
]);

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function meaningfulWords(value: string): string[] {
  return normalize(value)
    .split(/\s+/)
    .filter((word) => word.length > 3 && !MATCH_STOPWORDS.has(word));
}

function relevanceScore(
  ctx: CosmosContextMatchInput,
  hay: string,
  planIds: Set<string>,
  planById: Map<string, CosmosContextPlanHint>
): number {
  let score = 0;
  const linked = ctx.destinationId ? planById.get(ctx.destinationId) : undefined;
  if (ctx.destinationId && planIds.has(ctx.destinationId)) score += 30;

  const name = normalize(ctx.name).trim();
  if (name.length > 2 && hay.includes(name)) score += 16;
  for (const word of meaningfulWords(name)) {
    if (hay.includes(word)) score += 4;
  }

  if (linked) {
    const planName = normalize(linked.name);
    if (planName.length > 3 && hay.includes(planName)) score += 18;
    for (const word of meaningfulWords(planName)) {
      if (hay.includes(word)) score += 4;
    }
    for (const country of normalize(linked.country).split(/[,/]/).map((part) => part.trim())) {
      if (country.length > 2 && hay.includes(country)) score += 14;
    }
  }
  return score;
}

/**
 * Elige los contextos que Cosmos debe ver en esta consulta.
 * Primero entran los que coinciden con la pregunta o el plan.
 * Los marcados para todas las consultas acompañan en cupos aparte y no los desplazan.
 */
export function pickRelevantStrategicContexts<T extends CosmosContextMatchInput>(
  contexts: T[],
  userText: string,
  relevantPlanIds: string[],
  plans: CosmosContextPlanHint[] = []
): T[] {
  const hay = normalize(userText);
  const planIds = new Set(relevantPlanIds.filter(Boolean));
  const planById = new Map(plans.map((plan) => [plan.id, plan]));

  const scored = contexts.map((ctx) => ({
    ctx,
    score: relevanceScore(ctx, hay, planIds, planById),
  }));

  const relevant = scored
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RELEVANT_CONTEXTS);

  const chosen = new Set(relevant.map((row) => row.ctx.id));
  const pinnedLimit = relevant.length > 0 ? MAX_PINNED_CONTEXTS : MAX_RELEVANT_CONTEXTS;
  const pinned = scored
    .filter((row) => row.ctx.pinned && !chosen.has(row.ctx.id))
    .sort(
      (a, b) =>
        b.score - a.score || a.ctx.name.localeCompare(b.ctx.name, "es")
    )
    .slice(0, pinnedLimit);

  return [...relevant, ...pinned].map((row) => row.ctx);
}
