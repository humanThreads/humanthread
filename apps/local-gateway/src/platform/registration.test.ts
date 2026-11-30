import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  gatewayRequestBodyDigest,
  gatewayRequestSigningMessage,
  heartbeatGateway,
  readLastSuccessfulHeartbeat,
  registerAndHeartbeatGateway,
  updateSuccessfulHeartbeat,
} from "./registration";
import type { GatewayDatabase } from "../persistence/sqlite";

const NOW = new Date("2026-10-29T01:00:00.000Z");
const COMPANY_ID = "company-a";
const HA_GROUP_ID = "a".repeat(32);
const NODE_ID = "b".repeat(32);
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

function database(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    gateway: {
      transaction: <T>(operation: () => T) => operation(),
      setIdentity: vi.fn(),
      getIdentity: vi.fn(() => null),
      pragma: vi.fn(),
      execute: vi.fn(),
      queryOne: vi.fn(),
      queryAll: vi.fn(() => []),
      migrationVersions: vi.fn(() => [1, 2]),
      close: vi.fn(),
      getMeta: (key: string) => values.get(key) ?? null,
      setMeta: (key: string, value: string) => { values.set(key, value); },
    } as unknown as GatewayDatabase & {
      getMeta(key: string): string | null;
      setMeta(key: string, value: string): void;
    },
  };
}

function input(database: ReturnType<typeof database>["gateway"], overrides: Record<string, unknown> = {}) {
  return {
    database,
    apiBaseUrl: "https://platform.internal/ht-stage",
    companyId: COMPANY_ID,
    haGroupId: HA_GROUP_ID,
    installationId: "gateway-installation-a",
    role: "leader" as const,
    endpoint: "http://127.0.0.1:43180",
    publicKey,
    privateKey: keys.privateKey,
    fingerprint: `sha256:${"1".repeat(64)}`,
    bindingToken: "htgw_fixture-binding-token",
    consumeBindingToken: vi.fn(async () => undefined),
    now: () => NOW,
    nonce: () => "nonce-0000000001",
    fetch: vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { nodeId: NODE_ID, haGroupId: HA_GROUP_ID, registeredAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      })),
    ...overrides,
  };
}

describe("gateway platform registration", () => {
  it("registers with the one-time token and sends an immediately signed heartbeat", async () => {
    const state = database();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { nodeId: NODE_ID, haGroupId: HA_GROUP_ID, registeredAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }));

    await registerAndHeartbeatGateway(input(state.gateway, { fetch }));

    expect(fetch).toHaveBeenNthCalledWith(1, "https://platform.internal/ht-stage/api/gateway/register", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ "x-gateway-binding-token": "htgw_fixture-binding-token" }),
      body: JSON.stringify({
        installationId: "gateway-installation-a",
        companyId: COMPANY_ID,
        haGroupId: HA_GROUP_ID,
        publicKey,
        fingerprint: `sha256:${"1".repeat(64)}`,
        endpoint: "http://127.0.0.1:43180",
        role: "leader",
        epoch: 1,
        endpointHints: ["http://127.0.0.1:43180"],
      }),
    }));
    const heartbeat = fetch.mock.calls[1] as unknown as [string, RequestInit];
    expect(heartbeat[0]).toBe("https://platform.internal/ht-stage/api/gateway/heartbeat");
    const headers = new Headers(heartbeat[1].headers);
    expect(headers.get("x-gateway-id")).toBe(NODE_ID);
    expect(headers.get("x-gateway-sequence")).toBe("1");
    const body = String(heartbeat[1].body);
    const message = gatewayRequestSigningMessage({
      method: "POST",
      path: new URL(String(heartbeat[0])).pathname,
      bodyDigest: gatewayRequestBodyDigest(body),
      timestamp: headers.get("x-gateway-timestamp") ?? "",
      nonce: headers.get("x-gateway-nonce") ?? "",
      sequence: 1,
    });
    expect(verify(null, Buffer.from(message), keys.publicKey, Buffer.from(headers.get("x-gateway-signature") ?? "", "base64url"))).toBe(true);
    expect([...state.values.values()].join("\n")).not.toContain("htgw_fixture-binding-token");
    expect(state.values.get("platform.nodeId")).toBe(NODE_ID);
    expect(state.values.get("platform.lastSequence")).toBe("2");
    expect(readLastSuccessfulHeartbeat(state.gateway)?.toISOString()).toBe(NOW.toISOString());
  });

  it("reuses the persisted platform identity on restart without consuming the binding token again", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "http://127.0.0.1:43180",
      "platform.lastSequence": "7",
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));

    await registerAndHeartbeatGateway(input(state.gateway, { fetch }));

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://platform.internal/ht-stage/api/gateway/heartbeat");
    const headers = new Headers((fetch.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get("x-gateway-id")).toBe(NODE_ID);
    expect(headers.get("x-gateway-sequence")).toBe("8");
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });

  it("reconciles the registered public endpoint through a signed heartbeat after an ingress change", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "http://127.0.0.1:43180",
      "platform.lastSequence": "7",
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));

    await registerAndHeartbeatGateway(input(state.gateway, {
      fetch,
      endpoint: "https://gateway.example.cn",
    }));

    const heartbeat = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(heartbeat[1].body))).toEqual({
      companyId: COMPANY_ID,
      status: "online",
      epoch: 1,
      observedAt: NOW.toISOString(),
      endpoint: "https://gateway.example.cn",
      endpointHints: ["https://gateway.example.cn"],
    });
    expect(state.values.get("platform.endpoint")).toBe("https://gateway.example.cn");
  });

  it("reserves distinct sequences for concurrent signed heartbeats", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "https://gateway.example.cn",
      "platform.lastSequence": "7",
    });
    const sequences: number[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sequences.push(Number(new Headers(init?.headers).get("x-gateway-sequence")));
      return Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      });
    });
    const registration = input(state.gateway, {
      fetch,
      endpoint: "https://gateway.example.cn",
    });

    await Promise.all([
      heartbeatGateway(registration),
      heartbeatGateway(registration),
    ]);

    expect(sequences.sort((left, right) => left - right)).toEqual([8, 9]);
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });

  it("returns the sequence persisted by the completed signed heartbeat", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "https://gateway.example.cn",
      "platform.lastSequence": "7",
    });
    const fetch = vi.fn(async () => Response.json({
      ok: true,
      result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
    }));

    await expect(heartbeatGateway(input(state.gateway, {
      fetch,
      endpoint: "https://gateway.example.cn",
    }))).resolves.toBe(8);

    expect(state.values.get("platform.lastSequence")).toBe("8");
  });

  it("publishes a successful heartbeat snapshot without rereading SQLite", () => {
    const state = database();
    const snapshots: Array<Date | null> = [];

    updateSuccessfulHeartbeat(state.gateway, NOW, (snapshot) => snapshots.push(snapshot));

    expect(snapshots).toEqual([NOW]);
    expect(readLastSuccessfulHeartbeat(state.gateway)?.toISOString()).toBe(NOW.toISOString());
  });

  it("fails closed without caching a rejected registration or exposing the token", async () => {
    const state = database();
    const fetch = vi.fn(async () => Response.json({
      ok: false,
      errorCode: "binding_token_invalid",
      message: "Gateway registration was rejected",
    }, { status: 401 }));

    await expect(registerAndHeartbeatGateway(input(state.gateway, { fetch, bindingToken: "htgw_secret_fixture" })))
      .rejects.toThrow(/registration failed.*binding_token_invalid/u);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([...state.values.values()].join("\n")).not.toContain("htgw_secret_fixture");
  });

  it("keeps a successful registration when the first heartbeat is temporarily unavailable", async () => {
    const state = database();
    const failingFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { nodeId: NODE_ID, haGroupId: HA_GROUP_ID, registeredAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({
        ok: false,
        errorCode: "temporarily_unavailable",
      }, { status: 503 }));
    const consumeBindingToken = vi.fn(async () => undefined);

    await expect(registerAndHeartbeatGateway(input(state.gateway, {
      fetch: failingFetch,
      consumeBindingToken,
    }))).rejects.toThrow(/heartbeat failed.*temporarily_unavailable/u);

    expect(consumeBindingToken).toHaveBeenCalledTimes(1);
    expect(state.values.get("platform.nodeId")).toBe(NODE_ID);
    expect(state.values.get("platform.lastSequence")).toBe("1");

    const recoveredFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));
    await registerAndHeartbeatGateway(input(state.gateway, {
      fetch: recoveredFetch,
      bindingToken: "",
      consumeBindingToken: vi.fn(),
    }));

    expect(recoveredFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://platform.internal/ht-stage/api/gateway/heartbeat",
      "https://platform.internal/ht-stage/api/gateway/inventory",
    ]);
    const headers = new Headers((recoveredFetch.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get("x-gateway-sequence")).toBe("2");
    expect(state.values.get("platform.lastSequence")).toBe("3");
  });

  it("refuses to send a signed heartbeat under a different project role after restart", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "http://127.0.0.1:43180",
      "platform.lastSequence": "2",
    });
    const fetch = vi.fn();

    await expect(heartbeatGateway(input(state.gateway, { fetch, role: "standby" })))
      .rejects.toThrow(/does not match/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("repairs stale registration metadata to the persisted installation identity after an interrupted reinstall", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-stale-installation",
      "platform.role": "leader",
      "platform.endpoint": "https://gateway.example.cn",
      "platform.lastSequence": "7",
    });
    const fetch = vi.fn(async () => Response.json({
      ok: true,
      result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
    }));

    await heartbeatGateway(input(state.gateway, {
      fetch,
      installationId: "gateway-installation-a",
      endpoint: "https://gateway.example.cn",
    }));

    expect(state.values.get("platform.installationId")).toBe("gateway-installation-a");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers((fetch.mock.calls[0]?.[1] as RequestInit).headers).get("x-gateway-id"))
      .toBe(NODE_ID);
  });

  it("reports a healthy local worker slot only after the signed heartbeat succeeds", async () => {
    const state = database();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { nodeId: NODE_ID, haGroupId: HA_GROUP_ID, registeredAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));

    await registerAndHeartbeatGateway(input(state.gateway, { fetch }));

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]?.[0]).toBe("https://platform.internal/ht-stage/api/gateway/inventory");
    const inventory = fetch.mock.calls[2]?.[1] as RequestInit;
    const headers = new Headers(inventory.headers);
    expect(headers.get("x-gateway-sequence")).toBe("2");
    expect(JSON.parse(String(inventory.body))).toMatchObject({
      companyId: COMPANY_ID,
      slots: [{ slotId: "local-worker-1", health: "healthy", lifecycle: "idle" }],
      modelSites: [],
    });
  });

  it("reports the runtime Worker and model-site inventory without secrets", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "https://gateway.example.cn",
      "platform.lastSequence": "7",
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));
    const modelSite = {
      siteId: "8".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses" as const,
      endpointHost: "provider.internal",
      modelCount: 2,
      models: ["gpt-5.2", "gpt-5.2-mini"],
      credentialVersion: 3,
      health: "healthy" as const,
      configVersion: 4,
      scopeRef: "9".repeat(32),
    };

    await heartbeatGateway(input(state.gateway, {
      fetch,
      inventory: async () => ({
        slots: [{
          slotId: "slot-runtime-1",
          health: "healthy",
          lifecycle: "idle",
          pluginVersionRefs: ["plugin-v1"],
          agentVersionRef: "agent-v1",
        }],
        modelSites: [modelSite],
      }),
    }));

    const inventory = fetch.mock.calls[1]?.[1] as RequestInit;
    const body = JSON.parse(String(inventory.body));
    expect(body).toMatchObject({
      slots: [{ slotId: "slot-runtime-1" }],
      modelSites: [modelSite],
    });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(
      /apiKey|authorization|ciphertext|encrypted|credentialName|upstreamBaseUrl|projectId/iu,
    );
    expect(text).not.toContain('"endpoint"');
  });

  it("reports only project credential metadata and never a credential value", async () => {
    const state = database({
      "platform.nodeId": NODE_ID,
      "platform.companyId": COMPANY_ID,
      "platform.haGroupId": HA_GROUP_ID,
      "platform.installationId": "gateway-installation-a",
      "platform.role": "leader",
      "platform.endpoint": "https://gateway.example.cn",
      "platform.lastSequence": "8",
    });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: NODE_ID, status: "online", epoch: 1, observedAt: NOW.toISOString() },
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { applied: 1 } }));
    const credential = {
      projectId: "6".repeat(32),
      name: "DATABASE_URL",
      purpose: "database" as const,
      version: 3,
      status: "configured" as const,
      scopeRef: "7".repeat(32),
      lastUsedAt: NOW.toISOString(),
    };

    await heartbeatGateway(input(state.gateway, {
      fetch,
      inventory: async () => ({ slots: [], modelSites: [], credentials: [credential] }),
    }));

    const inventory = fetch.mock.calls[1]?.[1] as RequestInit;
    const body = JSON.parse(String(inventory.body));
    expect(body.credentials).toEqual([credential]);
    expect(JSON.stringify(body)).not.toMatch(/value|plaintext|ciphertext|encrypted|apiKey|authorization|environment/iu);
  });
});
