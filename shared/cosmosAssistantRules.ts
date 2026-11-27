import { z } from "zod";

export const COSMOS_RULE_TITLE_MAX = 120;
export const COSMOS_RULE_BODY_MAX = 12000;

export type CosmosRuleBlock = {
  title: string;
  body: string;
};

export type CosmosAssistantRule = CosmosRuleBlock & {
  id: string;
  enabled: boolean;
  position: number;
  createdAt: string;
  updatedAt: string;
};

function ruleTitle(body: string): string {
  const bold = body.match(/\*\*([^*]+)\*\*/);
  const raw = bold?.[1] ?? body.replace(/^\d+\.\s*/, "");
  const title = raw.trim().slice(0, COSMOS_RULE_TITLE_MAX);
  return title || "Regla";
}

/**
 * Parte el bloque histórico de reglas en filas, sin perder texto.
 * Cada regla numerada al inicio de línea queda en su propia fila.
 */
export function splitCosmosRuleBlocks(text: string): CosmosRuleBlock[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.split(/\n(?=\d+\.\s)/).map((body) => ({
    title: ruleTitle(body),
    body,
  }));
}

/** Une solo las reglas activas, en orden. Apagar una no modifica el texto de las demás. */
export function formatCosmosTeamRules(rules: Array<Pick<CosmosAssistantRule, "body" | "enabled">>): string {
  return rules
    .filter((rule) => rule.enabled && rule.body.trim())
    .map((rule) => rule.body.trim())
    .join("\n");
}

export const cosmosRuleSnapshotSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(COSMOS_RULE_TITLE_MAX),
  body: z.string().trim().min(1).max(COSMOS_RULE_BODY_MAX),
  enabled: z.boolean(),
  position: z.number().int(),
});
