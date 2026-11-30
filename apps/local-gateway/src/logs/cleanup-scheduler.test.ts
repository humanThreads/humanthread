import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { DEFAULT_CLEANUP_POLICY } from "./cleanup";
import { createLogCleanupRuntime } from "./cleanup-runtime";
import { createLogCleanupScheduler } from "./cleanup-scheduler";
import { createLogIndexStore } from "./index-store";

/**
 * 清理定时调度。
 *
 * 背景：策略、预演、执行与审计都接上了，但没有任何调度器，清理只能人工触发 ——
 * 设计文档 §7.3 要求「清理窗口（02:00–04:00）」自动生效。这里锁定：
 * - 只在清理窗口内执行；
 * - 同一窗口内按 cleanupId 幂等，不会重复删除；
 * - 主节点闸门：备节点不跑清理。
 */

const roots: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-cleanup-scheduler-"));
  roots.push(root);
  const logsRoot = join(root, "logs");
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  const runtime = createLogCleanupRuntime({ database, index: createLogIndexStore(database), logsRoot });
  const old = "2026-01-01T00:00:00.000Z";
  const dir = join(logsRoot, "a".repeat(32), "delivery", "HT1", "attempt-1");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "worker.jsonl");
  await writeFile(path, '{"seq":1}\n', "utf8");
  runtime.recordAttempt({
    attemptKey: "HT1:attempt-1",
    taskShortId: "HT1",
    projectSlug: "delivery",
    path,
    bytes: 10,
    files: 1,
    startedAt: old,
    endedAt: old,
    state: "completed",
    archived: false,
  });
  runtime.savePolicy(DEFAULT_CLEANUP_POLICY);
  return { runtime, path, root };
}

describe("log cleanup scheduler", () => {
  it("runs inside the cleanup window and records one audit entry", async () => {
    const { runtime } = await fixture();
    const scheduler = createLogCleanupScheduler({
      cleanup: runtime,
      isLeader: () => true,
      now: () => new Date(2026, 10, 30, 3, 0, 0),
    });
    const result = await scheduler.runOnce();
    expect(result.status).toBe("completed");
    expect(runtime.audit()).toHaveLength(1);
  });

  it("skips outside the cleanup window instead of deleting at any hour", async () => {
    const { runtime } = await fixture();
    const scheduler = createLogCleanupScheduler({
      cleanup: runtime,
      isLeader: () => true,
      now: () => new Date(2026, 10, 30, 13, 0, 0),
    });
    const result = await scheduler.runOnce();
    expect(result.status).toBe("skipped");
    expect(runtime.audit()).toHaveLength(0);
  });

  it("never runs on a standby node", async () => {
    const { runtime } = await fixture();
    const scheduler = createLogCleanupScheduler({
      cleanup: runtime,
      isLeader: () => false,
      now: () => new Date(2026, 10, 30, 3, 0, 0),
    });
    const result = await scheduler.runOnce();
    expect(result.status).toBe("skipped");
    if (result.status === "skipped") expect(result.reason).toBe("not_leader");
    expect(runtime.audit()).toHaveLength(0);
  });

  it("uses a stable cleanup id per day so a repeated tick is idempotent", async () => {
    const { runtime } = await fixture();
    const now = () => new Date(2026, 10, 30, 3, 0, 0);
    const scheduler = createLogCleanupScheduler({ cleanup: runtime, isLeader: () => true, now });
    await scheduler.runOnce();
    await scheduler.runOnce();
    // 第二次已经没有候选，不会再产生审计条目。
    expect(runtime.audit()).toHaveLength(1);
    expect(runtime.audit()[0]?.cleanupId).toBe("auto-2026-11-30");
  });

  it("survives a cleanup failure without throwing into the timer", async () => {
    const { runtime } = await fixture();
    const scheduler = createLogCleanupScheduler({
      cleanup: { ...runtime, execute: vi.fn(async () => { throw new Error("disk_busy"); }) },
      isLeader: () => true,
      now: () => new Date(2026, 10, 30, 3, 0, 0),
    });
    const result = await scheduler.runOnce();
    expect(result.status).toBe("failed");
  });
});
