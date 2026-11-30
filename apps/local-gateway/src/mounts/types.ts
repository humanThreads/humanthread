/**
 * 项目多挂载点契约（设计文档《本地网关 Web 重设计与 Worker 基础镜像挂载架构》§6.2 / §6.4）。
 *
 * 约定：
 * - 每个项目可挂多个挂载点，目标路径固定为 `/projects/<slug>/<mount-name>`，默认 `main`；
 * - 项目标识与挂载点名只允许 `[a-z0-9][a-z0-9-]{0,62}`，任何路径穿越都必须在入口拒绝；
 * - 所有错误都带稳定的英文 `code`（供调用方分支）与中文 `message`（供人阅读）。
 *   新增错误码只能追加，不得改写既有值，避免破坏已落库的审计与日志解析；
 * - 后端中 MinIO 对象存储禁止直当 POSIX，必须经 CSI 物化或缓存后挂载。
 */

export const MOUNT_ROOT = "/projects" as const;
export const DEFAULT_MOUNT_NAME = "main" as const;
/** 目标路径中项目标识与挂载点名的合法片段。 */
export const MOUNT_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** 设计文档 §6.4 项目挂载矩阵中的四类后端。 */
export const MOUNT_BACKENDS = ["nfs", "webdav", "minio-csi", "pvc"] as const;
export type MountBackend = (typeof MOUNT_BACKENDS)[number];

/** 仅用于测试/本地演练的 POSIX 目录适配器标识，不属于正式后端枚举。 */
export const LOCAL_FS_BACKEND = "local-fs" as const;
export type MountAdapterKind = MountBackend | typeof LOCAL_FS_BACKEND;

/** 会被当作对象存储直挂而拒绝的后端别名（MinIO / S3 对象 API）。 */
const OBJECT_STORAGE_BACKEND_ALIASES: ReadonlySet<string> = new Set([
  "minio",
  "s3",
  "object-storage",
  "object_storage",
  "objectstorage",
]);

export type MountErrorCode =
  | "invalid_project_slug"
  | "invalid_mount_name"
  | "invalid_mount_backend"
  | "invalid_mount_target_path"
  | "mount_target_path_mismatch"
  | "mount_path_escape"
  | "invalid_mount_capacity"
  | "invalid_mount_writable"
  | "invalid_mount_health"
  | "invalid_mount_lock_owner"
  | "invalid_mount_lock_ttl"
  | "invalid_fencing_epoch"
  | "stale_fencing"
  | "mount_write_lock_conflict"
  | "mount_write_lock_expired"
  | "mount_write_lock_not_held"
  | "mount_lock_not_found"
  | "mount_lock_store_corrupt"
  | "mount_already_exists"
  | "mount_not_found"
  | "mount_migration_blocked"
  | "adapter_not_configured"
  | "object_storage_requires_materialization"
  | "mount_probe_unreachable"
  | "mount_probe_failed"
  | "mount_probe_capacity_invalid"
  | "mount_backend_prepare_failed"
  | "mount_backend_stat_failed"
  | "mount_backend_health_failed"
  | "mount_backend_cleanup_failed"
  | "mount_backend_read_only";

export type MountError = Error & { readonly code: MountErrorCode };

/** 构造带稳定错误码的 Error，不抛裸 Error。 */
export function mountError(code: MountErrorCode, message: string): MountError {
  return Object.assign(new Error(message), { code });
}

export function isMountError(value: unknown, code?: MountErrorCode): value is MountError {
  if (!(value instanceof Error)) return false;
  const candidate = value as { code?: unknown };
  if (typeof candidate.code !== "string") return false;
  return code === undefined || candidate.code === code;
}

/** 指向单个挂载点；`mountName` 缺省即默认挂载点 `main`。 */
export interface MountRef {
  readonly projectSlug: string;
  readonly mountName?: string;
}

export type MountHealthStatus = "healthy" | "degraded" | "unavailable" | "unknown";

/** 挂载点健康快照；由健康探测写入，不参与路径校验。 */
export interface MountHealth {
  readonly status: MountHealthStatus;
  readonly reason: string | null;
  /** ISO-8601 探测时间。 */
  readonly checkedAt: string;
}

/** 单个挂载点的容量统计（字节），各挂载点相互独立。 */
export interface MountCapacity {
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly usedBytes: number;
}

/** 已校验的挂载点规格；`targetPath` 固定由项目标识与挂载点名推导。 */
export interface MountSpec {
  readonly projectSlug: string;
  readonly mountName: string;
  readonly backend: MountBackend;
  readonly targetPath: string;
  readonly writable: boolean;
  /** 关联的存储源 ID；运行时的卷参数从存储源解析。 */
  readonly storageSourceId?: string;
  /** 兼容旧的展示字段：PVC 名称、NFS export 或 WebDAV URL。 */
  readonly source?: string;
  readonly capacityBytes?: number;
  readonly health?: MountHealth;
}

/**
 * 外部输入（页面/接口/持久化）形状：`backend` 保留为字符串以便对 MinIO 直挂给出
 * 专用错误码，而不是笼统的 `invalid_mount_backend`。
 */
export interface MountSpecInput {
  readonly projectSlug: string;
  readonly mountName?: string;
  readonly backend: string;
  readonly targetPath?: string;
  readonly writable?: boolean;
  readonly storageSourceId?: string;
  readonly source?: string;
  readonly capacityBytes?: number;
  readonly health?: MountHealth;
}

export function isMountBackend(value: unknown): value is MountBackend {
  return typeof value === "string" && (MOUNT_BACKENDS as readonly string[]).includes(value);
}

export function isValidMountSegment(value: unknown): value is string {
  return typeof value === "string" && MOUNT_SEGMENT_PATTERN.test(value);
}

/**
 * 归一化后端：拒绝未知后端，并对 MinIO/S3 对象 API 直挂给出专用错误码，
 * 提示必须先经 CSI 物化或缓存（设计文档 §6.4）。
 */
export function normalizeMountBackend(value: unknown): MountBackend {
  if (typeof value !== "string") {
    throw mountError("invalid_mount_backend", "挂载后端必须是 nfs、webdav、minio-csi 或 pvc");
  }
  const normalized = value.trim();
  if (!normalized) throw mountError("invalid_mount_backend", "挂载后端不能为空");
  if (OBJECT_STORAGE_BACKEND_ALIASES.has(normalized.toLowerCase())) {
    throw mountError(
      "object_storage_requires_materialization",
      "MinIO 对象存储禁止直接当作 POSIX 目录挂载，必须经 CSI 物化或缓存后再挂载",
    );
  }
  if (!isMountBackend(normalized)) {
    throw mountError("invalid_mount_backend", `未知挂载后端 ${normalized}：只允许 nfs、webdav、minio-csi 或 pvc`);
  }
  return normalized;
}

function assertMountSegment(
  value: unknown,
  code: "invalid_project_slug" | "invalid_mount_name",
  label: string,
): string {
  if (!isValidMountSegment(value)) {
    throw mountError(
      code,
      `${label}不合法：仅允许小写字母、数字与连字符，且以字母或数字开头，最长 63 个字符`,
    );
  }
  return value;
}

/** 由项目标识与挂载点推导固定目标路径 `/projects/<slug>/<mount-name>`。 */
export function mountTargetPath(ref: MountRef): string {
  const projectSlug = assertMountSegment(ref.projectSlug, "invalid_project_slug", "项目标识");
  const mountName = ref.mountName === undefined
    ? DEFAULT_MOUNT_NAME
    : assertMountSegment(ref.mountName, "invalid_mount_name", "挂载点名");
  return `${MOUNT_ROOT}/${projectSlug}/${mountName}`;
}

/** 挂载点唯一键（项目 + 挂载点）：`<slug>/<mount-name>`。 */
export function mountKey(ref: MountRef): string {
  const targetPath = mountTargetPath(ref);
  return targetPath.slice(MOUNT_ROOT.length + 1);
}

/**
 * 解析外部目标路径，要求形如 `/projects/<slug>/<mount-name>`。
 * 路径穿越返回 `mount_path_escape`，其余结构错误返回 `invalid_mount_target_path`。
 */
export function parseMountTargetPath(targetPath: string): { projectSlug: string; mountName: string } {
  if (typeof targetPath !== "string" || !targetPath.startsWith(`${MOUNT_ROOT}/`)) {
    if (typeof targetPath === "string" && hasEscapeSequence(targetPath)) {
      throw mountError("mount_path_escape", `挂载点目标路径禁止路径穿越：${targetPath}`);
    }
    throw mountError("invalid_mount_target_path", `挂载点目标路径必须位于 ${MOUNT_ROOT}/<项目>/<挂载点> 之下`);
  }
  const rest = targetPath.slice(MOUNT_ROOT.length + 1);
  const segments = rest.split("/");
  if (segments.some(hasEscapeSequence)) {
    throw mountError("mount_path_escape", `挂载点目标路径禁止路径穿越：${targetPath}`);
  }
  if (segments.length !== 2) {
    throw mountError("invalid_mount_target_path", `挂载点目标路径必须恰好包含项目与挂载点两段：${targetPath}`);
  }
  const projectSlug = assertMountSegment(segments[0], "invalid_project_slug", "项目标识");
  const mountName = assertMountSegment(segments[1], "invalid_mount_name", "挂载点名");
  return { projectSlug, mountName };
}

function hasEscapeSequence(segment: string): boolean {
  return segment === ".." || segment.includes("\\") || segment.includes("\0");
}

/** 校验并规范化挂载点规格：补齐默认挂载点、只读默认与固定目标路径。 */
export function normalizeMountSpec(input: MountSpecInput): MountSpec {
  const targetPath = mountTargetPath({ projectSlug: input.projectSlug, ...(input.mountName === undefined ? {} : { mountName: input.mountName }) });
  const parsed = parseMountTargetPath(targetPath);
  const backend = normalizeMountBackend(input.backend);
  if (input.writable !== undefined && typeof input.writable !== "boolean") {
    throw mountError("invalid_mount_writable", "挂载点读写属性必须是布尔值");
  }
  const capacityBytes = input.capacityBytes === undefined
    ? undefined
    : assertCapacityBytes(input.capacityBytes);
  if (input.targetPath !== undefined) {
    const declared = parseMountTargetPath(input.targetPath);
    if (declared.projectSlug !== parsed.projectSlug || declared.mountName !== parsed.mountName) {
      throw mountError(
        "mount_target_path_mismatch",
        `挂载点目标路径不可自定义：应为 ${targetPath}，实际为 ${input.targetPath}`,
      );
    }
  }
  if (input.health !== undefined) assertMountHealth(input.health);
  const source = input.source === undefined ? undefined : assertMountSource(input.source);
  const spec: MountSpec = {
    projectSlug: parsed.projectSlug,
    mountName: parsed.mountName,
    backend,
    targetPath,
    writable: input.writable ?? false,
    ...(input.storageSourceId === undefined ? {} : { storageSourceId: input.storageSourceId }),
    ...(source === undefined ? {} : { source }),
    ...(capacityBytes === undefined ? {} : { capacityBytes }),
    ...(input.health === undefined ? {} : { health: input.health }),
  };
  return spec;
}

function assertMountSource(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw mountError("invalid_mount_backend", "挂载点源不能为空");
  }
  const source = value.trim();
  if (source.length > 512 || /[\u0000-\u001f]/u.test(source)) {
    throw mountError("invalid_mount_backend", "挂载点源长度或字符不合法");
  }
  return source;
}

function assertCapacityBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw mountError("invalid_mount_capacity", "挂载点容量必须是大于 0 的安全整数（字节）");
  }
  return value;
}

function assertMountHealth(value: MountHealth): void {
  const statuses: readonly MountHealthStatus[] = ["healthy", "degraded", "unavailable", "unknown"];
  const valid = typeof value === "object"
    && value !== null
    && statuses.includes(value.status)
    && (value.reason === null || typeof value.reason === "string")
    && typeof value.checkedAt === "string"
    && !Number.isNaN(Date.parse(value.checkedAt));
  if (!valid) throw mountError("invalid_mount_health", "挂载点健康快照结构不合法");
}

/**
 * 解析容量统计：拒绝负数、非安全整数、总量为 0、可用空间大于总量。
 * 返回 `null` 由调用方映射为各自的稳定错误码。
 */
export function parseMountCapacity(value: unknown): MountCapacity | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { totalBytes?: unknown; availableBytes?: unknown; usedBytes?: unknown };
  const { totalBytes, availableBytes, usedBytes } = candidate;
  for (const field of [totalBytes, availableBytes, usedBytes]) {
    if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) return null;
  }
  const total = totalBytes as number;
  const available = availableBytes as number;
  const used = usedBytes as number;
  if (total < 1) return null;
  if (available > total || used > total || available + used > total) return null;
  return { totalBytes: total, availableBytes: available, usedBytes: used };
}
