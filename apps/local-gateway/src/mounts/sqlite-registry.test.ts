import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createMemoryMountLockStore, createMountLockManager } from "./lock";
import { createSqliteMountRegistry } from "./sqlite-registry";
import { isMountError } from "./types";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createBench() {
  const root = await mkdtemp(join(tmpdir(), "gateway-mounts-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
  const lockManager = createMountLockManager({ store: createMemoryMountLockStore() });
  const registry = createSqliteMountRegistry({
    database,
    lockManager,
    scope: { companyId: "company_test", haGroupId: "a".repeat(32) },
  });
  return { database, registry, lockManager };
}

describe("persistent project mount registry", () => {
  it("creates and lists mounts for one project only", async () => {
    const { database, registry } = await createBench();
    registry.create({ projectSlug: "ht-demo", backend: "pvc", writable: true });
    registry.create({ projectSlug: "ht-demo", mountName: "assets", backend: "pvc", writable: false });
    registry.create({ projectSlug: "ht-other", backend: "pvc" });

    expect(registry.list({ projectSlug: "ht-demo" }).map((mount) => mount.targetPath)).toEqual([
      "/projects/ht-demo/assets",
      "/projects/ht-demo/main",
    ]);
    expect(registry.list({ projectSlug: "ht-other" })).toHaveLength(1);
    database.close();
  });

  it("persists records across registry instances", async () => {
    const { database, registry, lockManager } = await createBench();
    registry.create({ projectSlug: "ht-demo", backend: "pvc", capacityBytes: 1024 });
    const reopened = createSqliteMountRegistry({
      database,
      lockManager,
      scope: { companyId: "company_test", haGroupId: "a".repeat(32) },
    });
    expect(reopened.get({ projectSlug: "ht-demo" })).toMatchObject({
      mountName: "main",
      backend: "pvc",
      capacityBytes: 1024,
    });
    database.close();
  });

  it("rejects duplicate mount names in the same project", async () => {
    const { database, registry } = await createBench();
    registry.create({ projectSlug: "ht-demo", backend: "pvc" });
    try {
      registry.create({ projectSlug: "ht-demo", backend: "pvc" });
      throw new Error("expected duplicate");
    } catch (error) {
      expect(isMountError(error, "mount_already_exists")).toBe(true);
    }
    database.close();
  });

  it("removes a mount only after the active writer check", async () => {
    const { database, registry, lockManager } = await createBench();
    registry.create({ projectSlug: "ht-demo", backend: "pvc" });
    const lease = await lockManager.acquire({
      projectSlug: "ht-demo",
      mountName: "main",
      owner: "worker-1",
      ttlMs: 60_000,
      fencingEpoch: 1,
    });
    await expect(registry.remove({ projectSlug: "ht-demo" })).rejects.toMatchObject({
      code: "mount_migration_blocked",
    });
    await lease.release();
    await registry.remove({ projectSlug: "ht-demo" });
    expect(registry.get({ projectSlug: "ht-demo" })).toBeNull();
    database.close();
  });
});
