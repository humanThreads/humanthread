import { describe, expect, it, vi } from "vitest";

import { createWorkerSupervisor } from "./supervisor";
import { handleWorkerHttpRequest } from "./worker-http";

const validSessionToken = `${"s".repeat(15)}-fixture`;

const slotId = "a".repeat(32);
const assignment = {
  version: 1 as const,
  taskId: "task-1",
  slotId,
  taskShortId: "HT100001",
  taskPath: "/data/humanthread/HT100001",
  modelEntry: "https://gateway.internal/v1",
  capabilities: ["command.execute"],
  checkpointRef: "checkpoints/attempt-1.json",
};

const executionAssignment = {
  workerKind: "linux",
  agentRunId: "agent-run-1",
  projectId: "project-1",
  loopRunId: "loop-run-1",
  loopNodeRunId: "node-run-1",
  loopNodeAttemptId: "attempt-1",
  attemptNo: 1,
  leaseGeneration: 2,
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
  executionCredentials: { apiKey: "" },
};

function supervisor() {
  return {
    prepareTask: vi.fn(),
    startTask: vi.fn(),
    resumeTask: vi.fn(),
    checkpointTask: vi.fn(),
    markBlocked: vi.fn(),
    restartSlot: vi.fn(),
    releaseTask: vi.fn().mockResolvedValue(undefined),
    releaseSlot: vi.fn(),
    destroySlot: vi.fn(),
    enterStorageMaintenance: vi.fn(),
    resumeAfterStorageRemount: vi.fn(),
    assignmentForTask: vi.fn().mockResolvedValue(assignment),
    getSlot: vi.fn(),
    activeTasksForSlot: vi.fn(),
  } satisfies ReturnType<typeof createWorkerSupervisor>;
}

function request(path: string, input: {
  method?: string;
  authorization?: string;
  body?: unknown;
} = {}) {
  return new Request(`https://gateway.internal${path}`, {
    method: input.method ?? (input.body === undefined ? "GET" : "POST"),
    headers: {
      ...(input.authorization === undefined ? {} : { authorization: input.authorization }),
      ...(input.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
}

describe("gateway Worker HTTP", () => {
  it("requires a worker session and returns the slot binding plus complete execution assignment", async () => {
    const workers = supervisor();
    const dependencies = {
      supervisor: workers,
      resolveSession: vi.fn(async (token: string) => token === validSessionToken
        ? { workerSessionId: "b".repeat(32), taskId: "task-1", slotId, fencingEpoch: 2 }
        : null),
      resolveExecutionAssignment: vi.fn().mockResolvedValue(executionAssignment),
      issueExecutionModelKey: vi.fn().mockResolvedValue("temporary-model-key"),
    };

    const unauthorized = await handleWorkerHttpRequest(request("/worker/claim"), dependencies);
    expect(unauthorized.status).toBe(401);
    expect(workers.assignmentForTask).not.toHaveBeenCalled();

    const response = await handleWorkerHttpRequest(request("/worker/claim", {
      authorization: `Bearer ${validSessionToken}`,
    }), dependencies);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      gateway: assignment,
      assignment: {
        ...executionAssignment,
        executionCredentials: { apiKey: "temporary-model-key" },
      },
    });
    expect(workers.assignmentForTask).toHaveBeenCalledWith({
      taskId: "task-1",
      modelEntry: "https://platform.internal/gateway/model",
      fencingEpoch: 2,
    });
    expect(dependencies.issueExecutionModelKey).toHaveBeenCalledWith({ assignment: executionAssignment });
  });

  it("fails the claim without handing out a persistent model credential when temporary key issuance fails", async () => {
    const dependencies = {
      supervisor: supervisor(),
      resolveSession: async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      }),
      resolveExecutionAssignment: async () => executionAssignment,
      issueExecutionModelKey: vi.fn().mockRejectedValue(Object.assign(
        new Error("model scope invalid"),
        { code: "gateway_execution_model_scope_invalid" },
      )),
    };

    const response = await handleWorkerHttpRequest(request("/worker/claim", {
      authorization: `Bearer ${validSessionToken}`,
    }), dependencies);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "gateway_execution_model_scope_invalid",
    });
  });

  it("does not claim an execution assignment for a different slot", async () => {
    const workers = supervisor();
    const resolveExecutionAssignment = vi.fn(async () => ({
      ...executionAssignment,
      slotId: "f".repeat(32),
    }));
    const { handleGatewayHttpRequest } = await import("../http/gateway-http");
    const response = await handleGatewayHttpRequest(request("/worker/claim", {
      authorization: `Bearer ${validSessionToken}`,
    }), {
      modelRelay: null,
      models: [],
      worker: {
        supervisor: workers,
        resolveSession: async () => ({
          workerSessionId: "b".repeat(32),
          taskId: "task-1",
          slotId,
          fencingEpoch: 2,
        }),
        resolveExecutionAssignment,
        issueExecutionModelKey: async () => "temporary-model-key",
      },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "gateway_execution_assignment_invalid" });
    expect(resolveExecutionAssignment).toHaveBeenCalledWith(expect.objectContaining({
      workerSessionId: "b".repeat(32),
      taskId: "task-1",
      slotId,
      fencingEpoch: 2,
    }));
  });

  it("returns a stable unavailable code instead of pretending an assignment exists", async () => {
    const { handleGatewayHttpRequest } = await import("../http/gateway-http");
    const response = await handleGatewayHttpRequest(request("/worker/claim", {
      authorization: `Bearer ${validSessionToken}`,
    }), {
      modelRelay: null,
      models: [],
      worker: {
        supervisor: supervisor(),
        resolveSession: async () => ({
          workerSessionId: "b".repeat(32),
          taskId: "task-1",
          slotId,
          fencingEpoch: 2,
        }),
        resolveExecutionAssignment: async () => null,
        issueExecutionModelKey: async () => "temporary-model-key",
      },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "gateway_execution_assignment_unavailable",
    });
  });

  it("rejects a session that tries to mutate a different task or slot", async () => {
    const workers = supervisor();
    const dependencies = {
      supervisor: workers,
      resolveSession: vi.fn(async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      })),
    };

    const response = await handleWorkerHttpRequest(request("/worker/heartbeat", {
      authorization: `Bearer ${validSessionToken}`,
      body: {
        taskId: "task-other",
        slotId,
        fencingEpoch: 2,
      },
    }), dependencies);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: "worker_session_scope_mismatch" });
  });

  it("routes heartbeat, checkpoint and completion within the authenticated session scope", async () => {
    const workers = supervisor();
    workers.resumeTask.mockResolvedValue({
      taskId: "task-1",
      slotId,
      haGroupId: "c".repeat(32),
      capacityKind: "resident",
      lifecycle: "running",
      health: "online",
      taskPath: "/data/humanthread/HT100001",
      checkpointRef: "checkpoints/attempt-1.json",
      fencingEpoch: 2,
    });
    workers.checkpointTask.mockResolvedValue({
      taskId: "task-1",
      slotId,
      haGroupId: "c".repeat(32),
      capacityKind: "resident",
      lifecycle: "running",
      health: "online",
      taskPath: "/data/humanthread/HT100001",
      checkpointRef: "checkpoints/attempt-2.json",
      fencingEpoch: 2,
    });
    const completeTask = vi.fn(async () => undefined);
    const dependencies = {
      supervisor: workers,
      resolveSession: vi.fn(async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      })),
      completeTask,
    };
    const body = { taskId: "task-1", slotId, fencingEpoch: 2 };

    expect((await handleWorkerHttpRequest(request("/worker/heartbeat", {
      authorization: `Bearer ${validSessionToken}`,
      body,
    }), dependencies)).status).toBe(200);
    expect((await handleWorkerHttpRequest(request("/worker/checkpoint", {
      authorization: `Bearer ${validSessionToken}`,
      body: {
        ...body,
        checkpointRef: "checkpoints/attempt-2.json",
        checkpoint: { phase: "working" },
      },
    }), dependencies)).status).toBe(200);
    expect((await handleWorkerHttpRequest(request("/worker/complete", {
      authorization: `Bearer ${validSessionToken}`,
      body: { ...body, outcome: "success" },
    }), dependencies)).status).toBe(200);

    expect(completeTask).toHaveBeenCalledWith({
      taskId: "task-1",
      slotId,
      fencingEpoch: 2,
      outcome: "success",
    });
    expect(workers.releaseTask).not.toHaveBeenCalled();
    expect(workers.checkpointTask).toHaveBeenCalledWith({
      taskId: "task-1",
      slotId,
      fencingEpoch: 2,
      checkpointRef: "checkpoints/attempt-2.json",
      checkpoint: { phase: "working" },
    });
  });

  it("persists complete events and results without releasing the Worker slot directly", async () => {
    const workers = supervisor();
    const reports = {
      put: vi.fn().mockResolvedValue({ duplicate: false }),
      list: vi.fn(),
    };
    const dependencies = {
      supervisor: workers,
      resolveSession: async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      }),
      issueExecutionModelKey: async () => "temporary-model-key",
      reports,
    };
    const event = {
      kind: "event",
      agentRunId: executionAssignment.agentRunId,
      loopRunId: executionAssignment.loopRunId,
      loopNodeRunId: executionAssignment.loopNodeRunId,
      loopNodeAttemptId: executionAssignment.loopNodeAttemptId,
      attemptNo: executionAssignment.attemptNo,
      leaseGeneration: executionAssignment.leaseGeneration,
      sequence: 1,
      eventType: "worker.assignment.claimed",
      occurredAt: "2026-10-31T12:00:00.000Z",
      payloadSummary: { state: "claimed" },
    };
    const result = {
      kind: "result",
      agentRunId: executionAssignment.agentRunId,
      loopRunId: executionAssignment.loopRunId,
      loopNodeRunId: executionAssignment.loopNodeRunId,
      loopNodeAttemptId: executionAssignment.loopNodeAttemptId,
      attemptNo: executionAssignment.attemptNo,
      leaseGeneration: executionAssignment.leaseGeneration,
      result: {
        outcome: "success",
        output: { taskId: "task-1" },
        artifactRefs: ["artifacts/result.json"],
        effectReceipts: [{ effectId: "effect-1" }],
      },
    };

    const eventResponse = await handleWorkerHttpRequest(request("/worker/reports", {
      authorization: `Bearer ${validSessionToken}`,
      body: event,
    }), dependencies);
    const resultResponse = await handleWorkerHttpRequest(request("/worker/reports", {
      authorization: `Bearer ${validSessionToken}`,
      body: result,
    }), dependencies);

    expect(eventResponse.status).toBe(200);
    expect(resultResponse.status).toBe(200);
    expect(reports.put).toHaveBeenNthCalledWith(1, { taskId: "task-1", slotId, report: event });
    expect(reports.put).toHaveBeenNthCalledWith(2, { taskId: "task-1", slotId, report: result });
    expect(workers.releaseTask).not.toHaveBeenCalled();
  });

  it("keeps the legacy release path for completion when no completion gate is wired", async () => {
    const workers = supervisor();
    const dependencies = {
      supervisor: workers,
      resolveSession: async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      }),
    };

    const response = await handleWorkerHttpRequest(request("/worker/complete", {
      authorization: `Bearer ${validSessionToken}`,
      body: { taskId: "task-1", slotId, fencingEpoch: 2, outcome: "failure" },
    }), dependencies);

    expect(response.status).toBe(200);
    expect(workers.releaseTask).toHaveBeenCalledWith({
      taskId: "task-1",
      fencingEpoch: 2,
      reason: "worker_completed:failure",
    });
  });

  it("rejects a result from a different lease without releasing the Worker slot", async () => {
    const workers = supervisor();
    const reports = { put: vi.fn().mockResolvedValue({ duplicate: false }), list: vi.fn() };
    const dependencies = {
      supervisor: workers,
      resolveSession: async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
      }),
      issueExecutionModelKey: async () => "temporary-model-key",
      reports,
    };

    const response = await handleWorkerHttpRequest(request("/worker/reports", {
      authorization: `Bearer ${validSessionToken}`,
      body: {
        kind: "result",
        agentRunId: executionAssignment.agentRunId,
        loopRunId: executionAssignment.loopRunId,
        loopNodeRunId: executionAssignment.loopNodeRunId,
        loopNodeAttemptId: executionAssignment.loopNodeAttemptId,
        attemptNo: executionAssignment.attemptNo,
        leaseGeneration: 1,
        result: { outcome: "success", output: {}, artifactRefs: [], effectReceipts: [] },
      },
    }), dependencies);

    expect(response.status).toBe(403);
    expect(reports.put).not.toHaveBeenCalled();
    expect(workers.releaseTask).not.toHaveBeenCalled();
  });

  it("does not expose storage or runtime details in errors or success bodies", async () => {
    const response = await handleWorkerHttpRequest(request("/worker/claim", {
      authorization: `Bearer ${validSessionToken}`,
    }), {
      supervisor: supervisor(),
      resolveSession: async () => ({
        workerSessionId: "b".repeat(32),
        taskId: "task-1",
        slotId,
        fencingEpoch: 2,
        pvcName: "internal-data",
      } as never),
      resolveExecutionAssignment: async () => executionAssignment,
      issueExecutionModelKey: async () => "temporary-model-key",
    });
    const text = await response.text();
    expect(text).not.toMatch(/pvc|ceph|s3|oss|containerId|podName/iu);
  });
});

describe("Worker bootstrap session exchange", () => {
  it("exchanges a bootstrap token for a short-lived session without touching Kubernetes", async () => {
    const workers = supervisor();
    const exchangeSession = vi.fn(async (bootstrap: string) => bootstrap === "htboot_valid-bootstrap-token"
      ? { token: `htws_${"x".repeat(43)}`, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }
      : null);
    const dependencies = {
      supervisor: workers,
      resolveSession: vi.fn().mockResolvedValue(null),
      exchangeSession,
      resolveExecutionAssignment: vi.fn(),
      issueExecutionModelKey: vi.fn(),
    };

    const rejected = await handleWorkerHttpRequest(request("/worker/session", {
      method: "POST",
      authorization: "Bearer htboot_invalid-bootstrap-token",
      body: {},
    }), dependencies as never);
    expect(rejected.status).toBe(401);

    const issued = await handleWorkerHttpRequest(request("/worker/session", {
      method: "POST",
      authorization: "Bearer htboot_valid-bootstrap-token",
      body: {},
    }), dependencies as never);
    expect(issued.status).toBe(200);
    await expect(issued.json()).resolves.toMatchObject({
      token: `htws_${"x".repeat(43)}`,
    });
  });

  it("extends the session expiry on heartbeat so a resident Worker never expires", async () => {
    const workers = supervisor();
    workers.resumeTask.mockResolvedValue({
      taskId: "task-1",
      slotId,
      taskShortId: "HT100001",
      taskPath: "/data/humanthread/HT100001",
      fencingEpoch: 2,
      lifecycle: "running",
      health: "online",
      checkpointRef: null,
    } as never);
    const renewSession = vi.fn(async () => ({ expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }));
    const dependencies = {
      supervisor: workers,
      resolveSession: vi.fn(async (token: string) => token === validSessionToken
        ? { workerSessionId: "b".repeat(32), taskId: "task-1", slotId, fencingEpoch: 2 }
        : null),
      renewSession,
      resolveExecutionAssignment: vi.fn().mockResolvedValue(executionAssignment),
      issueExecutionModelKey: vi.fn().mockResolvedValue("temporary-model-key"),
      reports: { put: vi.fn().mockResolvedValue({ duplicate: false }) },
    };

    const response = await handleWorkerHttpRequest(request("/worker/heartbeat", {
      authorization: `Bearer ${validSessionToken}`,
      body: { taskId: "task-1", slotId, fencingEpoch: 2 },
    }), dependencies as never);
    expect(response.status).toBe(200);
    expect(renewSession).toHaveBeenCalledWith(validSessionToken);
  });
});
