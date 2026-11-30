/**
 * 项目挂载点后端适配器（设计文档 §6.4 项目挂载矩阵）。
 *
 * 适配器接口统一为 prepare/stat/health/cleanup，所有失败都返回带稳定错误码的结果
 * 而不是抛裸错。当前只内置 local-fs 适配器（测试/本地演练用）；NFS、WebDAV、
 * PVC、MinIO-CSI 的真实挂载驱动尚未接入，统一返回 `adapter_not_configured`。
 *
 * MinIO/S3 对象存储禁止直接当作 POSIX 目录使用：直挂请求必须返回
 * `object_storage_requires_materialization`，只有经 CSI 物化或缓存的卷才允许
 * 走 POSIX 路径（`createMaterializedMinioBackendAdapter`）。
 */
import { lstat, mkdir, rm, statfs } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";

import {
  isMountError,
  LOCAL_FS_BACKEND,
  MOUNT_ROOT,
  mountError,
  normalizeMountBackend,
  parseMountCapacity,
  parseMountTargetPath,
  type MountAdapterKind,
  type MountBackend,
  type MountCapacity,
  type MountError,
  type MountSpec,
} from "./types";

/** `statfs` 的最小字段集合，便于单测注入确定性容量。 */
export interface MountStatFs {
  readonly bsize: number;
  readonly blocks: number;
  readonly bfree: number;
  readonly bavail: number;
}

export type MountBackendFailureCode =
  | "adapter_not_configured"
  | "object_storage_requires_materialization"
  | "mount_backend_prepare_failed"
  | "mount_backend_stat_failed"
  | "mount_backend_health_failed"
  | "mount_backend_cleanup_failed"
  | "mount_backend_read_only"
  | "mount_path_escape";

export interface MountBackendFailure {
  readonly ok: false;
  readonly code: MountBackendFailureCode;
  readonly message: string;
}

export type MountBackendPrepareResult = { readonly ok: true; readonly targetPath: string } | MountBackendFailure;
export type MountBackendStatResult = { readonly ok: true; readonly capacity: MountCapacity } | MountBackendFailure;
export type MountBackendHealthResult = { readonly ok: true; readonly reachable: boolean } | MountBackendFailure;
export type MountBackendCleanupResult = { readonly ok: true } | MountBackendFailure;

export interface MountBackendAdapter {
  readonly kind: MountAdapterKind;
  prepare(spec: MountSpec): Promise<MountBackendPrepareResult>;
  stat(spec: MountSpec): Promise<MountBackendStatResult>;
  health(spec: MountSpec): Promise<MountBackendHealthResult>;
  cleanup(spec: MountSpec): Promise<MountBackendCleanupResult>;
}

/** CSI 物化或网关同步缓存卷；只有这两类卷允许承载 MinIO 数据。 */
export interface MountMaterialization {
  readonly kind: "csi" | "cache";
  readonly volumePath: string;
}

export interface LocalFsBackendAdapterOptions {
  readonly root: string;
  /** 可注入 statfs，便于单测给出确定性容量。 */
  readonly statfs?: (path: string) => Promise<MountStatFs>;
}

/** 归一化并校验后端；MinIO/S3 直挂在此被拒绝。 */
export function resolveMountBackend(input: {
  backend: string;
  materialization?: MountMaterialization;
}): MountBackend {
  const backend = normalizeMountBackend(input.backend);
  if (backend === "minio-csi" && !isUsableMaterialization(input.materialization)) {
    throw mountError(
      "object_storage_requires_materialization",
      "MinIO 挂载点必须先经 CSI 物化或缓存为 POSIX 卷，再按 minio-csi 后端登记",
    );
  }
  return backend;
}

/** 真实后端驱动未接入时的占位适配器：所有操作返回 `adapter_not_configured`。 */
export function createMountBackendAdapter(backend: MountBackend): MountBackendAdapter {
  const failure = (): MountBackendFailure => ({
    ok: false,
    code: "adapter_not_configured",
    message: `${backend} 挂载后端驱动尚未配置，真实 NFS/WebDAV/PVC/MinIO-CSI 接入前不可用`,
  });
  return {
    kind: backend,
    async prepare() {
      return failure();
    },
    async stat() {
      return failure();
    },
    async health() {
      return failure();
    },
    async cleanup() {
      return failure();
    },
  };
}

/** 默认 `statfs` 实现：把块数换算为字节容量，供本地/宿主机路径适配器复用。 */
export async function defaultMountStatFs(path: string): Promise<MountStatFs> {
  const stats = await statfs(path);
  return {
    bsize: Number(stats.bsize),
    blocks: Number(stats.blocks),
    bfree: Number(stats.bfree),
    bavail: Number(stats.bavail),
  };
}

/** 本地 POSIX 目录适配器，用于单测与本地演练，不属于正式后端枚举。 */
export function createLocalFsBackendAdapter(options: LocalFsBackendAdapterOptions): MountBackendAdapter {
  const root = resolve(options.root);
  const statfsImpl = options.statfs ?? defaultMountStatFs;

  const targetFor = (spec: MountSpec): string => {
    // 先做目标路径解析，任何穿越/非法路径都在这里以稳定错误码拒绝。
    const { projectSlug, mountName } = parseMountTargetPath(spec.targetPath);
    const target = resolve(root, `${MOUNT_ROOT.slice(1)}/${projectSlug}/${mountName}`);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw mountError("mount_path_escape", `挂载点目标路径越出适配器根目录：${spec.targetPath}`);
    }
    return target;
  };

  return {
    kind: LOCAL_FS_BACKEND,
    async prepare(spec) {
      try {
        const target = targetFor(spec);
        await mkdir(target, { recursive: true, mode: 0o700 });
        return { ok: true, targetPath: spec.targetPath };
      } catch (error) {
        return failureFor("mount_backend_prepare_failed", error);
      }
    },
    async stat(spec) {
      try {
        const target = targetFor(spec);
        const stats = await statfsImpl(target);
        const capacity = parseMountCapacity({
          totalBytes: product(stats.bsize, stats.blocks),
          availableBytes: product(stats.bsize, stats.bavail),
          usedBytes: product(stats.bsize, stats.blocks - stats.bfree),
        });
        if (!capacity) {
          return {
            ok: false,
            code: "mount_backend_stat_failed",
            message: `挂载点容量统计异常：${spec.targetPath}`,
          };
        }
        return { ok: true, capacity };
      } catch (error) {
        return failureFor("mount_backend_stat_failed", error);
      }
    },
    async health(spec) {
      try {
        const target = targetFor(spec);
        try {
          const info = await lstat(target);
          return { ok: true, reachable: info.isDirectory() && !info.isSymbolicLink() };
        } catch (error) {
          if (isMissing(error)) return { ok: true, reachable: false };
          throw error;
        }
      } catch (error) {
        return failureFor("mount_backend_health_failed", error);
      }
    },
    async cleanup(spec) {
      try {
        await rm(targetFor(spec), { recursive: true, force: true });
        return { ok: true };
      } catch (error) {
        return failureFor("mount_backend_cleanup_failed", error);
      }
    },
  };
}

/**
 * MinIO 物化卷适配器：仅在 CSI/缓存卷上提供 POSIX 能力。
 * 未提供合法物化卷时以 `object_storage_requires_materialization` 拒绝，禁止直挂对象存储。
 */
export function createMaterializedMinioBackendAdapter(input: {
  materialization?: MountMaterialization;
  statfs?: (path: string) => Promise<MountStatFs>;
}): MountBackendAdapter {
  if (!isUsableMaterialization(input.materialization)) {
    throw mountError(
      "object_storage_requires_materialization",
      "MinIO 适配器必须绑定 CSI 物化或缓存卷，禁止把对象存储 API 直当 POSIX 目录",
    );
  }
  const adapter = createLocalFsBackendAdapter({
    root: input.materialization.volumePath,
    ...(input.statfs === undefined ? {} : { statfs: input.statfs }),
  });
  return { ...adapter, kind: "minio-csi" };
}

export function isUsableMaterialization(value: unknown): value is MountMaterialization {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { kind?: unknown; volumePath?: unknown };
  return (candidate.kind === "csi" || candidate.kind === "cache")
    && typeof candidate.volumePath === "string"
    && candidate.volumePath.trim() !== ""
    // 物化卷必须是宿主机绝对路径，避免相对路径把数据写到进程工作目录。
    && isAbsolute(candidate.volumePath.trim());
}

const BACKEND_FAILURE_CODES: ReadonlySet<string> = new Set<MountBackendFailureCode>([
  "adapter_not_configured",
  "object_storage_requires_materialization",
  "mount_backend_prepare_failed",
  "mount_backend_stat_failed",
  "mount_backend_health_failed",
  "mount_backend_cleanup_failed",
  "mount_backend_read_only",
  "mount_path_escape",
]);

function failureFor(code: MountBackendFailureCode, error: unknown): MountBackendFailure {
  if (isMountError(error) && BACKEND_FAILURE_CODES.has(error.code)) {
    return { ok: false, code: error.code as MountBackendFailureCode, message: (error as MountError).message };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return { ok: false, code, message: `挂载点后端操作失败（${code}）：${detail}` };
}

function product(left: number, right: number): number {
  return left * right;
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
