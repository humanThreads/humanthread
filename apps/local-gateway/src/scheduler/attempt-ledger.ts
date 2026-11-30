import type { GatewayDatabase } from "../persistence/sqlite";

/**
 * 网关侧执行尝试账本。
 *
 * 只做三件事：记录一次尝试当前归属（认领/执行/终态）、保留租约代次用于解释迟到回报、
 * 给控制台「执行队列」提供只读列表。它**不是**业务事实源：父任务状态、验收结论与
 * 消费回执都由平台维护，这里写失败也只影响可观测性，不应阻断执行。
 */

export type AttemptLedgerState = "queued" | "claimed" | "running" | "succeeded" | "failed" | "cancelled";

export interface AttemptLedgerRecord {
  attemptId: string;
  requestId: string;
  taskShortId: string;
  projectSlug: string;
  state: AttemptLedgerState;
  leaseGeneration: number;
  leaseOwner: string | null;
  startedAt: string | null;
  reason: string | null;
  updatedAt?: string;
}

export interface AttemptLedger {
  upsert(record: AttemptLedgerRecord): void;
  list(limit?: number): AttemptLedgerRecord[];
}

const DIGEST = /^[a-f0-9]{32}$/u;
const STATES: readonly AttemptLedgerState[] = ["queued", "claimed", "running", "succeeded", "failed", "cancelled"];
const MAX_LIMIT = 500;

export function createAttemptLedger(
  database: GatewayDatabase,
  now: () => Date = () => new Date(),
): AttemptLedger {
  return {
    upsert(record: AttemptLedgerRecord): void {
      if (!DIGEST.test(record.attemptId)) throw new Error("attempt_id_invalid");
      if (!DIGEST.test(record.requestId)) throw new Error("attempt_request_id_invalid");
      if (!STATES.includes(record.state)) throw new Error("attempt_state_invalid");
      if (!Number.isInteger(record.leaseGeneration) || record.leaseGeneration < 0) {
        throw new Error("attempt_lease_generation_invalid");
      }
      const updatedAt = record.updatedAt ?? now().toISOString();
      database.execute(`
        INSERT INTO gateway_execution_attempts (
          attempt_id, request_id, task_short_id, project_slug, state,
          lease_generation, lease_owner, started_at, reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(attempt_id) DO UPDATE SET
          request_id = excluded.request_id,
          task_short_id = excluded.task_short_id,
          project_slug = excluded.project_slug,
          state = excluded.state,
          lease_generation = excluded.lease_generation,
          lease_owner = excluded.lease_owner,
          started_at = excluded.started_at,
          reason = excluded.reason,
          updated_at = excluded.updated_at
      `,
      record.attemptId,
      record.requestId,
      record.taskShortId,
      record.projectSlug,
      record.state,
      record.leaseGeneration,
      record.leaseOwner,
      record.startedAt,
      record.reason,
      updatedAt);
    },
    list(limit = 200): AttemptLedgerRecord[] {
      const bounded = Math.min(Math.max(1, Math.trunc(limit)), MAX_LIMIT);
      return database.queryAll(`
        SELECT attempt_id, request_id, task_short_id, project_slug, state,
               lease_generation, lease_owner, started_at, reason, updated_at
        FROM gateway_execution_attempts
        ORDER BY COALESCE(started_at, updated_at) DESC, attempt_id ASC
        LIMIT ?
      `, bounded).map((row) => ({
        attemptId: String(row.attempt_id),
        requestId: String(row.request_id),
        taskShortId: String(row.task_short_id),
        projectSlug: String(row.project_slug),
        state: String(row.state) as AttemptLedgerState,
        leaseGeneration: Number(row.lease_generation),
        leaseOwner: row.lease_owner === null ? null : String(row.lease_owner),
        startedAt: row.started_at === null ? null : String(row.started_at),
        reason: row.reason === null ? null : String(row.reason),
        updatedAt: String(row.updated_at),
      }));
    },
  };
}
