import { describe, expect, it, vi } from "vitest";

import { ensureLoopRepairTasks } from "./loop-repair-task";

const now = new Date("2026-10-19T02:00:00.000Z");

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "loop_run_exhausted",
    repairTaskId: null as string | null,
    projectId: "project_1",
    taskId: "task_parent",
    status: "exhausted",
    statusReason: "subloop_attempt_limit_exceeded",
    stopReason: "subloop_attempt_limit_exceeded",
    task: {
      id: "task_parent",
      teamId: "team_1",
      spaceId: "space_1",
      projectId: "project_1",
      title: "修复章节 18",
      visibility: "project",
      acceptanceMode: "none",
      createdById: "user_1",
    },
    ...overrides,
  };
}

function fixture(runs = [run()]) {
  const tasks = new Map<string, Record<string, unknown>>();
  const db = {
    loopRun: {
      findMany: vi.fn(async ({ where, take }: { where: { repairTaskId?: null }; take: number }) => runs.filter((row) => where.repairTaskId === null ? row.repairTaskId === null : true).slice(0, take).map((row) => ({ ...row }))),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: { repairTaskId: string } }) => {
        const current = runs.find((row) => row.id === where.id);
        if (!current || Object.entries(where).some(([key, value]) => key !== "engineKind" && (current as Record<string, unknown>)[key] !== value)) return { count: 0 };
        current.repairTaskId = data.repairTaskId;
        return { count: 1 };
      }),
    },
    task: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        let count = 0;
        for (const row of data) {
          if (tasks.has(String(row.id))) continue;
          tasks.set(String(row.id), row);
          count += 1;
        }
        return { count };
      }),
    },
  };
  // 模拟数据库事务串行化与回滚，候选扫描仍可并发取得同一快照。
  let tail = Promise.resolve();
  const transaction = vi.fn(async (callback: (tx: typeof db) => Promise<unknown>) => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const taskSnapshot = new Map(tasks);
    const markers = runs.map((row) => row.repairTaskId);
    try { return await callback(db); } catch (error) {
      tasks.clear();
      for (const [id, row] of taskSnapshot) tasks.set(id, row);
      runs.forEach((row, index) => { row.repairTaskId = markers[index]!; });
      throw error;
    } finally { release(); }
  });
  return { db: { ...db, $transaction: transaction }, tasks, runs };
}

describe("ensureLoopRepairTasks", () => {
  it("101条跨两批推进，已处理前100条不再占位", async () => {
    const state = fixture(Array.from({ length: 101 }, (_, i) => run({ id: `run_${i}` })));
    expect((await ensureLoopRepairTasks({ now, limit: 100 }, state.db as never)).created).toHaveLength(100);
    expect((await ensureLoopRepairTasks({ now, limit: 100 }, state.db as never)).created).toHaveLength(1);
    expect(state.tasks.size).toBe(101);
    expect(state.db.loopRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ repairTaskId: null, task: { isNot: null } }) }));
  });

  it("历史已有任务补标记后不再重复扫描", async () => {
    const state = fixture();
    const first = await ensureLoopRepairTasks({ now }, state.db as never);
    state.runs[0]!.repairTaskId = null;
    const historical = await ensureLoopRepairTasks({ now }, state.db as never);
    expect(historical.existing).toEqual([expect.objectContaining({ taskId: first.created[0]!.taskId, created: false })]);
    expect(state.runs[0]!.repairTaskId).toBe(first.created[0]!.taskId);
    expect((await ensureLoopRepairTasks({ now }, state.db as never)).scanned).toBe(0);
  });

  it("并发扫描同一快照只创建一份任务，CAS败者跳过", async () => {
    const state = fixture();
    const results = await Promise.all([ensureLoopRepairTasks({ now }, state.db as never), ensureLoopRepairTasks({ now }, state.db as never)]);
    expect(state.tasks.size).toBe(1);
    expect(results.flatMap((result) => result.created)).toHaveLength(1);
    expect(results.flatMap((result) => result.skipped)).toEqual(["loop_run_exhausted"]);
    expect(state.runs[0]!.repairTaskId).toMatch(/^[a-f0-9]{32}$/u);
  });

  it.each(["create", "mark"])("%s真实DB失败回滚并上抛，下一轮能重试", async (phase) => {
    const state = fixture();
    const error = new Error("database_unavailable");
    const operation = phase === "create" ? state.db.task.createMany : state.db.loopRun.updateMany;
    operation.mockRejectedValueOnce(error);
    await expect(ensureLoopRepairTasks({ now }, state.db as never)).rejects.toBe(error);
    expect(state.tasks.size).toBe(0);
    expect(state.runs[0]!.repairTaskId).toBeNull();
    expect((await ensureLoopRepairTasks({ now }, state.db as never)).created).toHaveLength(1);
  });

  it("快照原因或状态改变时CAS回滚新任务且仅竞态跳过", async () => {
    const state = fixture();
    state.db.loopRun.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await ensureLoopRepairTasks({ now }, state.db as never);
    expect(result.skipped).toEqual(["loop_run_exhausted"]);
    expect(result.created).toEqual([]);
    expect(state.tasks.size).toBe(0);
    expect(state.runs[0]!.repairTaskId).toBeNull();
    expect(state.db.loopRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "loop_run_exhausted", repairTaskId: null, status: "exhausted", statusReason: "subloop_attempt_limit_exceeded", stopReason: "subloop_attempt_limit_exceeded", taskId: "task_parent" }),
    }));
  });

  it("statusReason非预算错误时仍使用匹配的stopReason", async () => {
    const state = fixture([run({ statusReason: "other_failure", stopReason: "max_transitions_exhausted" })]);
    expect((await ensureLoopRepairTasks({ now }, state.db as never)).created).toHaveLength(1);
  });
  it("creates one linked repair child for a budget-exhausted LoopRun", async () => {
    const state = fixture();

    const first = await ensureLoopRepairTasks({ now }, state.db as never);

    expect(first.created).toHaveLength(1);
    expect(first.created[0]).toMatchObject({ loopRunId: "loop_run_exhausted" });
    expect(first.created[0]!.taskId).toMatch(/^[a-f0-9]{32}$/u);
    expect(state.tasks.get(first.created[0]!.taskId)).toMatchObject({
      parentTaskId: "task_parent",
      taskType: "loop_repair",
      title: "Loop 超限修复：修复章节 18",
      statusCategory: "todo",
    });
  });

  it("is idempotent across repeated scheduler scans", async () => {
    const state = fixture();

    const first = await ensureLoopRepairTasks({ now }, state.db as never);
    const second = await ensureLoopRepairTasks({ now }, state.db as never);

    expect(second.created).toHaveLength(0);
    expect(second.scanned).toBe(0);
    expect(second.existing).toEqual([]);
    expect(state.runs[0]!.repairTaskId).toBe(first.created[0]!.taskId);
    expect(state.tasks.size).toBe(1);
  });

  it("does not create repair work for non-budget failures or detached Runs", async () => {
    const state = fixture([
      run({ id: "loop_run_runtime", status: "failed", statusReason: "runtime_safety_expired", stopReason: "runtime_safety_expired" }),
      run({ id: "loop_run_detached", taskId: null, task: null }),
    ]);

    const result = await ensureLoopRepairTasks({ now }, state.db as never);

    expect(result.created).toHaveLength(0);
    expect(result.skipped).toEqual(["loop_run_runtime", "loop_run_detached"]);
    expect(state.tasks.size).toBe(0);
  });

  it("creates repair work when only stopReason carries the budget-exhaustion reason", async () => {
    const state = fixture([
      run({
        id: "loop_run_stop_reason_only",
        statusReason: null,
        stopReason: "max_transitions_exhausted",
      }),
    ]);

    const result = await ensureLoopRepairTasks({ now }, state.db as never);

    expect(result.created).toHaveLength(1);
    expect(result.skipped).toHaveLength(0);
    expect(state.db.loopRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { stopReason: "max_transitions_exhausted" },
            { statusReason: "max_transitions_exhausted" },
          ]),
        }),
      }),
    );
  });
});
