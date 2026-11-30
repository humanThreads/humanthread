import { describe, expect, it, vi } from "vitest";
import type { CreateGraphLoopRunInput } from "@humanthread/db";
import { handleLoopContinuationEvent } from "./loop-continuation";

type ContinuationFence = NonNullable<CreateGraphLoopRunInput["continuationFence"]>;
const continuationFenceContract: ContinuationFence = { loopRunId: "run_1", version: 1, sourceNodeId: "node_1" };
void continuationFenceContract;

function fixture() {
  const run = {
    id: "previous", projectId: "project", taskId: "task", bindingId: "binding", loopVersionId: "version",
    status: "completed", version: 9, parentLoopRunId: null,
    inputSnapshot: { taskId: "task", shortId: "JT123456", taskBranch: "task/JT123456" },
    bindingSnapshot: { createdByUserId: "owner", parameterOverrides: { runContinuation: { sourceNodeKey: "deliver", maxRuns: 5 } } },
    executionSnapshot: { target: { type: "linux_worker_pool", workerPoolId: "pool" } },
    policySnapshot: { autoAdoptRecommendation: false }, budgetSnapshot: {}, grantSnapshot: {}, runGraphSnapshot: null,
    nodes: [{ id: "delivery", nodeKey: "deliver", status: "succeeded", activationNo: 1,
      structuredOutput: { provider: { continuation: { state: "continue", deliveredCursor: "a", cursor: "b", completedItems: 1, totalItems: 2 } } } }],
  };
  const created = new Map<string, unknown>();
  const deps = {
    loadRun: vi.fn().mockResolvedValue(run),
    createRun: vi.fn(async (input: { id: string }) => { if (!created.has(input.id)) created.set(input.id, input); return { id: input.id, engineKind: "graph_v1" as const }; }),
    notifyStopped: vi.fn().mockResolvedValue(undefined), now: () => new Date("2026-10-25T10:00:00Z"),
  };
  const event = { eventType: "loop.node.completed", payload: { loopRunId: run.id, transition: { status: "completed" } } };
  return { run, deps, event, created };
}

describe("handleLoopContinuationEvent", () => {
  it("creates a deterministic successor and keeps the original Task, execution target, pin and approval policy", async () => {
    const { run, deps, event, created } = fixture();
    await handleLoopContinuationEvent(event, deps);
    await handleLoopContinuationEvent(event, deps);
    expect(created.size).toBe(1);
    const next = [...created.values()][0] as Record<string, unknown>;
    expect(next).toMatchObject({ taskId: run.taskId, loopVersionId: run.loopVersionId,
      executionSnapshot: run.executionSnapshot, policySnapshot: run.policySnapshot,
      bindingSnapshot: run.bindingSnapshot, actor: { type: "system", id: "loop-continuation" },
      continuationFence: { loopRunId: run.id, version: 9, sourceNodeId: "delivery" },
      inputSnapshot: { taskId: "task", shortId: "JT123456", taskBranch: "task/JT123456", _loopContinuation: { expectedCursor: "b", runNumber: 2 } },
    });
  });
  it("ignores ordinary node events and failed Run events", async () => {
    const { deps, event } = fixture();
    for (const change of [{ eventType: "loop.node.failed" }, { payload: { ...event.payload, transition: { status: "routed" } } }]) {
      await handleLoopContinuationEvent({ ...event, ...change }, deps);
    }
    expect(deps.createRun).not.toHaveBeenCalled();
    expect(deps.loadRun).not.toHaveBeenCalled();
  });
  it("stops after the final delivery and does not complete the business Task", async () => {
    const { run, deps, event } = fixture();
    Object.assign(run.nodes[0]!.structuredOutput.provider.continuation, { state: "complete", cursor: null, completedItems: 2 });
    expect(await handleLoopContinuationEvent(event, deps)).toEqual({ status: "complete" });
    expect(deps.createRun).not.toHaveBeenCalled();
    expect(deps.notifyStopped).not.toHaveBeenCalled();
  });
  it("records an actionable stop when the cursor does not move or a manual restart supersedes the source", async () => {
    const { run, deps, event } = fixture();
    deps.createRun.mockRejectedValueOnce(Object.assign(new Error("superseded"), { code: "loop_continuation_superseded" }));
    expect(await handleLoopContinuationEvent(event, deps)).toMatchObject({ status: "blocked", reason: "loop_continuation_superseded" });
    expect(deps.notifyStopped).toHaveBeenCalledOnce();
    run.nodes[0]!.structuredOutput.provider.continuation.cursor = "a";
    expect(await handleLoopContinuationEvent(event, deps)).toMatchObject({ status: "blocked" });
  });
  it("propagates transient database failures so the Outbox retries the same identity", async () => {
    const { deps, event } = fixture();
    deps.createRun.mockRejectedValueOnce(new Error("connection unavailable"));
    await expect(handleLoopContinuationEvent(event, deps)).rejects.toThrow("connection unavailable");
    await expect(handleLoopContinuationEvent(event, deps)).resolves.toMatchObject({ status: "continued" });
  });
});
