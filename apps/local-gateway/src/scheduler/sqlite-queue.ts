import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { DispatchQueue, QueueEntry } from "./queue";

export function createSqliteDispatchQueue(database: GatewayDatabase): DispatchQueue {
  return {
    async enqueue(candidate) {
      database.execute(`
        INSERT INTO gateway_scheduler_queue (
          queue_id, task_id, task_ref, project_id, project_ref, project_slug,
          ha_group_id, priority, enqueued_at, due_at, idempotency_key, model_route_ref,
          model_policy_json, workflow_version_ref, plugin_version_refs_json,
          credential_requirements_json, task_short_ref, budget_version, budget_limit_micro_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(idempotency_key) DO NOTHING
      `,
      deriveGatewayPersistenceId("scheduler-queue", candidate.idempotencyKey),
      deriveGatewayPersistenceId("task", candidate.taskId),
      candidate.taskId,
      deriveGatewayPersistenceId("project", candidate.projectId),
      candidate.projectId,
      candidate.projectSlug,
      candidate.haGroupId,
      candidate.priority,
      candidate.enqueuedAt,
      candidate.dueAt ?? null,
      candidate.idempotencyKey,
      candidate.modelRouteRef,
      JSON.stringify(candidate.modelPolicy),
      candidate.workflowVersionRef,
      JSON.stringify(candidate.pluginVersionRefs),
      JSON.stringify(candidate.credentialRequirements),
      candidate.taskShortId,
      candidate.budgetVersion,
      candidate.budgetLimitMicroUsd ?? 0,
      );
      const row = database.queryOne(
        "SELECT * FROM gateway_scheduler_queue WHERE idempotency_key = ?",
        candidate.idempotencyKey,
      );
      return row ? queueEntryFromRow(row) : { ...candidate };
    },
    async peek(input) {
      const row = database.queryOne(`
        SELECT * FROM gateway_scheduler_queue
        WHERE ha_group_id = ?
          AND (due_at IS NULL OR due_at <= ?)
        ORDER BY priority DESC, enqueued_at ASC, queue_id ASC
        LIMIT 1
      `, input.haGroupId, input.now.toISOString());
      return row ? queueEntryFromRow(row) : null;
    },
    async dequeue(input) {
      const row = database.queryOne(`
        DELETE FROM gateway_scheduler_queue
        WHERE queue_id = (
          SELECT queue_id FROM gateway_scheduler_queue
          WHERE ha_group_id = ?
            AND (due_at IS NULL OR due_at <= ?)
          ORDER BY priority DESC, enqueued_at ASC, queue_id ASC
          LIMIT 1
        )
        RETURNING *
      `, input.haGroupId, input.now.toISOString());
      return row ? queueEntryFromRow(row) : null;
    },
    async remove(idempotencyKey) {
      const row = database.queryOne(`
        DELETE FROM gateway_scheduler_queue
        WHERE idempotency_key = ?
        RETURNING idempotency_key
      `, idempotencyKey);
      return Boolean(row);
    },
    async size() {
      return Number(database.queryOne("SELECT count(*) AS count FROM gateway_scheduler_queue")?.count ?? 0);
    },
  };
}

function queueEntryFromRow(row: Record<string, unknown>): QueueEntry {
  return {
    taskId: String(row.task_ref),
    projectId: String(row.project_ref),
    projectSlug: String(row.project_slug),
    haGroupId: String(row.ha_group_id),
    priority: Number(row.priority),
    enqueuedAt: String(row.enqueued_at),
    idempotencyKey: String(row.idempotency_key),
    modelRouteRef: String(row.model_route_ref),
    modelPolicy: JSON.parse(String(row.model_policy_json)),
    workflowVersionRef: String(row.workflow_version_ref),
    pluginVersionRefs: JSON.parse(String(row.plugin_version_refs_json)),
    credentialRequirements: JSON.parse(String(row.credential_requirements_json)),
    taskShortId: String(row.task_short_ref),
    budgetVersion: Number(row.budget_version),
    budgetLimitMicroUsd: Number(row.budget_limit_micro_usd ?? 0),
    ...(row.due_at === null ? {} : { dueAt: String(row.due_at) }),
  };
}
