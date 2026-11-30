/**
 * U10：版本滚动维护与回滚。
 *
 * 滚动只作用于“空闲且清理完成”的槽位，并预留至少一个兼容槽位；
 * 运行中任务永不热换版本。健康探测失败时回滚到上一固定 Digest。
 */
import { parseVersionRef, versionError, type VersionKind, type VersionRef } from "./types";

export interface RolloutSlotState {
  readonly slotId: string;
  readonly lifecycle: "idle" | "running";
  readonly cleanup: "completed" | "pending" | "failed";
  /** 槽位运行时是否与目标版本兼容；不兼容槽位不得滚动。 */
  readonly compatible: boolean;
  readonly current: Partial<Record<VersionKind, VersionRef>>;
}

export interface VersionRolloutPort {
  listSlots(): readonly RolloutSlotState[];
  applyVersion(input: { slotIds: readonly string[]; version: VersionRef }): void | Promise<void>;
  healthProbe(input: { slotIds: readonly string[]; version: VersionRef }): boolean | Promise<boolean>;
  rollback(input: { slotIds: readonly string[]; version: VersionRef; reason: string }): void | Promise<void>;
}

export interface RolloutVersionInput {
  readonly version: VersionRef;
  /** 健康探测失败时回滚到的上一固定版本；缺省从槽位当前版本推导。 */
  readonly previousVersion?: VersionRef | undefined;
  readonly idleSlotsOnly?: true | undefined;
  readonly keepCompatibleSlots?: number | undefined;
}

export interface RolloutSkippedSlot {
  readonly slotId: string;
  readonly reason: "running_task" | "cleanup_pending" | "cleanup_failed" | "incompatible" | "keep_compatible";
}

export interface RolloutPlan {
  readonly version: VersionRef;
  readonly appliedSlotIds: readonly string[];
  readonly keptSlotIds: readonly string[];
  readonly skipped: readonly RolloutSkippedSlot[];
  readonly status: "applied" | "no_op" | "rolled_back";
  readonly code?: string;
  readonly rolledBack: boolean;
  readonly appliedAt: string;
}

export interface RollbackVersionInput {
  readonly version: VersionRef;
  readonly slotIds: readonly string[];
  readonly reason: string;
}

export interface RollbackPlan {
  readonly version: VersionRef;
  readonly slotIds: readonly string[];
  readonly reason: string;
  readonly rolledBackAt: string;
}

export interface RolloutOptions {
  readonly now?: Date | (() => Date) | undefined;
}

export async function rolloutVersion(
  input: RolloutVersionInput,
  port: VersionRolloutPort,
  options: RolloutOptions = {},
): Promise<RolloutPlan> {
  const version = parseVersionRef(input.version);
  if (input.idleSlotsOnly !== undefined && input.idleSlotsOnly !== true) {
    throw versionError("version_rollout_idle_required", "滚动维护只允许在空闲且清理完成的槽位进行");
  }
  const keepCompatibleSlots = input.keepCompatibleSlots ?? 1;
  if (!Number.isInteger(keepCompatibleSlots) || keepCompatibleSlots < 0) {
    throw versionError("version_rollout_invalid", "keepCompatibleSlots 必须是非负整数");
  }

  const skipped: RolloutSkippedSlot[] = [];
  const eligible: RolloutSlotState[] = [];
  for (const slot of port.listSlots()) {
    if (slot.lifecycle === "running") {
      skipped.push({ slotId: slot.slotId, reason: "running_task" });
      continue;
    }
    if (slot.cleanup === "pending") {
      skipped.push({ slotId: slot.slotId, reason: "cleanup_pending" });
      continue;
    }
    if (slot.cleanup === "failed") {
      skipped.push({ slotId: slot.slotId, reason: "cleanup_failed" });
      continue;
    }
    if (!slot.compatible) {
      skipped.push({ slotId: slot.slotId, reason: "incompatible" });
      continue;
    }
    eligible.push(slot);
  }

  const keptCount = Math.min(keepCompatibleSlots, eligible.length);
  const keptSlotIds = eligible.slice(eligible.length - keptCount).map((slot) => slot.slotId);
  for (const slotId of keptSlotIds) {
    skipped.push({ slotId, reason: "keep_compatible" });
  }
  const candidates = eligible.slice(0, eligible.length - keptCount);
  const appliedAt = resolveNow(options.now).toISOString();

  if (candidates.length === 0) {
    return {
      version,
      appliedSlotIds: [],
      keptSlotIds,
      skipped,
      status: "no_op",
      code: eligible.length === 0 ? "version_rollout_no_idle_slots" : "version_rollout_no_candidate_slots",
      rolledBack: false,
      appliedAt,
    };
  }

  const previousVersion = input.previousVersion
    ?? candidates[0]?.current[version.kind]
    ?? eligible[0]?.current[version.kind];
  if (previousVersion === undefined) {
    throw versionError("version_rollback_target_missing", `无法确定 ${version.kind} 的上一固定版本，拒绝开始滚动`);
  }
  const previous = parseVersionRef(previousVersion);
  const appliedSlotIds = candidates.map((slot) => slot.slotId);

  await port.applyVersion({ slotIds: appliedSlotIds, version });
  const healthy = await port.healthProbe({ slotIds: appliedSlotIds, version });
  if (!healthy) {
    await port.rollback({
      slotIds: appliedSlotIds,
      version: previous,
      reason: "version_health_probe_failed",
    });
    return {
      version,
      appliedSlotIds: [],
      keptSlotIds,
      skipped,
      status: "rolled_back",
      code: "version_health_probe_failed",
      rolledBack: true,
      appliedAt,
    };
  }

  return {
    version,
    appliedSlotIds,
    keptSlotIds,
    skipped,
    status: "applied",
    rolledBack: false,
    appliedAt,
  };
}

export async function rollbackVersion(
  input: RollbackVersionInput,
  port: VersionRolloutPort,
  options: RolloutOptions = {},
): Promise<RollbackPlan> {
  const version = parseVersionRef(input.version);
  if (!Array.isArray(input.slotIds) || input.slotIds.length === 0
    || input.slotIds.some((slotId) => typeof slotId !== "string" || slotId.trim().length === 0)) {
    throw versionError("version_rollback_slots_required", "回滚必须指定目标槽位");
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length === 0) {
    throw versionError("version_rollback_reason_required", "回滚必须提供原因");
  }
  await port.rollback({ slotIds: [...input.slotIds], version, reason });
  return {
    version,
    slotIds: [...input.slotIds],
    reason,
    rolledBackAt: resolveNow(options.now).toISOString(),
  };
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === "function") return now();
  return now ?? new Date();
}
