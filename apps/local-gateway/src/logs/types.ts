import { isAbsolute, join } from "node:path";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";

/** Worker 日志级别；顺序用于控制台过滤下拉的稳定展示。 */
export const WORKER_LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type WorkerLogLevel = (typeof WORKER_LOG_LEVELS)[number];

/** 日志来源流，用于区分 stdout / stderr / 网关系统事件。 */
export const WORKER_LOG_STREAMS = ["stdout", "stderr", "system"] as const;
export type WorkerLogStream = (typeof WORKER_LOG_STREAMS)[number];

/** 单条日志正文上限；超出按 [truncated] 截断，避免单行撑爆索引与页面。 */
export const WORKER_LOG_MAX_MESSAGE_LENGTH = 16_384;
export const WORKER_LOG_TRUNCATED_MARKER = "[truncated]";

/** JSONL 中一行 Worker 日志的结构（脱敏在写入前完成）。 */
export interface WorkerLogRecord {
  seq: number;
  ts: string;
  level: WorkerLogLevel;
  stream: WorkerLogStream;
  attempt: string;
  message: string;
  fields?: Record<string, unknown>;
  redacted?: boolean;
}

/** 网关只读索引的一行：仅元数据，不含日志正文，也不含任何敏感值。 */
export interface WorkerLogIndexRow {
  id: string;
  companyDigest: string;
  project: string;
  taskShortId: string;
  attempt: string;
  level: WorkerLogLevel;
  ts: string;
  seq: number;
  /** 行首在 worker.jsonl 中的字节偏移。 */
  offset: number;
  /** 该行（含换行）的字节数。 */
  size: number;
  path: string;
  redacted: boolean;
}

/** 共享存储上的日志位置：/logs/<companyDigest>/<project>/<taskShortId>/<attempt>。 */
export interface WorkerLogLocation {
  companyDigest: string;
  project: string;
  taskShortId: string;
  attempt: string;
}

export type LogPipelineError = Error & { code: string };

/** 稳定错误码 + 中文提示，便于控制台与验收断言。 */
export function logPipelineError(code: string, message: string): LogPipelineError {
  return Object.assign(new Error(message), { code });
}

const COMPANY_DIGEST_PATTERN = /^[a-f0-9]{32}$/u;
const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const TASK_SHORT_ID_PATTERN = /^[A-Z][A-Z0-9]{1,31}\d+$/u;
const ATTEMPT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

function isLevel(value: unknown): value is WorkerLogLevel {
  return typeof value === "string" && (WORKER_LOG_LEVELS as readonly string[]).includes(value);
}

function isStream(value: unknown): value is WorkerLogStream {
  return typeof value === "string" && (WORKER_LOG_STREAMS as readonly string[]).includes(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string"
    && ISO_TIMESTAMP_PATTERN.test(value)
    && !Number.isNaN(Date.parse(value));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/**
 * 校验并归一化一行日志。非法内容返回 null（写入/索引侧按“跳过并计数”处理），不抛出。
 * 未知字段被丢弃，避免把任意引用写入共享存储。
 */
export function parseWorkerLogRecord(value: unknown): WorkerLogRecord | null {
  if (!isPlainRecord(value)) return null;
  const { seq, ts, level, stream, attempt, message, fields } = value;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  if (!isTimestamp(ts) || !isLevel(level) || !isStream(stream)) return null;
  if (typeof attempt !== "string" || !ATTEMPT_PATTERN.test(attempt)) return null;
  if (typeof message !== "string" || message.length === 0) return null;
  if (fields !== undefined && !isPlainRecord(fields)) return null;
  const truncated = message.length > WORKER_LOG_MAX_MESSAGE_LENGTH
    ? message.slice(0, WORKER_LOG_MAX_MESSAGE_LENGTH - WORKER_LOG_TRUNCATED_MARKER.length) + WORKER_LOG_TRUNCATED_MARKER
    : message;
  const record: WorkerLogRecord = { seq, ts, level, stream, attempt, message: truncated };
  if (fields !== undefined) record.fields = fields;
  if (value.redacted === true) record.redacted = true;
  return record;
}

/** 索引行 id：路径 + 行字节偏移 + seq 的稳定 MD5（CHAR(32)）。 */
export function deriveLogLineId(input: { path: string; offset: number; seq: number }): string {
  return deriveGatewayPersistenceId("worker-log-line", `${input.path}\0${input.offset}\0${input.seq}`);
}

/** 校验日志目录各段，拒绝路径穿越与非约定命名。 */
export function validateWorkerLogLocation(location: WorkerLogLocation): void {
  if (!COMPANY_DIGEST_PATTERN.test(location.companyDigest)) {
    throw logPipelineError("gateway_logs_path_invalid", "公司摘要必须是 32 位小写十六进制");
  }
  if (!PROJECT_SLUG_PATTERN.test(location.project)) {
    throw logPipelineError("gateway_logs_path_invalid", "项目 slug 不合法");
  }
  if (!TASK_SHORT_ID_PATTERN.test(location.taskShortId)) {
    throw logPipelineError("gateway_logs_path_invalid", "任务 shortId 不合法");
  }
  if (!ATTEMPT_PATTERN.test(location.attempt) || location.attempt.includes("..")) {
    throw logPipelineError("gateway_logs_path_invalid", "Attempt 标识不合法");
  }
}

/** 日志根目录必须是绝对路径，避免相对路径解析到进程工作目录。 */
export function validateLogsRoot(root: string): string {
  const trimmed = typeof root === "string" ? root.trim() : "";
  if (!trimmed || !isAbsolute(trimmed)) {
    throw logPipelineError("gateway_logs_path_invalid", "日志根目录必须是绝对路径");
  }
  return trimmed;
}

/** /logs/<companyDigest>/<project>/<taskShortId>/<attempt>/worker.jsonl */
export function workerLogFilePath(input: WorkerLogLocation & { root: string }): string {
  validateWorkerLogLocation(input);
  const root = validateLogsRoot(input.root);
  return join(root, input.companyDigest, input.project, input.taskShortId, input.attempt, "worker.jsonl");
}
