import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@humanthread/db", () => ({
  authenticateWorkerPoolSession: vi.fn(),
}));

vi.mock("@/lib/orchestration/worker-commands", () => ({
  acknowledgeLinuxWorkerPageCallbackWithPrisma: vi.fn(),
}));

import { POST } from "./route";

const interactionId = "c".repeat(32);

describe("POST /api/worker-pools/assignments/:agentRunId/tui-page-callbacks/acknowledge", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { authenticateWorkerPoolSession } = await import("@humanthread/db");
    const { acknowledgeLinuxWorkerPageCallbackWithPrisma } = await import("@/lib/orchestration/worker-commands");
    vi.mocked(authenticateWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      workerPoolId: "a".repeat(32),
    } as never);
    vi.mocked(acknowledgeLinuxWorkerPageCallbackWithPrisma).mockResolvedValue({
      status: "running",
      loopRunId: "loop_run_1",
      loopNodeRunId: "node_run_1",
    } as never);
  });

  it("uses the authenticated pool identity to restore the waiting Attempt", async () => {
    const { acknowledgeLinuxWorkerPageCallbackWithPrisma } = await import("@/lib/orchestration/worker-commands");
    const response = await POST(new Request("http://localhost/api/worker-pools/assignments/agent_run_1/tui-page-callbacks/acknowledge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-pool-session": "htwps_session" },
      body: JSON.stringify({
        poolId: "a".repeat(32),
        leaseGeneration: 3,
        commandId: "tui-page-callback:submission_1",
        interactionId,
        submissionId: "submission_1",
      }),
    }), { params: Promise.resolve({ agentRunId: "agent_run_1" }) });

    expect(response.status).toBe(200);
    expect(acknowledgeLinuxWorkerPageCallbackWithPrisma).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: "agent_run_1",
      poolId: "a".repeat(32),
      sessionId: "b".repeat(32),
      interactionId,
      submissionId: "submission_1",
      leaseGeneration: 3,
    }));
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: { status: "running", loopRunId: "loop_run_1" },
    });
  });

  it("rejects an acknowledgement without a worker pool session", async () => {
    const { authenticateWorkerPoolSession } = await import("@humanthread/db");
    const { acknowledgeLinuxWorkerPageCallbackWithPrisma } = await import("@/lib/orchestration/worker-commands");
    const response = await POST(new Request("http://localhost/api/worker-pools/assignments/agent_run_1/tui-page-callbacks/acknowledge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ poolId: "a".repeat(32), leaseGeneration: 3, commandId: "command_1", interactionId, submissionId: "submission_1" }),
    }), { params: Promise.resolve({ agentRunId: "agent_run_1" }) });

    expect(response.status).toBe(401);
    expect(authenticateWorkerPoolSession).not.toHaveBeenCalled();
    expect(acknowledgeLinuxWorkerPageCallbackWithPrisma).not.toHaveBeenCalled();
  });

  it("reports a stale lease so the Worker retries instead of resuming twice", async () => {
    const { acknowledgeLinuxWorkerPageCallbackWithPrisma } = await import("@/lib/orchestration/worker-commands");
    vi.mocked(acknowledgeLinuxWorkerPageCallbackWithPrisma).mockRejectedValue(
      Object.assign(new Error("stale"), { code: "stale_lease" }),
    );
    const response = await POST(new Request("http://localhost/api/worker-pools/assignments/agent_run_1/tui-page-callbacks/acknowledge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-pool-session": "htwps_session" },
      body: JSON.stringify({ poolId: "a".repeat(32), leaseGeneration: 3, commandId: "command_1", interactionId, submissionId: "submission_1" }),
    }), { params: Promise.resolve({ agentRunId: "agent_run_1" }) });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "stale_lease" });
  });
});
