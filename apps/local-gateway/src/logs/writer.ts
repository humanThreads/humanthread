import { mkdir, open, stat, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import { redactLogRecord } from "./redact";
import { createLogSpool, type LogSpool, type LogSpoolDrainResult } from "./spool";
import {
  logPipelineError,
  parseWorkerLogRecord,
  validateLogsRoot,
  validateWorkerLogLocation,
  workerLogFilePath,
  type WorkerLogLocation,
  type WorkerLogRecord,
} from "./types";

export interface WorkerLogAppendResult {
  accepted: true;
  records: number;
  /** 本批最后写入的 seq，便于调用方核对“先落盘后上报”的顺序。 */
  seq: number;
  bytes: number;
  path: string;
  spooled: boolean;
  spoolPath?: string;
}

export interface WorkerLogWriterSummary {
  records: number;
  bytes: number;
  redactedRecords: number;
  spooledRecords: number;
  spooledBytes: number;
}

export interface WorkerLogWriter {
  readonly path: string;
  readonly location: WorkerLogLocation;
  /**
   * 追加一批日志。返回 accepted=true 时字节已落盘（fsync 完成）或已写入 spool，
   * 调用方才能把该批次视为“采集成功”；写盘失败且无 spool 时抛 gateway_logs_write_failed。
   */
  append(input: WorkerLogRecord | readonly WorkerLogRecord[]): Promise<WorkerLogAppendResult>;
  /** /logs 恢复后把 spool 积压搬回共享存储；未配置 spool 返回 null。 */
  drainSpool(): Promise<LogSpoolDrainResult | null>;
  summary(): WorkerLogWriterSummary;
  close(): Promise<void>;
}

export interface WorkerLogWriterInput extends WorkerLogLocation {
  logsRoot: string;
  spoolRoot?: string | null;
  maxSpoolBytes?: number;
  now?: () => Date;
}

const TAIL_READ_BYTES = 64 * 1024;

/**
 * 创建 worker.jsonl 追加写入器：/logs 成功即“采集成功”；写不进 /logs 时落
 * /data/logs-spool（可选），恢复后由 drainSpool 搬回。脱敏在写盘前完成。
 */
export function createWorkerLogWriter(input: WorkerLogWriterInput): WorkerLogWriter {
  validateWorkerLogLocation(input);
  const logsRoot = validateLogsRoot(input.logsRoot);
  const location: WorkerLogLocation = {
    companyDigest: input.companyDigest,
    project: input.project,
    taskShortId: input.taskShortId,
    attempt: input.attempt,
  };
  const path = workerLogFilePath({ ...location, root: logsRoot });
  const relativePath = `${location.companyDigest}/${location.project}/${location.taskShortId}/${location.attempt}/worker.jsonl`;
  const spool: LogSpool | null = input.spoolRoot
    ? createLogSpool({
        spoolRoot: input.spoolRoot,
        ...(input.maxSpoolBytes === undefined ? {} : { maxBytes: input.maxSpoolBytes }),
        ...(input.now === undefined ? {} : { now: input.now }),
      })
    : null;

  let handle: FileHandle | null = null;
  let nextSeq: number | null = null;
  const summary: WorkerLogWriterSummary = {
    records: 0,
    bytes: 0,
    redactedRecords: 0,
    spooledRecords: 0,
    spooledBytes: 0,
  };

  async function resetHandle(): Promise<void> {
    const current = handle;
    handle = null;
    if (current) await current.close().catch(() => undefined);
  }

  async function ensureHandle(): Promise<FileHandle> {
    if (handle) return handle;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    handle = await open(path, "a", 0o600);
    return handle;
  }

  async function resolveNextSeq(): Promise<number> {
    if (nextSeq !== null) return nextSeq;
    nextSeq = await readNextSeq(path);
    return nextSeq;
  }

  function normalizeForWrite(candidate: WorkerLogRecord): WorkerLogRecord {
    const parsed = parseWorkerLogRecord(candidate);
    if (!parsed) {
      throw logPipelineError("gateway_logs_record_invalid", "日志行字段不合法，已拒绝写入");
    }
    if (parsed.attempt !== location.attempt) {
      throw logPipelineError("gateway_logs_record_invalid", "日志行的 attempt 与写入目标不一致");
    }
    return parsed;
  }

  return {
    path,
    location,
    async append(input) {
      const candidates = Array.isArray(input) ? [...input] : [input as WorkerLogRecord];
      if (candidates.length === 0) {
        return {
          accepted: true,
          records: 0,
          seq: (nextSeq ?? await resolveNextSeq()) - 1,
          bytes: 0,
          path,
          spooled: false,
        };
      }
      const normalized = candidates.map((candidate) => normalizeForWrite(candidate));
      let base = await resolveNextSeq();
      let redactedInBatch = 0;
      const lines: string[] = [];
      let lastSeq = base - 1;
      for (const candidate of normalized) {
        const seq = candidate.seq >= base ? candidate.seq : base;
        base = seq + 1;
        lastSeq = seq;
        const redacted = redactLogRecord({ ...candidate, seq });
        if (redacted.redacted) redactedInBatch += 1;
        lines.push(JSON.stringify(redacted));
      }
      const payload = `${lines.join("\n")}\n`;
      const bytes = Buffer.byteLength(payload, "utf8");
      try {
        const file = await ensureHandle();
        await file.write(payload);
        await file.sync();
        nextSeq = base;
        summary.records += lines.length;
        summary.bytes += bytes;
        summary.redactedRecords += redactedInBatch;
        return {
          accepted: true,
          records: lines.length,
          seq: lastSeq,
          bytes,
          path,
          spooled: false,
        };
      } catch {
        await resetHandle();
        if (!spool) {
          throw logPipelineError("gateway_logs_write_failed", "日志写盘失败：/logs 不可写且未配置 spool");
        }
        let spooled;
        try {
          spooled = await spool.append({ relativePath, content: payload });
        } catch {
          throw logPipelineError("gateway_logs_write_failed", "日志写盘失败：/logs 与 /data/logs-spool 均不可写");
        }
        nextSeq = base;
        summary.records += lines.length;
        summary.spooledRecords += lines.length;
        summary.spooledBytes += bytes;
        summary.redactedRecords += redactedInBatch;
        return {
          accepted: true,
          records: lines.length,
          seq: lastSeq,
          bytes,
          path,
          spooled: true,
          spoolPath: spooled.spoolPath,
        };
      }
    },
    async drainSpool() {
      if (!spool) return null;
      return spool.drain({ logsRoot });
    },
    summary() {
      return { ...summary };
    },
    async close() {
      await resetHandle();
    },
  };
}

/**
 * 从文件尾部读取最后一条完整行的 seq，用于 Worker/网关重启后续写；
 * 只读尾部 64 KiB，不整文件载入。
 */
async function readNextSeq(path: string): Promise<number> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return 1;
    return 1;
  }
  if (size === 0) return 1;
  const start = Math.max(0, size - TAIL_READ_BYTES);
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const tail = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = tail.split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { seq?: unknown };
        if (typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0) {
          return parsed.seq + 1;
        }
      } catch {
        // 尾部可能是不完整行或被截断；忽略后从 1 重算会覆盖风险更大，故继续向前找。
      }
      return 1;
    }
    return 1;
  } finally {
    await file.close();
  }
}
