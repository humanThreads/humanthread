import { describe, expect, it } from "vitest";
import { createAttemptQueue, type AttemptQueueEntry } from "./attempt-queue";

const entry = (overrides: Partial<AttemptQueueEntry> = {}): AttemptQueueEntry => ({
  attemptId: "attempt-1".padEnd(32, "0"),
  taskId: "task-1",
  projectId: "project-1",
  haGroupId: "a".repeat(32),
  priority: 0,
  enqueuedAt: "2026-11-22T08:00:00.000Z",
  idempotencyKey: "intent-1",
  modelRouteRef: "route-1",
  leaseGeneration: 1,
  ...overrides,
});

describe("请求级调度队列", () => {
  it("同一 Task 的多个 attempt 各自入队，idempotency 重放返回原条目", async () => {
    const queue = createAttemptQueue();
    const first = await queue.enqueue(entry());
    const second = await queue.enqueue(entry({ attemptId: "attempt-2".padEnd(32, "0"), idempotencyKey: "intent-2" }));
    expect(first.attemptId).not.toBe(second.attemptId);
    expect(await queue.size()).toBe(2);
    const replay = await queue.enqueue(entry());
    expect(replay.attemptId).toBe(first.attemptId);
    expect(await queue.size()).toBe(2);
  });

  it("同一 idempotency 被不同 attempt 复用，或同一 attempt 载荷变化时拒绝", async () => {
    const queue = createAttemptQueue();
    await queue.enqueue(entry());
    await expect(queue.enqueue(entry({ attemptId: "attempt-2".padEnd(32, "0") }))).rejects.toMatchObject({ code: "attempt_idempotency_conflict" });
    await expect(queue.enqueue(entry({ priority: 9 }))).rejects.toMatchObject({ code: "attempt_identity_conflict" });
  });

  it("按 HA 组、优先级、入队时间和 attempt 隔离出队", async () => {
    const queue = createAttemptQueue();
    await queue.enqueue(entry({ attemptId: "low".padEnd(32, "0"), idempotencyKey: "low", priority: 1 }));
    await queue.enqueue(entry({ attemptId: "high".padEnd(32, "0"), idempotencyKey: "high", priority: 5 }));
    await queue.enqueue(entry({ attemptId: "other".padEnd(32, "0"), idempotencyKey: "other", haGroupId: "b".repeat(32), priority: 9 }));
    const next = await queue.dequeue({ haGroupId: "a".repeat(32), now: new Date("2026-11-22T09:00:00.000Z") });
    expect(next?.attemptId).toBe("high".padEnd(32, "0"));
    const other = await queue.dequeue({ haGroupId: "b".repeat(32), now: new Date("2026-11-22T09:00:00.000Z") });
    expect(other?.attemptId).toBe("other".padEnd(32, "0"));
    expect(await queue.size()).toBe(1);
  });

  it("同一槽位不能被两个 attempt 同时占用，移除只影响指定 attempt", async () => {
    const queue = createAttemptQueue();
    await queue.enqueue(entry({ attemptId: "a1".padEnd(32, "0"), idempotencyKey: "a1", slotId: "slot-1" }));
    await expect(queue.enqueue(entry({ attemptId: "a2".padEnd(32, "0"), idempotencyKey: "a2", slotId: "slot-1" })))
      .rejects.toMatchObject({ code: "attempt_slot_conflict" });
    expect(await queue.remove("a1".padEnd(32, "0"))).toBe(true);
    expect(await queue.remove("a1".padEnd(32, "0"))).toBe(false);
    expect(await queue.size()).toBe(0);
  });
});
