import { describe, expect, it } from "vitest";

import { gatewayExecutionAssignmentSchema } from "./local-gateway";

function assignment(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    workerKind: "linux",
    taskId: "task_1",
    projectId: "project_1",
    projectSlug: "humanthread",
    taskShortId: "HT100001",
    agentRunId: "agent_run_1",
    loopRunId: "loop_run_1",
    loopNodeRunId: "loop_node_run_1",
    loopNodeAttemptId: "loop_node_attempt_1",
    attemptNo: 1,
    leaseGeneration: 2,
    acceptedThroughSequence: 7,
    prompt: "实现这个任务",
    credentialRequirements: [{ name: "DATABASE_URL", purpose: "database", version: 2 }],
    executionContext: {
      repository: {
        url: "https://gitlab.internal/openclaw/humanthread.git",
        branch: "task/task-1",
        branchPolicy: { allowedBranches: ["task/*"] },
      },
      modelPolicy: {
        provider: "fixture-provider",
        model: "fixture-model",
        reasoningEffort: "high",
        fallback: "compatible_channel_only",
      },
      resources: { gpu: true, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: true },
      grants: [],
      resourcePolicyVersion: `sha256:${"a".repeat(64)}`,
    },
    executionCredentials: { apiKey: "" },
    ...overrides,
  };
}

describe("gateway execution assignment contract", () => {
  it("accepts only assignment metadata and empty credential placeholders", () => {
    const parsed = gatewayExecutionAssignmentSchema.parse(assignment());
    expect(parsed.executionCredentials).toEqual({ apiKey: "" });
    expect(parsed.executionContext.repository?.branchPolicy.allowedBranches).toEqual(["task/*"]);
  });

  it("never accepts a credential value in the assignment", () => {
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({
      executionCredentials: { apiKey: "sk-live-secret" },
    })).success).toBe(false);
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({
      executionCredentials: { apiKey: "", upstreamKey: "sk-live-secret" },
    })).success).toBe(false);
  });

  it("rejects unknown fields so upstream identifiers or secrets cannot ride along", () => {
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({
      controllerToken: "internal",
    })).success).toBe(false);
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({
      executionContext: { ...assignment().executionContext, apiKeyReference: "secret-ref" },
    })).success).toBe(false);
  });

  it("rejects fabricated attempt identities or missing loop identities", () => {
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({ attemptNo: 0 })).success).toBe(false);
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({ loopNodeAttemptId: "" })).success).toBe(false);
    expect(gatewayExecutionAssignmentSchema.safeParse(assignment({ leaseGeneration: -1 })).success).toBe(false);
  });
});
