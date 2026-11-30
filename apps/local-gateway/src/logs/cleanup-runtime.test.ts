import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createLogIndexStore } from "./index-store";
import { createLogCleanupRuntime } from "./cleanup-runtime";
import { DEFAULT_CLEANUP_POLICY } from "./cleanup";

/**
 * 清理运行时。
 *
 * 背景：`logs/cleanup.ts` 已实现策略/预演/执行/审计并通过单测，但没有任何运行时引用，
 * SQLite 里也没有清理表，控制台只能显示「运行时调度未接入」。这里把策略、预演、
 * 执行与审计接到真实索引和文件系统上，并保证运行中 Attempt 永不进入候选。
 */

const roots: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const COMPANY = "a".repeat(32);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-cleanup-"));
  roots.push(root);
  const logsRoot = join(root, "logs");
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  const index = createLogIndexStore(database);
  const runtime = createLogCleanupRuntime({ database, index, logsRoot });

  const writeAttempt = async (input: {
    project: string;
    task: string;
    attempt: string;
    lines: number;
    endedAt: string;
    state?: "running" | "completed" | "failed";
  }) => {
    const dir = join(logsRoot, COMPANY, input.project, input.task, input.attempt);
    await mkdir(dir, { recursive: true });
    const body = Array.from({ length: input.lines }, (_, index) => JSON.stringify({
      ts: input.endedAt,
      level: "info",
      stream: "stdout",
      message: `line ${index}`,
    })).join("\n") + "\n";
    const path = join(dir, "worker.jsonl");
    await writeFile(path, body, "utf8");
    runtime.recordAttempt({
      attemptKey: `${input.task}:${input.attempt}`,
      taskShortId: input.task,
      projectSlug: input.project,
      path,
      bytes: Buffer.byteLength(body),
      files: 1,
      startedAt: input.endedAt,
      endedAt: input.endedAt,
      state: input.state ?? "completed",
      archived: false,
    });
    return path;
  };

  return { database, index, runtime, logsRoot, writeAttempt };
}

describe("log cleanup runtime", () => {
  it("drops the current running attempt from the preview even if it is the oldest", async () => {
    const { runtime, writeAttempt } = await fixture();
    const runningPath = await writeAttempt({
      project: "delivery", task: "HT1", attempt: "attempt-1", lines: 2,
      endedAt: "2026-01-01T00:00:00.000Z", state: "running",
    });
    await writeAttempt({
      project: "delivery", task: "HT1", attempt: "attempt-2", lines: 2,
      endedAt: "2026-10-01T00:00:00.000Z",
    });
    const preview = runtime.preview({ now: new Date("2026-11-30T00:00:00.000Z") });
    const candidates = preview.plan.candidates.map((candidate) => candidate.path);
    expect(candidates).not.toContain(runningPath);
    expect(preview.plan.skipped).toContainEqual({ attemptKey: "HT1:attempt-1", reason: "running" });
  });

  it("previews retention and then deletes only the planned files", async () => {
    const { runtime, writeAttempt, index } = await fixture();
    await index.scan({ logsRoot: runtime.logsRoot });
    const oldPath = await writeAttempt({
      project: "delivery", task: "HT2", attempt: "attempt-1", lines: 3, endedAt: "2026-01-01T00:00:00.000Z",
    });
    await writeAttempt({
      project: "delivery", task: "HT2", attempt: "attempt-2", lines: 3, endedAt: "2026-10-20T00:00:00.000Z",
    });
    const preview = runtime.preview({ now: new Date("2026-11-30T00:00:00.000Z") });
    expect(preview.plan.candidates.map((candidate) => candidate.path)).toContain(oldPath);
    expect(preview.plan.plannedBytes).toBeGreaterThan(0);

    // 清理窗口默认 02:00–04:00（本地时区）；用本地时间构造，避免测试机时区影响。
    const executed = await runtime.execute({ cleanupId: "cleanup-1", now: new Date(2026, 10, 30, 3, 0, 0) });
    expect(executed.status).toBe("completed");
    expect(executed.deletedBytes).toBeGreaterThan(0);
    // 计划内的文件被删除，非候选文件仍在。
    await expect(rm(oldPath, { force: false })).rejects.toBeTruthy();
    const remaining = runtime.attempts().map((attempt) => attempt.attemptKey);
    expect(remaining).not.toContain("HT2:attempt-1");
  });

  it("is idempotent per cleanup id and keeps an audit record", async () => {
    const { runtime, writeAttempt } = await fixture();
    await writeAttempt({
      project: "delivery", task: "HT3", attempt: "attempt-1", lines: 1, endedAt: "2026-01-01T00:00:00.000Z",
    });
    const at = new Date(2026, 10, 30, 3, 0, 0);
    const first = await runtime.execute({ cleanupId: "cleanup-2", now: at });
    const second = await runtime.execute({ cleanupId: "cleanup-2", now: at });
    expect(second.status).toBe(first.status);
    expect(second.deletedBytes).toBe(first.deletedBytes);
    const audit = runtime.audit();
    expect(audit.filter((entry) => entry.cleanupId === "cleanup-2")).toHaveLength(1);
  });

  it("persists a custom policy and falls back to the documented default", async () => {
    const { runtime } = await fixture();
    expect(runtime.policy()).toEqual(DEFAULT_CLEANUP_POLICY);
    runtime.savePolicy({ ...DEFAULT_CLEANUP_POLICY, retentionDays: 7, keepAttemptsPerTask: 2 });
    expect(runtime.policy().retentionDays).toBe(7);
    expect(runtime.policy().keepAttemptsPerTask).toBe(2);
  });
});
