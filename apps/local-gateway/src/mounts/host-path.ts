/**
 * NFS / PVC 宿主机挂载路径适配器（设计文档 §6.4）。
 *
 * 假设宿主机已经完成 NFSv4 / CSI 挂载；本适配器只负责在挂载根目录下定位
 * `/projects/<slug>/<mount-name>` 并校验：
 * - 目标目录必须存在且是真实目录（不接受软链接），且不得逃逸挂载根目录；
 * - stat 使用 `statfs` 统计该挂载点独立容量；
 * - health 在目标目录内做一次“写 → 读回校验 → 删除”的可写探测，
 *   探测失败返回 `mount_backend_health_failed`；
 * - cleanup 不删除宿主机挂载数据，只释放本地资源。
 *
 * `expectedMountPath` 用于防止“宿主机忘记挂载、只剩本地空目录”时把项目数据
 * 静默写进本地磁盘：提供时必须与 `root` 的解析结果一致，否则所有操作以
 * `adapter_not_configured` 拒绝。
 */
import { randomBytes } from "node:crypto";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

import {
  defaultMountStatFs,
  type MountBackendAdapter,
  type MountBackendCleanupResult,
  type MountBackendFailure,
  type MountBackendFailureCode,
  type MountBackendHealthResult,
  type MountBackendPrepareResult,
  type MountBackendStatResult,
  type MountStatFs,
} from "./backends";
import {
  isMountError,
  mountError,
  MOUNT_ROOT,
  parseMountCapacity,
  parseMountTargetPath,
  type MountSpec,
} from "./types";

export type HostPathBackendKind = "nfs" | "pvc";

export interface HostPathBackendAdapterOptions {
  readonly kind: HostPathBackendKind;
  /** 宿主机挂载根目录（绝对路径），例如 `/mnt/humanthread/nfs`。 */
  readonly root: string;
  /** 期望的宿主机挂载点；提供时必须与 `root` 一致。 */
  readonly expectedMountPath?: string;
  /** 可注入 statfs，便于单测给出确定性容量。 */
  readonly statfs?: (path: string) => Promise<MountStatFs>;
}

export function createHostPathBackendAdapter(options: HostPathBackendAdapterOptions): MountBackendAdapter {
  if (options.kind !== "nfs" && options.kind !== "pvc") {
    throw mountError("adapter_not_configured", "宿主机路径适配器只支持 nfs 或 pvc 后端");
  }
  if (typeof options.root !== "string" || !isAbsolute(options.root)) {
    throw mountError("adapter_not_configured", "宿主机挂载根目录 root 必须是绝对路径");
  }
  if (options.expectedMountPath !== undefined && !isAbsolute(options.expectedMountPath)) {
    throw mountError("adapter_not_configured", "expectedMountPath 必须是绝对路径");
  }
  const kind = options.kind;
  const root = resolve(options.root);
  const expectedMountPath = options.expectedMountPath === undefined ? null : resolve(options.expectedMountPath);
  const statfsImpl = options.statfs ?? defaultMountStatFs;

  const guardMountRoot = (): void => {
    if (expectedMountPath !== null && expectedMountPath !== root) {
      throw mountError(
        "adapter_not_configured",
        `宿主机挂载根路径 ${root} 与预期挂载点 ${expectedMountPath} 不一致，拒绝操作以免写入本地磁盘`,
      );
    }
  };

  const targetFor = (spec: MountSpec): string => {
    guardMountRoot();
    const { projectSlug, mountName } = parseMountTargetPath(spec.targetPath);
    const target = resolve(root, `${MOUNT_ROOT.slice(1)}/${projectSlug}/${mountName}`);
    if (target === root || !target.startsWith(`${root}${sep}`)) {
      throw mountError("mount_path_escape", `挂载点目标路径越出宿主机挂载根目录：${spec.targetPath}`);
    }
    return target;
  };

  return {
    kind,
    async prepare(spec: MountSpec): Promise<MountBackendPrepareResult> {
      try {
        const target = targetFor(spec);
        const info = await lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          return failure("mount_backend_prepare_failed", `宿主机挂载目标不是真实目录：${spec.targetPath}`);
        }
        return { ok: true, targetPath: spec.targetPath };
      } catch (error) {
        if (isMissing(error)) {
          return failure(
            "mount_backend_prepare_failed",
            `宿主机挂载目标目录不存在，请先完成 ${kind} 挂载：${spec.targetPath}`,
          );
        }
        return failureFrom("mount_backend_prepare_failed", error, "prepare");
      }
    },
    async stat(spec: MountSpec): Promise<MountBackendStatResult> {
      try {
        const target = targetFor(spec);
        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          if (isMissing(error)) {
            return failure("mount_backend_stat_failed", `宿主机挂载目标目录不存在：${spec.targetPath}`);
          }
          throw error;
        }
        if (!info.isDirectory() || info.isSymbolicLink()) {
          return failure("mount_backend_stat_failed", `宿主机挂载目标不是真实目录：${spec.targetPath}`);
        }
        const stats = await statfsImpl(target);
        const capacity = parseMountCapacity({
          totalBytes: stats.bsize * stats.blocks,
          availableBytes: stats.bsize * stats.bavail,
          usedBytes: stats.bsize * (stats.blocks - stats.bfree),
        });
        if (capacity === null) {
          return failure("mount_backend_stat_failed", `宿主机挂载容量统计异常：${spec.targetPath}`);
        }
        return { ok: true, capacity };
      } catch (error) {
        if (isMissing(error)) {
          return failure("mount_backend_stat_failed", `宿主机挂载目标目录不存在：${spec.targetPath}`);
        }
        return failureFrom("mount_backend_stat_failed", error, "stat");
      }
    },
    async health(spec: MountSpec): Promise<MountBackendHealthResult> {
      try {
        const target = targetFor(spec);
        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          if (isMissing(error)) return { ok: true, reachable: false };
          throw error;
        }
        if (!info.isDirectory() || info.isSymbolicLink()) return { ok: true, reachable: false };

        const probePath = join(target, `.humanthread-health-${randomBytes(6).toString("hex")}`);
        const payload = `humanthread-health-${randomBytes(8).toString("hex")}`;
        try {
          await writeFile(probePath, payload, { mode: 0o600, flag: "wx" });
          const readBack = await readFile(probePath, "utf8");
          if (readBack !== payload) {
            return failure("mount_backend_health_failed", `宿主机挂载可写探测读回不一致：${spec.targetPath}`);
          }
          return { ok: true, reachable: true };
        } finally {
          await rm(probePath, { force: true }).catch(() => undefined);
        }
      } catch (error) {
        if (isMissing(error)) return { ok: true, reachable: false };
        return failureFrom("mount_backend_health_failed", error, "health");
      }
    },
    async cleanup(spec: MountSpec): Promise<MountBackendCleanupResult> {
      try {
        // 宿主机挂载数据由挂载自身管理，这里只校验路径并释放本地资源。
        targetFor(spec);
        return { ok: true };
      } catch (error) {
        return failureFrom("mount_backend_cleanup_failed", error, "cleanup");
      }
    },
  };
}

function failure(code: MountBackendFailureCode, message: string): MountBackendFailure {
  return { ok: false, code, message };
}

const PROPAGATED_FAILURE_CODES: ReadonlySet<string> = new Set([
  "mount_path_escape",
  "adapter_not_configured",
  "mount_backend_read_only",
]);

function failureFrom(code: MountBackendFailureCode, error: unknown, operation: string): MountBackendFailure {
  if (isMountError(error) && PROPAGATED_FAILURE_CODES.has(error.code)) {
    return { ok: false, code: error.code as MountBackendFailureCode, message: error.message };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return failure(code, `宿主机挂载 ${operation} 失败：${detail}`);
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
