import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { createSqliteTaskStore } from "./sqlite-store";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("SQLite scheduler task store", () => {
  it("restores task execution state after the gateway database is reopened", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-scheduler-store-"));
    paths.push(root);
    const databasePath = join(root, "gateway.db");
    const firstDatabase = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    await createSqliteTaskStore(firstDatabase).put({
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
      slotId: "b".repeat(32),
      taskPath: "/data/humanthread/HT100001",
      state: "blocked",
      blockReason: "budget_exhausted",
      manualPause: false,
    });
    firstDatabase.close();

    const secondDatabase = await openGatewayDatabase({ path: databasePath, mode: "single", dataDir: root });
    await expect(createSqliteTaskStore(secondDatabase).get("task-1")).resolves.toMatchObject({
      slotId: "b".repeat(32),
      taskPath: "/data/humanthread/HT100001",
      attemptId: "attempt-1",
      state: "blocked",
      blockReason: "budget_exhausted",
    });
    secondDatabase.close();
  });

  it("stores fixed-width MD5 identifiers while preserving platform references", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-scheduler-identifiers-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const store = createSqliteTaskStore(database);
    await store.put({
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
      slotId: "b".repeat(32),
      taskPath: "/data/humanthread/HT100001",
      state: "blocked",
      blockReason: "budget_exhausted",
      manualPause: false,
    });

    expect(database.queryOne(`
      SELECT task_id, task_ref, project_id, project_ref, attempt_id, attempt_ref, task_short_ref
      FROM gateway_scheduler_tasks
    `)).toEqual({
      task_id: deriveGatewayPersistenceId("task", "task-1"),
      task_ref: "task-1",
      project_id: deriveGatewayPersistenceId("project", "project-1"),
      project_ref: "project-1",
      attempt_id: deriveGatewayPersistenceId("task-attempt", "attempt-1"),
      attempt_ref: "attempt-1",
      task_short_ref: "HT100001",
    });
    await expect(store.get("task-1")).resolves.toMatchObject({
      taskId: "task-1",
      taskShortId: "HT100001",
      projectId: "project-1",
      attemptId: "attempt-1",
    });
    for (const invalid of ["task-1", "A".repeat(32), "a".repeat(31), "a".repeat(33)]) {
      expect(() => database.execute(
        "UPDATE gateway_scheduler_tasks SET task_id = ?",
        invalid,
      )).toThrow();
    }
    database.close();
  });
});
