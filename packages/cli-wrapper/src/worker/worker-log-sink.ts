import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

/**
 * Worker 侧日志落盘器。
 *
 * 设计文档 §7 的链路是「Worker 直写共享存储 → 网关只读索引」，但 Worker 进程
 * 历史上只把事件报给网关，`/logs` 目录从未被写过，网关只能靠兜底落盘补数据。
 * 这里补上 Worker 侧写入：
 *
 * - 路径固定为 `/logs/<companyDigest>/<project>/<taskShortId>/<attempt>/worker.jsonl`；
 * - 公司标识用 MD5（与仓库标识规则一致），不落平台原始公司 ID；
 * - 写入前先脱敏，失败只计数降级，绝不阻断执行；
 * - 每条带 `seq` 与 `attempt`，与网关侧索引解析约定一致。
 */

export interface WorkerLogSinkScope {
  /** 平台公司 ID；只用于派生目录摘要，不写入日志内容。 */
  companyRef: string;
  projectSlug: string;
  taskShortId: string;
  attempt: string;
  logsRoot: string;
  /** 单条消息上限（字节），超长截断，避免异常行撑爆索引。 */
  maxMessageBytes?: number;
  now?: () => Date;
}

export interface WorkerLogSink {
  readonly path: string;
  /** 返回 false 表示本次写盘失败并已降级；不抛错。 */
  record(input: { level: "info" | "warn" | "error"; message: string; fields?: Record<string, unknown> }): Promise<boolean>;
  readonly failedWrites: number;
}

const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024;
// 注意：必须用对象字面量初始化。写成元组会让 rule.pattern 变成 undefined，
// replace(undefined, …) 只会把字面量 "undefined" 当搜索串，凭据会原样落盘。
const REDACTION_PATTERNS: readonly { pattern: RegExp; replace: string }[] = [
  { pattern: /Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gu, replace: "Bearer [REDACTED]" },
  {
    pattern: /(?:api[_-]?key|token|password|secret)\s*[=:]\s*[^\s,;"]{6,}/giu,
    replace: "credential=[REDACTED]",
  },
  { pattern: /sk-[A-Za-z0-9_-]{12,}/gu, replace: "[REDACTED]" },
];

/** 公司目录摘要：MD5 十六进制，与网关索引的 companyDigest 口径一致。 */
export function workerCompanyDigest(companyRef: string): string {
  return createHash("md5").update(companyRef).digest("hex");
}

export function workerLogFilePathFor(input: {
  companyRef: string;
  projectSlug: string;
  taskShortId: string;
  attempt: string;
  logsRoot: string;
}): string {
  if (!isAbsolute(input.logsRoot)) throw new Error("worker_logs_root_invalid");
  return join(
    input.logsRoot,
    workerCompanyDigest(input.companyRef),
    input.projectSlug,
    input.taskShortId,
    input.attempt,
    "worker.jsonl",
  );
}

function redact(message: string): string {
  let next = message;
  for (const rule of REDACTION_PATTERNS) next = next.replace(rule.pattern, rule.replace);
  return next;
}

export function createWorkerLogSink(input: WorkerLogSinkScope): WorkerLogSink {
  const now = input.now ?? (() => new Date());
  const maxBytes = input.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const path = workerLogFilePathFor(input);
  let seq = 0;
  let failedWrites = 0;
  let ready: Promise<void> | null = null;

  return {
    path,
    get failedWrites() {
      return failedWrites;
    },
    async record({ level, message, fields }) {
      const redacted = redact(message);
      const body = Buffer.from(redacted, "utf8");
      const applied = body.byteLength > maxBytes
        ? `${body.subarray(0, maxBytes).toString("utf8").replace(/[\uFFFD]+$/u, "")}[truncated]`
        : redacted;
      const line = JSON.stringify({
        seq,
        ts: now().toISOString(),
        level,
        stream: level === "error" ? "stderr" : "stdout",
        attempt: input.attempt,
        message: applied,
        ...(fields === undefined ? {} : { fields }),
      });
      try {
        ready ??= mkdir(dirname(path), { recursive: true, mode: 0o700 }).then(() => undefined);
        await ready;
        await appendFile(path, `${line}\n`, { mode: 0o600 });
        seq += 1;
        return true;
      } catch {
        // 连目录都建不出来时不要让 ready 缓存失败态，下次重试。
        ready = null;
        failedWrites += 1;
        return false;
      }
    },
  };
}
