import { generateKeyPairSync, sign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyGatewayEventOnce,
  applyGatewayUsageOnce,
  claimGatewayTaskIntent,
  completeGatewayTaskIntent,
  recordGatewayHeartbeat,
  recordGatewayInventory,
} from "@humanthread/db";

import { gatewayRequestBodyDigest, gatewayRequestSigningMessage } from "./device-auth";
import { platformGatewayCompanyDigest } from "./platform-auth";
import { handleSignedGatewayRequest } from "./request";

vi.mock("@humanthread/db", () => ({
  prisma: {},
  applyGatewayEventOnce: vi.fn(),
  applyGatewayUsageOnce: vi.fn(),
  claimGatewayTaskIntent: vi.fn(),
  completeGatewayTaskIntent: vi.fn(),
  recordGatewayHeartbeat: vi.fn(),
  recordGatewayInventory: vi.fn(),
}));

const NOW = new Date("2026-10-28T12:00:00.000Z");
const GATEWAY_ID = "a".repeat(32);
const COMPANY_ID = "company_a";
const keys = generateKeyPairSync("ed25519");

function signedRequest(path: string, bodyValue: unknown, overrides: {
  rawBody?: string;
  signedBody?: string;
} = {}) {
  const body = overrides.rawBody ?? JSON.stringify(bodyValue);
  const canonical = {
    method: "POST",
    path,
    bodyDigest: gatewayRequestBodyDigest(overrides.signedBody ?? body),
    timestamp: NOW.toISOString(),
    nonce: "nonce-0000000001",
    sequence: 5,
  };
  return new Request(`https://platform.example${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-gateway-id": GATEWAY_ID,
      "x-gateway-timestamp": canonical.timestamp,
      "x-gateway-nonce": canonical.nonce,
      "x-gateway-sequence": String(canonical.sequence),
      "x-gateway-signature": sign(
        null,
        Buffer.from(gatewayRequestSigningMessage(canonical), "utf8"),
        keys.privateKey,
      ).toString("base64url"),
    },
    body,
  });
}

function dependencies(authenticateResult: unknown = {
  ok: true,
  gatewayId: GATEWAY_ID,
  haGroupId: "b".repeat(32),
  companyDigest: platformGatewayCompanyDigest(COMPANY_ID),
  sequence: 5,
}) {
  return {
    authenticate: vi.fn(async ({ body, request }: { body: string; request: Request }) => {
      const headers = request.headers;
      const { verifyGatewayRequest } = await import("./device-auth");
      const verified = await verifyGatewayRequest({
        publicKey: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
        method: request.method,
        path: new URL(request.url).pathname,
        bodyDigest: gatewayRequestBodyDigest(body),
        timestamp: headers.get("x-gateway-timestamp") ?? "",
        nonce: headers.get("x-gateway-nonce") ?? "",
        sequence: Number(headers.get("x-gateway-sequence")),
        signature: headers.get("x-gateway-signature") ?? "",
        lastSequence: 4,
        now: NOW,
        nonceStore: { consume: async () => true },
      });
      if (!verified.ok) return verified;
      return authenticateResult;
    }),
    authOverrides: {
      now: () => NOW,
    },
    companyDigest: platformGatewayCompanyDigest,
  } as never;
}

describe("signed local gateway request routes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("authenticates the original bytes before accepting a heartbeat", async () => {
    vi.mocked(recordGatewayHeartbeat).mockResolvedValue({
      gatewayId: GATEWAY_ID,
      haGroupId: "b".repeat(32),
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    });
    const request = signedRequest("/api/gateway/heartbeat", {
      companyId: COMPANY_ID,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    });

    const response = await handleSignedGatewayRequest(request, dependencies());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, result: { status: "online" } });
    expect(recordGatewayHeartbeat).toHaveBeenCalledWith(expect.objectContaining({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
    }));
  });

  it("rejects a changed body before business mutation", async () => {
    const body = {
      companyId: COMPANY_ID,
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    };
    const request = signedRequest("/api/gateway/heartbeat", body, { signedBody: JSON.stringify({ ...body, status: "offline" }) });

    const response = await handleSignedGatewayRequest(request, dependencies());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "invalid_signature" });
    expect(recordGatewayHeartbeat).not.toHaveBeenCalled();
  });

  it("authenticates the original bytes before parsing JSON", async () => {
    const request = signedRequest("/api/gateway/heartbeat", null, {
      rawBody: "{\"companyId\":",
    });
    const deps = dependencies();

    const response = await handleSignedGatewayRequest(request, deps);

    expect(response.status).toBe(400);
    expect((deps as { authenticate: ReturnType<typeof vi.fn> }).authenticate).toHaveBeenCalledTimes(1);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "validation_failed" });
  });

  it("rejects a valid signature whose parsed company differs from the registered node", async () => {
    vi.mocked(recordGatewayHeartbeat).mockResolvedValue({
      gatewayId: GATEWAY_ID,
      haGroupId: "b".repeat(32),
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    });
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/heartbeat", {
        companyId: "company_b",
        status: "online",
        epoch: 2,
        observedAt: NOW.toISOString(),
      }),
      dependencies(),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_company_mismatch" });
    expect(recordGatewayHeartbeat).not.toHaveBeenCalled();
  });

  it("reports event and usage duplicates without echoing payloads", async () => {
    vi.mocked(applyGatewayEventOnce)
      .mockResolvedValueOnce({ applied: true, duplicate: false })
      .mockResolvedValueOnce({ applied: false, duplicate: true });
    vi.mocked(applyGatewayUsageOnce).mockResolvedValueOnce({ applied: true, duplicate: false });
    const event = {
      id: "d".repeat(32),
      companyId: COMPANY_ID,
      gatewayId: GATEWAY_ID,
      sequence: 1,
      idempotencyKey: "event-1",
      type: "task.blocked",
      taskId: "task_1",
      occurredAt: NOW.toISOString(),
      payload: { privateProjectText: "do-not-echo" },
    };
    const eventsResponse = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/events", { companyId: COMPANY_ID, events: [event, { ...event, id: "e".repeat(32) }] }),
      dependencies(),
    );
    const eventsText = await eventsResponse.text();
    expect(JSON.parse(eventsText)).toMatchObject({ ok: true, result: { accepted: 1, duplicates: 1 } });
    expect(eventsText).not.toContain("do-not-echo");

    const usage = {
      id: "f".repeat(32),
      companyId: COMPANY_ID,
      gatewayId: GATEWAY_ID,
      idempotencyKey: "usage-1",
      taskId: "task_1",
      attemptId: "attempt_1",
      requestId: "request_1",
      model: "fixture-model",
      channelRef: "fixture-channel",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.1,
      measurement: "exact",
      budgetVersion: 1,
      occurredAt: NOW.toISOString(),
    };
    const usageResponse = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/usage", { companyId: COMPANY_ID, usage: [usage] }),
      dependencies(),
    );
    expect(usageResponse.status).toBe(200);
    await expect(usageResponse.json()).resolves.toMatchObject({ ok: true, result: { accepted: 1 } });
  });

  it("claims and completes a task intent through signed lifecycle commands", async () => {
    const claim = {
      taskId: "task_1",
      projectId: "project_1",
      projectSlug: "humanthread",
      loopRunId: "loop_run_1",
      haGroupId: "b".repeat(32),
      budgetVersion: 1,
      modelRouteRef: "a".repeat(64),
      modelPolicy: { provider: "fixture-provider", model: "fixture-model", fallback: "compatible_channel_only" as const },
      workflowVersionRef: "loop-version-1",
      pluginVersionRefs: [],
      credentialRequirements: [{ name: "DATABASE_URL", purpose: "database" as const, version: 3 }],
      taskShortId: "HT100001",
      priority: 10,
      idempotencyKey: "intent-1",
      status: "dispatched" as const,
      claimedGatewayId: GATEWAY_ID,
      claimedAt: NOW.toISOString(),
    };
    vi.mocked(claimGatewayTaskIntent).mockResolvedValue(claim);
    vi.mocked(completeGatewayTaskIntent).mockResolvedValue({
      taskId: "task_1",
      status: "completed",
      completedAt: NOW.toISOString(),
    });

    const claimResponse = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/task-intent-lifecycle", {
        companyId: COMPANY_ID,
        taskId: "task_1",
        action: "claim",
        observedAt: NOW.toISOString(),
      }),
      dependencies(),
    );
    expect(claimResponse.status).toBe(200);
    const claimText = await claimResponse.text();
    expect(JSON.parse(claimText)).toEqual({ ok: true, result: claim });
    expect(claimText).not.toMatch(/credentialValue|apiKey|encrypted|password|database:\/\//iu);
    expect(claimGatewayTaskIntent).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
      taskId: "task_1",
      now: NOW,
    });

    vi.mocked(claimGatewayTaskIntent).mockClear();
    const completeResponse = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/task-intent-lifecycle", {
        companyId: COMPANY_ID,
        taskId: "task_1",
        action: "complete",
        outcome: "succeeded",
        observedAt: NOW.toISOString(),
      }),
      dependencies(),
    );
    expect(completeResponse.status).toBe(200);
    expect(completeGatewayTaskIntent).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      companyId: COMPANY_ID,
      taskId: "task_1",
      outcome: "succeeded",
      now: NOW,
    });
  });

  it("rejects a completion command without an outcome before mutating the intent", async () => {
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/task-intent-lifecycle", {
        companyId: COMPANY_ID,
        taskId: "task_1",
        action: "complete",
        observedAt: NOW.toISOString(),
      }),
      dependencies(),
    );

    expect(response.status).toBe(400);
    expect(completeGatewayTaskIntent).not.toHaveBeenCalled();
  });

  it("projects inventory and returns a stable company mismatch", async () => {
    vi.mocked(recordGatewayInventory).mockResolvedValue({ applied: 1 });
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [{ slotId: "slot-1", health: "healthy", lifecycle: "idle", pluginVersionRefs: [], agentVersionRef: "agent-v1" }],
      }),
      dependencies(),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { applied: 1 } });

    const mismatch = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/heartbeat", {
        companyId: COMPANY_ID,
        status: "online",
        epoch: 2,
        observedAt: NOW.toISOString(),
      }),
      dependencies({ ok: false, code: "gateway_company_mismatch" }),
    );
    expect(mismatch.status).toBe(403);
    await expect(mismatch.json()).resolves.toMatchObject({ errorCode: "gateway_company_mismatch" });
  });

  it("accepts only immutable Worker image metadata in inventory slots", async () => {
    vi.mocked(recordGatewayInventory).mockResolvedValue({ applied: 1 });
    const slot = {
      slotId: "slot-1",
      health: "healthy",
      lifecycle: "busy",
      pluginVersionRefs: [],
      agentVersionRef: "agent-v1",
      imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      imageDigest: `sha256:${"a".repeat(64)}`,
      imageVersionId: "b".repeat(32),
    } as const;
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [slot],
        modelSites: [],
      }),
      dependencies(),
    );

    expect(response.status).toBe(200);
    expect(recordGatewayInventory).toHaveBeenCalledWith(expect.objectContaining({ slots: [slot] }));
    for (const forbidden of [
      { podName: "must-not-pass" },
      { containerId: "must-not-pass" },
      { imageTag: "latest" },
    ]) {
      const rejected = await handleSignedGatewayRequest(
        signedRequest("/api/gateway/inventory", {
          companyId: COMPANY_ID,
          observedAt: NOW.toISOString(),
          slots: [{ ...slot, ...forbidden }],
          modelSites: [],
        }),
        dependencies(),
      );
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).not.toContain("must-not-pass");
    }
  });

  it("keeps legacy inventory slots valid while requiring image fields as a complete group", async () => {
    vi.mocked(recordGatewayInventory).mockResolvedValue({ applied: 1 });
    const legacy = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [{
          slotId: "slot-legacy",
          health: "healthy",
          lifecycle: "idle",
          pluginVersionRefs: [],
          agentVersionRef: "agent-v1",
        }],
        modelSites: [],
      }),
      dependencies(),
    );
    expect(legacy.status).toBe(200);

    const partial = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [{
          slotId: "slot-partial",
          health: "healthy",
          lifecycle: "idle",
          pluginVersionRefs: [],
          agentVersionRef: "agent-v1",
          imageDigest: `sha256:${"a".repeat(64)}`,
        }],
        modelSites: [],
      }),
      dependencies(),
    );
    expect(partial.status).toBe(400);
  });

  it("accepts only the redacted model-site inventory projection", async () => {
    vi.mocked(recordGatewayInventory).mockResolvedValue({ applied: 1 });
    const modelSite = {
      siteId: "8".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpointHost: "provider.internal",
      modelCount: 2,
      models: ["gpt-5.2", "gpt-5.2-mini"],
      credentialVersion: 3,
      health: "healthy",
      configVersion: 4,
      scopeRef: "9".repeat(32),
    };
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [],
        modelSites: [modelSite],
      }),
      dependencies(),
    );
    expect(response.status).toBe(200);
    expect(recordGatewayInventory).toHaveBeenCalledWith(expect.objectContaining({
      modelSites: [modelSite],
    }));

    const rejected = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [],
        modelSites: [{ ...modelSite, endpoint: "https://provider.internal/v1/", apiKey: "must-not-pass" }],
      }),
      dependencies(),
    );
    expect(rejected.status).toBe(400);
    const text = await rejected.text();
    expect(text).not.toMatch(/must-not-pass|provider\.internal\/v1|apiKey|endpoint/iu);

    const mismatchedCount = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [],
        modelSites: [{ ...modelSite, modelCount: 3 }],
      }),
      dependencies(),
    );
    expect(mismatchedCount.status).toBe(400);
  });

  it("accepts only redacted credential metadata in the gateway inventory", async () => {
    vi.mocked(recordGatewayInventory).mockResolvedValue({ applied: 1 });
    const credential = {
      projectId: "7".repeat(32),
      name: "DATABASE_URL",
      purpose: "database",
      version: 3,
      status: "configured",
      scopeRef: "6".repeat(32),
      lastUsedAt: NOW.toISOString(),
    };
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/inventory", {
        companyId: COMPANY_ID,
        observedAt: NOW.toISOString(),
        slots: [],
        modelSites: [],
        credentials: [credential],
      }),
      dependencies(),
    );
    expect(response.status).toBe(200);
    expect(recordGatewayInventory).toHaveBeenCalledWith(expect.objectContaining({
      credentials: [credential],
    }));

    for (const forbidden of [
      { value: "must-not-pass" },
      { plaintext: "must-not-pass" },
      { ciphertext: "must-not-pass" },
      { encryptedValue: "must-not-pass" },
      { apiKey: "must-not-pass" },
      { authorization: "must-not-pass" },
      { environment: { DATABASE_URL: "must-not-pass" } },
    ]) {
      const rejected = await handleSignedGatewayRequest(
        signedRequest("/api/gateway/inventory", {
          companyId: COMPANY_ID,
          observedAt: NOW.toISOString(),
          slots: [],
          modelSites: [],
          credentials: [{ ...credential, ...forbidden }],
        }),
        dependencies(),
      );
      expect(rejected.status).toBe(400);
      const text = await rejected.text();
      expect(text).not.toContain("must-not-pass");
      expect(text).not.toMatch(/plaintext|ciphertext|encryptedValue|apiKey|authorization|environment/iu);
    }
  });

  it("never returns secret-shaped fields from signed responses", async () => {
    vi.mocked(recordGatewayHeartbeat).mockResolvedValue({
      gatewayId: GATEWAY_ID,
      haGroupId: "b".repeat(32),
      status: "online",
      epoch: 2,
      observedAt: NOW.toISOString(),
    });
    const response = await handleSignedGatewayRequest(
      signedRequest("/api/gateway/heartbeat", {
        companyId: COMPANY_ID,
        status: "online",
        epoch: 2,
        observedAt: NOW.toISOString(),
      }),
      dependencies(),
    );
    const text = await response.text();
    expect(text).not.toMatch(/apiKey|privateKey|bootstrapToken|environment|credentialValue|encryptedValue/u);
  });
});
