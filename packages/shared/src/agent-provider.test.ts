import { describe, expect, it } from "vitest";

import { agentProviderSchema, isAgentProvider, normalizeAgentProvider } from "./agent-provider";

describe("agent provider identity", () => {
  it("accepts codex, deepseek and claude", () => {
    expect(agentProviderSchema.options).toEqual(["codex", "deepseek", "claude"]);
  });

  it("resolves missing or unknown legacy values to codex", () => {
    expect(normalizeAgentProvider(undefined)).toBe("codex");
    expect(normalizeAgentProvider(null)).toBe("codex");
    expect(normalizeAgentProvider("")).toBe("codex");
    expect(normalizeAgentProvider("legacy-openai")).toBe("codex");
  });

  it("keeps an explicit supported provider", () => {
    expect(normalizeAgentProvider("deepseek")).toBe("deepseek");
    expect(normalizeAgentProvider("claude")).toBe("claude");
  });

  it("narrows only supported provider values", () => {
    expect(isAgentProvider("claude")).toBe(true);
    expect(isAgentProvider("openai")).toBe(false);
  });
});
