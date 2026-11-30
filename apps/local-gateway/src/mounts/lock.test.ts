import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createFileMountLockStore,
  createMemoryMountLockStore,
  createMountLockManager,
} from "./lock";
import { isMountError } from "./types";

const ref = { projectSlug: "ht-demo", mountName: "main" } as const;

function createClock(start = "2026-11-04T00:00:00.000Z") {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    advance: (milliseconds: number) => {
      current += milliseconds;
    },
  };
}

async function expectMountError(operation: Promise<unknown>, code: string): Promise<void> {
  const error = await operation.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(isMountError(error, code)).toBe(true);
  expect((error as Error).message).toMatch(/[\u4e00-\u9fff]/u);
}

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("项目挂载点单写锁与 fencing", () => {
  it("单写：同一挂载点的第二个写入者被拒绝", async () => {
    const store = createMemoryMountLockStore();
    const clock = createClock();
    const locks = createMountLockManager({ store, now: clock.now });
    const first = await locks.acquire({ ...ref, owner: "worker-a" });
    expect(first).toMatchObject({ mountKey: "ht-demo/main", owner: "worker-a", epoch: 1 });
    expect(Date.parse(first.expiresAt)).toBeGreaterThan(Date.parse("2026-11-04T00:00:00.000Z"));

    await expectMountError(locks.acquire({ ...ref, owner: "worker-b" }), "mount_write_lock_conflict");
    await expect(locks.inspect(ref)).resolves.toMatchObject({
      mountKey: "ht-demo/main",
      owner: "worker-a",
      epoch: 1,
      released: false,
      active: true,
    });
  });

  it("并发获取时仅一个写入者成功", async () => {
    const locks = createMountLockManager({ store: createMemoryMountLockStore() });
    const results = await Promise.allSettled([
      locks.acquire({ ...ref, owner: "worker-a" }),
      locks.acquire({ ...ref, owner: "worker-b" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" && isMountError(rejected.reason, "mount_write_lock_conflict")).toBe(true);
  });

  it("释放后由下一个写入者以更高 epoch 接管", async () => {
    const locks = createMountLockManager({ store: createMemoryMountLockStore() });
    const first = await locks.acquire({ ...ref, owner: "worker-a" });
    await first.release();
    await expect(locks.inspect(ref)).resolves.toMatchObject({ released: true, epoch: 1, active: false });
    await expectMountError(first.renew(), "mount_write_lock_not_held");
    await expectMountError(first.release(), "mount_write_lock_not_held");

    const second = await locks.acquire({ ...ref, owner: "worker-b" });
    expect(second.epoch).toBe(2);
    await expect(locks.inspect(ref)).resolves.toMatchObject({ owner: "worker-b", epoch: 2, active: true });
    await second.release();
  });

  it("renew 延长租约，原过期点之后、新过期点之前仍拒绝其他写入者", async () => {
    const clock = createClock();
    const locks = createMountLockManager({ store: createMemoryMountLockStore(), now: clock.now });
    const lease = await locks.acquire({ ...ref, owner: "worker-a", ttlMs: 1_000 });
    expect(lease.expiresAt).toBe("2026-11-04T00:00:01.000Z");
    clock.advance(800);
    const renewed = await lease.renew();
    expect(renewed.expiresAt).toBe("2026-11-04T00:00:01.800Z");
    expect(renewed.epoch).toBe(lease.epoch);
    clock.advance(500);
    await expectMountError(locks.acquire({ ...ref, owner: "worker-b" }), "mount_write_lock_conflict");
    clock.advance(600);
    expect((await locks.acquire({ ...ref, owner: "worker-b" })).epoch).toBe(2);
  });

  it("租约过期后允许接管，且 epoch 单调递增", async () => {
    const clock = createClock();
    const locks = createMountLockManager({ store: createMemoryMountLockStore(), now: clock.now });
    const first = await locks.acquire({ ...ref, owner: "worker-a", ttlMs: 1_000 });
    clock.advance(1_001);
    await expect(locks.inspect(ref)).resolves.toMatchObject({ active: false, owner: "worker-a" });
    const second = await locks.acquire({ ...ref, owner: "worker-b" });
    expect(second.epoch).toBe(first.epoch + 1);
    await expectMountError(first.renew(), "stale_fencing");
    await second.release();
  });

  it("stale fencing：陈旧 epoch 的续约、释放与获取均被拒绝", async () => {
    const locks = createMountLockManager({ store: createMemoryMountLockStore() });
    const lease = await locks.acquire({ ...ref, owner: "worker-a", fencingEpoch: 5 });
    expect(lease.epoch).toBe(5);
    await expectMountError(locks.renew({ ...ref, owner: "worker-a", epoch: 4 }), "stale_fencing");
    await expectMountError(locks.release({ ...ref, owner: "worker-a", epoch: 4 }), "stale_fencing");
    await lease.release();
    await expectMountError(locks.acquire({ ...ref, owner: "worker-b", fencingEpoch: 5 }), "stale_fencing");
    const next = await locks.acquire({ ...ref, owner: "worker-b" });
    expect(next.epoch).toBe(6);
    await next.release();
  });

  it("拒绝非法 fencing epoch 与空写入者", async () => {
    const locks = createMountLockManager({ store: createMemoryMountLockStore() });
    for (const fencingEpoch of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectMountError(locks.acquire({ ...ref, owner: "worker-a", fencingEpoch }), "invalid_fencing_epoch");
    }
    await expectMountError(locks.acquire({ ...ref, owner: " " }), "invalid_mount_lock_owner");
    await expectMountError(locks.acquire({ ...ref, owner: "" }), "invalid_mount_lock_owner");
  });

  it("进程重启后从内存存储恢复锁与 epoch", async () => {
    const store = createMemoryMountLockStore();
    const clock = createClock();
    const first = createMountLockManager({ store, now: clock.now });
    await first.acquire({ ...ref, owner: "worker-a", ttlMs: 1_000 });
    const restarted = createMountLockManager({ store, now: clock.now });
    await expectMountError(restarted.acquire({ ...ref, owner: "worker-b" }), "mount_write_lock_conflict");
    clock.advance(1_001);
    expect((await restarted.acquire({ ...ref, owner: "worker-b" })).epoch).toBe(2);
    await expect(first.inspect(ref)).resolves.toMatchObject({ owner: "worker-b", epoch: 2, active: true });
  });

  it("进程重启后从文件存储恢复锁与 epoch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "humanthread-mount-lock-"));
    directories.push(directory);
    const clock = createClock();
    const first = createMountLockManager({ store: createFileMountLockStore({ directory }), now: clock.now });
    const lease = await first.acquire({ ...ref, owner: "worker-a", ttlMs: 1_000 });
    const files = await readdir(directory);
    expect(files).toHaveLength(1);

    const restarted = createMountLockManager({ store: createFileMountLockStore({ directory }), now: clock.now });
    await expectMountError(restarted.acquire({ ...ref, owner: "worker-b" }), "mount_write_lock_conflict");
    clock.advance(1_001);
    const takeover = await restarted.acquire({ ...ref, owner: "worker-b" });
    expect(takeover.epoch).toBe(2);
    await expectMountError(lease.renew(), "stale_fencing");

    const afterRestart = createMountLockManager({ store: createFileMountLockStore({ directory }), now: clock.now });
    await expect(afterRestart.inspect(ref)).resolves.toMatchObject({ owner: "worker-b", epoch: 2, active: true });
    await takeover.release();
    await expect(afterRestart.inspect(ref)).resolves.toMatchObject({ released: true, epoch: 2, active: false });
  });

  it("拒绝损坏的锁存储文件", async () => {
    const directory = await mkdtemp(join(tmpdir(), "humanthread-mount-lock-"));
    directories.push(directory);
    const store = createFileMountLockStore({ directory });
    const clock = createClock();
    const locks = createMountLockManager({ store, now: clock.now });
    await locks.acquire({ ...ref, owner: "worker-a" });
    const [file] = await readdir(directory);
    expect(file).toBeDefined();
    await writeFile(join(directory, file as string), "not-json", "utf8");
    const restarted = createMountLockManager({ store: createFileMountLockStore({ directory }), now: clock.now });
    await expectMountError(restarted.acquire({ ...ref, owner: "worker-b" }), "mount_lock_store_corrupt");
  });

  it("未持有锁的释放与续约被拒绝", async () => {
    const locks = createMountLockManager({ store: createMemoryMountLockStore() });
    await expectMountError(locks.renew({ ...ref, owner: "worker-a", epoch: 1 }), "mount_lock_not_found");
    await expectMountError(locks.release({ ...ref, owner: "worker-a", epoch: 1 }), "mount_lock_not_found");
  });
});
