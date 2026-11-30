import { describe, expect, it, vi } from "vitest";

import { continueLoopRun, restartLoopRunFromNode, type LoopNodeRestartDb } from "./loop-node-restart";

const occurredAt = new Date("2026-09-10T16:30:00.000Z");
const failedNodeKey = "agent-action-7";

const rootGraph = {
  schemaVersion: 1,
  limits: { maxStages: 10, maxRepeatCount: 2 },
  nodes: [
    { key: "start", label: "开始", type: "start" },
    { key: "agent-action-3", label: "开发", type: "agent_action", executionTarget: "local" },
    { key: "agent-action-7", label: "推送", type: "agent_action", executionTarget: "local" },
    { key: "end", label: "结束", type: "end" },
  ],
  edges: [
    { id: "edge-a3-a7", source: "agent-action-3", target: "agent-action-7", kind: "normal", outcome: "success" },
  ],
};

const runGraphSnapshot = {
  snapshotId: "snapshot_test",
  graphDigest: `sha256:${"a".repeat(64)}`,
  rootLoopVersionId: "loop_version_1",
  loopVersions: [{
    loopDefinitionId: "loop_definition_1",
    loopVersionId: "loop_version_1",
    scope: "project",
    graph: rootGraph,
  }],
  reachableNodeIds: ["start", "agent-action-3", "agent-action-7", "end"],
};

function fixture(overrides: Record<string, unknown> = {}) {
  const {
    failedNodeKey: failedNodeOverride = failedNodeKey,
    failedNodeKeyOverride = failedNodeOverride,
    latestNodeKey = failedNodeKeyOverride,
    ...runOverrides
  } = overrides;
  const run: Record<string, unknown> = {
    id: "loop_run_1",
    projectId: "project_1",
    status: "failed",
    statusReason: "subloop_attempt_limit_exceeded",
    stopReason: "subloop_attempt_limit_exceeded",
    version: 7,
    projectionVersion: 9,
    runGraphSnapshot,
    loopVersion: { graph: null },
    ...runOverrides,
  };
  const previousActivation = { activationNo: 1, inputSnapshot: { taskId: "task_1" } };
  const created: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  let receipt: { id: string; status: string; result: unknown } | null = null;
  const retired = { agent: false, attempt: false, node: false };
  const tx = {
    agentRun: {
      findMany: vi.fn(async () => [{ id: "old_agent", workerId: null, leaseGeneration: 2 }]),
      updateMany: vi.fn(async () => { retired.agent = true; return { count: 1 }; }),
    },
    agentWorker: { updateMany: vi.fn(async () => ({ count: 1 })) },
    loopNodeAttempt: { updateMany: vi.fn(async () => { retired.attempt = true; return { count: 1 }; }) },
    commandReceipt: {
      findUnique: vi.fn(async () => receipt),
      create: vi.fn(async ({ data }: { data: { id: string } }) => {
        receipt = { id: data.id, status: "processing", result: null };
        return {};
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        receipt = { ...(receipt as { id: string; status: string; result: unknown }), ...data };
        return {};
      }),
    },
    orchestrationAggregateSequence: { upsert: vi.fn(async () => ({ sequence: 1 })) },
    orchestrationEvent: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        events.push(...data);
        return {};
      }),
    },
    outboxMessage: { createMany: vi.fn(async () => ({})) },
    loopRun: {
      findUnique: vi.fn(async () => run),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (where.version !== run.version || where.status !== run.status) return { count: 0 };
        void data;
        return { count: 1 };
      }),
    },
    loopNodeRun: {
      updateMany: vi.fn(async () => { retired.node = true; return { count: 1 }; }),
      findFirst: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, unknown> }) => {
        if ("selectedEdgeId" in where) return { structuredOutput: { from: "agent-action-3" } };
        if (select && "nodeKey" in select && !("activationNo" in select)) {
          const failedQuery = Boolean(where.status && typeof where.status === "object");
          const selected = failedQuery ? failedNodeKeyOverride : latestNodeKey;
          return selected === null ? null : { nodeKey: selected };
        }
        return previousActivation;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return data;
      }),
    },
    workflowInteraction: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  const db = {
    $transaction: async <T>(callback: (transaction: typeof tx) => Promise<T>) => callback(tx),
  } as unknown as LoopNodeRestartDb;
  return { db, tx, created, events, run, previousActivation, retired, setReceipt(value: { id: string; status: string; result: unknown }) { receipt = value; } };
}

const input = {
  loopRunId: "loop_run_1",
  targetNodeKey: "agent-action-7",
  reason: "网关空响应，从失败节点重试",
  actorUserId: "user_1",
  commandId: "restart-command-1",
  occurredAt,
};

describe("restartLoopRunFromNode", () => {
  it("retires queued and live execution before opening a replacement activation", async () => {
    const state = fixture();
    await restartLoopRunFromNode(input, { db: state.db });
    expect(state.retired).toEqual({ agent: true, attempt: true, node: true });
    expect(state.tx.loopNodeRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ loopRunId: "loop_run_1", status: { in: expect.not.arrayContaining(["succeeded"]) } }),
    }));
    expect(state.tx.agentRun.updateMany.mock.invocationCallOrder[0]).toBeLessThan(state.tx.loopNodeRun.create.mock.invocationCallOrder[0]);
  });

  it("retires page-waiting Attempts during explicit restart", async () => {
    const state = fixture({ status: "waiting" });
    await restartLoopRunFromNode(input, { db: state.db });
    expect(state.tx.loopNodeAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { in: expect.arrayContaining(["waiting_tui_interaction", "waiting_approval"]) } }),
    }));
  });

  it("reopens a failed run with a fresh activation and resets the failure count", async () => {
    const fixtureState = fixture();

    const result = await restartLoopRunFromNode(input, { db: fixtureState.db });

    expect(result).toMatchObject({
      loopRunId: "loop_run_1",
      nodeKey: "agent-action-7",
      activationNo: 2,
      loopRunVersion: 8,
    });
    expect(fixtureState.created).toEqual([expect.objectContaining({
      loopRunId: "loop_run_1",
      nodeKey: "agent-action-7",
      activationNo: 2,
      status: "ready",
      attemptCount: 0,
      version: 1,
      inputSnapshot: { from: "agent-action-3" },
      readyAt: occurredAt,
    })]);
    expect(fixtureState.tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "loop_run_1", status: "failed", version: 7, projectionVersion: 9 },
      data: expect.objectContaining({
        status: "running",
        statusReason: null,
        stopReason: null,
        finishedAt: null,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      }),
    }));
    expect(fixtureState.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: "loop.run.node_restarted",
        aggregateType: "run",
        aggregateId: "loop_run_1",
        actorId: "user_1",
      }),
      expect.objectContaining({
        eventType: "loop.node.ready",
        aggregateType: "loop_node",
      }),
    ]));
  });

  it("allows restarting from any previously completed node of a completed run", async () => {
    const fixtureState = fixture({ status: "completed", statusReason: "human_gate", stopReason: null });

    const result = await restartLoopRunFromNode({ ...input, targetNodeKey: "agent-action-3" }, { db: fixtureState.db });

    expect(result).toMatchObject({ nodeKey: "agent-action-3", activationNo: 2 });
    expect(fixtureState.created[0]).toMatchObject({ nodeKey: "agent-action-3", attemptCount: 0 });
  });

  it("rejects a run that is still active", async () => {
    const fixtureState = fixture({ status: "running" });

    await expect(restartLoopRunFromNode(input, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixtureState.created).toHaveLength(0);
  });

  it("reopens a run parked on human intervention from the failed node", async () => {
    // A run that exhausted its attempts on a transient upstream failure waits
    // for a human. Recovery must be possible from the failed node instead of
    // forcing a brand new run that repeats every earlier stage.
    const fixtureState = fixture({
      status: "waiting",
      statusReason: "intervention:worker_execution_failed",
      stopReason: null,
    });

    const result = await restartLoopRunFromNode(input, { db: fixtureState.db });

    expect(result).toMatchObject({ nodeKey: "agent-action-7", activationNo: 2, loopRunVersion: 8 });
    expect(fixtureState.created[0]).toMatchObject({
      nodeKey: "agent-action-7",
      activationNo: 2,
      status: "ready",
      attemptCount: 0,
    });
    expect(fixtureState.tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "loop_run_1", status: "waiting", version: 7, projectionVersion: 9 },
      data: expect.objectContaining({
        status: "running",
        statusReason: null,
        stopReason: null,
      }),
    }));
    expect(fixtureState.tx.workflowInteraction.updateMany).toHaveBeenCalledWith({
      where: { loopRunId: "loop_run_1", status: "open" },
      data: { status: "cancelled", version: { increment: 1 }, closedAt: occurredAt },
    });
  });

  it("still rejects a run that is actively executing", async () => {
    // `running` means a Worker currently holds the node lease; restarting it
    // would race the live executor.
    const fixtureState = fixture({ status: "running", statusReason: null });

    await expect(restartLoopRunFromNode(input, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixtureState.created).toHaveLength(0);
  });

  it("rejects unknown, unactivated, and boundary nodes", async () => {
    const fixtureState = fixture();

    await expect(restartLoopRunFromNode({ ...input, targetNodeKey: "missing" }, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    await expect(restartLoopRunFromNode({ ...input, targetNodeKey: "end" }, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    await expect(restartLoopRunFromNode({ ...input, targetNodeKey: "start" }, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });

    fixtureState.tx.loopNodeRun.findFirst.mockResolvedValueOnce(null as never);
    await expect(restartLoopRunFromNode(input, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixtureState.created).toHaveLength(0);
  });

  it("returns the original result for a repeated command without creating another activation", async () => {
    const fixtureState = fixture();
    fixtureState.setReceipt({
      id: input.commandId,
      status: "completed",
      result: { loopRunId: "loop_run_1", nodeKey: "agent-action-7", activationNo: 2, loopRunVersion: 8 },
    });

    const result = await restartLoopRunFromNode(input, { db: fixtureState.db });

    expect(result).toMatchObject({ activationNo: 2 });
    expect(fixtureState.created).toHaveLength(0);
    expect(fixtureState.tx.loopRun.updateMany).not.toHaveBeenCalled();
  });

  it("continues a failed run from its failed node and resets every loop counter", async () => {
    // "Continue" is not a new task run: it must re-activate only the failed
    // node and give the optimization loop a fresh counter budget.
    const fixtureState = fixture({
      status: "exhausted",
      statusReason: "max_repeat_count_exhausted",
      stopReason: "max_repeat_count_exhausted",
      transitionCount: 6,
      repeatCount: 3,
      usageAggregate: {
        transitions: 6,
        repeats: 3,
        edgeTraversals: { "edge-a3-a7": 3 },
        progressFingerprints: { "edge-a3-a7": "fingerprint:abc" },
      },
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result).toMatchObject({ nodeKey: "agent-action-7", activationNo: 2 });
    expect(fixtureState.tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "running",
        statusReason: null,
        stopReason: null,
        transitionCount: 0,
        repeatCount: 0,
        usageAggregate: { transitions: 0, repeats: 0, edgeTraversals: {} },
      }),
    }));
    expect(fixtureState.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: "loop.run.resumed",
        payload: expect.objectContaining({ nodeKey: "agent-action-7", countersReset: true }),
      }),
    ]));
  });

  it("continues from the failed node instead of restarting the run from its first node", async () => {
    const fixtureState = fixture({ status: "failed", statusReason: "subloop_attempt_limit_exceeded" });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-7");
    expect(fixtureState.created).toEqual([expect.objectContaining({ nodeKey: "agent-action-7", status: "ready" })]);
    expect(fixtureState.created).not.toEqual(expect.arrayContaining([expect.objectContaining({ nodeKey: "start" })]));
    expect(fixtureState.created).not.toEqual(expect.arrayContaining([expect.objectContaining({ nodeKey: "agent-action-3" })]));
  });

  it("continues from the current failed node instead of an older failed activation", async () => {
    const fixtureState = fixture({
      failedNodeKey: "agent-action-7",
      failedNodeKeyOverride: null,
      latestNodeKey: "agent-action-3",
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-3");
    expect(fixtureState.created).toEqual([expect.objectContaining({ nodeKey: "agent-action-3", status: "ready" })]);
  });

  it("continues from the most recently created stop point instead of a historical activation", async () => {
    // activationNo is scoped to a node, not to the Run. A historical node can
    // therefore have a larger activationNo than the node that failed last.
    const fixtureState = fixture();
    fixtureState.tx.loopNodeRun.findFirst.mockImplementation(async ({ where, select, orderBy }: {
      where: Record<string, unknown>;
      select?: Record<string, unknown>;
      orderBy?: Array<Record<string, unknown>>;
    }) => {
      if ("selectedEdgeId" in where) return { structuredOutput: { from: "agent-action-3" } };
      if (select && "nodeKey" in select && !("activationNo" in select)) {
        const sortsByHistoricalActivation = orderBy?.[0]?.activationNo === "desc";
        return { nodeKey: sortsByHistoricalActivation ? "agent-action-3" : "agent-action-7" };
      }
      return { activationNo: 1, inputSnapshot: { taskId: "task_1" } };
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-7");
    expect(fixtureState.created).toEqual([expect.objectContaining({ nodeKey: "agent-action-7", status: "ready" })]);
  });

  it("recovers an orphaned running Run when no Worker lease is active", async () => {
    const fixtureState = fixture({
      status: "running",
      statusReason: "lease_recovery",
      latestNodeKey: "agent-action-7",
    });
    fixtureState.tx.loopNodeRun.findFirst.mockImplementation(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, unknown> }) => {
      if ("selectedEdgeId" in where) return { structuredOutput: { from: "agent-action-3" } };
      if (select && "nodeKey" in select && !("activationNo" in select)) {
        return { nodeKey: "agent-action-7", status: "ready", waitingReason: "lease_recovery" };
      }
      return { activationNo: 2, inputSnapshot: { taskId: "task_1" } };
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-7");
    expect(fixtureState.tx.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "running" }),
      data: expect.objectContaining({ status: "running", statusReason: null }),
    }));
  });

  it("recovers a running Run whose latest activation already failed after losing its lease", async () => {
    const fixtureState = fixture({
      status: "running",
      statusReason: "lease_recovery",
      failedNodeKey: "agent-action-7",
      latestNodeKey: "agent-action-7",
    });
    fixtureState.tx.loopNodeRun.findFirst.mockImplementation(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, unknown> }) => {
      if ("selectedEdgeId" in where) return { structuredOutput: { from: "agent-action-3" } };
      if (select && "nodeKey" in select && !("activationNo" in select)) {
        return { nodeKey: "agent-action-7", status: "failed", waitingReason: null };
      }
      return { activationNo: 2, inputSnapshot: { taskId: "task_1" } };
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-7");
    expect(fixtureState.created).toEqual([expect.objectContaining({
      nodeKey: "agent-action-7",
      status: "ready",
      attemptCount: 0,
    })]);
  });

  it("rejects continuation when no failed node exists to continue from", async () => {
    const fixtureState = fixture({ failedNodeKey: null });

    await expect(continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixtureState.created).toHaveLength(0);
  });

  it("resolves a successful node that stopped the Run when no explicit failure exists", async () => {
    const fixtureState = fixture({
      status: "exhausted",
      statusReason: "max_repeat_count_exhausted",
      failedNodeKeyOverride: null,
      latestNodeKey: "agent-action-7",
    });

    const result = await continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db });

    expect(result.nodeKey).toBe("agent-action-7");
    expect(fixtureState.created).toEqual([expect.objectContaining({ nodeKey: "agent-action-7", attemptCount: 0 })]);
  });

  it("refuses to continue from a boundary node", async () => {
    const fixtureState = fixture({ failedNodeKey: "start" });

    await expect(continueLoopRun({ ...input, targetNodeKey: undefined }, { db: fixtureState.db }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixtureState.created).toHaveLength(0);
  });
});
