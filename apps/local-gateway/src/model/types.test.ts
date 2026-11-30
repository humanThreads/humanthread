import { describe, expect, it } from "vitest";

import {
  modelRouteHealthSchema,
  providerProtocolSchema,
  routeCandidateSchema,
} from "./types";

const candidate = {
  channelId: "channel-primary",
  provider: "openai",
  protocol: "openai_responses" as const,
  model: "gpt-5.2",
  priority: 10,
  sameModelCompatible: false,
  routeVersion: 7,
  upstreamBaseUrl: "https://provider.internal/v1/",
  unitPriceMicroUsdPerMillionTokens: {
    input: 1_250_000,
    output: 10_000_000,
  },
};

describe("model relay contracts", () => {
  it("accepts only explicitly supported provider protocols", () => {
    expect(providerProtocolSchema.options).toEqual([
      "openai_responses",
      "anthropic_messages",
    ]);
    expect(providerProtocolSchema.safeParse("openai_chat_completions").success).toBe(false);
  });

  it("requires explicit same-model compatibility on fallback candidates", () => {
    expect(routeCandidateSchema.safeParse(candidate).success).toBe(true);
    expect(routeCandidateSchema.safeParse({ ...candidate, sameModelCompatible: "yes" }).success).toBe(false);
  });

  it("represents unknown upstream health without coercing it to healthy", () => {
    expect(modelRouteHealthSchema.safeParse({
      state: "unknown",
      observedAt: "2026-10-28T16:00:00.000Z",
    }).success).toBe(true);
    expect(modelRouteHealthSchema.safeParse({
      state: "healthy",
      upstreamStatus: 200,
      observedAt: "2026-10-28T16:00:00.000Z",
    }).success).toBe(true);
  });
});
