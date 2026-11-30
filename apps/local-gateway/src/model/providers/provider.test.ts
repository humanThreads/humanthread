import { describe, expect, it } from "vitest";

import { createProviderAdapter } from "./index";

describe("provider protocol adapters", () => {
  it("converts a supported OpenAI Responses request without dropping explicit fields", () => {
    const adapter = createProviderAdapter("openai_responses");

    expect(adapter.toUpstream({
      model: "gpt-5.2",
      input: "Summarize the task",
      instructions: "Return concise JSON",
      reasoningEffort: "high",
      maxOutputTokens: 800,
    })).toEqual({
      model: "gpt-5.2",
      input: "Summarize the task",
      instructions: "Return concise JSON",
      reasoning: { effort: "high" },
      max_output_tokens: 800,
    });
  });

  it("converts a supported Anthropic Messages request without dropping explicit fields", () => {
    const adapter = createProviderAdapter("anthropic_messages");

    expect(adapter.toUpstream({
      model: "claude-sonnet",
      input: "Summarize the task",
      instructions: "Return concise text",
      maxOutputTokens: 500,
      temperature: 0.2,
    })).toEqual({
      model: "claude-sonnet",
      system: "Return concise text",
      messages: [{ role: "user", content: "Summarize the task" }],
      max_tokens: 500,
      temperature: 0.2,
    });
  });

  it("fails closed for unsupported fields instead of silently dropping them", () => {
    const adapter = createProviderAdapter("openai_responses");

    expect(() => adapter.toUpstream({
      model: "gpt-5.2",
      input: "Summarize",
      tools: [{ type: "web_search" }],
    })).toThrow(/unsupported/u);
  });

  it("reports protocol-specific usage with exact measurements only when both token fields exist", () => {
    const openai = createProviderAdapter("openai_responses");
    const anthropic = createProviderAdapter("anthropic_messages");

    expect(openai.readUsage({ usage: { input_tokens: 12, output_tokens: 3 } })).toEqual({
      inputTokens: 12,
      outputTokens: 3,
      measurement: "exact",
    });
    expect(anthropic.readUsage({ usage: { input_tokens: 12, cache_read_input_tokens: 4 } })).toEqual({
      inputTokens: 12,
      outputTokens: 0,
      measurement: "estimated",
      estimatedBy: "token_estimate_v1",
    });
  });
});
