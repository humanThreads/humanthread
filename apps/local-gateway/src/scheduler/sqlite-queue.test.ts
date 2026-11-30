import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import type { QueueEntry } from "./queue";
import { createSqliteDispatchQueue } from "./sqlite-queue";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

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
    taskShortId: "HT100001",
    budgetVersion: 1,
    ...overrides,
  };
}

describe("SQLite dispatch queue", () => {
  it("restores due tasks after the gateway database is reopened", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-sqlite-queue-"));
    paths.push(root);
    const databasePath = join(root, "gateway.db");
    const first = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    await createSqliteDispatchQueue(first).enqueue(entry("task-a", { priority: 1 }));
    await createSqliteDispatchQueue(first).enqueue(entry("task-b", { priority: 20 }));
    first.close();

    const second = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    const queue = createSqliteDispatchQueue(second);
    await expect(queue.dequeue({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toMatchObject({ taskId: "task-b" });
    await expect(queue.size()).resolves.toBe(1);
    second.close();
  });

  it("keeps future work queued until due and removes only the selected item", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-sqlite-queue-due-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const queue = createSqliteDispatchQueue(database);
    await queue.enqueue(entry("task-future", {
      priority: 100,
      dueAt: "2026-10-29T01:00:00.000Z",
    }));
    await queue.enqueue(entry("task-due", { priority: 1 }));

    await expect(queue.dequeue({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:30:00.000Z"),
    })).resolves.toMatchObject({ taskId: "task-due" });
    await expect(queue.size()).resolves.toBe(1);
    database.close();
  });

  it("lets only one concurrent consumer remove a queued task", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-sqlite-queue-concurrent-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const queue = createSqliteDispatchQueue(database);
    await queue.enqueue(entry("task-a"));

    const decisions = await Promise.all([
      queue.dequeue({ haGroupId: "a".repeat(32), now: new Date("2026-10-29T00:00:01.000Z") }),
      queue.dequeue({ haGroupId: "a".repeat(32), now: new Date("2026-10-29T00:00:01.000Z") }),
    ]);
    expect(decisions.filter(Boolean)).toHaveLength(1);
    database.close();
  });

  it("does not remove a task when dispatch validation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-sqlite-queue-retry-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const queue = createSqliteDispatchQueue(database);
    await queue.enqueue(entry("task-retry"));

    await expect(queue.peek({
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toMatchObject({ taskId: "task-retry" });
    await expect(queue.size()).resolves.toBe(1);
    await expect(queue.remove("intent-task-retry")).resolves.toBe(true);
    await expect(queue.size()).resolves.toBe(0);
    database.close();
  });
});
