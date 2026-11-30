import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareCodexSqliteState } from "./codex-sqlite-state";

const sqliteModule = "node:sqlite";
const { DatabaseSync } = await import(sqliteModule);

describe("Codex 本地 SQLite 状态", () => {
  it("运行库写入本地，停止快照后另一 Worker 恢复记忆且不回写共享活动库", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-home-"));
    let state: Awaited<ReturnType<typeof prepareCodexSqliteState>> | undefined;
    try {
      const legacy = new DatabaseSync(join(home, "memories_1.sqlite"));
      legacy.exec("CREATE TABLE memories (value TEXT); INSERT INTO memories VALUES ('原有规划');"); legacy.close();
      state = await prepareCodexSqliteState(home);
      expect(state.directory.startsWith(home)).toBe(false);
      const db = new DatabaseSync(join(state.directory, "memories_1.sqlite"));
      expect(db.prepare("SELECT value FROM memories").get().value).toBe("原有规划");
      db.exec("INSERT INTO memories VALUES ('续跑记录')"); db.close();
      await state.close();
      state = await prepareCodexSqliteState(home);
      const restored = new DatabaseSync(join(state.directory, "memories_1.sqlite"));
      expect(restored.prepare("SELECT value FROM memories ORDER BY rowid").all().map((r: { value: string }) => r.value)).toEqual(["原有规划", "续跑记录"]); restored.close();
      const original = new DatabaseSync(join(home, "memories_1.sqlite"));
      expect(original.prepare("SELECT count(*) AS count FROM memories").get().count).toBe(1); original.close();
    } finally { await state?.close(); await rm(home, { recursive: true, force: true }); }
  });

  it("旧租约被接管后不得发布快照或删除本轮恢复副本", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-stale-")); let directory = "";
    try {
      const state = await prepareCodexSqliteState(home); directory = state.directory;
      await writeFile(join(directory, "local-update"), "保留");
      const { acquireWorkerTaskLock } = await import("./worker-task-lock");
      const next = await acquireWorkerTaskLock(join(home, ".sqlite-snapshot-lock"), "next", () => Date.now() + 130_000);
      await expect(state.close()).rejects.toMatchObject({ code: "stale_lease" });
      expect(await readFile(join(directory, "local-update"), "utf8")).toBe("保留");
      expect((await readdir(join(home, "sqlite-snapshots"))).filter((n) => n.startsWith("snapshot-"))).toEqual([]);
      await next.renew?.(); await next();
    } finally { await rm(directory, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); }
  });

  it("共享快照目录不可写时释放锁并保留本地更新", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-offline-")); let directory = "";
    try {
      const state = await prepareCodexSqliteState(home); directory = state.directory;
      await rm(join(home, "sqlite-snapshots"), { recursive: true });
      await writeFile(join(home, "sqlite-snapshots"), "阻止创建目录");
      await expect(state.close()).rejects.toBeDefined();
      const { acquireWorkerTaskLock } = await import("./worker-task-lock");
      const lock = await acquireWorkerTaskLock(join(home, ".sqlite-snapshot-lock"), "next"); await lock();
      expect(await readdir(directory)).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); }
  });

  it("快照失败保留本轮本地更新，不能删除唯一恢复副本", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-save-fail-"));
    let directory = "";
    try {
      const state = await prepareCodexSqliteState(home); directory = state.directory;
      await writeFile(join(directory, "state_5.sqlite"), "待修复的唯一更新");
      await expect(state.close()).rejects.toMatchObject({ code: "provider_state_corrupt" });
      expect(await readFile(join(directory, "state_5.sqlite"), "utf8")).toBe("待修复的唯一更新");
    } finally { await rm(directory, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); }
  });

  it("拒绝损坏库并保留原始数据，不静默丢失记忆", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-bad-"));
    try {
      await writeFile(join(home, "state_5.sqlite"), "损坏库");
      await expect(prepareCodexSqliteState(home)).rejects.toMatchObject({ code: "provider_state_corrupt" });
      expect(await readFile(join(home, "state_5.sqlite"), "utf8")).toBe("损坏库");
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("同一记忆范围互斥，完成后清理本地副本并允许下一 Worker", async () => {
    const home = await mkdtemp(join(tmpdir(), "ht-memory-lock-"));
    try {
      const first = await prepareCodexSqliteState(home);
      await expect(prepareCodexSqliteState(home)).rejects.toMatchObject({ code: "task_workspace_locked" });
      await first.close(); await first.close();
      await expect(readdir(first.directory)).rejects.toMatchObject({ code: "ENOENT" });
      const second = await prepareCodexSqliteState(home); await second.close();
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});
