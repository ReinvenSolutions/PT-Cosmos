import { describe, expect, it } from "vitest";
import { cosmosConfigFingerprint } from "../cosmosKnowledgeArchive";
import { DEFAULT_COSMOS_ASSISTANT_CONFIG } from "../cosmosAssistantConfig";

describe("cosmosConfigFingerprint", () => {
  it("cambia cuando cambian las reglas", () => {
    const next = { ...DEFAULT_COSMOS_ASSISTANT_CONFIG, rules: "regla nueva" };
    expect(cosmosConfigFingerprint(next)).not.toBe(
      cosmosConfigFingerprint(DEFAULT_COSMOS_ASSISTANT_CONFIG)
    );
  });

  it("se mantiene si el texto es el mismo", () => {
    expect(cosmosConfigFingerprint({ ...DEFAULT_COSMOS_ASSISTANT_CONFIG })).toBe(
      cosmosConfigFingerprint(DEFAULT_COSMOS_ASSISTANT_CONFIG)
    );
  });
});
