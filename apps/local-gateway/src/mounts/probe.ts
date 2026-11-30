/**
 * 项目挂载点健康与容量探测（设计文档 §6.4）。
 *
 * 每个挂载点独立探测、独立统计容量；探测失败一律返回带稳定错误码的结果，
 * 不向调用方抛裸错，便于页面四态展示（空/加载/阻塞/错误）与统一审计。
 * 适配器由调用方注入：真实后端接入前用 local-fs 或桩实现即可完成测试。
 */
import {
  isMountError,
  parseMountCapacity,
  type MountAdapterKind,
  type MountCapacity,
  type MountErrorCode,
  type MountHealth,
  type MountSpec,
} from "./types";

/** 可注入的探测适配器：只回答“是否可达”和“容量多少”。 */
export interface MountProbeAdapter {
  readonly kind: MountAdapterKind;
  reachable(spec: MountSpec): Promise<boolean>;
  capacity(spec: MountSpec): Promise<MountCapacity>;
}

/** 探测层对外暴露的稳定错误码（来自适配器的已知错误码会原样上报）。 */
export type MountProbeFailureCode =
  | "mount_probe_unreachable"
  | "mount_probe_failed"
  | "mount_probe_capacity_invalid"
  | "adapter_not_configured"
  | "object_storage_requires_materialization";

const PROPAGATED_PROBE_CODES: ReadonlySet<MountErrorCode> = new Set([
  "mount_probe_unreachable",
  "mount_probe_failed",
  "mount_probe_capacity_invalid",
  "adapter_not_configured",
  "object_storage_requires_materialization",
]);

export interface MountProbeSuccess {
  readonly ok: true;
  readonly spec: MountSpec;
  readonly capacity: MountCapacity;
  readonly health: MountHealth;
  readonly checkedAt: string;
}

export interface MountProbeFailure {
  readonly ok: false;
  readonly code: MountProbeFailureCode;
  readonly spec: MountSpec;
  readonly capacity: null;
  readonly health: MountHealth;
  readonly checkedAt: string;
}

export type MountProbeResult = MountProbeSuccess | MountProbeFailure;

export interface MountProbeOptions {
  readonly adapter: MountProbeAdapter;
  /** 可注入时钟，默认系统当前时间。 */
  readonly now?: () => Date;
  /** 可用空间低于该字节数时健康态降级为 `degraded`。 */
  readonly lowWatermarkBytes?: number;
}

/**
 * 探测单个挂载点。返回值总是 `MountProbeResult`：
 * 失败时 `ok=false` 且带稳定错误码，`capacity=null` 表示本轮未取得可信容量。
 */
export async function probeMount(spec: MountSpec, options: MountProbeOptions): Promise<MountProbeResult> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const failure = (code: MountProbeFailureCode): MountProbeFailure => ({
    ok: false,
    code,
    spec,
    capacity: null,
    health: { status: "unavailable", reason: code, checkedAt },
    checkedAt,
  });

  let reachable: boolean;
  try {
    reachable = await options.adapter.reachable(spec);
  } catch (error) {
    return failure(probeErrorCode(error));
  }
  if (!reachable) return failure("mount_probe_unreachable");

  let rawCapacity: unknown;
  try {
    rawCapacity = await options.adapter.capacity(spec);
  } catch (error) {
    return failure(probeErrorCode(error));
  }
  const capacity = parseMountCapacity(rawCapacity);
  if (!capacity) return failure("mount_probe_capacity_invalid");

  const lowWatermarkBytes = normalizeLowWatermark(options.lowWatermarkBytes);
  const degraded = capacity.availableBytes <= lowWatermarkBytes;
  const health: MountHealth = {
    status: degraded ? "degraded" : "healthy",
    reason: degraded ? "mount_capacity_low" : null,
    checkedAt,
  };
  return { ok: true, spec, capacity, health, checkedAt };
}

/** 把探测结果中的健康快照合并回挂载点规格（不修改入参）。 */
export function withMountHealth(spec: MountSpec, health: MountHealth): MountSpec {
  return { ...spec, health };
}

function probeErrorCode(error: unknown): MountProbeFailureCode {
  if (isMountError(error) && PROPAGATED_PROBE_CODES.has(error.code)) {
    return error.code as MountProbeFailureCode;
  }
  return "mount_probe_failed";
}

function normalizeLowWatermark(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}
