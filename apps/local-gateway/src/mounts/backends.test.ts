import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createLocalFsBackendAdapter,
  createMaterializedMinioBackendAdapter,
  createMountBackendAdapter,
  resolveMountBackend,
  type MountStatFs,
} from "./backends";
import { isMountError, normalizeMountSpec, type MountSpec } from "./types";

const fakeStatfs = async (): Promise<MountStatFs> => ({ bsize: 4_096, blocks: 1_000, bfree: 400, bavail: 250 });

function expectMountError(operation: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(isMountError(thrown, code)).toBe(true);
  expect((thrown as Error).message).toMatch(/[\u4e00-\u9fff]/u);
}

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

describe("挂载点后端适配器", () => {
  it("本地文件系统适配器完成 prepare/health/stat/cleanup 生命周期", async () => {
    const root = await temporaryDirectory("humanthread-mount-local-fs-");
    const adapter = createLocalFsBackendAdapter({ root, statfs: fakeStatfs });
    const spec = normalizeMountSpec({ projectSlug: "ht-demo", backend: "pvc", writable: true });
    expect(adapter.kind).toBe("local-fs");

    await expect(adapter.health(spec)).resolves.toEqual({ ok: true, reachable: false });
    await expect(adapter.prepare(spec)).resolves.toEqual({ ok: true, targetPath: "/projects/ht-demo/main" });
    expect((await stat(join(root, "projects", "ht-demo", "main"))).isDirectory()).toBe(true);
    await expect(adapter.health(spec)).resolves.toEqual({ ok: true, reachable: true });
    await expect(adapter.stat(spec)).resolves.toEqual({
      ok: true,
      capacity: { totalBytes: 4_096_000, availableBytes: 1_024_000, usedBytes: 2_457_600 },
    });
    await expect(adapter.cleanup(spec)).resolves.toEqual({ ok: true });
    await expect(adapter.health(spec)).resolves.toEqual({ ok: true, reachable: false });
    await expect(adapter.cleanup(spec)).resolves.toEqual({ ok: true });
  });

  it("本地适配器把 prepare/stat 失败归一为稳定错误码", async () => {
    const blockedRoot = join(await temporaryDirectory("humanthread-mount-local-fs-"), "blocked");
    await writeFile(blockedRoot, "not-a-directory", "utf8");
    const spec = normalizeMountSpec({ projectSlug: "ht-demo", backend: "pvc" });
    const prepareFailure = await createLocalFsBackendAdapter({ root: blockedRoot }).prepare(spec);
    expect(prepareFailure).toMatchObject({ ok: false, code: "mount_backend_prepare_failed" });

    const root = await temporaryDirectory("humanthread-mount-local-fs-");
    const statFailure = await createLocalFsBackendAdapter({
      root,
      statfs: async () => {
        throw new Error("statfs failed");
      },
    }).stat(spec);
    expect(statFailure).toMatchObject({ ok: false, code: "mount_backend_stat_failed" });
  });

  it("本地适配器拒绝任何目标路径穿越", async () => {
    const root = await temporaryDirectory("humanthread-mount-local-fs-");
    const adapter = createLocalFsBackendAdapter({ root });
    const escaped = {
      ...normalizeMountSpec({ projectSlug: "ht-demo", backend: "pvc" }),
      targetPath: "/projects/../etc",
    } satisfies MountSpec;
    await expect(adapter.prepare(escaped)).resolves.toMatchObject({ ok: false, code: "mount_path_escape" });
    await expect(adapter.stat(escaped)).resolves.toMatchObject({ ok: false, code: "mount_path_escape" });
    await expect(adapter.health(escaped)).resolves.toMatchObject({ ok: false, code: "mount_path_escape" });
    await expect(adapter.cleanup(escaped)).resolves.toMatchObject({ ok: false, code: "mount_path_escape" });
  });

  it("NFS/WebDAV/PVC/MinIO-CSI 真实驱动未接入时统一返回 adapter_not_configured", async () => {
    const spec = normalizeMountSpec({ projectSlug: "ht-demo", backend: "pvc" });
    for (const backend of ["nfs", "webdav", "pvc", "minio-csi"] as const) {
      const adapter = createMountBackendAdapter(backend);
      expect(adapter.kind).toBe(backend);
      await expect(adapter.prepare(spec)).resolves.toMatchObject({ ok: false, code: "adapter_not_configured" });
      await expect(adapter.health(spec)).resolves.toMatchObject({ ok: false, code: "adapter_not_configured" });
      await expect(adapter.stat(spec)).resolves.toMatchObject({ ok: false, code: "adapter_not_configured" });
      await expect(adapter.cleanup(spec)).resolves.toMatchObject({ ok: false, code: "adapter_not_configured" });
    }
  });

  it("MinIO 直挂被拒绝：必须 CSI 物化或缓存后以 POSIX 挂载", () => {
    expect(resolveMountBackend({ backend: "nfs" })).toBe("nfs");
    expect(resolveMountBackend({ backend: "webdav" })).toBe("webdav");
    expect(resolveMountBackend({ backend: "pvc" })).toBe("pvc");
    expectMountError(() => resolveMountBackend({ backend: "minio" }), "object_storage_requires_materialization");
    expectMountError(() => resolveMountBackend({ backend: "s3" }), "object_storage_requires_materialization");
    expectMountError(() => resolveMountBackend({ backend: "minio-csi" }), "object_storage_requires_materialization");
    expectMountError(() => resolveMountBackend({ backend: "ftp" }), "invalid_mount_backend");
    expect(
      resolveMountBackend({ backend: "minio-csi", materialization: { kind: "csi", volumePath: "/mnt/minio" } }),
    ).toBe("minio-csi");
    expect(
      resolveMountBackend({ backend: "minio-csi", materialization: { kind: "cache", volumePath: "/var/cache/minio" } }),
    ).toBe("minio-csi");
  });

  it("MinIO 物化适配器只在 CSI/缓存卷上提供 POSIX 能力", async () => {
    const volumePath = await temporaryDirectory("humanthread-mount-minio-");
    const adapter = createMaterializedMinioBackendAdapter({
      materialization: { kind: "csi", volumePath },
      statfs: fakeStatfs,
    });
    const spec = normalizeMountSpec({ projectSlug: "ht-demo", mountName: "artifacts", backend: "minio-csi" });
    expect(adapter.kind).toBe("minio-csi");
    await expect(adapter.prepare(spec)).resolves.toEqual({ ok: true, targetPath: "/projects/ht-demo/artifacts" });
    await expect(adapter.health(spec)).resolves.toEqual({ ok: true, reachable: true });
    await expect(adapter.stat(spec)).resolves.toMatchObject({ ok: true });

    expectMountError(() => createMaterializedMinioBackendAdapter({}), "object_storage_requires_materialization");
    expectMountError(
      () => createMaterializedMinioBackendAdapter({ materialization: { kind: "csi", volumePath: "  " } }),
      "object_storage_requires_materialization",
    );
  });

  it("MinIO 物化卷必须使用绝对 volumePath", () => {
    expectMountError(
      () => createMaterializedMinioBackendAdapter({ materialization: { kind: "cache", volumePath: "relative/cache" } }),
      "object_storage_requires_materialization",
    );
    expectMountError(
      () => resolveMountBackend({ backend: "minio-csi", materialization: { kind: "csi", volumePath: "./relative" } }),
      "object_storage_requires_materialization",
    );
  });
});
