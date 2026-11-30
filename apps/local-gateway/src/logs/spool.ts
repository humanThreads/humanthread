import { appendFile, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { logPipelineError } from "./types";

/** Spool 事件类型：写入、容量丢弃、恢复搬运。事件本身不进索引与平台。 */
export type SpoolEventType = "spool_write" | "spool_evicted" | "spool_recovered";

export interface SpoolEvent {
  type: SpoolEventType;
  path: string;
  bytes: number;
  at: string;
}

export interface LogSpoolAppendResult {
  relativePath: string;
  bytes: number;
  spoolPath: string;
  evicted: readonly SpoolEvent[];
}

export interface LogSpoolUsage {
  bytes: number;
  files: number;
}

export interface LogSpoolDrainResult {
  moved: number;
  bytes: number;
  failed: number;
}

export interface LogSpool {
  /** 上限字节数，默认 2 GiB（/data/logs-spool）。 */
  readonly maxBytes: number;
  readonly spoolRoot: string;
  append(input: { relativePath: string; content: string }): Promise<LogSpoolAppendResult>;
  usage(): Promise<LogSpoolUsage>;
  /** 把 spool 中积压的行按相对路径搬回 /logs；目标已存在时追加，不覆盖。 */
  drain(input: { logsRoot: string }): Promise<LogSpoolDrainResult>;
  events(): Promise<readonly SpoolEvent[]>;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function validateSpoolRoot(root: string): string {
  const trimmed = typeof root === "string" ? root.trim() : "";
  if (!trimmed || !isAbsolute(trimmed)) {
    throw logPipelineError("gateway_logs_path_invalid", "Spool 根目录必须是绝对路径");
  }
  return trimmed;
}

function normalizeRelativePath(value: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || isAbsolute(trimmed)) {
    throw logPipelineError("gateway_logs_path_invalid", "Spool 相对路径必须是工作区相对路径");
  }
  const segments = trimmed.split("/");
  if (segments.length < 2) {
    throw logPipelineError("gateway_logs_path_invalid", "Spool 相对路径层级不足");
  }
  for (const segment of segments) {
    if (!SEGMENT_PATTERN.test(segment) || segment === "." || segment === "..") {
      throw logPipelineError("gateway_logs_path_invalid", "Spool 相对路径包含非法片段");
    }
  }
  return segments.join("/");
}

function validateMaxBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw logPipelineError("gateway_logs_spool_capacity_invalid", "Spool 容量上限必须是正整数");
  }
  return value;
}

/**
 * 创建 /data/logs-spool 写入器。日志先落盘再上报：/logs 不可写时调用方把内容写到这里，
 * 容量超过上限按最旧文件整体丢弃并写事件；网络/共享存储恢复后 drain 搬回 /logs。
 */
export function createLogSpool(input: {
  spoolRoot: string;
  maxBytes?: number;
  now?: () => Date;
}): LogSpool {
  const spoolRoot = validateSpoolRoot(input.spoolRoot);
  const maxBytes = validateMaxBytes(input.maxBytes ?? DEFAULT_MAX_BYTES);
  const now = input.now ?? (() => new Date());
  const pendingRoot = join(spoolRoot, "pending");
  const eventsPath = join(spoolRoot, "spool-events.jsonl");

  async function recordEvent(event: Omit<SpoolEvent, "at">): Promise<SpoolEvent> {
    const stamped: SpoolEvent = { ...event, at: now().toISOString() };
    await mkdir(spoolRoot, { recursive: true, mode: 0o700 });
    await appendFile(eventsPath, `${JSON.stringify(stamped)}\n`, { encoding: "utf8", mode: 0o600 });
    return stamped;
  }

  async function listPending(): Promise<{ relativePath: string; spoolPath: string; bytes: number; mtimeMs: number }[]> {
    const found: { relativePath: string; spoolPath: string; bytes: number; mtimeMs: number }[] = [];
    const walk = async (directory: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, prefix ? `${prefix}/${entry.name}` : entry.name);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await stat(fullPath);
        found.push({
          relativePath: prefix ? `${prefix}/${entry.name}` : entry.name,
          spoolPath: fullPath,
          bytes: info.size,
          mtimeMs: info.mtimeMs,
        });
      }
    };
    await walk(pendingRoot, "");
    return found;
  }

  async function enforceCapacity(): Promise<SpoolEvent[]> {
    const files = await listPending();
    let total = files.reduce((sum, file) => sum + file.bytes, 0);
    if (total <= maxBytes) return [];
    const evicted: SpoolEvent[] = [];
    for (const file of files.sort((left, right) => left.mtimeMs - right.mtimeMs || left.relativePath.localeCompare(right.relativePath))) {
      if (total <= maxBytes) break;
      await rm(file.spoolPath, { force: true });
      total -= file.bytes;
      evicted.push(await recordEvent({ type: "spool_evicted", path: file.relativePath, bytes: file.bytes }));
    }
    await removeEmptyDirectories(pendingRoot);
    return evicted;
  }

  async function removeEmptyDirectories(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = join(directory, entry.name);
      await removeEmptyDirectories(child);
      const remaining = await readdir(child);
      if (remaining.length === 0) await rm(child, { recursive: true, force: true });
    }
  }

  return {
    maxBytes,
    spoolRoot,
    async append({ relativePath, content }) {
      const normalized = normalizeRelativePath(relativePath);
      if (typeof content !== "string" || content.length === 0) {
        throw logPipelineError("gateway_logs_write_failed", "Spool 内容不能为空");
      }
      const spoolPath = join(pendingRoot, ...normalized.split("/"));
      await mkdir(dirname(spoolPath), { recursive: true, mode: 0o700 });
      await appendFile(spoolPath, content, { encoding: "utf8", mode: 0o600 });
      const bytes = Buffer.byteLength(content, "utf8");
      await recordEvent({ type: "spool_write", path: normalized, bytes });
      const evicted = await enforceCapacity();
      return { relativePath: normalized, bytes, spoolPath, evicted };
    },
    async usage() {
      const files = await listPending();
      return { bytes: files.reduce((sum, file) => sum + file.bytes, 0), files: files.length };
    },
    async drain({ logsRoot }) {
      if (!isAbsolute(logsRoot)) {
        throw logPipelineError("gateway_logs_path_invalid", "日志根目录必须是绝对路径");
      }
      const files = await listPending();
      let moved = 0;
      let bytes = 0;
      let failed = 0;
      for (const file of files.sort((left, right) => left.relativePath.localeCompare(right.relativePath))) {
        const target = join(logsRoot, ...file.relativePath.split("/"));
        try {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await copyFileContents(file.spoolPath, target);
          await rm(file.spoolPath, { force: true });
          moved += 1;
          bytes += file.bytes;
          await recordEvent({ type: "spool_recovered", path: file.relativePath, bytes: file.bytes });
        } catch {
          failed += 1;
        }
      }
      await removeEmptyDirectories(pendingRoot);
      return { moved, bytes, failed };
    },
    async events() {
      let content: string;
      try {
        content = await readFile(eventsPath, "utf8");
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
        throw error;
      }
      const events: SpoolEvent[] = [];
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as SpoolEvent;
          if (parsed && typeof parsed.type === "string") events.push(parsed);
        } catch {
          // 事件行损坏不阻塞读取；事件不是日志正文，无需上报。
        }
      }
      return events;
    },
  };
}

/** 分块搬运（单块 64 KiB），避免把大日志文件整体读入内存。 */
async function copyFileContents(sourcePath: string, targetPath: string): Promise<void> {
  const source = await open(sourcePath, "r");
  try {
    const target = await open(targetPath, "a", 0o600);
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        await target.write(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}
