import { describe, expect, it } from "vitest";

import { createInMemoryBudgetLedger } from "../model/budget-ledger";
import {
  createInMemoryTemporaryKeyStore,
  createTemporaryKeyRequestRegistry,
  issueTaskModelKey,
  revokeTaskModelKeysForSite,
} from "../model/temporary-key";
import type { ModelRouteCandidate } from "../model/types";
import { createModelRelay } from "./model-relay";

const route: ModelRouteCandidate = {
  channelId: "channel-primary",
  siteId: "a".repeat(32),
  routeId: "b".repeat(32),
  provider: "openai",
  protocol: "openai_responses",
  model: "gpt-5.2",
  priority: 1,
  sameModelCompatible: false,
  routeVersion: 1,
  upstreamBaseUrl: "https://provider.internal/v1/",
  unitPriceMicroUsdPerMillionTokens: { input: 1_000_000, output: 2_000_000 },
};

const anthropicRoute: ModelRouteCandidate = {
  ...route,
  provider: "anthropic",
  protocol: "anthropic_messages",
  model: "claude-sonnet",
};

async function fixture(overrides: {
  upstream?: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
  estimatedCostMicroUsd?: number;
  route?: ModelRouteCandidate;
  credential?: { value: string; version: number } | Error;
} = {}) {
  const temporaryKeyStore = createInMemoryTemporaryKeyStore();
  const temporaryKeyRequests = createTemporaryKeyRequestRegistry();
  const budgetLedger = createInMemoryBudgetLedger();
  await budgetLedger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
  const key = await issueTaskModelKey({
    taskId: "task-1",
    companyId: "company-1",
    gatewayId: "gateway-1",
    haGroupId: "c".repeat(32),
    nodeId: "d".repeat(32),
    projectId: "project-1",
    siteId: overrides.route?.siteId ?? route.siteId!,
    routeId: overrides.route?.routeId ?? route.routeId!,
    routeVersion: 1,
    provider: overrides.route?.provider ?? "openai",
    model: overrides.route?.model ?? route.model,
    expiresWithTask: true,
  }, temporaryKeyStore);
  const relay = createModelRelay({
    routes: [overrides.route ?? route],
    temporaryKeyStore,
    temporaryKeyRequests,
    budgetLedger,
    estimateCostMicroUsd: () => overrides.estimatedCostMicroUsd ?? 1_000,
    resolveUpstreamCredential: async () => {
      if (overrides.credential instanceof Error) throw overrides.credential;
      return overrides.credential ?? { value: "fixture-upstream-key", version: 1 };
    },
    upstreamFetch: overrides.upstream ?? (async () => Response.json({
      id: "response-1",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 100, output_tokens: 50 },
    })),
  });
  return { relay, key, temporaryKeyStore, temporaryKeyRequests, budgetLedger };
}

function request(body: unknown, token?: string): Request {
  return new Request("http://gateway.local/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": "request-1",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("model relay HTTP entry", () => {
  it("authenticates a task key, reserves budget and settles the actual usage", async () => {
    let upstreamRequest: Request | undefined;
    const context = await fixture({ upstream: async (input, init) => {
      upstreamRequest = new Request(input, init);
      return Response.json({
        id: "response-1",
        output: [],
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    } });

    const response = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, context.key.token));

    expect(response.status).toBe(200);
    expect(upstreamRequest?.url).toBe("https://provider.internal/v1/responses");
    expect(upstreamRequest?.headers.get("authorization")).toBe("Bearer fixture-upstream-key");
    expect(await context.budgetLedger.listUsage("task-1")).toEqual([
      expect.objectContaining({ requestId: "request-1", costMicroUsd: 200, measurement: "exact" }),
    ]);
  });

  it("selects the route upstream instead of a global relay base URL", async () => {
    const temporaryKeyStore = createInMemoryTemporaryKeyStore();
    const budgetLedger = createInMemoryBudgetLedger();
    await budgetLedger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
    const key = await issueTaskModelKey({
      taskId: "task-1",
      companyId: "company-1",
      gatewayId: "gateway-1",
      haGroupId: "c".repeat(32),
      nodeId: "d".repeat(32),
      projectId: "project-1",
      siteId: route.siteId!,
      routeId: route.routeId!,
      routeVersion: 1,
      provider: "openai",
      model: route.model,
      expiresWithTask: true,
    }, temporaryKeyStore);
    let upstreamUrl = "";
    const relay = createModelRelay({
      routes: [{ ...route, upstreamBaseUrl: "https://channel-a.internal/v1/" }],
      temporaryKeyStore,
      budgetLedger,
      estimateCostMicroUsd: () => 100,
      resolveUpstreamCredential: async () => ({ value: "fixture-upstream-key", version: 1 }),
      upstreamFetch: async (input) => {
        upstreamUrl = String(input);
        return Response.json({ usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });

    const response = await relay.handle(request({ model: "gpt-5.2", input: "hello" }, key.token));

    expect(response.status).toBe(200);
    expect(upstreamUrl).toBe("https://channel-a.internal/v1/responses");
  });

  it("rejects missing and task-mismatched model keys without calling upstream", async () => {
    let calls = 0;
    const context = await fixture({ upstream: async () => {
      calls += 1;
      return Response.json({});
    } });

    const missing = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }));
    const unknown = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, "htmk_unknown"));

    expect(await missing.json()).toMatchObject({ error: "gateway_model_key_invalid" });
    expect(await unknown.json()).toMatchObject({ error: "gateway_model_key_invalid" });
    expect(calls).toBe(0);
  });

  it("uses the provider and route version frozen in the task key", async () => {
    const temporaryKeyStore = createInMemoryTemporaryKeyStore();
    const budgetLedger = createInMemoryBudgetLedger();
    await budgetLedger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
    const key = await issueTaskModelKey({
      taskId: "task-1",
      companyId: "company-1",
      gatewayId: "gateway-1",
      haGroupId: "c".repeat(32),
      nodeId: "d".repeat(32),
      projectId: "project-1",
      siteId: route.siteId!,
      routeId: route.routeId!,
      routeVersion: 2,
      provider: "openai",
      model: route.model,
      expiresWithTask: true,
    }, temporaryKeyStore);
    const relay = createModelRelay({
      routes: [{ ...route, routeVersion: 1 }, { ...route, routeVersion: 2, channelId: "channel-v2" }],
      temporaryKeyStore,
      budgetLedger,
      estimateCostMicroUsd: () => 100,
      resolveUpstreamCredential: async () => ({ value: "fixture-upstream-key", version: 1 }),
      upstreamFetch: async () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }),
    });

    const response = await relay.handle(request({ model: "gpt-5.2", input: "hello" }, key.token));
    expect(response.status).toBe(200);
  });

  it("automatically resumes a task after the platform appends a newer budget version", async () => {
    let calls = 0;
    const context = await fixture({
      estimatedCostMicroUsd: 1_000,
      upstream: async () => {
        calls += 1;
        return Response.json({ usage: { input_tokens: 100, output_tokens: 50 } });
      },
    });
    const first = await context.relay.handle(request(
      { model: "gpt-5.2", input: "first" },
      context.key.token,
    ));
    expect(first.status).toBe(200);
    await context.budgetLedger.addBudget({
      taskId: "task-1",
      budgetVersion: 2,
      limitMicroUsd: 20_000,
    });

    const resumed = await context.relay.handle(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "request-2",
        authorization: `Bearer ${context.key.token}`,
      },
      body: JSON.stringify({ model: "gpt-5.2", input: "resumed" }),
    }));

    expect(resumed.status).toBe(200);
    expect(calls).toBe(2);
    expect(await context.budgetLedger.listUsage("task-1")).toEqual([
      expect.objectContaining({ requestId: "request-1", budgetVersion: 1 }),
      expect.objectContaining({ requestId: "request-2", budgetVersion: 2 }),
    ]);
  });

  it("accepts the native Anthropic Messages request and response protocol", async () => {
    let upstreamRequest: Request | undefined;
    const context = await fixture({
      route: anthropicRoute,
      upstream: async (input, init) => {
        upstreamRequest = new Request(input, init);
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          model: "claude-sonnet",
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 50 },
        });
      },
    });
    const response = await context.relay.handle(new Request("http://gateway.local/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "request-anthropic",
        authorization: `Bearer ${context.key.token}`,
      },
      body: JSON.stringify({
        model: "claude-sonnet",
        max_tokens: 500,
        system: "Return concise text",
        messages: [{ role: "user", content: "Summarize the task" }],
        temperature: 0.2,
      }),
    }));

    expect(response.status).toBe(200);
    expect(upstreamRequest?.url).toBe("https://provider.internal/v1/messages");
    expect(upstreamRequest?.headers.get("x-api-key")).toBe("fixture-upstream-key");
    expect(upstreamRequest?.headers.get("authorization")).toBeNull();
    expect(await upstreamRequest?.json()).toEqual({
      model: "claude-sonnet",
      max_tokens: 500,
      system: "Return concise text",
      messages: [{ role: "user", content: "Summarize the task" }],
      temperature: 0.2,
    });
    await expect(response.json()).resolves.toMatchObject({
      type: "message",
      content: [{ type: "text", text: "ok" }],
    });
  });

  it("uses the selected route protocol for an Anthropic task key", async () => {
    let upstreamUrl: string | undefined;
    const temporaryKeyStore = createInMemoryTemporaryKeyStore();
    const budgetLedger = createInMemoryBudgetLedger();
    await budgetLedger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
    const key = await issueTaskModelKey({
      taskId: "task-1",
      companyId: "company-1",
      gatewayId: "gateway-1",
      haGroupId: "c".repeat(32),
      nodeId: "d".repeat(32),
      projectId: "project-1",
      siteId: anthropicRoute.siteId!,
      routeId: anthropicRoute.routeId!,
      routeVersion: 1,
      provider: "anthropic",
      model: anthropicRoute.model,
      expiresWithTask: true,
    }, temporaryKeyStore);
    const relay = createModelRelay({
      routes: [anthropicRoute],
      temporaryKeyStore,
      budgetLedger,
      estimateCostMicroUsd: () => 100,
      resolveUpstreamCredential: async () => ({ value: "fixture-upstream-key", version: 1 }),
      upstreamFetch: async (input) => {
        upstreamUrl = String(input);
        return Response.json({ usage: { input_tokens: 10, output_tokens: 5 } });
      },
    });

    const response = await relay.handle(new Request("http://gateway.local/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key.token}`,
      },
      body: JSON.stringify({
        model: "claude-sonnet",
        max_tokens: 500,
        messages: [{ role: "user", content: "Use Anthropic" }],
      }),
    }));

    expect(response.status).toBe(200);
    expect(upstreamUrl).toBe("https://provider.internal/v1/messages");
  });

  it("maps 429, quota and authentication failures to stable gateway errors", async () => {
    for (const [status, expected] of [
      [429, "gateway_rate_limited"],
      [402, "gateway_budget_exhausted"],
      [401, "gateway_upstream_unavailable"],
    ] as const) {
      const context = await fixture({ upstream: async () => new Response("upstream error", { status }) });
      const response = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, context.key.token));
      expect(response.status).toBe(status === 429 ? 429 : 503);
      await expect(response.json()).resolves.toMatchObject({ error: expected });
    }
  });

  it("releases a failed upstream reservation instead of leaving budget permanently occupied", async () => {
    const context = await fixture({ upstream: async () => new Response("failed", { status: 500 }) });
    const response = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, context.key.token));
    expect(response.status).toBe(503);
    expect(await context.budgetLedger.availableMicroUsd("task-1")).toBe(10_000);
  });

  it("rejects a request without a model before reserving budget or calling upstream", async () => {
    let calls = 0;
    const context = await fixture({ upstream: async () => {
      calls += 1;
      return Response.json({});
    } });
    // 标准 Responses 字段（tools/stream 等）必须透传；缺 model 才是无效请求。
    const response = await context.relay.handle(request({
      input: "hello",
    }, context.key.token));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "gateway_request_invalid" });
    expect(calls).toBe(0);
    expect(await context.budgetLedger.listUsage("task-1")).toHaveLength(0);
  });

  it("does not expose the task key or upstream error body in responses", async () => {
    const context = await fixture({ upstream: async () => new Response("fixture-internal-secret", { status: 500 }) });
    const response = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, context.key.token));
    const body = await response.text();

    expect(body).not.toContain(context.key.token);
    expect(body).not.toContain("fixture-internal-secret");
  });

  it("rejects new requests after revocation starts while allowing an already claimed request to settle", async () => {
    let releaseUpstream!: () => void;
    const upstreamStarted = Promise.withResolvers<void>();
    const context = await fixture({ upstream: async () => {
      upstreamStarted.resolve();
      await new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      });
      return Response.json({ usage: { input_tokens: 1, output_tokens: 1 } });
    } });

    const claimed = context.relay.handle(request({ model: "gpt-5.2", input: "first" }, context.key.token));
    await upstreamStarted.promise;
    const revocation = revokeTaskModelKeysForSite({ siteId: route.siteId! }, context.temporaryKeyStore, context.temporaryKeyRequests);
    const rejected = await context.relay.handle(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${context.key.token}`,
        "x-request-id": "request-2",
      },
      body: JSON.stringify({ model: "gpt-5.2", input: "second" }),
    }));
    releaseUpstream();

    expect(rejected.status).toBe(401);
    await expect(rejected.json()).resolves.toMatchObject({ error: "gateway_model_key_invalid" });
    await expect(claimed).resolves.toMatchObject({ status: 200 });
    await expect(revocation).resolves.toBe(1);
    expect(await context.budgetLedger.listUsage("task-1")).toEqual([
      expect.objectContaining({ requestId: "request-1" }),
    ]);
  });

  it("fails before reserving budget or calling upstream when the site credential cannot be decrypted", async () => {
    let calls = 0;
    const context = await fixture({
      credential: Object.assign(new Error("fixture-credential-error"), {
        code: "model_site_credential_unavailable",
      }),
      upstream: async () => {
        calls += 1;
        return Response.json({});
      },
    });
    const response = await context.relay.handle(request({ model: "gpt-5.2", input: "hello" }, context.key.token));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "gateway_upstream_authentication_unavailable" });
    expect(calls).toBe(0);
    expect(await context.budgetLedger.availableMicroUsd("task-1")).toBe(10_000);
  });
});
