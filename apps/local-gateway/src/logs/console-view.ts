import type { LogIndexStore } from "./index-store";
import { createLogReader, type LogReader, type LogReadLine } from "./reader";
import { WORKER_LOG_LEVELS, type WorkerLogLevel } from "./types";

/**
 * 控制台日志中心视图。日志正文只在页面按 offset 读取时进入内存，
 * 视图本身不含正文，也不含任何未脱敏值。
 */
export interface LogsConsoleFilters {
  level: WorkerLogLevel | null;
  keyword: string | null;
  from: string | null;
  to: string | null;
}

export interface LogsConsoleAttemptNode {
  attempt: string;
  lines: number;
  bytes: number;
  firstTs: string | null;
  lastTs: string | null;
  path: string;
}

export interface LogsConsoleTaskNode {
  companyDigest: string;
  project: string;
  taskShortId: string;
  lines: number;
  lastTs: string | null;
  attempts: readonly LogsConsoleAttemptNode[];
}

export interface LogsConsoleLine {
  offset: number;
  size: number;
  seq: number;
  ts: string;
  level: WorkerLogLevel;
  stream: string;
  message: string;
  redacted: boolean;
}

export interface LogsConsoleContext {
  path: string | null;
  bytes: number;
  lines: number;
  firstTs: string | null;
  lastTs: string | null;
}

export type LogsConsoleState = "ready" | "empty" | "not_found" | "unavailable" | "error";

export interface ManagementLogsView {
  state: LogsConsoleState;
  errorCode: string | null;
  logsRoot: string | null;
  tasks: readonly LogsConsoleTaskNode[];
  selected: {
    project: string | null;
    taskShortId: string | null;
    attempt: string | null;
  };
  attempts: readonly LogsConsoleAttemptNode[];
  lines: readonly LogsConsoleLine[];
  offset: number;
  nextOffset: number;
  eof: boolean;
  filters: LogsConsoleFilters;
  context: LogsConsoleContext | null;
  generatedAt: string;
}

/** 从 URL 查询串解析出的日志中心参数（index.ts 只做取值，不做业务判断）。 */
export interface LogsConsoleQuery {
  project?: string | null;
  task?: string | null;
  attempt?: string | null;
  level?: string | null;
  keyword?: string | null;
  from?: string | null;
  to?: string | null;
  offset?: string | number | null;
  limit?: string | number | null;
}

export interface LogsConsoleSource {
  logsRoot: string;
  index: LogIndexStore;
  reader?: LogReader;
  /** 每次打开页面前增量扫描共享存储（幂等）。 */
  scan: () => Promise<{ available?: boolean } | unknown>;
}

const MAX_TASKS = 50;
const MAX_KEYWORD_LENGTH = 200;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

/**
 * 加载 /management/logs 的数据视图：增量扫描 → 建「项目 → 任务 → Attempt」树 →
 * 按过滤条件读取一页日志 → 返回 nextOffset（tail 轮询从这里继续）。
 * 任何失败都转成错误态，不向页面抛异常。
 */
export async function loadLogsConsoleView(input: {
  source: LogsConsoleSource | null;
  query?: LogsConsoleQuery;
  scan?: boolean;
  now?: () => Date;
}): Promise<ManagementLogsView> {
  const query = input.query ?? {};
  const now = input.now ?? (() => new Date());
  const logsRoot = input.source?.logsRoot ?? null;
  const emptyFilters: LogsConsoleFilters = { level: null, keyword: null, from: null, to: null };
  const base: ManagementLogsView = {
    state: "empty",
    errorCode: null,
    logsRoot,
    tasks: [],
    selected: { project: null, taskShortId: null, attempt: null },
    attempts: [],
    lines: [],
    offset: 0,
    nextOffset: 0,
    eof: true,
    filters: emptyFilters,
    context: null,
    generatedAt: now().toISOString(),
  };
  if (!input.source) {
    return { ...base, state: "unavailable", errorCode: "gateway_logs_index_unavailable" };
  }
  const source = input.source;
  if (input.scan !== false) {
    try {
      const summary = await source.scan();
      if (summary && typeof summary === "object" && "available" in summary && summary.available === false) {
        return { ...base, state: "unavailable", errorCode: "gateway_logs_root_unavailable" };
      }
    } catch {
      return { ...base, state: "unavailable", errorCode: "gateway_logs_scan_failed" };
    }
  }

  let tasks: LogsConsoleTaskNode[];
  try {
    tasks = source.index.tasks().slice(0, MAX_TASKS).map((task) => ({
      companyDigest: task.companyDigest,
      project: task.project,
      taskShortId: task.taskShortId,
      lines: task.lines,
      lastTs: task.lastTs,
      attempts: source.index.attempts({ taskShortId: task.taskShortId }).slice(0, 20).map((attempt) => ({
        attempt: attempt.attempt,
        lines: attempt.lines,
        bytes: attempt.bytes,
        firstTs: attempt.firstTs,
        lastTs: attempt.lastTs,
        path: attempt.path,
      })),
    }));
  } catch {
    return { ...base, state: "error", errorCode: "gateway_logs_index_failed" };
  }
  if (tasks.length === 0) {
    return { ...base, state: "empty" };
  }

  const filters = parseFilters(query);
  if ("errorCode" in filters) {
    return { ...base, tasks, state: "error", errorCode: filters.errorCode };
  }
  const offset = parseInteger(query.offset);
  const limit = parseInteger(query.limit);
  if (offset.errorCode) return { ...base, tasks, state: "error", errorCode: offset.errorCode };
  if (limit.errorCode || (limit.value !== null && (limit.value < 1 || limit.value > 500))) {
    return { ...base, tasks, state: "error", errorCode: "gateway_logs_filter_invalid" };
  }

  const requestedTask = query.task?.trim() || null;
  const selectedTask = requestedTask
    ? tasks.find((task) => task.taskShortId === requestedTask) ?? null
    : tasks[0]!;
  if (!selectedTask) {
    return {
      ...base,
      tasks,
      state: "not_found",
      errorCode: "gateway_logs_task_not_found",
      filters: filters.value,
      offset: offset.value ?? 0,
    };
  }
  const requestedAttempt = query.attempt?.trim() || null;
  const selectedAttempt = requestedAttempt
    ? selectedTask.attempts.find((attempt) => attempt.attempt === requestedAttempt) ?? null
    : selectedTask.attempts[0] ?? null;
  if (!selectedAttempt) {
    return {
      ...base,
      tasks,
      state: "not_found",
      errorCode: "gateway_logs_attempt_not_found",
      selected: {
        project: selectedTask.project,
        taskShortId: selectedTask.taskShortId,
        attempt: requestedAttempt,
      },
      filters: filters.value,
      offset: offset.value ?? 0,
      nextOffset: offset.value ?? 0,
    };
  }

  const reader = source.reader ?? createLogReader({ index: source.index });
  let page;
  try {
    page = await reader.read({
      companyDigest: selectedTask.companyDigest,
      project: selectedTask.project,
      taskShortId: selectedTask.taskShortId,
      attempt: selectedAttempt.attempt,
      ...(filters.value.level ? { levels: [filters.value.level] } : {}),
      ...(filters.value.from ? { fromTs: filters.value.from } : {}),
      ...(filters.value.to ? { toTs: filters.value.to } : {}),
      ...(filters.value.keyword ? { keyword: filters.value.keyword } : {}),
      afterOffset: offset.value ?? 0,
      ...(limit.value === null ? {} : { limit: limit.value }),
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "gateway_logs_read_failed";
    return {
      ...base,
      tasks,
      state: "error",
      errorCode: code,
      selected: {
        project: selectedTask.project,
        taskShortId: selectedTask.taskShortId,
        attempt: selectedAttempt.attempt,
      },
      filters: filters.value,
      offset: offset.value ?? 0,
    };
  }
  if (!page.found) {
    return {
      ...base,
      tasks,
      state: "not_found",
      errorCode: page.reason === "attempt_not_found" ? "gateway_logs_attempt_not_found" : "gateway_logs_task_not_found",
      selected: {
        project: selectedTask.project,
        taskShortId: selectedTask.taskShortId,
        attempt: selectedAttempt.attempt,
      },
      filters: filters.value,
      offset: offset.value ?? 0,
    };
  }

  return {
    ...base,
    state: "ready",
    tasks,
    selected: {
      project: selectedTask.project,
      taskShortId: selectedTask.taskShortId,
      attempt: selectedAttempt.attempt,
    },
    attempts: selectedTask.attempts,
    lines: page.lines.map(toConsoleLine),
    offset: offset.value ?? 0,
    nextOffset: page.nextOffset,
    eof: page.eof,
    filters: filters.value,
    context: {
      path: selectedAttempt.path,
      bytes: selectedAttempt.bytes,
      lines: selectedAttempt.lines,
      firstTs: selectedAttempt.firstTs,
      lastTs: selectedAttempt.lastTs,
    },
  };
}

function toConsoleLine(line: LogReadLine): LogsConsoleLine {
  return {
    offset: line.offset,
    size: line.size,
    seq: line.seq,
    ts: line.ts,
    level: line.level,
    stream: line.stream,
    message: line.message,
    redacted: line.redacted,
  };
}

function parseFilters(query: LogsConsoleQuery):
  | { value: LogsConsoleFilters }
  | { errorCode: "gateway_logs_filter_invalid" } {
  const level = query.level?.trim() || null;
  if (level !== null && !(WORKER_LOG_LEVELS as readonly string[]).includes(level)) {
    return { errorCode: "gateway_logs_filter_invalid" };
  }
  const keyword = query.keyword?.trim() || null;
  if (keyword !== null && keyword.length > MAX_KEYWORD_LENGTH) {
    return { errorCode: "gateway_logs_filter_invalid" };
  }
  const from = query.from?.trim() || null;
  const to = query.to?.trim() || null;
  for (const timestamp of [from, to]) {
    if (timestamp !== null && (!ISO_TIMESTAMP_PATTERN.test(timestamp) || Number.isNaN(Date.parse(timestamp)))) {
      return { errorCode: "gateway_logs_filter_invalid" };
    }
  }
  return {
    value: {
      level: level as WorkerLogLevel | null,
      keyword,
      from,
      to,
    },
  };
}

function parseInteger(
  value: string | number | null | undefined,
): { value: number | null; errorCode: null | "gateway_logs_filter_invalid" } {
  if (value === null || value === undefined || value === "") return { value: null, errorCode: null };
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { value: null, errorCode: "gateway_logs_filter_invalid" };
  }
  return { value: parsed, errorCode: null };
}
