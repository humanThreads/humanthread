import type { LogIndexStore } from "./index-store";
import { createWorkerLogWriter } from "./writer";
import {
  workerLogFilePath,
  type WorkerLogLocation,
  type WorkerLogRecord,
} from "./types";
import type { LogAttemptMeta } from "./cleanup";

/**
 * 把网关已经收到的 Worker 执行报告落成 `worker.jsonl` 并登记尝试元数据。
 *
 * 设计取舍（2026-11-30）：
 * - 真实 Worker 目前不往 `/logs` 写文件，日志中心因此长期为空。这里选择“网关侧
 *   落盘”而不是“先改 Worker 镜像”：执行报告本来就带结构化事件，网关已经收到，
 *   落盘只增加一次写，不改变执行协议，也不要求 Worker 挂新卷。
 * - 写盘失败时退到 spool（`/data/logs-spool`），保证断网或 /logs 只读期间日志不丢。
 * - 元数据登记失败不影响落盘：日志正文已经安全，索引可以重建。
 */
/**
 * 日志目录作用域：`project` 来自 `WorkerLogLocation`（与目录约定一致），
 * `projectSlug` 是给清理账本用的同名业务字段，两者必须相同。
 */
export interface LogAttemptScope extends WorkerLogLocation {
  projectSlug: string;
}

export interface LogAttemptRecorderInput {
  logsRoot: string;
  spoolRoot?: string | null;
  index: LogIndexStore | null;
  onAttemptRecorded?: (meta: LogAttemptMeta) => void;
  onSpooled?: (spoolPath: string) => void;
  now?: () => Date;
}

export interface LogAttemptRecorder {
  record(input: {
    scope: LogAttemptScope;
    records: readonly WorkerLogRecord[];
    state?: LogAttemptMeta["state"];
  }): Promise<void>;
  attempts(): Promise<LogAttemptMeta[]>;
}

export function createLogAttemptRecorder(input: LogAttemptRecorderInput): LogAttemptRecorder {
  const now = input.now ?? (() => new Date());
  const recorded = new Map<string, LogAttemptMeta>();

  return {
    async record({ scope, records, state = "completed" }) {
      if (records.length === 0) return;
      const location: WorkerLogLocation = {
        companyDigest: scope.companyDigest,
        project: scope.projectSlug,
        taskShortId: scope.taskShortId,
        attempt: scope.attempt,
      };
      const writer = createWorkerLogWriter({
        ...location,
        logsRoot: input.logsRoot,
        ...(input.spoolRoot ? { spoolRoot: input.spoolRoot } : {}),
        now,
      });
      // 写入器要求每条记录带 seq 与 attempt；调用方只提供业务字段，这里补齐。
      const prepared: WorkerLogRecord[] = records.map((record, index) => ({
        ...record,
        seq: Number.isSafeInteger(record.seq) ? record.seq : index,
        attempt: location.attempt,
      }));
      try {
        const appended = await writer.append(prepared);
        if (appended.spooled) input.onSpooled?.(appended.spoolPath ?? "");
      } catch {
        // 落盘失败且无 spool：只影响可观测性，不能让执行链路失败。
        return;
      } finally {
        await writer.close().catch(() => undefined);
      }

      const path = workerLogFilePath({ ...location, root: input.logsRoot });
      const record = records.at(-1)!;
      const first = records[0]!;
      const endedAt = state === "running" ? undefined : (record.ts ?? now().toISOString());
      const meta: LogAttemptMeta = {
        attemptKey: `${scope.taskShortId}:${scope.attempt}`,
        taskShortId: scope.taskShortId,
        projectSlug: scope.projectSlug,
        path,
        bytes: records.reduce((sum, item) => sum + Buffer.byteLength(`${JSON.stringify(item)}\n`), 0),
        files: 1,
        startedAt: first.ts ?? now().toISOString(),
        ...(endedAt === undefined ? {} : { endedAt }),
        state,
        archived: false,
      };
      recorded.set(meta.attemptKey, meta);
      if (input.index) {
        await input.index.indexFile({ path, location }).catch(() => undefined);
      }
      input.onAttemptRecorded?.(meta);
    },
    async attempts() {
      return [...recorded.values()];
    },
  };
}

/**
 * 报告 → 日志记录。
 *
 * 事件报告本身就是可读的里程碑（sequence/eventType），结果报告是一行终态摘要；
 * 两者都不带正文，避免把长文本重复写进 /logs。正文仍在网关单独保存。
 */
export function logRecordsFromReport(
  report: { kind: "event"; eventType: string; occurredAt: string; sequence: number; payloadSummary: unknown }
  | { kind: "result"; result: { outcome: "success" | "failure"; failure?: unknown } },
  now: () => Date = () => new Date(),
): WorkerLogRecord[] {
  if (report.kind === "event") {
    return [{
      seq: report.sequence,
      ts: report.occurredAt,
      level: "info",
      stream: "stdout",
      attempt: "",
      message: `event ${report.eventType}`,
      fields: {
        sequence: report.sequence,
        summary: report.payloadSummary === undefined ? null : report.payloadSummary,
      },
    }];
  }
  return [{
    seq: 0,
    ts: now().toISOString(),
    level: report.result.outcome === "success" ? "info" : "error",
    stream: report.result.outcome === "success" ? "stdout" : "stderr",
    attempt: "",
    message: `result ${report.result.outcome}`,
    ...(report.result.failure === undefined ? {} : { fields: { failure: report.result.failure } }),
  }];
}

/**
 * 报告 → 日志目录作用域。
 *
 * 任务号约定：`smart-team-attempt:<attemptId>` 取 attempt 前 8 位，
 * 其它约定见 `executionReportScope`。项目 slug 缺失时用 `unbound-project`，
 * 不伪造项目名。
 */
export function executionReportScope(input: {
  taskId: string;
  slotId: string;
  report: { kind: string };
  companyDigest: string;
  projectSlug?: string | null;
  taskShortId?: string | null;
}): LogAttemptScope {
  const taskShortId = input.taskShortId?.trim()
    || (input.taskId.startsWith("smart-team-attempt:")
      ? `attempt-${input.taskId.slice("smart-team-attempt:".length, "smart-team-attempt:".length + 8)}`
      : input.taskId);
  const project = input.projectSlug?.trim() || "unbound-project";
  return {
    companyDigest: input.companyDigest,
    project,
    projectSlug: project,
    taskShortId: taskShortId.slice(0, 64),
    attempt: "attempt-1",
  };
}
