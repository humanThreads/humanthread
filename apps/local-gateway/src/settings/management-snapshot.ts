import type { GatewayDatabase } from "../persistence/sqlite";

export interface GatewayManagementSnapshot {
  queueSize: number;
  workerSlots: Array<{
    slotId: string;
    capacityKind: "resident" | "elastic";
    lifecycle: string;
    health: string;
    taskShortId: string | null;
    imageReference: string | null;
    imageDigest: string | null;
    imageVersionId: string | null;
  }>;
  recentTasks: Array<{
    taskShortId: string;
    state: string;
    updatedAt: string;
  }>;
}

export function readGatewayManagementSnapshot(
  database: GatewayDatabase,
): GatewayManagementSnapshot {
  const queueSize = Number(database.queryOne(
    "SELECT COUNT(*) AS count FROM gateway_scheduler_queue",
  )?.count ?? 0);
  const workerSlots = database.queryAll(`
    SELECT
      s.slot_id,
      s.capacity_kind,
      s.lifecycle,
      s.health,
      s.image_reference,
      s.image_digest,
      s.image_version_id,
      t.task_short_id
    FROM gateway_worker_slots s
    LEFT JOIN gateway_worker_tasks t ON t.task_id = s.current_task_id
    ORDER BY s.capacity_kind DESC, s.slot_id
    LIMIT 256
  `).map((row) => ({
    slotId: String(row.slot_id),
    capacityKind: String(row.capacity_kind) === "elastic" ? "elastic" as const : "resident" as const,
    lifecycle: String(row.lifecycle),
    health: String(row.health),
    taskShortId: row.task_short_id === null ? null : String(row.task_short_id),
    imageReference: row.image_reference === null ? null : String(row.image_reference),
    imageDigest: row.image_digest === null ? null : String(row.image_digest),
    imageVersionId: row.image_version_id === null ? null : String(row.image_version_id),
  }));
  const recentTasks = database.queryAll(`
    SELECT task_short_ref, execution_state, updated_at
    FROM gateway_scheduler_tasks
    ORDER BY updated_at DESC, task_id ASC
    LIMIT 50
  `).map((row) => ({
    taskShortId: String(row.task_short_ref),
    state: String(row.execution_state),
    updatedAt: String(row.updated_at),
  }));
  return { queueSize, workerSlots, recentTasks };
}
