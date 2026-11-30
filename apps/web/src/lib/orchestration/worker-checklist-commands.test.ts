import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appendLoopAttemptEvents as appendRealEvents } from "../../../../../packages/db/src/loop-runtime";
import {
  writeLinuxWorkerChecklistWithPrisma,
  writeLocalWorkerChecklistWithPrisma,
} from "./worker-commands";

let fixture: ReturnType<typeof createFixture>;

// Keep lease validation, checklist transitions, fingerprinting and event
// persistence real; substitute only the database boundary with an in-memory DB.
vi.mock("@humanthread/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@humanthread/db")>();
  return {
    ...actual,
    prisma: {
      agentRun: { findUnique: () => fixture.db.agentRun.findUnique() },
      orchestrationEvent: {
        findUnique: (args: { where: { id: string } }) => fixture.readChecklistEvent(args),
      },
    },
    appendLoopAttemptEvents: (input: Parameters<typeof appendRealEvents>[0]) =>
      appendRealEvents(input, fixture.dependencies),
  };
});

const now = new Date("2026-10-22T12:00:00.000Z");
const sessionId = "a".repeat(32);
const createPayload = {
  checklist: [
    { id: "inspect", title: "检查实现", status: "not_started", evidenceRefs: [] },
    { id: "verify", title: "运行验证", status: "not_started", evidenceRefs: [] },
  ],
};
const updatePayload = { itemId: "inspect", status: "in_progress", evidenceRefs: [] };
const checklistGraph = {
  schemaVersion: 1 as const,
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  limits: { maxStages: 2, maxRepeatCount: 1 },
  nodes: [
    { key: "start", type: "start" as const, label: "开始", offlinePolicy: "online_required" as const },
    {
      key: "work",
      type: "agent_action" as const,
      label: "执行实现",
      executionTarget: "local" as const,
      promptTemplate: "实现任务",
      offlinePolicy: "online_required" as const,
    },
    { key: "end", type: "end" as const, label: "结束", offlinePolicy: "online_required" as const },
  ],
  edges: [
    { id: "start-work", source: "start", target: "work", kind: "normal" as const, outcome: "success" as const },
    { id: "work-end", source: "work", target: "end", kind: "normal" as const, outcome: "success" as const },
  ],
};

type PersistedEvent = Prisma.OrchestrationEventCreateManyInput & {
  occurredAt: string;
  payload: Record<string, unknown>;
};

function createFixture(kind: "linux" | "local") {
  const events = new Map<string, PersistedEvent>();
  const outbox: unknown[] = [];
  const run = {
    id: "agent_run_1", taskId: null, loopRunId: "loop_run_1", loopNodeRunId: "node_run_1",
    attempt: 1, status: "running", workerId: kind === "local" ? "local-worker:device_1" : null,
    linuxWorkerPoolSessionId: kind === "linux" ? sessionId : null,
    leaseGeneration: 2, leaseExpiresAt: new Date(now.getTime() + 60_000), lastEventSequence: 0,
    checkpoint: null, loopNodeRun: { nodeKey: "work", version: 1, attemptCount: 1 },
    loopRun: { loopVersion: { graph: checklistGraph } },
    loopNodeAttempt: { id: "attempt_1", version: 1 },
  };
  const attempt = {
    id: "attempt_1", loopNodeRunId: "node_run_1", attempt: 1, executorType: "local", version: 1,
    status: "running", agentRunId: run.id, loopNodeRun: { loopRunId: "loop_run_1" },
  };
  // Aggregate event sequence differs from the per-AgentRun client sequence.
  let aggregateSequence = 100;
  const db = {
    agentRun: {
      findUnique: async () => structuredClone(run),
      updateMany: async ({ where, data }: {
        where: { lastEventSequence: { lt: number } };
        data: { lastEventSequence: number };
      }) => {
        if (run.lastEventSequence >= where.lastEventSequence.lt) return { count: 0 };
        run.lastEventSequence = data.lastEventSequence;
        return { count: 1 };
      },
    },
    loopNodeAttempt: { findUnique: async () => structuredClone(attempt) },
    orchestrationEvent: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = events.get(where.id);
        return row ? { ...structuredClone(row), occurredAt: new Date(row.occurredAt) } : null;
      },
      findMany: async () => [...events.values()].map((event) => structuredClone(event)),
      createMany: async ({ data }: { data: PersistedEvent[] }) => {
        for (const row of data) events.set(row.id, structuredClone(row));
      },
    },
    orchestrationAggregateSequence: { upsert: async () => ({ sequence: ++aggregateSequence }) },
    outboxMessage: { createMany: async ({ data }: { data: unknown[] }) => { outbox.push(...data); } },
  };
  const dependencies = {
    db: { $transaction: async <T>(callback: (tx: typeof db) => Promise<T>) => callback(db) },
    now: () => now,
  } as unknown as Parameters<typeof appendRealEvents>[1];
  let hideNextEventRead = false;
  const readChecklistEvent = async (args: { where: { id: string } }) => {
    if (hideNextEventRead) {
      hideNextEventRead = false;
      return null;
    }
    return db.orchestrationEvent.findUnique(args);
  };
  const write = (operation: "create" | "update", payload: Record<string, unknown>, at = now) => {
    const common = { agentRunId: run.id, operation, payload, now: at };
    return kind === "linux"
      ? writeLinuxWorkerChecklistWithPrisma({ ...common, poolId: "b".repeat(32), sessionId })
      : writeLocalWorkerChecklistWithPrisma({
        ...common, workerId: "local-worker:device_1", deviceId: "device_1", leaseGeneration: 2,
      });
  };
  return {
    db, dependencies, run, attempt, events, outbox, write, readChecklistEvent,
    hideNextEventRead: () => { hideNextEventRead = true; },
  };
}

describe.each(["linux", "local"] as const)("%s Worker 清单命令幂等", (kind) => {
  beforeEach(() => { fixture = createFixture(kind); });

  it("重复创建复用原事件并返回当前客户端序号", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    const accepted = structuredClone([...fixture.events.values()]);

    await expect(fixture.write("create", createPayload, new Date(now.getTime() + 1_000)))
      .resolves.toEqual({ acceptedThroughSequence: 2 });

    expect([...fixture.events.values()]).toEqual(accepted);
    expect(fixture.outbox).toHaveLength(2);
    expect(fixture.run.lastEventSequence).toBe(2);
  });

  it("后续事件后重放已接受更新不改写历史或倒退当前序号", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    await fixture.write("update", { itemId: "verify", status: "in_progress", evidenceRefs: [] });
    const accepted = structuredClone([...fixture.events.values()]);

    await expect(fixture.write("update", updatePayload, new Date(now.getTime() + 2_000)))
      .resolves.toEqual({ acceptedThroughSequence: 3 });

    expect([...fixture.events.values()]).toEqual(accepted);
    expect(fixture.outbox).toHaveLength(3);
    expect(fixture.run.lastEventSequence).toBe(3);
  });

  it("重复更新仍校验当前租约", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    fixture.run.leaseExpiresAt = now;

    await expect(fixture.write("update", updatePayload)).rejects.toMatchObject({ code: "stale_lease" });
    expect(fixture.events.size).toBe(2);
  });

  it("追加前另一调用已提交相同事件时重新读取已接受事件", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    // The preflight read sees the snapshot before the concurrent commit;
    // the real append transaction sees the newly accepted immutable event.
    fixture.hideNextEventRead();

    await expect(fixture.write("update", updatePayload, new Date(now.getTime() + 1_000)))
      .resolves.toEqual({ acceptedThroughSequence: 2 });
    expect(fixture.events.size).toBe(2);
    expect(fixture.outbox).toHaveLength(2);
    expect(fixture.run.lastEventSequence).toBe(2);
  });

  it("重复更新仍拒绝已结束的 Attempt", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    fixture.attempt.status = "succeeded";

    await expect(fixture.write("update", updatePayload)).rejects.toMatchObject({ code: "stale_lease" });
    expect(fixture.events.size).toBe(2);
  });

  it("同一事件已存指纹冲突仍失败", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    const row = [...fixture.events.values()][1]!;
    row.payload.eventFingerprint = "0".repeat(64);

    await expect(fixture.write("update", updatePayload)).rejects.toMatchObject({ code: "validation_failed" });
    expect(fixture.events.size).toBe(2);
  });

  it("未知条目和非法状态转换不能按重复成功处理", async () => {
    await fixture.write("create", createPayload);
    await fixture.write("update", updatePayload);
    await fixture.write("update", { ...updatePayload, status: "succeeded" });

    await expect(fixture.write("update", { ...updatePayload, itemId: "unknown" }))
      .rejects.toMatchObject({ code: "validation_failed" });
    await expect(fixture.write("update", { ...updatePayload, status: "failed", reason: "测试失败" }))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fixture.events.size).toBe(3);
    expect(fixture.run.lastEventSequence).toBe(3);
  });
});
