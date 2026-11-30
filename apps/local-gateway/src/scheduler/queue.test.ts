import { describe, expect, it } from "vitest";

import { createDispatchQueue, queueEntryFromIntent, type QueueEntry } from "./queue";

function entry(taskId: string, overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    taskId,
    projectId: "project-1",
    projectSlug: "humanthread",
    haGroupId: "a".repeat(32),
    priority: 10,
    enqueuedAt: "2026-10-29T00:00:00.000Z",
    idempotencyKey: `intent-${taskId}`,
    modelRouteRef: "route-1",
    modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
    workflowVersionRef: "workflow-1",
    pluginVersionRefs: [],
    credentialRequirements: [],
    taskShortId: taskId.replace(/\D/gu, "").padStart(6, "0").slice(-6),
    budgetVersion: 1,
    ...overrides,
  };
}

describe("local dispatch queue", () => {
  it("orders by explicit priority and keeps a task idempotent by intent key", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue(entry("low", { priority: 1, idempotencyKey: "intent-1" }));
    await queue.enqueue(entry("high", { priority: 20, idempotencyKey: "intent-2" }));
    await queue.enqueue(entry("high", { priority: 99, idempotencyKey: "intent-2" }));

    const first = await queue.dequeue({ haGroupId: "a".repeat(32), now: new Date("2026-10-29T00:00:01.000Z") });
    const second = await queue.dequeue({ haGroupId: "a".repeat(32), now: new Date("2026-10-29T00:00:02.000Z") });

    expect(first?.taskId).toBe("high");
    expect(second?.taskId).toBe("low");
    expect(await queue.size()).toBe(0);
  });

  it("keeps tasks from a different HA group out of the local queue decision", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue(entry("other", { haGroupId: "b".repeat(32) }));

    expect(await queue.dequeue({ haGroupId: "a".repeat(32), now: new Date() })).toBeNull();
  });

  it("does not release a future-scheduled task before its due time", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue(entry("scheduled", {
      dueAt: "2026-10-29T00:01:00.000Z",
    }));

    expect(await queue.dequeue({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:30.000Z"),
    })).toBeNull();
    expect(await queue.size()).toBe(1);
    expect(await queue.dequeue({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:01:00.000Z"),
    })).toMatchObject({ taskId: "scheduled" });
  });

  it("can inspect and claim due work without removing it before dispatch succeeds", async () => {
    const queue = createDispatchQueue();
    await queue.enqueue(entry("due", { priority: 10, idempotencyKey: "intent-due" }));
    await queue.enqueue(entry("future", {
      priority: 100,
      idempotencyKey: "intent-future",
      dueAt: "2026-10-29T00:01:00.000Z",
    }));

    await expect(queue.peek({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:30.000Z"),
    })).resolves.toMatchObject({ taskId: "due" });
    expect(await queue.size()).toBe(2);
    await expect(queue.remove("intent-due")).resolves.toBe(true);
    expect(await queue.size()).toBe(1);
  });

  it("rejects legacy credential names instead of inferring their purpose and version", () => {
    expect(() => queueEntryFromIntent({
      ...intent(),
      credentialRequirements: ["DB_PASSWORD"],
    } as never, new Date("2026-10-29T00:00:00.000Z"))).toThrow(/credential/i);
  });

  it("rejects malformed credential descriptors without guessing their purpose or version", () => {
    for (const requirement of [
      { name: "DB_PASSWORD", purpose: "unknown", version: 1 },
      { name: "DB_PASSWORD", purpose: "database", version: 0 },
      { purpose: "database", version: 1 },
    ]) {
      expect(() => queueEntryFromIntent({
        ...intent(),
        credentialRequirements: [requirement],
      } as never, new Date("2026-10-29T00:00:00.000Z"))).toThrow(/credential/i);
    }
  });
});

function intent() {
  return {
    taskId: "task-1",
    projectId: "project-1",
    projectSlug: "humanthread",
    haGroupId: "a".repeat(32),
    priority: 10,
    idempotencyKey: "intent-task-1",
    modelRouteRef: "route-1",
    modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" as const },
    workflowVersionRef: "workflow-1",
    pluginVersionRefs: [],
    credentialRequirements: [],
    taskShortId: "HT100001",
    budgetVersion: 1,
  };
}
