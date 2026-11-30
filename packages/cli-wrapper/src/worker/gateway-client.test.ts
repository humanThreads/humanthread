import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { gatewayAssignmentSchema, workerExecutionSnapshotSchema } from "@humanthread/shared";

import { createGatewayWorkerClient, parseGatewayClaim, readGatewayWorkerSessionFile } from "./gateway-client";

const gatewayAssignment = {
  version: 1 as const,
  taskId: "task-1",
  slotId: "a".repeat(32),
  taskShortId: "HT100001",
  taskPath: "/data/humanthread/HT100001",
  modelEntry: "https://gateway.internal/v1",
  capabilities: ["command.execute"],
  checkpointRef: "checkpoints/attempt-1.json",
};

describe("CLI gateway Worker client", () => {
  it("fails closed until the gateway provides a complete Agent execution assignment", async () => {
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal",
      workerSessionToken: `htws_${"a".repeat(43)}`,
      fetch: async () => Response.json({ gateway: gatewayAssignment, assignment: null }),
    });

    await expect(client.claim()).resolves.toMatchObject({ taskId: "task-1" });
    await expect(client.claimExecution?.()).rejects.toMatchObject({ code: "gateway_execution_assignment_invalid" });
  });

  it("keeps legacy platform snapshot v1 readable while parsing gateway assignment v1 separately", () => {
    const legacy = {
      version: 1,
      workerPoolId: "b".repeat(32),
      resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
      repository: {
        url: "https://git.internal/acme/project.git",
        branch: "task/HT100001",
        branchPolicy: { allowedBranches: ["task/*"] },
      },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: true },
      grants: [],
      logPolicy: { redactCredentials: true },
    };

    expect(workerExecutionSnapshotSchema.parse(legacy)).toMatchObject({ version: 1 });
    expect(gatewayAssignmentSchema.parse(gatewayAssignment)).toMatchObject({ version: 1 });
    expect(workerExecutionSnapshotSchema.safeParse(gatewayAssignment).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse(legacy).success).toBe(false);
    expect(parseGatewayClaim({ assignment: gatewayAssignment, legacyExecutionSnapshot: legacy })).toEqual({
      assignment: gatewayAssignment,
      legacyExecutionSnapshot: legacy,
    });
  });

  it("submits checkpoint and completion with the fenced slot identity", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal/",
      workerSessionToken: `htws_${"a".repeat(43)}`,
      fetch: async (input, init) => {
        calls.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      },
    });

    await client.checkpoint({
      slotId: gatewayAssignment.slotId,
      taskId: gatewayAssignment.taskId,
      checkpointRef: "checkpoints/attempt-2.json",
      checkpoint: { cursor: 2 },
      fencingEpoch: 4,
    });
    await client.heartbeat({ slotId: gatewayAssignment.slotId, taskId: gatewayAssignment.taskId, fencingEpoch: 4 });
    await client.complete({
      slotId: gatewayAssignment.slotId,
      taskId: gatewayAssignment.taskId,
      fencingEpoch: 4,
      outcome: "success",
    });

    expect(calls).toEqual([
      {
        path: "/worker/checkpoint",
        body: {
          slotId: gatewayAssignment.slotId,
          taskId: gatewayAssignment.taskId,
          checkpointRef: "checkpoints/attempt-2.json",
          checkpoint: { cursor: 2 },
          fencingEpoch: 4,
        },
      },
      {
        path: "/worker/heartbeat",
        body: { slotId: gatewayAssignment.slotId, taskId: gatewayAssignment.taskId, fencingEpoch: 4 },
      },
      {
        path: "/worker/complete",
        body: {
          slotId: gatewayAssignment.slotId,
          taskId: gatewayAssignment.taskId,
          fencingEpoch: 4,
          outcome: "success",
        },
      },
    ]);
  });

  it("maps a revoked Worker session to the runtime stop signal instead of a generic transport failure", async () => {
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal",
      workerSessionToken: `htws_${"a".repeat(43)}`,
      fetch: async () => Response.json({ ok: false, error: "worker_session_unauthorized" }, { status: 401 }),
    });

    await expect(client.heartbeat({
      slotId: gatewayAssignment.slotId,
      taskId: gatewayAssignment.taskId,
      fencingEpoch: 4,
    })).rejects.toMatchObject({
      code: "worker_pool_unauthorized",
      status: 401,
      payload: { ok: false, error: "worker_session_unauthorized" },
    });
  });

  it("submits complete lifecycle events and results to the scoped reports endpoint", async () => {
    const calls: Array<{ path: string; authorization: string | null; body: unknown }> = [];
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal/",
      workerSessionToken: `htws_${"a".repeat(43)}`,
      fetch: async (input, init) => {
        calls.push({
          path: new URL(String(input)).pathname,
          authorization: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({ ok: true });
      },
    });
    const event = {
      kind: "event" as const,
      agentRunId: "agent-run-1",
      loopRunId: "loop-run-1",
      loopNodeRunId: "node-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      leaseGeneration: 4,
      sequence: 1,
      eventType: "worker.assignment.claimed",
      occurredAt: "2026-10-31T12:00:00.000Z",
      payloadSummary: { state: "claimed" },
    };
    const result = {
      kind: "result" as const,
      agentRunId: "agent-run-1",
      loopRunId: "loop-run-1",
      loopNodeRunId: "node-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      leaseGeneration: 4,
      result: { outcome: "success", output: {}, artifactRefs: [], effectReceipts: [] },
    };

    await client.report(event);
    await client.report(result);

    expect(calls).toEqual([
      {
        path: "/worker/reports",
        authorization: `Bearer htws_${"a".repeat(43)}`,
        body: event,
      },
      {
        path: "/worker/reports",
        authorization: `Bearer htws_${"a".repeat(43)}`,
        body: result,
      },
    ]);
  });

  it("reads the endpoint and token from one strict session file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "humanthread-gateway-session-"));
    try {
      const path = join(directory, "session.json");
      await writeFile(path, JSON.stringify({
        endpoint: "https://gateway.internal",
        token: `htws_${"a".repeat(43)}`,
      }), { mode: 0o600 });
      const fetch = vi.fn(async () => Response.json({ gateway: gatewayAssignment, assignment: null }));

      const session = await readGatewayWorkerSessionFile(path);
      const client = createGatewayWorkerClient({
        endpoint: session.endpoint,
        workerSessionToken: session.token,
        fetch,
      });
      await client.claim();

      expect(fetch).toHaveBeenCalledWith(new URL("https://gateway.internal/worker/claim"), expect.objectContaining({
        headers: expect.objectContaining({ authorization: `Bearer htws_${"a".repeat(43)}` }),
      }));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
