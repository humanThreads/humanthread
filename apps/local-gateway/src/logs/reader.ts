import { open } from "node:fs/promises";

import type { LogAttemptSummary, LogIndexStore, LogTaskSummary } from "./index-store";
import { redactLogText } from "./redact";
import {
  WORKER_LOG_LEVELS,
  logPipelineError,
  parseWorkerLogRecord,
  type WorkerLogIndexRow,
  type WorkerLogLevel,
  type WorkerLogStream,
} from "./types";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const DEFAULT_MAX_BYTES_PER_CALL = 1024 * 1024;
/** 单行上限，与写入侧保持一致；超长行按漂移丢弃，避免把异常行读入内存。 */
const MAX_LINE_BYTES = 32 * 1024;
const KEYWORD_MAX_LENGTH = 200;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

export interface LogReaderQuery {
  companyDigest?: string;
  project?: string;
  taskShortId: string;
  attempt?: string;
  levels?: readonly WorkerLogLevel[];
  fromTs?: string;
  toTs?: string;
  keyword?: string;
  /** 从该字节偏移之后读取；tail 轮询把它设为上一次的 nextOffset。 */
  afterOffset?: number;
  limit?: number;
}

export interface LogReadLine {
  offset: number;
  size: number;
  seq: number;
  ts: string;
  level: WorkerLogLevel;
  stream: WorkerLogStream;
  attempt: string;
  message: string;
  redacted: boolean;
}

export type LogReadNotFoundReason = "task_not_found" | "attempt_not_found";

export interface LogReadResult {
  found: boolean;
  reason: LogReadNotFoundReason | null;
  lines: readonly LogReadLine[];
  /** 下一次读取应从这里继续（字节偏移）；即使本页被过滤为空也会前进。 */
  nextOffset: number;
  eof: boolean;
  scanned: number;
  matched: number;
  bytesRead: number;
}

export interface LogReader {
  /** 按字节偏移分页读取；不整文件载入，单次读取受 maxBytesPerCall 限制。 */
  read(query: LogReaderQuery): Promise<LogReadResult>;
  /** 实时尾随：语义同 read，afterOffset 为上次 nextOffset。 */
  tail(query: LogReaderQuery): Promise<LogReadResult>;
  listTasks(): readonly LogTaskSummary[];
  listAttempts(input: { taskShortId: string }): readonly LogAttemptSummary[];
}

export function createLogReader(input: {
  index: LogIndexStore;
  maxBytesPerCall?: number;
}): LogReader {
  const maxBytesPerCall = resolveMaxBytes(input.maxBytesPerCall);

  async function read(query: LogReaderQuery): Promise<LogReadResult> {
    const limit = resolveLimit(query.limit);
    const levels = resolveLevels(query.levels);
    const keyword = resolveKeyword(query.keyword);
    const fromTs = resolveTimestamp(query.fromTs);
    const toTs = resolveTimestamp(query.toTs);
    const afterOffset = resolveOffset(query.afterOffset);
    const attempts = input.index.attempts({ taskShortId: query.taskShortId });
    if (attempts.length === 0) {
      return notFound("task_not_found", afterOffset);
    }
    const attempt = query.attempt ?? attempts[0]!.attempt;
    if (!attempts.some((candidate) => candidate.attempt === attempt)) {
      return notFound("attempt_not_found", afterOffset);
    }

    const lines: LogReadLine[] = [];
    let cursor = afterOffset;
    let scanned = 0;
    let bytesRead = 0;
    let nextOffset = afterOffset;
    let eof = false;
    const chunkSize = Math.max(limit * 2, 100);
    for (;;) {
      if (bytesRead >= maxBytesPerCall) break;
      const candidates = input.index.queryLines({
        ...(query.companyDigest ? { companyDigest: query.companyDigest } : {}),
        ...(query.project ? { project: query.project } : {}),
        taskShortId: query.taskShortId,
        attempt,
        ...(levels ? { levels } : {}),
        ...(fromTs ? { fromTs } : {}),
        ...(toTs ? { toTs } : {}),
        fromOffset: cursor,
        limit: chunkSize,
      });
      if (candidates.length === 0) {
        eof = true;
        nextOffset = cursor;
        break;
      }
      let stop = false;
      for (const row of candidates) {
        const line = await readLineAt(row);
        scanned += 1;
        cursor = row.offset + row.size;
        nextOffset = cursor;
        bytesRead += row.size;
        if (line && (!keyword || line.message.toLowerCase().includes(keyword))) {
          lines.push(line);
          if (lines.length >= limit) {
            eof = false;
            stop = true;
            break;
          }
        }
        if (bytesRead >= maxBytesPerCall) {
          eof = false;
          stop = true;
          break;
        }
      }
      if (stop) break;
      if (candidates.length < chunkSize) {
        eof = true;
        nextOffset = cursor;
        break;
      }
    }

    if (!eof) {
      // 只探测 1 行判断是否还有后续索引行，避免“最后一页”仍显示可翻页。
      const remaining = input.index.queryLines({
        ...(query.companyDigest ? { companyDigest: query.companyDigest } : {}),
        ...(query.project ? { project: query.project } : {}),
        taskShortId: query.taskShortId,
        attempt,
        ...(levels ? { levels } : {}),
        ...(fromTs ? { fromTs } : {}),
        ...(toTs ? { toTs } : {}),
        fromOffset: nextOffset,
        limit: 1,
      });
      eof = remaining.length === 0;
    }

    return {
      found: true,
      reason: null,
      lines,
      nextOffset,
      eof,
      scanned,
      matched: lines.length,
      bytesRead,
    };
  }

  return {
    read,
    tail: read,
    listTasks: () => input.index.tasks(),
    listAttempts: ({ taskShortId }) => input.index.attempts({ taskShortId }),
  };
}

function notFound(reason: LogReadNotFoundReason, afterOffset: number): LogReadResult {
  return {
    found: false,
    reason,
    lines: [],
    nextOffset: afterOffset,
    eof: true,
    scanned: 0,
    matched: 0,
    bytesRead: 0,
  };
}

function resolveLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw logPipelineError("gateway_logs_filter_invalid", `分页大小必须是 1-${MAX_LIMIT} 的整数`);
  }
  return value;
}

function resolveLevels(value: readonly WorkerLogLevel[] | undefined): WorkerLogLevel[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw logPipelineError("gateway_logs_filter_invalid", "日志级别过滤不能为空数组");
  }
  for (const level of value) {
    if (!(WORKER_LOG_LEVELS as readonly string[]).includes(level)) {
      throw logPipelineError("gateway_logs_filter_invalid", "日志级别过滤包含未知级别");
    }
  }
  return [...new Set(value)];
}

function resolveKeyword(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > KEYWORD_MAX_LENGTH) {
    throw logPipelineError("gateway_logs_filter_invalid", `关键字最长 ${KEYWORD_MAX_LENGTH} 个字符`);
  }
  return trimmed.toLowerCase();
}

function resolveTimestamp(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!ISO_TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw logPipelineError("gateway_logs_filter_invalid", "时间过滤必须是 ISO-8601 时间");
  }
  return value;
}

function resolveOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw logPipelineError("gateway_logs_filter_invalid", "分页偏移必须是非负整数");
  }
  return value;
}

function resolveMaxBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_BYTES_PER_CALL;
  if (!Number.isSafeInteger(value) || value < 32) {
    throw logPipelineError("gateway_logs_read_failed", "单次读取字节上限不合法");
  }
  return value;
}

async function readLineAt(row: WorkerLogIndexRow): Promise<LogReadLine | null> {
  if (row.size <= 0 || row.size > MAX_LINE_BYTES) return null;
  let buffer: Buffer;
  try {
    const file = await open(row.path, "r");
    try {
      buffer = Buffer.alloc(row.size);
      const { bytesRead } = await file.read(buffer, 0, row.size, row.offset);
      buffer = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
  const text = buffer.toString("utf8").replace(/\r?\n$/u, "");
  let parsed;
  try {
    parsed = parseWorkerLogRecord(JSON.parse(text));
  } catch {
    return null;
  }
  if (!parsed) return null;
  // 读侧再脱敏一次：兼容历史文件或外部写入的未脱敏 JSONL，保证正文不入页面。
  const message = redactLogText(parsed.message);
  return {
    offset: row.offset,
    size: row.size,
    seq: parsed.seq,
    ts: parsed.ts,
    level: parsed.level,
    stream: parsed.stream,
    attempt: parsed.attempt,
    message: message.text,
    redacted: parsed.redacted === true || message.redacted,
  };
}
