import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createHostPathBackendAdapter } from "./host-path";
import { isMountError, normalizeMountSpec, type MountSpec } from "./types";

const fakeStatfs = async () => ({ bsize: 4_096, blocks: 1_000, bfree: 400, bavail: 250 });

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      await chmod(directory, 0o700).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }),
  );
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function mountTarget(root: string, mountName = "main"): Promise<string> {
  const target = join(root, "projects", "ht-demo", mountName);
  await mkdir(target, { recursive: true, mode: 0o700 });
  return target;
}

function specFor(mountName = "main"): MountSpec {
  return normalizeMountSpec({ projectSlug: "ht-demo", mountName, backend: "nfs", writable: true });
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

function expectFailure(result: { ok: boolean }, code: string): void {
  expect(result).toMatchObject({ ok: false, code });
  const message = (result as { message?: unknown }).message;
  if (typeof message === "string") expect(message).toMatch(/[\u4e00-\u9fff]/u);
}

describe("NFS/PVC 宿主机挂载路径适配器", () => {
  it("拒绝相对 root 与不一致的 expectedMountPath 配置", () => {
    expectMountErrorSync(
      () => createHostPathBackendAdapter({ kind: "nfs", root: "relative/mount" }),
      "adapter_not_configured",
    );
    expectMountErrorSync(
      () => createHostPathBackendAdapter({ kind: "pvc", root: "/tmp", expectedMountPath: "relative" }),
      "adapter_not_configured",
    );
    expect(createHostPathBackendAdapter({ kind: "nfs", root: "/tmp" }).kind).toBe("nfs");
    expect(createHostPathBackendAdapter({ kind: "pvc", root: "/tmp" }).kind).toBe("pvc");
  });

  it("prepare 校验目标目录存在、是目录且未逃逸", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    const target = await mountTarget(root);
    const adapter = createHostPathBackendAdapter({ kind: "nfs", root, statfs: fakeStatfs });
    await expect(adapter.prepare(specFor())).resolves.toEqual({ ok: true, targetPath: "/projects/ht-demo/main" });
    await expect(adapter.stat(specFor())).resolves.toEqual({
      ok: true,
      capacity: { totalBytes: 4_096_000, availableBytes: 1_024_000, usedBytes: 2_457_600 },
    });
    await expect(adapter.health(specFor())).resolves.toEqual({ ok: true, reachable: true });
    expect(await readdir(target)).toEqual([]);

    expectFailure(await adapter.prepare(specFor("missing")), "mount_backend_prepare_failed");
    await writeFile(join(root, "projects", "ht-demo", "not-a-directory"), "file", "utf8");
    expectFailure(await adapter.prepare(specFor("not-a-directory")), "mount_backend_prepare_failed");
  });

  it("health 对缺失或非目录目标返回 reachable=false", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    const adapter = createHostPathBackendAdapter({ kind: "pvc", root, statfs: fakeStatfs });
    await expect(adapter.health(specFor())).resolves.toEqual({ ok: true, reachable: false });
    await mkdir(join(root, "projects", "ht-demo"), { recursive: true, mode: 0o700 });
    await writeFile(join(root, "projects", "ht-demo", "main"), "file", "utf8");
    await expect(adapter.health(specFor())).resolves.toEqual({ ok: true, reachable: false });
  });

  it("health 用写读删探针，只读目录返回 mount_backend_health_failed", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    const target = await mountTarget(root);
    const adapter = createHostPathBackendAdapter({ kind: "pvc", root, statfs: fakeStatfs });
    await expect(adapter.health(specFor())).resolves.toEqual({ ok: true, reachable: true });
    expect(await readdir(target)).toEqual([]);

    await chmod(target, 0o500);
    try {
      const result = await adapter.health(specFor());
      expectFailure(result, "mount_backend_health_failed");
    } finally {
      await chmod(target, 0o700);
    }
  });

  it("stat 在目标缺失或 statfs 失败时返回稳定错误码", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    const adapter = createHostPathBackendAdapter({ kind: "nfs", root, statfs: fakeStatfs });
    expectFailure(await adapter.stat(specFor()), "mount_backend_stat_failed");

    await mountTarget(root);
    const broken = createHostPathBackendAdapter({
      kind: "nfs",
      root,
      statfs: async () => {
        throw new Error("statfs failed");
      },
    });
    expectFailure(await broken.stat(specFor()), "mount_backend_stat_failed");
  });

  it("expectedMountPath 与实际 root 不一致时各操作以 adapter_not_configured 拒绝", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    await mountTarget(root);
    const other = await temporaryDirectory("humanthread-mount-host-path-other-");
    const adapter = createHostPathBackendAdapter({
      kind: "nfs",
      root,
      expectedMountPath: other,
      statfs: fakeStatfs,
    });
    expectFailure(await adapter.prepare(specFor()), "adapter_not_configured");
    expectFailure(await adapter.stat(specFor()), "adapter_not_configured");
    expectFailure(await adapter.health(specFor()), "adapter_not_configured");

    const matching = createHostPathBackendAdapter({ kind: "nfs", root, expectedMountPath: root, statfs: fakeStatfs });
    await expect(matching.prepare(specFor())).resolves.toMatchObject({ ok: true });
  });

  it("cleanup 不删除宿主机挂载数据", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    const target = await mountTarget(root);
    const file = join(target, "data.txt");
    await writeFile(file, "keep-me", "utf8");
    const adapter = createHostPathBackendAdapter({ kind: "pvc", root, statfs: fakeStatfs });
    await expect(adapter.cleanup(specFor())).resolves.toEqual({ ok: true });
    expect(await readdir(target)).toEqual(["data.txt"]);
  });

  it("目标路径穿越在全部操作上以 mount_path_escape 拒绝", async () => {
    const root = await temporaryDirectory("humanthread-mount-host-path-");
    await mountTarget(root);
    const adapter = createHostPathBackendAdapter({ kind: "nfs", root, statfs: fakeStatfs });
    const escaped = { ...specFor(), targetPath: "/projects/../etc" } satisfies MountSpec;
    expectFailure(await adapter.prepare(escaped), "mount_path_escape");
    expectFailure(await adapter.stat(escaped), "mount_path_escape");
    expectFailure(await adapter.health(escaped), "mount_path_escape");
    expectFailure(await adapter.cleanup(escaped), "mount_path_escape");
  });
});
