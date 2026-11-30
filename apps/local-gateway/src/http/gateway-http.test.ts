import { describe, expect, it, vi } from "vitest";

import { handleGatewayHttpRequest } from "./gateway-http";
import type { ModelRelay } from "./model-relay";
import { createWorkerSupervisor } from "../worker/supervisor";

function relay(): ModelRelay {
  return {
    handle: vi.fn(async () => Response.json({ ok: true })),
  };
}

describe("gateway HTTP routing", () => {
  it("routes OpenAI Responses and Anthropic Messages through the configured relay", async () => {
    const modelRelay = relay();
    for (const path of ["/v1/responses", "/v1/messages"]) {
      const response = await handleGatewayHttpRequest(new Request(`http://gateway.local${path}`, {
        method: "POST",
        body: "{}",
      }), { modelRelay, models: ["gpt-5.2"] });
      expect(response.status).toBe(200);
    }
    expect(modelRelay.handle).toHaveBeenCalledTimes(2);
  });

  it("lists only public model aliases and never exposes route or provider secrets", async () => {
    const response = await handleGatewayHttpRequest(new Request("http://gateway.local/v1/models"), {
      modelRelay: relay(),
      models: ["gpt-5.2", "claude-sonnet"],
    });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toEqual({ object: "list", data: [
      { id: "gpt-5.2", object: "model", owned_by: "humanthread" },
      { id: "claude-sonnet", object: "model", owned_by: "humanthread" },
    ] });
  });

  it("fails closed when the relay is not configured", async () => {
    const response = await handleGatewayHttpRequest(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      body: "{}",
    }), { modelRelay: null, models: [] });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: "gateway_model_relay_not_configured" });
  });

  it("returns 404 for unknown paths and 405 for unsupported methods", async () => {
    const missing = await handleGatewayHttpRequest(new Request("http://gateway.local/unknown"), {
      modelRelay: relay(),
      models: [],
    });
    const wrongMethod = await handleGatewayHttpRequest(new Request("http://gateway.local/v1/responses"), {
      modelRelay: relay(),
      models: [],
    });

    expect(missing.status).toBe(404);
    expect(wrongMethod.status).toBe(405);
  });

  it("routes Worker requests through the authenticated Worker HTTP boundary", async () => {
    const supervisor = {
      prepareTask: vi.fn(),
      startTask: vi.fn(),
      resumeTask: vi.fn(),
      checkpointTask: vi.fn(),
      markBlocked: vi.fn(),
      restartSlot: vi.fn(),
      releaseTask: vi.fn(),
      releaseSlot: vi.fn(),
      destroySlot: vi.fn(),
      enterStorageMaintenance: vi.fn(),
      resumeAfterStorageRemount: vi.fn(),
      assignmentForTask: vi.fn().mockResolvedValue({
        version: 1,
        taskId: "task-1",
        slotId: "a".repeat(32),
        taskShortId: "HT100001",
        taskPath: "/data/humanthread/HT100001",
        modelEntry: "https://gateway.internal/v1",
        capabilities: ["command.execute"],
      }),
      getSlot: vi.fn(),
      activeTasksForSlot: vi.fn(),
    } satisfies ReturnType<typeof createWorkerSupervisor>;
    const response = await handleGatewayHttpRequest(new Request("http://gateway.local/worker/claim", {
      headers: { authorization: `Bearer ${"s".repeat(15)}-fixture` },
    }), {
      modelRelay: relay(),
      models: [],
      worker: {
        supervisor,
        reports: {
          put: vi.fn().mockResolvedValue({ duplicate: false }),
        },
        resolveExecutionAssignment: async () => ({
          workerKind: "linux",
          agentRunId: "agent-run-1",
          projectId: "project-1",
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
          executionCredentials: { apiKey: "" },
        }),
        resolveSession: async () => ({
          workerSessionId: "b".repeat(32),
          taskId: "task-1",
          slotId: "a".repeat(32),
          fencingEpoch: 1,
        }),
        issueExecutionModelKey: async () => "temporary-model-key",
      },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      gateway: { taskId: "task-1" },
      assignment: {
        agentRunId: "agent-run-1",
        executionCredentials: { apiKey: "temporary-model-key" },
      },
    });
  });

  it("keeps credential and plugin capability routes out of the generic model relay handler", async () => {
    for (const path of ["/v1/credentials/request", "/v1/plugins/capabilities"]) {
      const response = await handleGatewayHttpRequest(new Request(`http://gateway.local${path}`, {
        method: "POST",
        body: "{}",
      }), { modelRelay: relay(), models: [] });
      expect(response.status).toBe(404);
    }
  });
});
