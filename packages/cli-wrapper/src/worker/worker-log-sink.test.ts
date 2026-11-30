import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createWorkerLogSink,
  workerLogFilePathFor,
} from "./worker-log-sink";

/**
 * Worker 侧日志落盘。
 *
 * 背景：设计约定 Worker 直写 `/logs/<companyDigest>/<project>/<taskShortId>/<attempt>/worker.jsonl`，
 * 但 Worker 进程只把事件报给网关，从不落盘 —— `/logs` 目录永远没有内容，
 * 网关的日志中心只能靠网关侧兜底落盘。这里补 Worker 侧写入器：
 * 事件与结果都追加为 JSONL，写盘失败只降级不阻断执行。
 */

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-worker-log-sink-"));
  roots.push(root);
  return { logsRoot: join(root, "logs"), root };
}

const SCOPE = {
  companyRef: "company_20260525154213_2dc7ba4b",
  projectSlug: "delivery-platform",
  taskShortId: "HT100210",
  attempt: "attempt-1",
};

describe("worker log sink", () => {
  it("derives the documented /logs path with a hashed company digest", async () => {
    const { logsRoot } = await fixture();
    const path = workerLogFilePathFor({ ...SCOPE, logsRoot });
    const digest = createHash("md5").update(SCOPE.companyRef).digest("hex");
    expect(path).toBe(join(logsRoot, digest, SCOPE.projectSlug, SCOPE.taskShortId, SCOPE.attempt, "worker.jsonl"));
  });

  it("appends lifecycle events as JSONL", async () => {
    const { logsRoot } = await fixture();
    const sink = createWorkerLogSink({ ...SCOPE, logsRoot, now: () => new Date("2026-11-30T08:00:00.000Z") });
    await sink.record({ level: "info", message: "worker.assignment.claimed" });
    await sink.record({ level: "info", message: "worker.workspace.ready" });
    const body = await readFile(sink.path, "utf8");
    const lines = body.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ level: "info", message: "worker.assignment.claimed", seq: 0 });
    expect(lines[1]).toMatchObject({ seq: 1 });
    // 每条都必须带 attempt 与时间戳，网关索引按它们归类。
    for (const line of lines) {
      expect(line.attempt).toBe(SCOPE.attempt);
      expect(typeof line.ts).toBe("string");
    }
  });

  it("redacts credentials before writing", async () => {
    const { logsRoot } = await fixture();
    const sink = createWorkerLogSink({ ...SCOPE, logsRoot });
    await sink.record({ level: "error", message: "Authorization: Bearer sk-live-abcdef" });
    const body = await readFile(sink.path, "utf8");
    expect(body).not.toContain("sk-live-abcdef");
    expect(body).toContain("[REDACTED]");
  });

  it("degrades to a no-op instead of throwing when /logs is unwritable", async () => {
    const sink = createWorkerLogSink({ ...SCOPE, logsRoot: "/proc/definitely-not-writable" });
    await expect(sink.record({ level: "info", message: "still-running" })).resolves.toBe(false);
    expect(sink.failedWrites).toBeGreaterThan(0);
  });

  it("truncates an oversized message instead of writing an unbounded line", async () => {
    const { logsRoot } = await fixture();
    const sink = createWorkerLogSink({ ...SCOPE, logsRoot, maxMessageBytes: 64 });
    await sink.record({ level: "info", message: "x".repeat(500) });
    const lines = (await readFile(sink.path, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0]!)).toBeLessThanOrEqual(512);
  });
});
