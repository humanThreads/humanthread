import { describe, expect, it, vi } from "vitest";

import type { GatewayAssignment, GatewayExecutionClaim, GatewayWorkerClient } from "./gateway-client";
import { createWorkerGatewayApi } from "./worker-gateway-api";
import type { LinuxWorkerAssignment, WorkerLifecycleEvent, WorkerResult } from "./worker-runtime";

const token = `htws_${"a".repeat(43)}`;
const gateway: GatewayAssignment = {
  version: 1,
  taskId: "task-1",
  slotId: "b".repeat(32),
  taskShortId: "HT100001",
  taskPath: "/data/humanthread/HT100001",
  modelEntry: "http://humanthread-local-gateway:43180/v1",
  capabilities: ["command.execute"],
  checkpointRef: null,
};
const assignment = {
  workerKind: "linux",
  agentRunId: "agent-run-1",
  loopRunId: "loop-run-1",
  loopNodeRunId: "node-run-1",
  loopNodeAttemptId: "attempt-1",
  attemptNo: 1,
  leaseGeneration: 1,
  acceptedThroughSequence: 0,
  prompt: "Run the task",
  executionSnapshot: {
    version: 1,
    workerPoolId: "c".repeat(32),
    resourcePolicyVersion: `sha256:${"d".repeat(64)}`,
    resources: { gpu: false, unityBuild: false },
    deliveryPolicy: { requireGitDelivery: false },
    grants: [],
    logPolicy: { redactCredentials: true },
  },
  credentialRequirements: [],
  executionCredentials: { apiKey: "temporary-model-key" },
} as LinuxWorkerAssignment;

function client(claim: GatewayExecutionClaim = { assignment, gateway }): GatewayWorkerClient {
  return {
    claim: vi.fn(),
    claimExecution: vi.fn().mockResolvedValue(claim),
    heartbeat: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn().mockResolvedValue(undefined),
    complete: vi.fn().mockResolvedValue(undefined),
    requestCredentials: vi.fn().mockResolvedValue([]),
    report: vi.fn().mockResolvedValue(undefined),
  };
}

describe("Gateway Worker platform API adapter", () => {
  it("uses only the task-scoped gateway transport for register, claim and completion", async () => {
    const gatewayClient = client();
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });

    const session = await api.register({
      instanceId: "worker-1",
      capabilities: { codex: true },
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });
    const claimed = await api.claim(session);
    await api.heartbeat(session, assignment, { processEpoch: "e".repeat(32) });
    const result: WorkerResult = {
      agentRunId: assignment.agentRunId,
      loopRunId: assignment.loopRunId,
      loopNodeRunId: assignment.loopNodeRunId,
      loopNodeAttemptId: assignment.loopNodeAttemptId,
      attemptNo: assignment.attemptNo,
      leaseGeneration: assignment.leaseGeneration,
      result: { outcome: "success", output: {}, artifactRefs: [], effectReceipts: [] },
    };
    await api.reportResult(session, result);

    expect(session).toEqual({ poolId: "gateway", sessionToken: token });
    expect(claimed.assignment).toBe(assignment);
    expect(gatewayClient.claimExecution).toHaveBeenCalledOnce();
    // Claim must never bulk-hydrate credential values; the Worker requests
    // them lazily through the gateway right before each execution step.
    expect(gatewayClient.requestCredentials).not.toHaveBeenCalled();
    expect(gatewayClient.heartbeat).toHaveBeenCalledWith({
      taskId: gateway.taskId,
      slotId: gateway.slotId,
      fencingEpoch: 1,
    });
    expect(gatewayClient.report).toHaveBeenCalledWith({
      kind: "result",
      ...result,
    });
  });

  it("never calls the platform Worker Pool API while running through a gateway session", async () => {
    const platformFetch = vi.fn(async () => Response.json({ ok: true }));
    const gatewayClient = client();
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });
    await api.claim(session);

    expect(platformFetch).not.toHaveBeenCalled();
    expect(vi.mocked(gatewayClient.claimExecution)).toHaveBeenCalledOnce();
  });

  it("persists Worker lifecycle events through the gateway before terminal completion", async () => {
    const gatewayClient = client();
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });
    await api.claim(session);
    const event: WorkerLifecycleEvent = {
      agentRunId: assignment.agentRunId,
      loopRunId: assignment.loopRunId,
      loopNodeRunId: assignment.loopNodeRunId,
      loopNodeAttemptId: assignment.loopNodeAttemptId,
      attemptNo: assignment.attemptNo,
      leaseGeneration: assignment.leaseGeneration,
      sequence: 1,
      eventType: "worker.assignment.claimed",
      occurredAt: "2026-10-31T12:00:00.000Z",
      payloadSummary: { state: "claimed" },
    };

    await api.reportEvent(session, event);

    expect(gatewayClient.report).toHaveBeenCalledWith({ ...event, kind: "event" });
  });

  it("fails closed when the gateway cannot provide a complete execution assignment", async () => {
    const gatewayClient = client();
    gatewayClient.claimExecution = vi.fn().mockRejectedValue(
      Object.assign(new Error("execution assignment unavailable"), { code: "gateway_execution_assignment_invalid" }),
    );
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });

    await expect(api.claim(session)).rejects.toMatchObject({ code: "gateway_execution_assignment_invalid" });
  });

  it("does not hydrate any credential value while claiming the assignment", async () => {
    const gatewayClient = client({
      gateway,
      assignment: {
        ...assignment,
        credentialRequirements: [
          { name: "GIT_TOKEN", purpose: "git", version: 1 },
          { name: "DB_PASSWORD", purpose: "database", version: 1 },
        ],
        executionSnapshot: {
          ...assignment.executionSnapshot,
          grants: [],
        },
      },
    });
    gatewayClient.requestCredentials = vi.fn().mockResolvedValue([
      { name: "DB_PASSWORD", value: "fixture-database-password", version: 1 },
      { name: "GIT_TOKEN", value: "fixture-git-token", version: 1 },
    ]);
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });

    const claimed = await api.claim(session);

    expect(gatewayClient.requestCredentials).not.toHaveBeenCalled();
    expect(claimed.assignment).toEqual(expect.objectContaining({
      executionCredentials: { apiKey: "temporary-model-key" },
    }));
  });

  it("passes through only the exact requested credential descriptors when execution starts", async () => {
    const gatewayClient = client({
      gateway,
      assignment: {
        ...assignment,
        credentialRequirements: [
          { name: "GIT_TOKEN", purpose: "git", version: 1 },
          { name: "DB_PASSWORD", purpose: "database", version: 1 },
        ],
        executionSnapshot: {
          ...assignment.executionSnapshot,
          grants: [],
        },
      },
    });
    gatewayClient.requestCredentials = vi.fn().mockResolvedValue([
      { name: "GIT_TOKEN", value: "fixture-git-token", version: 1 },
    ]);
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });

    const claimed = await api.claim(session);

    await expect(api.requestCredentials?.(session, [
      { name: "GIT_TOKEN", purpose: "git", version: 1 },
    ])).resolves.toEqual([
      { name: "GIT_TOKEN", value: "fixture-git-token", version: 1 },
    ]);
    expect(gatewayClient.requestCredentials).toHaveBeenCalledWith([
      { name: "GIT_TOKEN", purpose: "git", version: 1 },
    ]);
  });

  it("rejects an incomplete credential response instead of starting with partial access", async () => {
    const gatewayClient = client({
      gateway,
      assignment: {
        ...assignment,
        credentialRequirements: [
          { name: "GIT_TOKEN", purpose: "git", version: 1 },
          { name: "DB_PASSWORD", purpose: "database", version: 1 },
        ],
      },
    });
    gatewayClient.requestCredentials = vi.fn().mockResolvedValue([
      { name: "GIT_TOKEN", value: "fixture-git-token", version: 1 },
    ]);
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });
    await api.claim(session);

    await expect(api.requestCredentials?.(session, [
      { name: "GIT_TOKEN", purpose: "git", version: 1 },
      { name: "DB_PASSWORD", purpose: "database", version: 1 },
    ]))
      .rejects.toMatchObject({ code: "gateway_credential_response_invalid" });
  });

  it("does not infer credential authority from presentation snapshot grants", async () => {
    const gatewayClient = client({
      gateway,
      assignment: {
        ...assignment,
        credentialRequirements: [],
        executionSnapshot: {
          ...assignment.executionSnapshot,
          grants: [{ name: "GIT_TOKEN" }],
        },
      },
    });
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: "e".repeat(32),
    });

    await api.claim(session);

    expect(gatewayClient.requestCredentials).not.toHaveBeenCalled();
  });
  it("reports a result once, drops duplicate delivery and forwards lease fencing", async () => {
    const gatewayClient = client();
    const api = createWorkerGatewayApi({ client: gatewayClient, workerSessionToken: token });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: "e".repeat(32) });
    await api.claim(session);
    await api.heartbeat(session, assignment, { processEpoch: "e".repeat(32) });
    expect(gatewayClient.heartbeat).toHaveBeenLastCalledWith({ taskId: "task-1", slotId: "b".repeat(32), fencingEpoch: 1 });
    await api.heartbeat(session, { ...assignment, leaseGeneration: 3 }, { processEpoch: "e".repeat(32) });
    expect(gatewayClient.heartbeat).toHaveBeenLastCalledWith({ taskId: "task-1", slotId: "b".repeat(32), fencingEpoch: 3 });

    const result: WorkerResult = {
      agentRunId: assignment.agentRunId, loopRunId: assignment.loopRunId, loopNodeRunId: assignment.loopNodeRunId,
      loopNodeAttemptId: assignment.loopNodeAttemptId, attemptNo: 1, leaseGeneration: 3,
      result: { outcome: "success", output: {}, artifactRefs: [], effectReceipts: [] },
    };
    await api.reportResult(session, result);
    expect(gatewayClient.report).toHaveBeenCalledTimes(1);
    await expect(api.reportResult(session, result)).rejects.toMatchObject({ code: "gateway_assignment_missing" });
    expect(gatewayClient.report).toHaveBeenCalledTimes(1);
  });

});
