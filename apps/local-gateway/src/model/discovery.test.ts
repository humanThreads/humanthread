import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
  MODEL_DISCOVERY_MAX_MODELS,
  ModelDiscoveryError,
  discoverModels,
} from "./discovery";

const API_KEY = "fixture-upstream-key";
const servers = new Map<string, ReturnType<typeof createServer>>();

afterEach(async () => {
  await Promise.all([...servers.values()].map(closeServer));
  servers.clear();
});

describe("model discovery", () => {
  it("discovers OpenAI models, dedupes and sorts them and keeps display names", async () => {
    const requests: Array<{ method: string | undefined; path: string; headers: IncomingMessage["headers"] }> = [];
    const origin = await startServer((request, response) => {
      requests.push({
        method: request.method,
        path: request.url ?? "",
        headers: request.headers,
      });
      jsonResponse(response, {
        data: [
          { id: "z-model" },
          { id: "a-model", display_name: "A Model" },
          { id: "a-model", name: "Duplicate A" },
          { id: "m-model", name: "M Name" },
        ],
      });
    });

    const result = await discoverModels({
      endpoint: `${origin}/v1/`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    });

    expect(result.models).toEqual([
      { model: "a-model", displayName: "A Model" },
      { model: "m-model", displayName: "M Name" },
      { model: "z-model", displayName: "z-model" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "GET",
      path: "/v1/models",
      headers: expect.objectContaining({ authorization: `Bearer ${API_KEY}` }),
    });
  });

  it("uses Anthropic headers and accepts name as the model identifier and display label", async () => {
    let seen: IncomingMessage["headers"] | null = null;
    let seenPath: string | null = null;
    const origin = await startServer((request, response) => {
      seen = request.headers;
      seenPath = request.url ?? "";
      jsonResponse(response, { data: [{ name: "claude-e2e", display_name: "Claude E2E" }] });
    });

    const result = await discoverModels({
      endpoint: `${origin}/v1`,
      protocol: "anthropic_messages",
      apiKey: API_KEY,
    });

    expect(result.models).toEqual([{ model: "claude-e2e", displayName: "Claude E2E" }]);
    expect(seen).toMatchObject({
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
    });
    expect(seen).not.toHaveProperty("authorization");
    // 不带结尾斜杠的 base URL 也必须落到 `/v1/models`。
    expect(seenPath).toBe("/v1/models");
  });

  it("caps the model list after sorting", async () => {
    const origin = await startServer((_request, response) => {
      jsonResponse(response, {
        data: Array.from({ length: MODEL_DISCOVERY_MAX_MODELS + 5 }, (_value, index) => ({
          id: `model-${String(index).padStart(4, "0")}`,
        })),
      });
    });

    const result = await discoverModels({
      endpoint: `${origin}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    });

    expect(result.models).toHaveLength(MODEL_DISCOVERY_MAX_MODELS);
    expect(result.models[0]!.model).toBe("model-0000");
    expect(result.models.at(-1)!.model).toBe("model-0999");
  });

  it.each([
    [401, "model_discovery_authentication_failed"],
    [403, "model_discovery_authentication_failed"],
    [429, "model_discovery_rate_limited"],
    [500, "model_discovery_unreachable"],
    [404, "model_discovery_invalid_response"],
  ] as const)("maps HTTP %i to %s without leaking the upstream key", async (status, code) => {
    const origin = await startServer((_request, response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "denied" }));
    });

    const error = await discoverModels({
      endpoint: `${origin}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelDiscoveryError);
    expect((error as ModelDiscoveryError).code).toBe(code);
    expect(JSON.stringify(error)).not.toContain(API_KEY);
  });

  it("reports unreachable networks and empty model lists with stable codes", async () => {
    const unavailableOrigin = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    await stopServer(unavailableOrigin);
    const networkError = await discoverModels({
      endpoint: `${unavailableOrigin}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    }).catch((caught: unknown) => caught);
    expect((networkError as ModelDiscoveryError).code).toBe("model_discovery_unreachable");

    const origin = await startServer((_request, response) => jsonResponse(response, { data: [] }));
    const emptyError = await discoverModels({
      endpoint: `${origin}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    }).catch((caught: unknown) => caught);
    expect((emptyError as ModelDiscoveryError).code).toBe("model_discovery_empty");
  });

  it("rejects non-JSON and structurally invalid responses", async () => {
    for (const [payload, contentType] of [
      ["not json", "text/plain"],
      [JSON.stringify({ data: "non-array" }), "application/json"],
      [JSON.stringify({ data: [{ display_name: "missing id" }] }), "application/json"],
      [JSON.stringify({ unexpected: true }), "application/json"],
    ] as const) {
      const origin = await startServer((_request, response) => {
        response.writeHead(200, { "content-type": contentType });
        response.end(payload);
      });
      const error = await discoverModels({
        endpoint: `${origin}/v1`,
        protocol: "openai_responses",
        apiKey: API_KEY,
      }).catch((caught: unknown) => caught);
      expect((error as ModelDiscoveryError).code).toBe("model_discovery_invalid_response");
      await stopServer(origin);
    }
  });

  it("times out a slow upstream without waiting for the response", async () => {
    const origin = await startServer((_request, response) => {
      setTimeout(() => jsonResponse(response, { data: [{ id: "slow-model" }] }), 400);
    });
    const startedAt = Date.now();
    const error = await discoverModels({
      endpoint: `${origin}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
      timeoutMs: 50,
    }).catch((caught: unknown) => caught);

    expect((error as ModelDiscoveryError).code).toBe("model_discovery_unreachable");
    expect(Date.now() - startedAt).toBeLessThan(350);
  });

  it("does not follow upstream redirects", async () => {
    let redirectTargetHits = 0;
    const target = await startServer((_request, response) => {
      redirectTargetHits += 1;
      jsonResponse(response, { data: [{ id: "redirected-model" }] });
    });
    const redirector = await startServer((_request, response) => {
      response.writeHead(302, { location: `${target}/v1/models` });
      response.end();
    });

    const error = await discoverModels({
      endpoint: `${redirector}/v1`,
      protocol: "openai_responses",
      apiKey: API_KEY,
    }).catch((caught: unknown) => caught);

    expect((error as ModelDiscoveryError).code).toBe("model_discovery_unreachable");
    expect(redirectTargetHits).toBe(0);
  });

  it("validates the endpoint, protocol, key and timeout before any network call", async () => {
    const fetchImpl = vi.fn();
    for (const input of [
      { endpoint: "ftp://provider.internal/v1", protocol: "openai_responses", apiKey: API_KEY },
      { endpoint: "https://user:pass@provider.internal/v1", protocol: "openai_responses", apiKey: API_KEY },
      { endpoint: "https://provider.internal/v1", protocol: "unknown_protocol", apiKey: API_KEY },
      { endpoint: "https://provider.internal/v1", protocol: "openai_responses", apiKey: "" },
      { endpoint: "https://provider.internal/v1", protocol: "openai_responses", apiKey: API_KEY, timeoutMs: 0 },
      { endpoint: "https://provider.internal/v1", protocol: "openai_responses", apiKey: API_KEY, timeoutMs: 30_001 },
    ] as const) {
      const error = await discoverModels({ ...input, fetchImpl } as never).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ModelDiscoveryError);
      expect((error as ModelDiscoveryError).code).toBe("model_discovery_invalid_request");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS).toBe(10_000);
  });
});

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind a port");
  const origin = `http://127.0.0.1:${address.port}`;
  servers.set(origin, server);
  return origin;
}

async function stopServer(origin: string): Promise<void> {
  const server = servers.get(origin);
  if (!server) return;
  servers.delete(origin);
  await closeServer(server);
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function jsonResponse(response: ServerResponse, payload: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}
