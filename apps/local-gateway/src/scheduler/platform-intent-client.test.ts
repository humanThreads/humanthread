import { generateKeyPairSync, sign, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { fetchPlatformExecutionAssignment, fetchPlatformTaskIntents } from "./platform-intent-client";

const EMPTY_BODY_DIGEST = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

describe("signed platform intent client", () => {
  it("signs the exact GET path and accepts only intents for the configured company and HA group", async () => {
    let captured: { url: URL; headers: Headers } | null = null;
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      captured = { url, headers: new Headers(init.headers) };
      return Response.json({ ok: true, result: [
        intent("task-a", "a".repeat(32)),
        intent("task-b", "b".repeat(32)),
      ] });
    });

    const result = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000001",
    });

    if (!result.ok) throw new Error(`client result ${JSON.stringify(result)}`);
    expect(result.intents).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: "task-a" })]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(captured).not.toBeNull();
    expect(captured!.url.toString()).toBe(
      "https://platform.internal/api/gateway/task-intents?companyId=company-a",
    );
    expect(captured!.headers.get("x-gateway-id")).toBe("c".repeat(32));
    expect(verify(
      null,
      Buffer.from(signingMessage({
        method: "GET",
        path: `${captured!.url.pathname}${captured!.url.search}`,
        bodyDigest: EMPTY_BODY_DIGEST,
        timestamp: captured!.headers.get("x-gateway-timestamp") ?? "",
        nonce: captured!.headers.get("x-gateway-nonce") ?? "",
        sequence: Number(captured!.headers.get("x-gateway-sequence")),
      }), "utf8"),
      publicKey,
      Buffer.from(captured!.headers.get("x-gateway-signature") ?? "", "base64url"),
    )).toBe(true);
  });

  it("deduplicates the same signed intent without mutating local execution history", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: [
      intent("task-a", "a".repeat(32)),
      intent("task-a", "a".repeat(32)),
    ] }));

    const result = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000003",
    });

    expect(result.intents).toHaveLength(1);
    expect(result.intents[0]?.taskId).toBe("task-a");
  });

  it("rejects a conflicting reuse of an idempotency key", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: [
      intent("task-a", "a".repeat(32)),
      { ...intent("task-b", "a".repeat(32)), idempotencyKey: "intent-task-a" },
    ] }));

    const result = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000004",
    });

    expect(result).toEqual({ ok: false, code: "platform_response_invalid", intents: [] });
  });

  it("rejects a platform response that is not strictly valid", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      result: [{ ...intent("task-a", "a".repeat(32)), encryptedValue: "must-not-be-accepted" }],
    }));

    const result = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000005",
    });

    expect(result).toEqual({ ok: false, code: "platform_response_invalid", intents: [] });
  });

  it.each([
    { siteId: "A".repeat(32) },
    { siteId: "a".repeat(31) },
    { siteId: "a".repeat(32), apiKey: "fixture-key-must-not-be-accepted" },
  ])("rejects an invalid site pin or extra credential field in both platform payloads", async (patch) => {
    const input = { platformUrl: "https://platform.internal", companyId: "company-a", gatewayId: "c".repeat(32), sequence: 8, privateKey: keys.privateKey };
    const taskIntent = intent("task-1", "a".repeat(32));
    await expect(fetchPlatformTaskIntents({
      ...input,
      haGroupId: taskIntent.haGroupId,
      fetch: vi.fn(async () => Response.json({ ok: true, result: [{
        ...taskIntent, modelPolicy: { ...taskIntent.modelPolicy, ...patch },
      }] })),
    })).resolves.toMatchObject({ ok: false, code: "platform_response_invalid" });
    const assignment = executionAssignment();
    await expect(fetchPlatformExecutionAssignment({
      ...input,
      taskId: assignment.taskId,
      fetch: vi.fn(async () => Response.json({ ok: true, result: { assignment: {
        ...assignment,
        executionContext: { ...assignment.executionContext, modelPolicy: { ...assignment.executionContext.modelPolicy, ...patch } },
      } } })),
    })).resolves.toMatchObject({ ok: false, code: "platform_response_invalid" });
  });

  it("fails closed without replacing the local queue when the platform is unavailable", async () => {
    const response = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => { throw new Error("offline"); }),
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000002",
    });

    expect(response).toEqual({ ok: false, code: "platform_unreachable", intents: [] });
  });

  it("does not replace the local queue when the platform rejects the request", async () => {
    const response = await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      sequence: 7,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({ ok: false }, { status: 503 })),
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000006",
    });

    expect(response).toEqual({ ok: false, code: "platform_rejected", intents: [] });
  });

  it("persists the reserved sequence before platform task intents are fetched", async () => {
    const values = new Map<string, string>([["platform.lastSequence", "7"]]);
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: [] }));

    await fetchPlatformTaskIntents({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      database: {
        getMeta: (key: string) => values.get(key) ?? null,
        setMeta: (key: string, value: string) => values.set(key, value),
        transaction: <T>(operation: () => T) => operation(),
      } as never,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000007",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(values.get("platform.lastSequence")).toBe("8");
  });

  it("fetches the signed execution assignment for one task with exact identity fields", async () => {
    let captured: { url: URL; headers: Headers } | null = null;
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      captured = { url, headers: new Headers(init.headers) };
      return Response.json({ ok: true, result: { assignment: executionAssignment() } });
    });

    const result = await fetchPlatformExecutionAssignment({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      taskId: "task-1",
      gatewayId: "c".repeat(32),
      sequence: 9,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => new Date("2026-10-29T06:00:00.000Z"),
      nonce: () => "nonce-0000000009",
    });

    if (!result.ok) throw new Error(`client result ${JSON.stringify(result)}`);
    expect(result.assignment).toMatchObject({
      taskId: "task-1",
      agentRunId: "agent-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      executionCredentials: { apiKey: "" },
    });
    expect(captured).not.toBeNull();
    expect(captured!.url.toString()).toBe(
      "https://platform.internal/api/gateway/execution-assignments?companyId=company-a&taskId=task-1",
    );
    expect(captured!.headers.get("x-gateway-id")).toBe("c".repeat(32));
    expect(verify(
      null,
      Buffer.from(signingMessage({
        method: "GET",
        path: `${captured!.url.pathname}${captured!.url.search}`,
        bodyDigest: EMPTY_BODY_DIGEST,
        timestamp: captured!.headers.get("x-gateway-timestamp") ?? "",
        nonce: captured!.headers.get("x-gateway-nonce") ?? "",
        sequence: Number(captured!.headers.get("x-gateway-sequence")),
      }), "utf8"),
      publicKey,
      Buffer.from(captured!.headers.get("x-gateway-signature") ?? "", "base64url"),
    )).toBe(true);
  });

  it("reports a pending assignment with a stable code while the platform has not activated the Run", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      ok: false,
      errorCode: "gateway_execution_assignment_pending",
    }, { status: 409 }));

    await expect(fetchPlatformExecutionAssignment({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      taskId: "task-1",
      gatewayId: "c".repeat(32),
      sequence: 9,
      privateKey: keys.privateKey,
      fetch: fetchMock,
    })).resolves.toEqual({ ok: false, code: "gateway_execution_assignment_pending", assignment: null });
  });

  it("reports a missing assignment and rejects leaked credential fields", async () => {
    const notFound = vi.fn(async () => Response.json({ ok: false, errorCode: "gateway_execution_assignment_not_found" }, { status: 404 }));
    await expect(fetchPlatformExecutionAssignment({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      taskId: "task-1",
      gatewayId: "c".repeat(32),
      sequence: 9,
      privateKey: keys.privateKey,
      fetch: notFound,
    })).resolves.toEqual({ ok: false, code: "gateway_execution_assignment_not_found", assignment: null });

    const leaked = vi.fn(async () => Response.json({
      ok: true,
      result: { assignment: { ...executionAssignment(), executionCredentials: { apiKey: "sk-live" } } },
    }));
    await expect(fetchPlatformExecutionAssignment({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      taskId: "task-1",
      gatewayId: "c".repeat(32),
      sequence: 9,
      privateKey: keys.privateKey,
      fetch: leaked,
    })).resolves.toEqual({ ok: false, code: "platform_response_invalid", assignment: null });
  });
});

function executionAssignment() {
  return {
    schemaVersion: 1,
    workerKind: "linux",
    taskId: "task-1",
    projectId: "project-1",
    projectSlug: "humanthread",
    taskShortId: "HT100001",
    agentRunId: "agent-run-1",
    loopRunId: "loop-run-1",
    loopNodeRunId: "node-run-1",
    loopNodeAttemptId: "attempt-1",
    attemptNo: 1,
    leaseGeneration: 3,
    acceptedThroughSequence: 4,
    prompt: "Deliver the task",
    credentialRequirements: [],
    executionContext: {
      repository: {
        url: "https://gitlab.internal/openclaw/humanthread.git",
        branch: "task/task-1",
        branchPolicy: { allowedBranches: ["task/*"] },
      },
      modelPolicy: { provider: "fixture", model: "fixture-model", fallback: "compatible_channel_only" },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: true },
      grants: [],
      resourcePolicyVersion: `sha256:${"a".repeat(64)}`,
    },
    executionCredentials: { apiKey: "" },
  };
}

function intent(taskId: string, haGroupId: string) {
  return {
    taskId,
    projectId: "project-1",
    projectSlug: "humanthread",
    loopRunId: "loop-run-1",
    haGroupId,
    budgetVersion: 1,
    modelRouteRef: "route-1",
    modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
    workflowVersionRef: "workflow-1",
    pluginVersionRefs: [],
    credentialRequirements: [],
    taskShortId: "HT100001",
    priority: 1,
    idempotencyKey: `intent-${taskId}`,
  };
}

function signingMessage(input: {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
}) {
  return [
    "humanthread-gateway-request-v1",
    input.method,
    input.path,
    input.bodyDigest,
    input.timestamp,
    input.nonce,
    String(input.sequence),
  ].join("\n");
}
