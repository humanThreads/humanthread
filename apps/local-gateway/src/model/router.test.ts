import { describe, expect, it } from "vitest";

import type { ModelRouteCandidate, ModelRouteHealth } from "./types";
import { createModelRouteResolver } from "./router";

const primary: ModelRouteCandidate = {
  channelId: "channel-primary",
  provider: "openai",
  protocol: "openai_responses",
  model: "gpt-5.2",
  priority: 10,
  sameModelCompatible: false,
  routeVersion: 3,
  upstreamBaseUrl: "https://provider.internal/v1/",
  unitPriceMicroUsdPerMillionTokens: { input: 1_250_000, output: 10_000_000 },
};

const compatible: ModelRouteCandidate = {
  ...primary,
  channelId: "channel-compatible",
  priority: 20,
  sameModelCompatible: true,
};

const incompatible: ModelRouteCandidate = {
  ...primary,
  channelId: "channel-other-model",
  model: "different-model",
  priority: 1,
  sameModelCompatible: true,
};

function healthy(): ModelRouteHealth {
  return {
    state: "healthy",
    upstreamStatus: 200,
    observedAt: new Date("2026-10-28T16:00:00.000Z"),
  };
}

describe("model route resolver", () => {
  it("sticks to the frozen compatible channel when upstream health is normal", () => {
    const resolver = createModelRouteResolver({ candidates: [primary, compatible] });
    const first = resolver.resolve({
      taskId: "task-1",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
    });
    const second = resolver.resolve({
      taskId: "task-1",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
      health: healthy(),
    });

    expect(first).toMatchObject({ outcome: "selected", channelId: "channel-primary" });
    expect(second.channelId).toBe("channel-primary");
  });

  it("blocks low-priority work on 429 instead of moving to a compatible channel", () => {
    const resolver = createModelRouteResolver({ candidates: [primary, compatible] });
    const decision = resolver.resolve({
      taskId: "task-low",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
      priority: 1,
      health: { state: "rate_limited", upstreamStatus: 429, observedAt: new Date() },
    });

    expect(decision).toEqual({
      outcome: "blocked",
      reason: "rate_limited",
      errorCode: "gateway_rate_limited",
    });
  });

  it("allows high-priority work to use a same-model compatible channel on 429", () => {
    const resolver = createModelRouteResolver({ candidates: [primary, compatible] });
    const decision = resolver.resolve({
      taskId: "task-high",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
      priority: 50,
      health: { state: "rate_limited", upstreamStatus: 429, observedAt: new Date() },
    });

    expect(decision).toMatchObject({ outcome: "selected", channelId: "channel-compatible" });
  });

  it("never falls back across models or route versions", () => {
    const resolver = createModelRouteResolver({ candidates: [incompatible, { ...compatible, routeVersion: 4 }] });
    const decision = resolver.resolve({
      taskId: "task-high",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
      priority: 50,
      health: { state: "rate_limited", upstreamStatus: 429, observedAt: new Date() },
    });

    expect(decision).toEqual({
      outcome: "blocked",
      reason: "upstream_unavailable",
      errorCode: "gateway_upstream_unavailable",
    });
  });

  it("returns a stable upstream-unavailable error when no candidate is healthy", () => {
    const resolver = createModelRouteResolver({ candidates: [primary, compatible] });
    const decision = resolver.resolve({
      taskId: "task-1",
      provider: "openai",
      requestedModel: "gpt-5.2",
      routeVersion: 3,
      priority: 50,
      health: { state: "unavailable", upstreamStatus: 503, observedAt: new Date() },
    });

    expect(decision).toEqual({
      outcome: "blocked",
      reason: "upstream_unavailable",
      errorCode: "gateway_upstream_unavailable",
    });
  });
});
