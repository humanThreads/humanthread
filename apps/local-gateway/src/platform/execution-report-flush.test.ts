import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createExecutionReportStore } from "../worker/execution-report-store";
import { flushExecutionReports } from "./execution-report-flush";

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-report-flush-"));
  paths.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  database.execute(`
    INSERT INTO gateway_worker_slots (
      slot_id, ha_group_id, capacity_kind, lifecycle, health,
      block_reason, capabilities_json, current_task_id, runtime_id, updated_at
    ) VALUES (?, ?, 'resident', 'provisioning', 'online', NULL, '[]', NULL, NULL, ?)
  `, "a".repeat(32), "b".repeat(32), "2026-10-31T12:00:00.000Z");
  database.execute(`
    INSERT INTO gateway_scheduler_queue (
      queue_id, task_id, task_ref, project_id, project_ref, project_slug,
      ha_group_id, priority, enqueued_at, due_at, idempotency_key,
      model_route_ref, model_policy_json, workflow_version_ref,
      plugin_version_refs_json, credential_requirements_json,
      task_short_ref, budget_version
    ) VALUES (?, ?, 'task-1', ?, 'project-1', 'humanthread', ?,
      1, ?, NULL, 'intent-task-1', 'route-1', '{}', 'workflow-1',
      '[]', '[]', 'HT100132', 1)
  `,
  deriveGatewayPersistenceId("scheduler-queue", "intent-task-1"),
  deriveGatewayPersistenceId("task", "task-1"),
  deriveGatewayPersistenceId("project", "project-1"),
  "b".repeat(32),
  "2026-10-31T12:00:00.000Z",
  );
  return {
    database,
    reports: createExecutionReportStore(database, {
      now: () => new Date("2026-10-31T12:00:00.000Z"),
    }),
  };
}

const result = {
  kind: "result" as const,
  agentRunId: "agent-run-1",
  loopRunId: "loop-run-1",
  loopNodeRunId: "node-run-1",
  loopNodeAttemptId: "attempt-1",
  attemptNo: 1,
  leaseGeneration: 2,
  result: {
    outcome: "success" as const,
    output: {},
    artifactRefs: [],
    effectReceipts: [],
  },
};

describe("execution report outbox flush", () => {
  it("marks a report delivered only after the platform accepts it", async () => {
    const { database, reports } = await fixture();
    await reports.put({ taskId: "task-1", slotId: "a".repeat(32), report: result });
    const reporter = { report: vi.fn().mockResolvedValue(undefined) };

    await expect(flushExecutionReports({
      reports,
      reporter,
      now: () => new Date("2026-10-31T12:01:00.000Z"),
    })).resolves.toEqual({ sent: 1, failed: 0 });
    expect(reporter.report).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "task-1",
      slotId: "a".repeat(32),
      stored: expect.objectContaining({ report: result }),
    }));
    await expect(reports.pending({ now: new Date("2026-10-31T12:01:00.000Z") })).resolves.toEqual([]);
    expect(database.queryOne(
      "SELECT delivery_state, attempts FROM gateway_worker_execution_report_outbox",
    )).toEqual({ delivery_state: "delivered", attempts: 0 });
  });

  it("keeps a rejected report pending with a bounded sanitized retry reason", async () => {
    const { database, reports } = await fixture();
    await reports.put({ taskId: "task-1", slotId: "a".repeat(32), report: result });

    await expect(flushExecutionReports({
      reports,
      reporter: {
        report: vi.fn().mockRejectedValue(Object.assign(new Error("rejected"), {
          code: "gateway_execution_report_delivery_failed",
        })),
      },
      now: () => new Date("2026-10-31T12:01:00.000Z"),
    })).resolves.toEqual({ sent: 0, failed: 1 });
    expect(database.queryOne(`
      SELECT delivery_state, attempts, last_error, next_attempt_at
      FROM gateway_worker_execution_report_outbox
    `)).toEqual({
      delivery_state: "pending",
      attempts: 1,
      last_error: "gateway_execution_report_delivery_failed",
      next_attempt_at: "2026-10-31T12:01:02.000Z",
    });
  });
});
