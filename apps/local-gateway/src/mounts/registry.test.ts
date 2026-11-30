import { describe, expect, it } from "vitest";

import { createMemoryMountLockStore, createMountLockManager } from "./lock";
import { createMountRegistry } from "./registry";
import { isMountError } from "./types";

const ref = { projectSlug: "ht-demo", mountName: "main" } as const;

function createBench() {
  let current = Date.parse("2026-11-04T00:00:00.000Z");
  const now = () => new Date(current);
  const lockManager = createMountLockManager({ store: createMemoryMountLockStore(), now });
  const registry = createMountRegistry({ lockManager, now });
  return {
    registry,
    lockManager,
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

function expectMountErrorSync(operation: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(isMountError(thrown, code)).toBe(true);
  expect((thrown as Error).message).toMatch(/[\u4e00-\u9fff]/u);
}

describe("项目挂载点登记簿", () => {
  it("创建后按规范目标路径登记，可查询与列出", () => {
    const { registry } = createBench();
    const record = registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    expect(record).toEqual({
      projectSlug: "ht-demo",
      mountName: "main",
      backend: "nfs",
      targetPath: "/projects/ht-demo/main",
      writable: true,
      createdAt: "2026-11-04T00:00:00.000Z",
      updatedAt: "2026-11-04T00:00:00.000Z",
    });
    expect(registry.get(ref)).toEqual(record);
    expect(registry.get({ projectSlug: "ht-demo", mountName: "assets" })).toBeNull();
    expect(registry.list({ projectSlug: "ht-demo" })).toEqual([record]);
    expect(registry.list({ projectSlug: "other" })).toEqual([]);
  });

  it("同一项目可挂多个挂载点，列表按挂载点名稳定排序", () => {
    const { registry } = createBench();
    registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    registry.create({ projectSlug: "ht-demo", mountName: "assets", backend: "pvc", writable: true });
    registry.create({ projectSlug: "other", mountName: "main", backend: "webdav" });
    expect(registry.list({ projectSlug: "ht-demo" }).map((record) => record.mountName)).toEqual(["assets", "main"]);
    expect(registry.get({ projectSlug: "other", mountName: "main" })).toMatchObject({ backend: "webdav" });
  });

  it("项目 + 挂载点唯一，重复创建被拒绝", () => {
    const { registry } = createBench();
    registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    expectMountErrorSync(
      () => registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "pvc", writable: true }),
      "mount_already_exists",
    );
    expect(registry.list({ projectSlug: "ht-demo" })).toHaveLength(1);
  });

  it("创建时校验路径、后端与项目标识，MinIO 直挂被拒绝", () => {
    const { registry } = createBench();
    expectMountErrorSync(
      () => registry.create({ projectSlug: "ht-demo", backend: "nfs", targetPath: "/projects/ht-demo/assets" }),
      "mount_target_path_mismatch",
    );
    expectMountErrorSync(() => registry.create({ projectSlug: "../etc", backend: "nfs" }), "invalid_project_slug");
    expectMountErrorSync(
      () => registry.create({ projectSlug: "ht-demo", backend: "minio" }),
      "object_storage_requires_materialization",
    );
    expectMountErrorSync(() => registry.list({ projectSlug: "HT-Demo" }), "invalid_project_slug");
    expect(registry.list({ projectSlug: "ht-demo" })).toEqual([]);
  });

  it("更新可写性、容量与健康快照，并推进 updatedAt", () => {
    const { registry, advance } = createBench();
    const created = registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: false });
    advance(1_000);
    const health = { status: "healthy" as const, reason: null, checkedAt: "2026-11-04T00:00:01.000Z" };
    const updated = registry.update({ ...ref, patch: { writable: true, capacityBytes: 2_048, health } });
    expect(updated).toMatchObject({
      writable: true,
      capacityBytes: 2_048,
      health,
      createdAt: created.createdAt,
      updatedAt: "2026-11-04T00:00:01.000Z",
    });
    expect(registry.get(ref)).toEqual(updated);
    expectMountErrorSync(
      () => registry.update({ projectSlug: "ht-demo", mountName: "missing", patch: { writable: true } }),
      "mount_not_found",
    );
    expectMountErrorSync(
      () => registry.update({ ...ref, patch: { targetPath: "/projects/ht-demo/assets" } }),
      "mount_target_path_mismatch",
    );
    expectMountErrorSync(() => registry.update({ ...ref, patch: { capacityBytes: 0 } }), "invalid_mount_capacity");
  });

  it("删除挂载点后不可再查询，重复删除被拒绝", async () => {
    const { registry } = createBench();
    registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    await expect(registry.remove(ref)).resolves.toBeUndefined();
    expect(registry.get(ref)).toBeNull();
    await expectMountError(registry.remove(ref), "mount_not_found");
  });

  it("无活跃写入者时迁移检查通过", async () => {
    const { registry } = createBench();
    registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    await expect(registry.checkMigration(ref)).resolves.toMatchObject({
      ok: true,
      activeWriter: null,
      mount: { targetPath: "/projects/ht-demo/main" },
    });
    await expectMountError(registry.checkMigration({ projectSlug: "ht-demo", mountName: "assets" }), "mount_not_found");
  });

  it("有活跃写入者时迁移检查被拒绝，释放或过期后恢复", async () => {
    const { registry, lockManager, advance } = createBench();
    registry.create({ projectSlug: "ht-demo", mountName: "main", backend: "nfs", writable: true });
    const lease = await lockManager.acquire({ ...ref, owner: "worker-a", ttlMs: 1_000 });
    await expectMountError(registry.checkMigration(ref), "mount_migration_blocked");
    await expectMountError(registry.remove(ref), "mount_migration_blocked");
    expect(registry.get(ref)).not.toBeNull();

    await lease.release();
    await expect(registry.checkMigration(ref)).resolves.toMatchObject({ ok: true, activeWriter: null });

    await lockManager.acquire({ ...ref, owner: "worker-b", ttlMs: 1_000 });
    advance(1_001);
    await expect(registry.checkMigration(ref)).resolves.toMatchObject({ ok: true, activeWriter: null });
  });
});
