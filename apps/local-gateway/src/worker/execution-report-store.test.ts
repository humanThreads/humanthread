import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createExecutionReportStore } from "./execution-report-store";

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-execution-report-"));
  paths.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  database.execute(`
    INSERT INTO gateway_worker_slots (
      slot_id, ha_group_id, capacity_kind, lifecycle, health,
      block_reason, capabilities_json, current_task_id, runtime_id, updated_at
    ) VALUES (?, ?, 'resident', 'provisioning', 'online', NULL, '[]', NULL, NULL, ?)
  `, "a".repeat(32), "b".repeat(32), "2026-10-31T12:00:00.000Z");
  return {
    database,
    store: createExecutionReportStore(database, {
      now: () => new Date("2026-10-31T12:00:00.000Z"),
    }),
  };
}

const event = {
  kind: "event" as const,
  agentRunId: "agent-run-1",
  loopRunId: "loop-run-1",
  loopNodeRunId: "node-run-1",
  loopNodeAttemptId: "attempt-1",
  attemptNo: 1,
  leaseGeneration: 2,
  sequence: 1,
  eventType: "worker.assignment.claimed",
  occurredAt: "2026-10-31T12:00:00.000Z",
  payloadSummary: { state: "claimed" },
};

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
    output: { businessId: "HT100132" },
    artifactRefs: ["artifacts/result.json"],
    effectReceipts: [{ effectId: "effect-1", status: "applied" }],
  },
};

describe("gateway execution report store", () => {
  it("persists lifecycle events and complete results as secret-free task-scoped reports", async () => {
    const { database, store } = await fixture();

    await expect(store.put({ taskId: "task-1", slotId: "a".repeat(32), report: event }))
      .resolves.toEqual({ report: event, duplicate: false });
    await expect(store.put({ taskId: "task-1", slotId: "a".repeat(32), report: result }))
      .resolves.toEqual({ report: result, duplicate: false });

    await expect(store.list({ taskId: "task-1", slotId: "a".repeat(32) })).resolves.toEqual([
      expect.objectContaining({ report: event }),
      expect.objectContaining({ report: result }),
    ]);
    expect(database.queryOne(`
      SELECT DISTINCT task_id FROM gateway_worker_execution_reports
    `)).toEqual({ task_id: deriveGatewayPersistenceId("task", "task-1") });
  });

  it("deduplicates identical reports and rejects conflicting event identities", async () => {
    const { store } = await fixture();

    await store.put({ taskId: "task-1", slotId: "a".repeat(32), report: event });
    await expect(store.put({ taskId: "task-1", slotId: "a".repeat(32), report: event }))
      .resolves.toMatchObject({ duplicate: true });
    await expect(store.put({
      taskId: "task-1",
      slotId: "a".repeat(32),
      report: { ...event, eventType: "worker.assignment.started" },
    })).rejects.toMatchObject({ code: "gateway_execution_report_conflict" });
  });

  it("queues reports for delivery and applies retry backoff without dropping them", async () => {
    const { database, store } = await fixture();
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
    const stored = await store.put({ taskId: "task-1", slotId: "a".repeat(32), report: result });
    const now = new Date("2026-10-31T12:01:00.000Z");

    await expect(store.pending({ now })).resolves.toEqual([
      expect.objectContaining({ id: stored.report.kind === "result" ? expect.any(String) : "", taskId: "task-1" }),
    ]);
    await store.markFailed({ reportId: storedId(database), now, code: "gateway_execution_report_delivery_failed" });
    await expect(store.pending({ now })).resolves.toEqual([]);
    await expect(store.pending({ now: new Date(now.getTime() + 2_000) })).resolves.toHaveLength(1);
    await store.markDelivered({ reportId: storedId(database), now });
    await expect(store.pending({ now: new Date(now.getTime() + 60_000) })).resolves.toEqual([]);
  });
});

function storedId(database: GatewayDatabase): string {
  const row = database.queryOne("SELECT report_id FROM gateway_worker_execution_reports LIMIT 1");
  return String(row?.report_id ?? "");
}
