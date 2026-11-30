import { describe, expect, it, vi } from "vitest";
import { createWorkerIteration } from "./runtime";

describe("createWorkerIteration", () => {
  it("慢后台任务不阻塞主循环，且跨轮次不重叠并在关闭时取消收集", async () => {
    let signal!: AbortSignal;
    const maintenance = vi.fn((inputSignal: AbortSignal) => {
      signal = inputSignal;
      return new Promise<void>((resolve) => inputSignal.addEventListener("abort", () => resolve(), { once: true }));
    });
    const scheduleLoops = vi.fn().mockResolvedValue(undefined);
    const recover = vi.fn().mockResolvedValue(undefined);
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(), dispatch: vi.fn(), deliverTaskReminders: vi.fn(), scheduleScheduledTasks: vi.fn(),
      scheduleLoops, recover, maintenance,
    });
    await iteration();
    await iteration();
    expect(scheduleLoops).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(maintenance).toHaveBeenCalledOnce();
    await iteration.close();
    expect(signal.aborted).toBe(true);
    await iteration();
    expect(maintenance).toHaveBeenCalledOnce();
  });

  it("后台拒绝被收集且只报告固定脱敏失败类型", async () => {
    const onMaintenanceError = vi.fn();
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(), dispatch: vi.fn(), deliverTaskReminders: vi.fn(), scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(), recover: vi.fn(),
      maintenance: vi.fn().mockRejectedValue(new Error("secret response body")), onMaintenanceError,
    });
    await iteration();
    await iteration.close();
    expect(onMaintenanceError).toHaveBeenCalledWith("knowledge_index_dispatch_failed");
  });

  it("后台失败后至少冷却5秒，不随主循环立即重试", async () => {
    vi.useFakeTimers();
    const maintenance = vi.fn().mockRejectedValue(new Error("down"));
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(), dispatch: vi.fn(), deliverTaskReminders: vi.fn(), scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(), recover: vi.fn(), maintenance,
    });
    try {
      await iteration();
      await iteration();
      expect(maintenance).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      await iteration();
      expect(maintenance).toHaveBeenCalledTimes(2);
    } finally { await iteration.close(); vi.useRealTimers(); }
  });

  it("不响应取消的依赖在settle前保持占用且关闭等待，不遗弃promise", async () => {
    let resolve!: () => void;
    const maintenance = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const controller = new AbortController();
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(), dispatch: vi.fn(), deliverTaskReminders: vi.fn(), scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(), recover: vi.fn(), maintenance, signal: controller.signal,
    });
    await iteration();
    controller.abort();
    let closed = false;
    const closing = iteration.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    await iteration();
    expect(maintenance).toHaveBeenCalledOnce();
    resolve();
    await closing;
    expect(closed).toBe(true);
  });

  it("loop关闭时不启动后台任务", async () => {
    const maintenance = vi.fn();
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: false, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(), dispatch: vi.fn(), deliverTaskReminders: vi.fn(), scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(), recover: vi.fn(), maintenance,
    });
    await iteration();
    await iteration.close();
    expect(maintenance).not.toHaveBeenCalled();
  });
  it("always publishes outbox and recovers expired runs while dispatch is disabled", async () => {
    const publishOutbox = vi.fn().mockResolvedValue(undefined);
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const recover = vi.fn().mockResolvedValue(undefined);

    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: false, taskReminders: false, scheduledTasks: false },
      publishOutbox,
      dispatch,
      scheduleLoops: vi.fn().mockResolvedValue(undefined),
      scheduleScheduledTasks: vi.fn().mockResolvedValue(undefined),
      recover,
      deliverTaskReminders: vi.fn().mockResolvedValue(undefined),
    });

    await iteration();

    expect(publishOutbox).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledOnce();
  });

  it("dispatches when the rollout flag is enabled", async () => {
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const iteration = createWorkerIteration({
      flags: { dispatch: true, loop: false, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn().mockResolvedValue(undefined),
      dispatch,
      scheduleLoops: vi.fn().mockResolvedValue(undefined),
      scheduleScheduledTasks: vi.fn().mockResolvedValue(undefined),
      recover: vi.fn().mockResolvedValue(undefined),
      deliverTaskReminders: vi.fn().mockResolvedValue(undefined),
    });

    await iteration();

    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("delivers Task reminders after outbox publication only when enabled", async () => {
    const calls: string[] = [];
    const deliverTaskReminders = vi.fn(async () => { calls.push("reminders"); });
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: false, taskReminders: true, scheduledTasks: false },
      publishOutbox: vi.fn(async () => { calls.push("outbox"); }),
      deliverTaskReminders,
      dispatch: vi.fn(),
      scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(),
      recover: vi.fn(async () => { calls.push("recover"); }),
    });
    await iteration();
    expect(calls).toEqual(["outbox", "reminders", "recover"]);
    expect(deliverTaskReminders).toHaveBeenCalledOnce();
  });

  it("publishes outbox before Loop scheduling", async () => {
    const calls: string[] = [];
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: false },
      publishOutbox: vi.fn(async () => { calls.push("outbox"); }),
      deliverTaskReminders: vi.fn(),
      dispatch: vi.fn(),
      scheduleScheduledTasks: vi.fn(),
      scheduleLoops: vi.fn(async () => { calls.push("loop"); }),
      recover: vi.fn(async () => { calls.push("recover"); }),
    });

    await iteration();

    expect(calls).toEqual(["outbox", "loop", "recover"]);
  });

  it("defaults HUMANTHREAD_TASK_REMINDERS to disabled", async () => {
    const { readWorkerFlags } = await import("./runtime");
    expect(readWorkerFlags({})).toMatchObject({ taskReminders: false, scheduledTasks: false });
    expect(readWorkerFlags({ HUMANTHREAD_TASK_REMINDERS: "true" })).toMatchObject({ taskReminders: true, scheduledTasks: false });
  });

  it("defaults HUMANTHREAD_ORCHESTRATION_SCHEDULED_TASKS to disabled", async () => {
    const { readWorkerFlags } = await import("./runtime");
    expect(readWorkerFlags({})).toMatchObject({ scheduledTasks: false });
    expect(readWorkerFlags({ HUMANTHREAD_ORCHESTRATION_SCHEDULED_TASKS: "true" })).toMatchObject({ scheduledTasks: true });
  });

  it("runs scheduled task dispatch before graph Loop scheduling when enabled", async () => {
    const calls: string[] = [];
    const iteration = createWorkerIteration({
      flags: { dispatch: false, loop: true, taskReminders: false, scheduledTasks: true },
      publishOutbox: vi.fn(async () => { calls.push("outbox"); }),
      deliverTaskReminders: vi.fn(),
      dispatch: vi.fn(),
      scheduleScheduledTasks: vi.fn(async () => { calls.push("scheduled"); }),
      scheduleLoops: vi.fn(async () => { calls.push("loop"); }),
      recover: vi.fn(),
    });
    await iteration();
    expect(calls).toEqual(["outbox", "scheduled", "loop"]);
  });
});
