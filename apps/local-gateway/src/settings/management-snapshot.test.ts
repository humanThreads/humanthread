import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { readGatewayManagementSnapshot } from "./management-snapshot";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("gateway management snapshot", () => {
  it("returns only bounded operational summaries for the console", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-management-snapshot-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    const groupId = "a".repeat(32);
    const slotId = "b".repeat(32);
    database.execute(`
      INSERT INTO gateway_worker_slots (
        slot_id, ha_group_id, capacity_kind, lifecycle, previous_lifecycle,
        health, block_reason, capabilities_json, current_task_id, runtime_id, updated_at
      ) VALUES (?, ?, 'resident', 'running', NULL, 'online', NULL, '[]', ?, NULL, ?)
    `, slotId, groupId, "task-reference-1", "2026-11-01T08:00:00.000Z");
    database.execute(`
      INSERT INTO gateway_worker_tasks (
        task_id, slot_id, ha_group_id, project_slug, task_short_id, task_path,
        capabilities_json, checkpoint_ref, checkpoint_json, fencing_epoch, created_at, updated_at
      ) VALUES (?, ?, ?, 'humanthread', 'HT100111', '/data/humanthread/HT100111', '[]', NULL, NULL, 1, ?, ?)
    `, "task-reference-1", slotId, groupId, "2026-11-01T08:00:00.000Z", "2026-11-01T08:01:00.000Z");
    database.execute(`
      INSERT INTO gateway_scheduler_tasks (
        task_id, task_ref, task_short_ref, project_id, project_ref, project_slug,
        ha_group_id, attempt_id, attempt_ref, gateway_epoch, sequence, priority,
        budget_version, model_route_ref, model_policy_json, workflow_version_ref,
        plugin_version_refs_json, credential_requirements_json, capabilities_json,
        resources_json, idempotency_key, slot_id, task_path, execution_state,
        block_reason, manual_pause, created_at, updated_at
      ) VALUES (?, 'task-1', 'HT100111', ?, 'project-1', 'humanthread', ?, ?, 'attempt-1', 1, 1, 10,
        1, 'route-1', '{}', 'workflow-1', '[]', '[]', '[]', '{}', 'intent-1', ?, '/data/humanthread/HT100111',
        'running', NULL, 0, ?, ?)
    `, "c".repeat(32), "d".repeat(32), groupId, "e".repeat(32), slotId,
    "2026-11-01T08:00:00.000Z", "2026-11-01T08:02:00.000Z");
    database.execute(`
      INSERT INTO gateway_scheduler_queue (
        queue_id, task_id, task_ref, project_id, project_ref, project_slug,
        ha_group_id, priority, enqueued_at, due_at, idempotency_key, model_route_ref,
        model_policy_json, workflow_version_ref, plugin_version_refs_json,
        credential_requirements_json, task_short_ref, budget_version
      ) VALUES (?, ?, 'task-2', ?, 'project-1', 'humanthread', ?, 10, ?, NULL,
        'queue-1', 'route-1', '{}', 'workflow-1', '[]', '[]', 'HT100112', 1)
    `, "f".repeat(32), "1".repeat(32), "2".repeat(32), groupId, "2026-11-01T08:03:00.000Z");

    expect(readGatewayManagementSnapshot(database)).toEqual({
      queueSize: 1,
      workerSlots: [{
        slotId,
        capacityKind: "resident",
        lifecycle: "running",
        health: "online",
        taskShortId: "HT100111",
        imageReference: null,
        imageDigest: null,
        imageVersionId: null,
      }],
      recentTasks: [{
        taskShortId: "HT100111",
        state: "running",
        updatedAt: "2026-11-01T08:02:00.000Z",
      }],
    });
    database.close();
  });
});
