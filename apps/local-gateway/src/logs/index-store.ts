import { open, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import type { GatewayDatabase } from "../persistence/sqlite";
import {
  deriveLogLineId,
  logPipelineError,
  parseWorkerLogRecord,
  validateWorkerLogLocation,
  type WorkerLogIndexRow,
  type WorkerLogLevel,
  type WorkerLogLocation,
} from "./types";

/** 单次扫描读取上限（4 MiB），保证增量扫描不长时间占用事件循环。 */
const DEFAULT_MAX_BYTES_PER_RUN = 4 * 1024 * 1024;
/** 单行上限；超过按损坏行跳过，避免异常行占用索引内存。 */
const MAX_LINE_BYTES = 32 * 1024;

export interface LogIndexScanResult {
  path: string;
  location: WorkerLogLocation;
  indexed: number;
  skipped: number;
  bytesRead: number;
  /** false 表示达到单次读取上限，下一次扫描继续。 */
  complete: boolean;
}

export interface LogIndexScanSummary {
  available: boolean;
  files: number;
  indexed: number;
  skipped: number;
  errors: number;
}

export interface LogTaskSummary {
  companyDigest: string;
  project: string;
  taskShortId: string;
  attempts: number;
  lines: number;
  bytes: number;
  firstTs: string;
  lastTs: string;
}

export interface LogAttemptSummary {
  companyDigest: string;
  project: string;
  taskShortId: string;
  attempt: string;
  lines: number;
  bytes: number;
  firstTs: string;
  lastTs: string;
  path: string;
}

export interface LogLineQuery {
  companyDigest?: string;
  project?: string;
  taskShortId: string;
  attempt?: string;
  levels?: readonly WorkerLogLevel[];
  fromTs?: string;
  toTs?: string;
  fromOffset?: number;
  limit?: number;
}

export interface LogIndexStats {
  lines: number;
  files: number;
  bytes: number;
}

export interface LogIndexStore {
  /** 从上次索引位置起增量索引一个 worker.jsonl；幂等，可重复调用。 */
  indexFile(input: {
    path: string;
    location: WorkerLogLocation;
    maxBytesPerRun?: number;
  }): Promise<LogIndexScanResult>;
  /** 增量扫描 /logs 目录下所有 worker.jsonl。 */
  scan(input: { logsRoot: string; maxBytesPerRun?: number }): Promise<LogIndexScanSummary>;
  stats(): LogIndexStats;
  /** 控制台左树：项目 + 任务汇总。 */
  tasks(): readonly LogTaskSummary[];
  attempts(input: { taskShortId: string }): readonly LogAttemptSummary[];
  queryLines(input: LogLineQuery): readonly WorkerLogIndexRow[];
  /** 已索引到的文件字节末尾（仅完整行）。 */
  fileEnd(input: { path: string }): number;
  removePath(input: { path: string }): void;
  clear(): void;
}

export function createLogIndexStore(database: GatewayDatabase): LogIndexStore {
  function fileEnd({ path }: { path: string }): number {
    const row = database.queryOne('SELECT MAX("offset" + size) AS end FROM logs_index WHERE path = ?', path);
    const value = row?.end;
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  async function indexFile(input: {
    path: string;
    location: WorkerLogLocation;
    maxBytesPerRun?: number;
  }): Promise<LogIndexScanResult> {
    const { path } = input;
    if (!isAbsolute(path) || !path.endsWith(`${sep}worker.jsonl`)) {
      throw logPipelineError("gateway_logs_path_invalid", "索引目标必须是绝对路径下的 worker.jsonl");
    }
    validateWorkerLogLocation(input.location);
    const empty: LogIndexScanResult = {
      path,
      location: input.location,
      indexed: 0,
      skipped: 0,
      bytesRead: 0,
      complete: true,
    };
    let size: number;
    try {
      const info = await stat(path);
      if (!info.isFile()) return empty;
      size = info.size;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return empty;
      throw error;
    }
    let indexedThrough = fileEnd({ path });
    if (size < indexedThrough) {
      // 文件被截断或轮转：旧索引失效，整文件重建，避免返回不存在的偏移。
      database.execute("DELETE FROM logs_index WHERE path = ?", path);
      indexedThrough = 0;
    }
    if (size <= indexedThrough) return { ...empty, complete: true };

    const limit = Math.max(1, Math.floor(input.maxBytesPerRun ?? DEFAULT_MAX_BYTES_PER_RUN));
    const length = Math.min(limit, size - indexedThrough);
    const buffer = await readRange(path, indexedThrough, length);
    if (buffer.length === 0) return empty;

    let cursor = 0;
    let indexed = 0;
    let skipped = 0;
    let lastCompleteEnd = indexedThrough;
    const timestamp = new Date().toISOString();
    const rows: WorkerLogIndexRow[] = [];
    while (cursor < buffer.length) {
      const newline = buffer.indexOf(0x0a, cursor);
      if (newline === -1) break;
      const lineSize = newline + 1 - cursor;
      const lineOffset = indexedThrough + cursor;
      if (lineSize > MAX_LINE_BYTES) {
        skipped += 1;
        cursor = newline + 1;
        lastCompleteEnd = lineOffset + lineSize;
        continue;
      }
      const text = buffer.subarray(cursor, newline).toString("utf8");
      let record = null;
      try {
        record = parseWorkerLogRecord(JSON.parse(text));
      } catch {
        record = null;
      }
      cursor = newline + 1;
      lastCompleteEnd = lineOffset + lineSize;
      if (!record) {
        skipped += 1;
        continue;
      }
      rows.push({
        id: deriveLogLineId({ path, offset: lineOffset, seq: record.seq }),
        companyDigest: input.location.companyDigest,
        project: input.location.project,
        taskShortId: input.location.taskShortId,
        attempt: input.location.attempt,
        level: record.level,
        ts: record.ts,
        seq: record.seq,
        offset: lineOffset,
        size: lineSize,
        path,
        redacted: record.redacted === true,
      });
      indexed += 1;
    }

    if (rows.length > 0) {
      database.transaction(() => {
        for (const row of rows) {
          database.execute(`
            INSERT OR IGNORE INTO logs_index (
              id, company_digest, project, task_short_id, attempt, level, ts, seq,
              "offset", size, path, redacted, indexed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          row.id,
          row.companyDigest,
          row.project,
          row.taskShortId,
          row.attempt,
          row.level,
          row.ts,
          row.seq,
          row.offset,
          row.size,
          row.path,
          row.redacted ? 1 : 0,
          timestamp,
          );
        }
      });
    }
    return {
      path,
      location: input.location,
      indexed,
      skipped,
      bytesRead: cursor,
      complete: indexedThrough + cursor >= size || lastCompleteEnd >= size,
    };
  }

  return {
    indexFile,
    async scan({ logsRoot, maxBytesPerRun }) {
      if (!isAbsolute(logsRoot)) {
        throw logPipelineError("gateway_logs_path_invalid", "日志根目录必须是绝对路径");
      }
      try {
        const info = await stat(logsRoot);
        if (!info.isDirectory()) return { available: false, files: 0, indexed: 0, skipped: 0, errors: 0 };
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return { available: false, files: 0, indexed: 0, skipped: 0, errors: 0 };
        }
        throw error;
      }
      const files = await listWorkerLogFiles(logsRoot);
      let indexed = 0;
      let skipped = 0;
      let errors = 0;
      for (const file of files) {
        const segments = relative(logsRoot, file).split(sep);
        if (segments.length !== 5 || segments[4] !== "worker.jsonl") {
          errors += 1;
          continue;
        }
        const [companyDigest, project, taskShortId, attempt] = segments as [string, string, string, string];
        try {
          const result = await indexFile({
            path: file,
            location: { companyDigest, project, taskShortId, attempt },
            ...(maxBytesPerRun === undefined ? {} : { maxBytesPerRun }),
          });
          indexed += result.indexed;
          skipped += result.skipped;
        } catch {
          errors += 1;
        }
      }
      return { available: true, files: files.length, indexed, skipped, errors };
    },
    stats() {
      const row = database.queryOne(`
        SELECT COUNT(*) AS lines, COUNT(DISTINCT path) AS files, COALESCE(SUM(size), 0) AS bytes
        FROM logs_index
      `);
      return {
        lines: Number(row?.lines ?? 0),
        files: Number(row?.files ?? 0),
        bytes: Number(row?.bytes ?? 0),
      };
    },
    tasks() {
      return database.queryAll(`
        SELECT company_digest, project, task_short_id,
          COUNT(DISTINCT attempt) AS attempts, COUNT(*) AS lines,
          COALESCE(SUM(size), 0) AS bytes,
          MIN(ts) AS first_ts, MAX(ts) AS last_ts
        FROM logs_index
        GROUP BY company_digest, project, task_short_id
        ORDER BY last_ts DESC, task_short_id ASC
      `).map((row) => ({
        companyDigest: String(row.company_digest),
        project: String(row.project),
        taskShortId: String(row.task_short_id),
        attempts: Number(row.attempts),
        lines: Number(row.lines),
        bytes: Number(row.bytes),
        firstTs: String(row.first_ts),
        lastTs: String(row.last_ts),
      }));
    },
    attempts({ taskShortId }) {
      return database.queryAll(`
        SELECT company_digest, project, task_short_id, attempt,
          COUNT(*) AS lines, COALESCE(SUM(size), 0) AS bytes,
          MIN(ts) AS first_ts, MAX(ts) AS last_ts, MIN(path) AS path
        FROM logs_index
        WHERE task_short_id = ?
        GROUP BY company_digest, project, task_short_id, attempt
        ORDER BY last_ts DESC, attempt ASC
      `, taskShortId).map((row) => ({
        companyDigest: String(row.company_digest),
        project: String(row.project),
        taskShortId: String(row.task_short_id),
        attempt: String(row.attempt),
        lines: Number(row.lines),
        bytes: Number(row.bytes),
        firstTs: String(row.first_ts),
        lastTs: String(row.last_ts),
        path: String(row.path),
      }));
    },
    queryLines(input) {
      const clauses = ["task_short_id = ?"];
      const params: (string | number)[] = [input.taskShortId];
      if (input.companyDigest) {
        clauses.push("company_digest = ?");
        params.push(input.companyDigest);
      }
      if (input.project) {
        clauses.push("project = ?");
        params.push(input.project);
      }
      if (input.attempt) {
        clauses.push("attempt = ?");
        params.push(input.attempt);
      }
      if (input.levels && input.levels.length > 0) {
        clauses.push(`level IN (${input.levels.map(() => "?").join(", ")})`);
        params.push(...input.levels);
      }
      if (input.fromTs) {
        clauses.push("ts >= ?");
        params.push(input.fromTs);
      }
      if (input.toTs) {
        clauses.push("ts <= ?");
        params.push(input.toTs);
      }
      if (input.fromOffset !== undefined) {
        clauses.push('"offset" >= ?');
        params.push(input.fromOffset);
      }
      const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 500)), 2_000);
      params.push(limit);
      return database.queryAll(`
        SELECT id, company_digest, project, task_short_id, attempt, level, ts, seq,
          "offset", size, path, redacted
        FROM logs_index
        WHERE ${clauses.join(" AND ")}
        ORDER BY "offset" ASC, id ASC
        LIMIT ?
      `, ...params).map(logIndexRowFromDatabase);
    },
    fileEnd,
    removePath({ path }) {
      database.execute("DELETE FROM logs_index WHERE path = ?", path);
    },
    clear() {
      database.execute("DELETE FROM logs_index");
    },
  };
}

function logIndexRowFromDatabase(row: Record<string, unknown>): WorkerLogIndexRow {
  return {
    id: String(row.id),
    companyDigest: String(row.company_digest),
    project: String(row.project),
    taskShortId: String(row.task_short_id),
    attempt: String(row.attempt),
    level: String(row.level) as WorkerLogLevel,
    ts: String(row.ts),
    seq: Number(row.seq),
    offset: Number(row.offset),
    size: Number(row.size),
    path: String(row.path),
    redacted: Number(row.redacted) === 1,
  };
}

async function readRange(path: string, start: number, length: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function listWorkerLogFiles(root: string, depth = 0): Promise<string[]> {
  if (depth > 5) return [];
  const found: string[] = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const fullPath = join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...await listWorkerLogFiles(fullPath, depth + 1));
      continue;
    }
    if (entry.isFile() && entry.name === "worker.jsonl") found.push(fullPath);
  }
  return found;
}
