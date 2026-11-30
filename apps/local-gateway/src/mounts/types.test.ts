import { describe, expect, it } from "vitest";

import {
  DEFAULT_MOUNT_NAME,
  MOUNT_ROOT,
  isMountBackend,
  isMountError,
  mountError,
  mountKey,
  mountTargetPath,
  normalizeMountSpec,
  parseMountCapacity,
  parseMountTargetPath,
} from "./types";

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

describe("项目多挂载点路径契约", () => {
  it("默认挂载点名为 main，目标路径固定为 /projects/<slug>/<mount-name>", () => {
    expect(MOUNT_ROOT).toBe("/projects");
    expect(DEFAULT_MOUNT_NAME).toBe("main");
    expect(mountTargetPath({ projectSlug: "ht-demo" })).toBe("/projects/ht-demo/main");
    expect(mountTargetPath({ projectSlug: "ht-demo", mountName: "assets" })).toBe("/projects/ht-demo/assets");
  });

  it("拒绝非法项目标识与挂载点名（大小写、符号、路径穿越）", () => {
    for (const projectSlug of ["", "../etc", "HT-Demo", "ht_demo", "ht demo", "-demo", "a".repeat(64)]) {
      expectMountError(() => mountTargetPath({ projectSlug }), "invalid_project_slug");
    }
    for (const mountName of ["../etc", "", "Main", "a/b", "a b", ".hidden", "a".repeat(64)]) {
      expectMountError(() => mountTargetPath({ projectSlug: "ht-demo", mountName }), "invalid_mount_name");
    }
  });

  it("解析规范目标路径，并区分路径穿越与非法路径", () => {
    expect(parseMountTargetPath("/projects/ht-demo/assets")).toEqual({ projectSlug: "ht-demo", mountName: "assets" });
    expectMountError(() => parseMountTargetPath("/projects/ht-demo/../etc"), "mount_path_escape");
    expectMountError(() => parseMountTargetPath("/projects/ht-demo/../etc/../x"), "mount_path_escape");
    expectMountError(() => parseMountTargetPath("/projects/../etc"), "mount_path_escape");
    expectMountError(() => parseMountTargetPath(String.raw`/projects/ht-demo\..\etc`), "mount_path_escape");
    expectMountError(() => parseMountTargetPath("/data/ht-demo/assets"), "invalid_mount_target_path");
    expectMountError(() => parseMountTargetPath("/projects/ht-demo"), "invalid_mount_target_path");
    expectMountError(() => parseMountTargetPath("/projects/ht-demo/assets/extra"), "invalid_mount_target_path");
    expectMountError(() => parseMountTargetPath(""), "invalid_mount_target_path");
    expectMountError(() => parseMountTargetPath("/projects/HT-Demo/assets"), "invalid_project_slug");
  });

  it("规范化 MountSpec：补默认挂载点、只读默认与固定目标路径", () => {
    const spec = normalizeMountSpec({
      projectSlug: "ht-demo",
      backend: "nfs",
      writable: true,
      capacityBytes: 1_073_741_824,
    });
    expect(spec).toEqual({
      projectSlug: "ht-demo",
      mountName: "main",
      backend: "nfs",
      targetPath: "/projects/ht-demo/main",
      writable: true,
      capacityBytes: 1_073_741_824,
    });
    expect(normalizeMountSpec({ projectSlug: "ht-demo", backend: "webdav" })).toMatchObject({
      mountName: "main",
      targetPath: "/projects/ht-demo/main",
      writable: false,
    });
  });

  it("拒绝目标路径不一致、路径穿越、非法容量与未知后端", () => {
    expectMountError(
      () => normalizeMountSpec({ projectSlug: "ht-demo", backend: "nfs", targetPath: "/projects/ht-demo/assets" }),
      "mount_target_path_mismatch",
    );
    expectMountError(
      () => normalizeMountSpec({ projectSlug: "ht-demo", backend: "nfs", targetPath: "/projects/../etc" }),
      "mount_path_escape",
    );
    for (const capacityBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectMountError(() => normalizeMountSpec({ projectSlug: "ht-demo", backend: "nfs", capacityBytes }), "invalid_mount_capacity");
    }
    expectMountError(() => normalizeMountSpec({ projectSlug: "ht-demo", backend: "ftp" }), "invalid_mount_backend");
    expectMountError(() => normalizeMountSpec({ projectSlug: "ht-demo", backend: " " }), "invalid_mount_backend");
  });

  it("MinIO 对象存储禁止直当 POSIX 挂载，必须 CSI 物化", () => {
    for (const backend of ["minio", "s3", "object-storage"]) {
      expectMountError(
        () => normalizeMountSpec({ projectSlug: "ht-demo", backend }),
        "object_storage_requires_materialization",
      );
    }
    expect(normalizeMountSpec({ projectSlug: "ht-demo", backend: "minio-csi", mountName: "artifacts" })).toMatchObject({
      backend: "minio-csi",
      targetPath: "/projects/ht-demo/artifacts",
    });
  });

  it("保留健康快照并生成稳定挂载键", () => {
    const health = { status: "healthy" as const, reason: null, checkedAt: "2026-11-04T00:00:00.000Z" };
    const spec = normalizeMountSpec({ projectSlug: "ht-demo", mountName: "assets", backend: "pvc", health });
    expect(spec.health).toEqual(health);
    expect(mountKey({ projectSlug: "ht-demo", mountName: "assets" })).toBe("ht-demo/assets");
    expect(mountKey({ projectSlug: "ht-demo" })).toBe("ht-demo/main");
    expectMountError(() => mountKey({ projectSlug: "../x" }), "invalid_project_slug");
  });

  it("容量解析拒绝负数、非整数、超大值与可用空间大于总量", () => {
    expect(parseMountCapacity({ totalBytes: 100, availableBytes: 40, usedBytes: 60 })).toEqual({
      totalBytes: 100,
      availableBytes: 40,
      usedBytes: 60,
    });
    for (const value of [
      null,
      {},
      { totalBytes: 0, availableBytes: 0, usedBytes: 0 },
      { totalBytes: 100, availableBytes: 101, usedBytes: 0 },
      { totalBytes: 100, availableBytes: 50, usedBytes: 51 },
      { totalBytes: 1.5, availableBytes: 0, usedBytes: 0 },
      { totalBytes: 100, availableBytes: -1, usedBytes: 1 },
      { totalBytes: Number.MAX_SAFE_INTEGER + 2, availableBytes: 0, usedBytes: 0 },
    ]) {
      expect(parseMountCapacity(value)).toBeNull();
    }
  });

  it("后端枚举与错误判定稳定", () => {
    for (const backend of ["nfs", "webdav", "minio-csi", "pvc"]) expect(isMountBackend(backend)).toBe(true);
    for (const value of ["minio", "local-fs", "", null, 1, undefined]) expect(isMountBackend(value)).toBe(false);
    const error = mountError("mount_not_found", "挂载点不存在");
    expect(isMountError(error, "mount_not_found")).toBe(true);
    expect(isMountError(error, "mount_already_exists")).toBe(false);
    expect(isMountError(new Error("x"))).toBe(false);
    expect(isMountError(null)).toBe(false);
  });
});
