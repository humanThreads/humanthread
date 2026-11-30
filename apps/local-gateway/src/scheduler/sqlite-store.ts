import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { DispatchedTask } from "./dispatcher";
import type { TaskStore } from "./store";
import type { WorkerExecutionState } from "./state-machine";

export function createSqliteTaskStore(database: GatewayDatabase): TaskStore {
  return {
    async get(taskId) {
      const row = database.queryOne(
        "SELECT * FROM gateway_scheduler_tasks WHERE task_id = ?",
        deriveGatewayPersistenceId("task", taskId),
      );
      return row ? taskFromRow(row) : null;
    },
    async put(task) {
      const timestamp = new Date().toISOString();
      database.execute(`
        INSERT INTO gateway_scheduler_tasks (
          task_id, task_ref, task_short_ref, project_id, project_ref, project_slug,
          ha_group_id, attempt_id, attempt_ref, gateway_epoch, sequence, priority,
          budget_version, model_route_ref, model_policy_json, workflow_version_ref,
          plugin_version_refs_json, credential_requirements_json, capabilities_json,
          resources_json, idempotency_key, slot_id, task_path, execution_state,
          block_reason, manual_pause, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          gateway_epoch = excluded.gateway_epoch,
          sequence = excluded.sequence,
          priority = excluded.priority,
          budget_version = excluded.budget_version,
          execution_state = excluded.execution_state,
          block_reason = excluded.block_reason,
          manual_pause = excluded.manual_pause,
          updated_at = excluded.updated_at
      `,
      deriveGatewayPersistenceId("task", task.taskId),
      task.taskId,
      task.taskShortId,
      deriveGatewayPersistenceId("project", task.projectId),
      task.projectId,
      task.projectSlug,
      task.haGroupId,
      deriveGatewayPersistenceId("task-attempt", task.attemptId),
      task.attemptId,
      task.gatewayEpoch,
      task.sequence,
      task.priority,
      task.budgetVersion,
      task.modelRouteRef,
      JSON.stringify(task.modelPolicy),
      task.workflowVersionRef,
      JSON.stringify(task.pluginVersionRefs),
      JSON.stringify(task.credentialRequirements),
      JSON.stringify(task.capabilities),
      JSON.stringify(task.resources),
      task.idempotencyKey,
      task.slotId,
      task.taskPath,
      task.state,
      task.blockReason ?? null,
      task.manualPause ? 1 : 0,
      timestamp,
      timestamp,
      );
    },
    async list() {
      return database.queryAll("SELECT * FROM gateway_scheduler_tasks ORDER BY created_at, task_id").map(taskFromRow);
    },
  };
}

function taskFromRow(row: Record<string, unknown>): DispatchedTask {
  return {
    taskId: String(row.task_ref),
    taskShortId: String(row.task_short_ref),
    projectId: String(row.project_ref),
    projectSlug: String(row.project_slug),
    haGroupId: String(row.ha_group_id),
    attemptId: String(row.attempt_ref),
    gatewayEpoch: Number(row.gateway_epoch),
    sequence: Number(row.sequence),
    priority: Number(row.priority),
    budgetVersion: Number(row.budget_version),
    budgetLimitMicroUsd: 0,
    modelRouteRef: String(row.model_route_ref),
    modelPolicy: JSON.parse(String(row.model_policy_json)),
    workflowVersionRef: String(row.workflow_version_ref),
    pluginVersionRefs: JSON.parse(String(row.plugin_version_refs_json)),
    credentialRequirements: JSON.parse(String(row.credential_requirements_json)),
    capabilities: JSON.parse(String(row.capabilities_json)),
    resources: JSON.parse(String(row.resources_json)),
    idempotencyKey: String(row.idempotency_key),
    slotId: String(row.slot_id),
    taskPath: String(row.task_path),
    state: String(row.execution_state) as WorkerExecutionState,
    ...(row.block_reason === null ? {} : { blockReason: String(row.block_reason) }),
    manualPause: Number(row.manual_pause) === 1,
  };
}
