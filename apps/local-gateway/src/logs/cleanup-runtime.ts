import { rm } from "node:fs/promises";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { LogIndexStore } from "./index-store";
import {
  DEFAULT_CLEANUP_POLICY,
  executeLogCleanup,
  isWithinCleanupWindow,
  parseCleanupPolicy,
  planLogCleanup,
  type CleanupAuditEntry,
  type CleanupAuditItem,
  type CleanupPolicy,
  type LogAttemptMeta,
} from "./cleanup";

/**
 * 日志清理运行时：把 `cleanup.ts` 的策略/预演/执行/审计接到真实索引与文件系统。
 *
 * 设计约束（对应设计文档 §7.3）：
 * - 只信网关自己的尝试元数据表，不临时扫描目录推断状态；
 * - 运行中 Attempt 永不进入候选，即使它的保留期已过；
 * - 按 cleanupId 幂等，重复执行返回原审计结果而不是再删一次；
 * - 每次执行都写审计；审计只记录路径、字节与结果，不记录日志正文。
 */

export const LOG_CLEANUP_SCOPE = "gateway-logs";

export interface LogCleanupRuntime {
  readonly logsRoot: string;
  policy(): CleanupPolicy;
  savePolicy(next: CleanupPolicy): CleanupPolicy;
  recordAttempt(attempt: LogAttemptMeta): void;
  attempts(): LogAttemptMeta[];
  preview(input?: { now?: Date }): {
    plan: ReturnType<typeof planLogCleanup>;
    withinWindow: boolean;
  };
  execute(input: {
    cleanupId: string;
    now?: Date;
    operator?: string;
    dryRun?: boolean;
  }): Promise<{
    status: "completed" | "partial" | "dry_run";
    deletedBytes: number;
    audit: CleanupAuditEntry;
  } | { status: "skipped"; reason: "outside_cleanup_window" | "nothing_to_clean" }>;
  audit(limit?: number): CleanupAuditEntry[];
  items(cleanupId: string): CleanupAuditItem[];
}

export function createLogCleanupRuntime(input: {
  database: GatewayDatabase;
  index: LogIndexStore;
  logsRoot: string;
  now?: () => Date;
}): LogCleanupRuntime {
  const now = input.now ?? (() => new Date());
  const database = input.database;

  const policy = (): CleanupPolicy => {
    const row = database.queryOne("SELECT policy_json FROM gateway_log_cleanup_policy WHERE scope = ?", LOG_CLEANUP_SCOPE);
    if (!row || typeof row.policy_json !== "string") return DEFAULT_CLEANUP_POLICY;
    try {
      return parseCleanupPolicy(JSON.parse(row.policy_json));
    } catch {
      return DEFAULT_CLEANUP_POLICY;
    }
  };

  const runtime: LogCleanupRuntime = {
    logsRoot: input.logsRoot,
    policy,
    savePolicy(next) {
      const parsed = parseCleanupPolicy(next);
      database.execute(`
        INSERT INTO gateway_log_cleanup_policy (scope, policy_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at
      `, LOG_CLEANUP_SCOPE, JSON.stringify(parsed), now().toISOString());
      return parsed;
    },
    recordAttempt(attempt) {
      database.execute(`
        INSERT INTO gateway_log_attempts (
          attempt_key, task_short_id, project_slug, path, bytes, files,
          started_at, ended_at, state, archived, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(attempt_key) DO UPDATE SET
          task_short_id = excluded.task_short_id,
          project_slug = excluded.project_slug,
          path = excluded.path,
          bytes = excluded.bytes,
          files = excluded.files,
          started_at = excluded.started_at,
          ended_at = excluded.ended_at,
          state = excluded.state,
          archived = excluded.archived,
          updated_at = excluded.updated_at
      `,
      attempt.attemptKey,
      attempt.taskShortId,
      attempt.projectSlug,
      attempt.path,
      attempt.bytes,
      attempt.files,
      attempt.startedAt,
      attempt.endedAt ?? null,
      attempt.state,
      attempt.archived ? 1 : 0,
      now().toISOString());
    },
    attempts() {
      return database.queryAll(`
        SELECT attempt_key, task_short_id, project_slug, path, bytes, files,
               started_at, ended_at, state, archived
        FROM gateway_log_attempts
        ORDER BY started_at DESC, attempt_key ASC
      `).map((row) => ({
        attemptKey: String(row.attempt_key),
        taskShortId: String(row.task_short_id),
        projectSlug: String(row.project_slug),
        path: String(row.path),
        bytes: Number(row.bytes),
        files: Number(row.files),
        startedAt: String(row.started_at),
        ...(row.ended_at === null || row.ended_at === undefined ? {} : { endedAt: String(row.ended_at) }),
        state: String(row.state) as LogAttemptMeta["state"],
        archived: Number(row.archived) === 1,
      }));
    },
    preview({ now: at } = {}) {
      const current = at ?? now();
      const currentPolicy = policy();
      const attempts = runtime.attempts();
      const plan = planLogCleanup({
        now: current,
        policy: currentPolicy,
        attempts,
        runningAttemptKeys: attempts.filter((attempt) => attempt.state === "running").map((attempt) => attempt.attemptKey),
      });
      return { plan, withinWindow: isWithinCleanupWindow(current, currentPolicy.window) };
    },
    async execute({ cleanupId, now: at, operator = "system", dryRun = false }) {
      const current = at ?? now();
      // 幂等优先：同一 cleanupId 已执行过就直接返回原审计，不能再按“无候选”降级成 skipped。
      const previous = runtime.audit(500).find((entry) => entry.cleanupId === cleanupId);
      if (previous) return { status: previous.status, deletedBytes: previous.deletedBytes, audit: previous };
      const currentPolicy = policy();
      const attempts = runtime.attempts();
      const plan = planLogCleanup({
        now: current,
        policy: currentPolicy,
        attempts,
        runningAttemptKeys: attempts.filter((attempt) => attempt.state === "running").map((attempt) => attempt.attemptKey),
      });
      if (plan.candidates.length === 0) return { status: "skipped", reason: "nothing_to_clean" };
      if (!dryRun && !isWithinCleanupWindow(current, currentPolicy.window)) {
        return { status: "skipped", reason: "outside_cleanup_window" };
      }
      const priorCleanupIds = runtime.audit(500).map((entry) => entry.cleanupId);
      const result = await executeLogCleanup({
        cleanupId,
        scope: LOG_CLEANUP_SCOPE,
        policy: currentPolicy,
        plan,
        operator,
        dryRun,
        priorCleanupIds,
        archive: async () => {
          // 冷归档需要对象存储配置；未配置时 executeLogCleanup 只会走删除分支。
        },
        remove: async (candidate) => {
          await rm(candidate.path, { force: false });
          input.index.removePath({ path: candidate.path });
        },
        recordAudit: async (entry) => {
          database.execute(`
            INSERT INTO gateway_log_cleanup_runs (
              cleanup_id, scope, policy_json, planned_bytes, deleted_bytes,
              archived, status, operator, started_at, finished_at, error
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cleanup_id) DO NOTHING
          `,
          entry.cleanupId,
          entry.scope,
          JSON.stringify(entry.policy),
          entry.plannedBytes,
          entry.deletedBytes,
          entry.archived ? 1 : 0,
          entry.status,
          entry.operator,
          entry.startedAt,
          entry.finishedAt,
          entry.error ?? null);
          for (const item of entry.items) {
            database.execute(`
              INSERT INTO gateway_log_cleanup_items (cleanup_id, path, bytes, action, status, error)
              VALUES (?, ?, ?, ?, ?, ?)
            `, entry.cleanupId, item.path, item.bytes, item.action, item.status, item.error ?? null);
          }
          // 已删除的尝试元数据同步移除，避免下一次预演重复计入。
          if (entry.status !== "dry_run") {
            for (const item of entry.items) {
              if (item.status !== "deleted") continue;
              database.execute("DELETE FROM gateway_log_attempts WHERE path = ?", item.path);
            }
          }
        },
        now: current,
      });
      if (!result.ok) {
        // 重复 cleanupId：返回已有审计，保持幂等语义。
        const existing = runtime.audit(500).find((entry) => entry.cleanupId === cleanupId);
        if (existing) return { status: existing.status, deletedBytes: existing.deletedBytes, audit: existing };
        return { status: "skipped", reason: "nothing_to_clean" };
      }
      return { status: result.status, deletedBytes: result.deletedBytes, audit: result.audit };
    },
    audit(limit = 50) {
      return database.queryAll(`
        SELECT cleanup_id, scope, policy_json, planned_bytes, deleted_bytes, archived,
               status, operator, started_at, finished_at, error
        FROM gateway_log_cleanup_runs
        ORDER BY finished_at DESC, cleanup_id ASC
        LIMIT ?
      `, Math.min(Math.max(1, limit), 500)).map((row) => ({
        cleanupId: String(row.cleanup_id),
        scope: String(row.scope),
        policy: parseCleanupPolicy(JSON.parse(String(row.policy_json))),
        plannedBytes: Number(row.planned_bytes),
        deletedBytes: Number(row.deleted_bytes),
        archived: Number(row.archived) === 1,
        status: String(row.status) as CleanupAuditEntry["status"],
        operator: String(row.operator),
        startedAt: String(row.started_at),
        finishedAt: String(row.finished_at),
        ...(row.error === null || row.error === undefined ? {} : { error: String(row.error) }),
        items: runtime.items(String(row.cleanup_id)),
      }));
    },
    items(cleanupId) {
      return database.queryAll(`
        SELECT path, bytes, action, status, error
        FROM gateway_log_cleanup_items
        WHERE cleanup_id = ?
        ORDER BY path ASC
      `, cleanupId).map((row) => ({
        path: String(row.path),
        bytes: Number(row.bytes),
        action: String(row.action) as CleanupAuditItem["action"],
        status: String(row.status) as CleanupAuditItem["status"],
        ...(row.error === null || row.error === undefined ? {} : { error: String(row.error) }),
      }));
    },
  };
  return runtime;
}
