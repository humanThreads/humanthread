import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireWorkerTaskLock } from "./worker-task-lock";

async function owner(path: string) {
  const revisions = (await readdir(path)).filter((name) => /^revision-\d+\.json$/u.test(name)).sort();
  return JSON.parse(await readFile(join(path, revisions.at(-1) ?? "owner.json"), "utf8"));
}

describe("Worker 工作区锁", () => {
  it("迟到旧版本文件不能覆盖已经接管的所有权", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-")); let now = 0;
    try {
      const path = join(root, ".humanthread.lock");
      const first = await acquireWorkerTaskLock(path, "old", () => now);
      const old = await readFile(join(path, "revision-0000000000000001.json"), "utf8");
      now = 121_000;
      const second = await acquireWorkerTaskLock(path, "new", () => now);
      await writeFile(join(path, "revision-0000000000000000.json"), old);
      await expect(first.renew?.()).rejects.toMatchObject({ code: "stale_lease" });
      await first();
      expect((await owner(path)).owner).toBe("new");
      await second();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("有效平台心跳续期后不能由其他执行接管", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-"));
    let now = 0;
    try {
      const path = join(root, ".humanthread.lock");
      const first = await acquireWorkerTaskLock(path, "old", () => now);
      now = 100_000; await first.renew?.();
      now = 150_000;
      await expect(acquireWorkerTaskLock(path, "new", () => now)).rejects.toMatchObject({ code: "task_workspace_locked" });
      expect((await owner(path)).expiresAt).toBe(220_000);
      await first();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("旧owner不能续期或删除已经接管的新owner锁", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-"));
    let now = 0;
    try {
      const path = join(root, ".humanthread.lock");
      const first = await acquireWorkerTaskLock(path, "old", () => now);
      now = 121_000;
      const second = await acquireWorkerTaskLock(path, "new", () => now);
      const renewal = await first.renew?.().catch((error: unknown) => error);
      await first();
      expect((await owner(path)).owner).toBe("new");
      expect(renewal).toMatchObject({ code: "stale_lease" });
      await second();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("平台确认进程仍有效且无人接管时允许过期锁续期", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-")); let now = 0;
    try {
      const path = join(root, ".humanthread.lock"); const first = await acquireWorkerTaskLock(path, "same", () => now);
      now = 150_000; await first.renew?.();
      expect((await owner(path)).expiresAt).toBe(270_000);
      await first();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("相同Agent身份的新锁也不能被旧清理删除", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-"));
    let now = 0;
    try {
      const path = join(root, ".humanthread.lock");
      const first = await acquireWorkerTaskLock(path, "same", () => now);
      now = 121_000;
      const second = await acquireWorkerTaskLock(path, "same", () => now);
      await first();
      expect((await owner(path)).owner).toBe("same");
      await second();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("并发接管过期锁时只有一个执行成功", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-lock-"));
    try {
      const path = join(root, ".humanthread.lock");
      await acquireWorkerTaskLock(path, "old", () => 0);
      const results = await Promise.allSettled([acquireWorkerTaskLock(path, "a", () => 121_000), acquireWorkerTaskLock(path, "b", () => 121_000)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const winner = results.find((result) => result.status === "fulfilled");
      if (winner?.status === "fulfilled") await winner.value();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
