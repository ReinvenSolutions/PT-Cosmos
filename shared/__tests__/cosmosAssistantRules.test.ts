import { describe, expect, it } from "vitest";
import { DEFAULT_COSMOS_ASSISTANT_RULES } from "../cosmosAssistantConfig";
import { formatCosmosTeamRules, splitCosmosRuleBlocks } from "../cosmosAssistantRules";

describe("reglas editables de Cosmos", () => {
  it("parte las reglas numeradas y las vuelve a unir igual", () => {
    const blocks = splitCosmosRuleBlocks(DEFAULT_COSMOS_ASSISTANT_RULES);
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks[0]?.title).toMatch(/Idioma/i);
    const joined = formatCosmosTeamRules(blocks.map((block) => ({ ...block, enabled: true })));
    expect(joined).toBe(DEFAULT_COSMOS_ASSISTANT_RULES.trim());
  });

  it("quita una regla apagada y deja intactas las demás", () => {
    const blocks = splitCosmosRuleBlocks(DEFAULT_COSMOS_ASSISTANT_RULES);
    const rules = blocks.map((block, index) => ({ ...block, enabled: index !== 1 }));
    const joined = formatCosmosTeamRules(rules);
    expect(joined).not.toContain(blocks[1]?.body.trim());
    expect(joined).toContain(blocks[0]?.body.trim());
    expect(joined).toContain(blocks[2]?.body.trim());
  });
});
