import { describe, expect, it, vi } from "vitest";

import { createTaskDispatcher, type DispatchTask } from "./dispatcher";
import { createDispatchQueue } from "./queue";
import { createMemoryTaskStore } from "./store";

function task(overrides: Partial<DispatchTask> = {}): DispatchTask {
  return {
    taskId: "task-1",
    taskShortId: "HT100001",
    projectId: "project-1",
    projectSlug: "humanthread",
    haGroupId: "a".repeat(32),
    attemptId: "attempt-1",
    gatewayEpoch: 1,
    sequence: 1,
    priority: 10,
    budgetVersion: 1,
    modelRouteRef: "route-1",
    modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
    workflowVersionRef: "workflow-1",
    pluginVersionRefs: [],
    credentialRequirements: [],
    capabilities: ["command.execute"],
    resources: { cpu: 1, memoryMb: 512, diskMb: 1024, network: "none" },
    idempotencyKey: "intent-1",
    ...overrides,
  };
}

function dependencies() {
  return {
    reserveTask: vi.fn(async (input: DispatchTask) => ({
      taskId: input.taskId,
      slotId: "b".repeat(32),
      taskPath: `/data/${input.projectSlug}/${input.taskShortId}`,
      fencingEpoch: input.gatewayEpoch,
    })),
    releaseTask: vi.fn(async () => undefined),
    startWorker: vi.fn(async () => undefined),
    currentBudgetVersion: vi.fn(async () => 1),
    routeAvailable: vi.fn(async () => true),
    credentialAvailable: vi.fn(async () => ({ ok: true as const })),
    workerAvailable: vi.fn(async () => true),
  };
}

describe("task dispatcher", () => {
  it("starts the reserved Worker with a task-scoped gateway session", async () => {
    const deps = dependencies();
    const dispatcher = createTaskDispatcher(deps);

    await dispatcher.start(task());

    expect(deps.startWorker).toHaveBeenCalledOnce();
    expect(deps.startWorker).toHaveBeenCalledWith({
      taskId: "task-1",
      fencingEpoch: 1,
      projectId: "project-1",
      attemptId: "attempt-1",
      slotId: "b".repeat(32),
    });
    expect(deps.releaseTask).not.toHaveBeenCalled();
  });

  it("releases the slot when Worker startup fails", async () => {
    const deps = dependencies();
    deps.startWorker.mockRejectedValueOnce(Object.assign(new Error("runtime unavailable"), {
      code: "worker_start_failed",
    }));
    const dispatcher = createTaskDispatcher(deps);

    await expect(dispatcher.start(task())).rejects.toMatchObject({ code: "worker_start_failed" });
    expect(deps.releaseTask).toHaveBeenCalledWith({
      taskId: "task-1",
      fencingEpoch: 1,
      reason: "worker_start_failed",
    });
  });

  it("dispatches the highest-priority due task without requiring the platform", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-low",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-low",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    await queue.enqueue({
      taskId: "task-high",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 20,
      enqueuedAt: "2026-10-29T00:00:01.000Z",
      idempotencyKey: "intent-high",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100002",
      budgetVersion: 1,
    });
    const dispatcher = createTaskDispatcher({ ...dependencies(), queue });

    const decision = await dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:02.000Z"),
    });

    expect(decision).toMatchObject({
      status: "dispatched",
      task: { taskId: "task-high", state: "slot_reserved" },
    });
    expect(await queue.size()).toBe(1);
  });

  it("keeps a task queued and gives a stable reason when its budget is missing", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-budget",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-budget",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    const deps = dependencies();
    deps.currentBudgetVersion.mockRejectedValue(Object.assign(new Error("missing"), {
      code: "gateway_budget_missing",
    }));
    const dispatcher = createTaskDispatcher({ ...deps, queue });

    const decision = await dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    });

    expect(decision).toEqual({
      status: "blocked",
      taskId: "task-budget",
      reason: "budget_missing",
    });
    expect(deps.reserveTask).not.toHaveBeenCalled();
    expect(await queue.size()).toBe(1);
  });

  it("keeps a task queued and gives a stable reason when its model route is unavailable", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-route",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-route",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    const deps = dependencies();
    deps.routeAvailable.mockResolvedValue(false);
    deps.currentBudgetVersion.mockRejectedValue(new Error("must not dequeue"));
    const dispatcher = createTaskDispatcher({ ...deps, queue });

    await expect(dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toEqual({
      status: "blocked",
      taskId: "task-route",
      reason: "route_unavailable",
    });
    expect(await queue.size()).toBe(1);
  });

  it("stops new dispatch while the Worker group is unavailable", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-worker",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-worker",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    const deps = dependencies();
    deps.workerAvailable.mockResolvedValue(false);
    const dispatcher = createTaskDispatcher({ ...deps, queue });

    await expect(dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toEqual({
      status: "not_dispatched",
      reason: "worker_unavailable",
    });
    expect(await queue.size()).toBe(1);
    expect(deps.reserveTask).not.toHaveBeenCalled();
  });

  it("keeps a task queued when a required credential is unavailable or stale", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-credential",
      projectId: "project-1",
      projectSlug: "project",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-credential",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [{
        name: "DB_PASSWORD",
        purpose: "database",
        version: 2,
      }],
      taskShortId: "HT100134",
      budgetVersion: 1,
    });
    const deps = dependencies();
    deps.credentialAvailable = vi.fn().mockResolvedValue({
      ok: false,
      reason: "credential_version_stale",
    });
    const dispatcher = createTaskDispatcher({ ...deps, queue });

    await expect(dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toEqual({
      status: "blocked",
      taskId: "task-credential",
      reason: "credential_version_stale",
    });
    expect(deps.credentialAvailable).toHaveBeenCalledWith({
      projectId: "project-1",
      name: "DB_PASSWORD",
      purpose: "database",
      version: 2,
    });
    expect(deps.reserveTask).not.toHaveBeenCalled();
    expect(await queue.size()).toBe(1);
  });

  it("restores a blocked task on the same slot and path after a gateway restart", async () => {
    const store = createMemoryTaskStore();
    const first = createTaskDispatcher({ ...dependencies(), store });
    await first.start(task());
    const blocked = await first.block("task-1", "budget_exhausted");

    const second = createTaskDispatcher({ ...dependencies(), store });
    const restored = await second.get("task-1");

    expect(restored).toMatchObject({
      taskId: blocked.taskId,
      slotId: blocked.slotId,
      taskPath: blocked.taskPath,
      attemptId: blocked.attemptId,
      state: "blocked",
      blockReason: "budget_exhausted",
    });
  });

  it("keeps the slot, session and path while budget blocked and resumes after approved top-up", async () => {
    const dispatcher = createTaskDispatcher(dependencies());
    const running = await dispatcher.start(task());
    const blocked = await dispatcher.block(running.taskId, "budget_exhausted");
    const resumed = await dispatcher.applyApproval({
      taskId: running.taskId,
      kind: "budget",
      status: "approved",
      budgetVersion: 2,
    });

    expect(blocked.slotId).toBe(running.slotId);
    expect(resumed).toMatchObject({
      state: "resuming",
      slotId: running.slotId,
      taskPath: running.taskPath,
      attemptId: running.attemptId,
    });
  });

  it("auto-resumes a condition-restored task when it is not manually paused", async () => {
    const dispatcher = createTaskDispatcher(dependencies());
    const running = await dispatcher.start(task());
    await dispatcher.block(running.taskId, "budget_exhausted");

    const resumed = await dispatcher.resume(running.taskId, "condition_restored");

    expect(resumed).toMatchObject({ state: "resuming", slotId: running.slotId });
  });

  it("does not auto-resume a manually paused task", async () => {
    const dispatcher = createTaskDispatcher(dependencies());
    const running = await dispatcher.start(task());
    await dispatcher.block(running.taskId, "waiting_resume");

    await expect(dispatcher.resume(running.taskId, "condition_restored"))
      .rejects.toMatchObject({ code: "task_requires_manual_resume" });
  });

  it("does not migrate a running task to another HA group", async () => {
    const dispatcher = createTaskDispatcher(dependencies());
    const running = await dispatcher.start(task());

    await expect(dispatcher.start(task({ haGroupId: "c".repeat(32), idempotencyKey: "intent-2" })))
      .rejects.toMatchObject({ code: "task_ha_group_immutable" });
    expect(running.haGroupId).toBe("a".repeat(32));
  });

  it("rejects a dispatch when a required plugin or credential capability is unavailable", async () => {
    const dispatcher = createTaskDispatcher({
      ...dependencies(),
      capabilityAvailable: vi.fn(async ({ capability }) => capability !== "plugin:video.trim@1"),
    });

    await expect(dispatcher.start(task({
      pluginVersionRefs: ["video.trim@1"],
      capabilities: ["command.execute", "plugin:video.trim@1"],
    }))).rejects.toMatchObject({ code: "gateway_capability_unavailable" });
  });

  it("reserves only one Worker slot when the same task is dispatched concurrently", async () => {
    const deps = dependencies();
    const reservationEntered = Promise.withResolvers<void>();
    const reservationRelease = Promise.withResolvers<void>();
    deps.reserveTask.mockImplementationOnce(async (input: DispatchTask) => {
      reservationEntered.resolve();
      await reservationRelease.promise;
      return {
        taskId: input.taskId,
        slotId: "b".repeat(32),
        taskPath: `/data/${input.projectSlug}/${input.taskShortId}`,
        fencingEpoch: input.gatewayEpoch,
      };
    });
    const dispatcher = createTaskDispatcher(deps);

    const first = dispatcher.start(task());
    await reservationEntered.promise;
    const second = dispatcher.start(task());
    reservationRelease.resolve();

    const [left, right] = await Promise.all([first, second]);
    expect(left).toEqual(right);
    expect(deps.reserveTask).toHaveBeenCalledTimes(1);
  });

  it("does not release the slot when artifact delivery gates fail", async () => {
    const deps = dependencies();
    const dispatcher = createTaskDispatcher(deps);
    await dispatcher.start(task());
    await dispatcher.transition("task-1", "dispatching");
    await dispatcher.transition("task-1", "preparing");
    await dispatcher.transition("task-1", "running");

    const result = await dispatcher.complete("task-1", {
      delivery: "ok",
      artifacts: "failed",
      receipts: "ok",
      cleanup: "ok",
    });

    expect(result).toMatchObject({ state: "failed", canSucceed: false });
    expect(deps.releaseTask).not.toHaveBeenCalled();
  });

  it("releases the slot only after all completion gates and cleanup succeed", async () => {
    const deps = dependencies();
    const dispatcher = createTaskDispatcher(deps);
    const running = await dispatcher.start(task());
    await dispatcher.transition("task-1", "dispatching");
    await dispatcher.transition("task-1", "preparing");
    await dispatcher.transition("task-1", "running");

    const result = await dispatcher.complete("task-1", {
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "ok",
    });

    expect(result).toMatchObject({ state: "released", canSucceed: true });
    expect(deps.releaseTask).toHaveBeenCalledWith({
      taskId: running.taskId,
      fencingEpoch: running.gatewayEpoch,
      reason: "succeeded",
    });
  });

  it("releases the same slot after a later cleanup confirmation clears cleanup_pending", async () => {
    const deps = dependencies();
    const dispatcher = createTaskDispatcher(deps);
    await dispatcher.start(task());
    await dispatcher.transition("task-1", "dispatching");
    await dispatcher.transition("task-1", "preparing");
    await dispatcher.transition("task-1", "running");

    const pending = await dispatcher.complete("task-1", {
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "failed",
    });
    expect(pending.state).toBe("cleanup_pending");
    expect(deps.releaseTask).not.toHaveBeenCalled();

    const completed = await dispatcher.complete("task-1", {
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "ok",
    });
    expect(completed).toMatchObject({ state: "released", canSucceed: true });
    expect(deps.releaseTask).toHaveBeenCalledTimes(1);
  });
});

describe("task dispatcher leader fencing", () => {
  it("rejects a dispatch that no longer holds the current leader fence", async () => {
    const assertLeader = vi.fn(async () => {
      throw Object.assign(new Error("旧主已被更高 epoch 取代"), { code: "gateway_fenced" });
    });
    const deps = { ...dependencies(), leaderGuard: { assertLeader } };
    const dispatcher = createTaskDispatcher(deps);

    await expect(dispatcher.start(task())).rejects.toMatchObject({ code: "gateway_fenced" });

    expect(assertLeader).toHaveBeenCalledWith({
      groupId: "a".repeat(32),
      epoch: 1,
      operation: "dispatch",
    });
    expect(deps.reserveTask).not.toHaveBeenCalled();
    expect(deps.startWorker).not.toHaveBeenCalled();
  });

  it("checks budget settlement through the leader guard before completing", async () => {
    const assertLeader = vi.fn(async (input: { operation: string }) => {
      if (input.operation === "budget-settle") {
        throw Object.assign(new Error("旧主已被更高 epoch 取代"), { code: "gateway_fenced" });
      }
    });
    const deps = { ...dependencies(), leaderGuard: { assertLeader } };
    const dispatcher = createTaskDispatcher(deps);
    await dispatcher.start(task());
    assertLeader.mockClear();
    await dispatcher.transition("task-1", "dispatching");
    await dispatcher.transition("task-1", "preparing");
    await dispatcher.transition("task-1", "running");

    await expect(dispatcher.complete("task-1", {
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "ok",
    })).rejects.toMatchObject({ code: "gateway_fenced" });

    expect(assertLeader).toHaveBeenCalledWith({
      groupId: "a".repeat(32),
      epoch: 1,
      operation: "budget-settle",
    });
    expect(deps.releaseTask).not.toHaveBeenCalled();
  });

  it("keeps single-node dispatch behavior when no leader guard is configured", async () => {
    const deps = dependencies();
    const dispatcher = createTaskDispatcher(deps);
    await dispatcher.start(task());
    expect(deps.startWorker).toHaveBeenCalledOnce();
    expect(deps.startWorker).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1" }));
  });
});

describe("task dispatcher HA epoch wiring", () => {
  it("dispatches queued intents with the current leader epoch under HA", async () => {
    const assertLeader = vi.fn(async () => undefined);
    const queue = createDispatchQueue();
    await queue.enqueue({
      taskId: "task-epoch",
      projectId: "project-1",
      haGroupId: "a".repeat(32),
      priority: 1,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-epoch",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    const deps = {
      ...dependencies(),
      queue,
      leaderGuard: { assertLeader },
      currentLeaderEpoch: () => 9,
    };
    const dispatcher = createTaskDispatcher(deps);
    const decision = await dispatcher.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    });
    expect(decision.status).toBe("dispatched");
    expect(assertLeader).toHaveBeenCalledWith({
      groupId: "a".repeat(32),
      epoch: 9,
      operation: "dispatch",
    });
  });
});
