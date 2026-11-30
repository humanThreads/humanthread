import { createHash } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import {
  isPinnedWorkerImageReference,
  isValidWorkerImageDigest,
  WORKER_IMAGE_VERSION_ID_PATTERN,
  workerImageError,
} from "./worker-image-contract";

/**
 * Worker 实跑版本核对与漂移阻断（设计文档 §8.1/§8.2）。
 *
 * Worker 启动/心跳上报实际镜像 digest 与包版本；网关与槽位冻结引用比对。
 * 不一致时返回稳定错误码、落核对审计，并把该槽位标记为漂移阻断：
 * 已运行任务不重启，但该槽位不再接新任务，直到运维显式清除。
 */

const DRIFT_META_KEY = "worker.image.drift";
const AUDIT_LIMIT = 200;
const STATE_VERSION = 1;

export interface WorkerRuntimeVersionReport {
  slotId: string;
  taskId?: string | null;
  imageReference?: string | null;
  imageDigest?: string | null;
  imageVersionId?: string | null;
  packageVersions?: Record<string, string> | null;
}

export interface FrozenWorkerRuntimeReference {
  imageReference: string | null;
  imageDigest: string | null;
  imageVersionId: string | null;
  packageVersions?: Record<string, string> | null;
}

export interface WorkerPackageDrift {
  name: string;
  frozen: string | null;
  reported: string | null;
}

export type WorkerRuntimeVerificationCode =
  | "worker_runtime_version_report_invalid"
  | "worker_runtime_frozen_reference_missing"
  | "worker_runtime_image_drift"
  | "worker_runtime_package_drift";

export interface WorkerRuntimeVerification {
  ok: boolean;
  code: WorkerRuntimeVerificationCode | null;
  drift: boolean;
  reportedImageDigest: string | null;
  frozenImageDigest: string | null;
  verifiedAt: string;
}

export function verifyWorkerRuntimeVersion(input: {
  report: WorkerRuntimeVersionReport;
  frozen: FrozenWorkerRuntimeReference;
  now?: () => Date;
}): WorkerRuntimeVerification {
  const verifiedAt = (input.now ?? (() => new Date()))().toISOString();
  const reportedImageDigest = typeof input.report.imageDigest === "string"
    && isValidWorkerImageDigest(input.report.imageDigest)
    ? input.report.imageDigest
    : null;
  const frozenImageDigest = typeof input.frozen.imageDigest === "string"
    && isValidWorkerImageDigest(input.frozen.imageDigest)
    ? input.frozen.imageDigest
    : null;
  const invalid = (code: WorkerRuntimeVerificationCode): WorkerRuntimeVerification => ({
    ok: false,
    code,
    drift: false,
    reportedImageDigest,
    frozenImageDigest,
    verifiedAt,
  });

  if (!reportedImageDigest
    || !input.report.slotId
    || (input.report.imageReference !== undefined
      && input.report.imageReference !== null
      && !isPinnedWorkerImageReference(input.report.imageReference))
    || (input.report.imageVersionId !== undefined
      && input.report.imageVersionId !== null
      && !WORKER_IMAGE_VERSION_ID_PATTERN.test(input.report.imageVersionId))) {
    return invalid("worker_runtime_version_report_invalid");
  }
  if (!frozenImageDigest) {
    return invalid("worker_runtime_frozen_reference_missing");
  }

  const imageDriftFound = reportedImageDigest !== frozenImageDigest
    || (typeof input.report.imageReference === "string"
      && typeof input.frozen.imageReference === "string"
      && input.report.imageReference !== input.frozen.imageReference)
    || (typeof input.report.imageVersionId === "string"
      && typeof input.frozen.imageVersionId === "string"
      && input.report.imageVersionId !== input.frozen.imageVersionId);
  if (imageDriftFound) {
    return {
      ok: false,
      code: "worker_runtime_image_drift",
      drift: true,
      reportedImageDigest,
      frozenImageDigest,
      verifiedAt,
    };
  }

  if (diffWorkerPackageVersions(input.frozen.packageVersions ?? null, input.report.packageVersions ?? null).length > 0) {
    return {
      ok: false,
      code: "worker_runtime_package_drift",
      drift: true,
      reportedImageDigest,
      frozenImageDigest,
      verifiedAt,
    };
  }

  return {
    ok: true,
    code: null,
    drift: false,
    reportedImageDigest,
    frozenImageDigest,
    verifiedAt,
  };
}

export function diffWorkerPackageVersions(
  frozen: Record<string, string> | null | undefined,
  reported: Record<string, string> | null | undefined,
): WorkerPackageDrift[] {
  if (!frozen || !reported) return [];
  const names = [...new Set([...Object.keys(frozen), ...Object.keys(reported)])].sort();
  return names.flatMap((name) => {
    const frozenVersion = frozen[name] ?? null;
    const reportedVersion = reported[name] ?? null;
    if (frozenVersion === reportedVersion) return [];
    return [{ name, frozen: frozenVersion, reported: reportedVersion }];
  });
}

export interface WorkerRuntimeVerificationAudit {
  slotId: string;
  taskId: string | null;
  reportedImageDigest: string | null;
  frozenImageDigest: string | null;
  reportedVersionId: string | null;
  frozenVersionId: string | null;
  code: WorkerRuntimeVerificationCode | null;
  drift: boolean;
  verifiedAt: string;
}

export interface WorkerImageDriftRecord {
  slotId: string;
  taskId: string | null;
  code: "worker_runtime_image_drift" | "worker_runtime_package_drift";
  frozenImageDigest: string | null;
  reportedImageDigest: string | null;
  frozenVersionId: string | null;
  reportedVersionId: string | null;
  packageDrift: readonly WorkerPackageDrift[];
  detectedAt: string;
}

export interface WorkerImageDriftClearAudit {
  slotId: string;
  reason: string;
  operatorUserDigest: string;
  clearedAt: string;
}

export interface WorkerImageDriftStore {
  recordVerification(entry: WorkerRuntimeVerificationAudit): void;
  block(entry: WorkerImageDriftRecord): void;
  isBlocked(slotId: string): boolean;
  blockedSlotIds(): string[];
  driftAudit(limit?: number): readonly WorkerImageDriftRecord[];
  verificationAudit(limit?: number): readonly WorkerRuntimeVerificationAudit[];
  clear(input: { slotId: string; reason: string; operatorUserId: string; now?: () => Date }): void;
  clearAudit(limit?: number): readonly WorkerImageDriftClearAudit[];
}

export interface WorkerRuntimeVersionVerifier {
  verify(report: WorkerRuntimeVersionReport): WorkerRuntimeVerification;
  isSlotBlocked(slotId: string): boolean;
  blockedSlotIds(): string[];
  driftAudit(limit?: number): readonly WorkerImageDriftRecord[];
  verificationAudit(limit?: number): readonly WorkerRuntimeVerificationAudit[];
  clearDrift(input: { slotId: string; reason: string; operatorUserId: string; now?: () => Date }): void;
  clearAudit(limit?: number): readonly WorkerImageDriftClearAudit[];
}

export interface RuntimeImageSlotReference extends FrozenWorkerRuntimeReference {
  slotId: string;
  currentTaskId: string | null;
}

export function createWorkerRuntimeVersionVerifier(input: {
  database: GatewayDatabase;
  getSlot: (slotId: string) => RuntimeImageSlotReference | null;
  frozenPackageVersions?: () => Record<string, string> | null;
  now?: () => Date;
}): WorkerRuntimeVersionVerifier {
  const store = createSqliteWorkerImageDriftStore(input.database);
  const now = input.now ?? (() => new Date());
  return {
    verify(report) {
      const slot = input.getSlot(report.slotId);
      if (!slot) {
        throw workerImageError("worker_slot_not_found", "Worker slot was not found");
      }
      const frozen: FrozenWorkerRuntimeReference = {
        imageReference: slot.imageReference,
        imageDigest: slot.imageDigest,
        imageVersionId: slot.imageVersionId,
        packageVersions: input.frozenPackageVersions?.() ?? slot.packageVersions ?? null,
      };
      const result = verifyWorkerRuntimeVersion({ report, frozen, now });
      store.recordVerification({
        slotId: report.slotId,
        taskId: report.taskId ?? slot.currentTaskId,
        reportedImageDigest: result.reportedImageDigest,
        frozenImageDigest: result.frozenImageDigest,
        reportedVersionId: report.imageVersionId ?? null,
        frozenVersionId: slot.imageVersionId,
        code: result.code,
        drift: result.drift,
        verifiedAt: result.verifiedAt,
      });
      if (result.drift) {
        store.block({
          slotId: report.slotId,
          taskId: report.taskId ?? slot.currentTaskId,
          code: result.code === "worker_runtime_package_drift"
            ? "worker_runtime_package_drift"
            : "worker_runtime_image_drift",
          frozenImageDigest: result.frozenImageDigest,
          reportedImageDigest: result.reportedImageDigest,
          frozenVersionId: slot.imageVersionId,
          reportedVersionId: report.imageVersionId ?? null,
          packageDrift: diffWorkerPackageVersions(frozen.packageVersions ?? null, report.packageVersions ?? null),
          detectedAt: result.verifiedAt,
        });
      }
      return result;
    },
    isSlotBlocked: (slotId) => store.isBlocked(slotId),
    blockedSlotIds: () => store.blockedSlotIds(),
    driftAudit: (limit) => store.driftAudit(limit),
    verificationAudit: (limit) => store.verificationAudit(limit),
    clearDrift(input_) {
      const reason = input_.reason.trim();
      if (!reason) {
        throw workerImageError("worker_image_drift_clear_reason_required", "Worker image drift clear reason is required");
      }
      if (!input_.operatorUserId?.trim()) {
        throw workerImageError("worker_image_drift_operator_required", "Worker image drift operator is required");
      }
      store.clear({ ...input_, reason, now: input_.now ?? now });
    },
    clearAudit: (limit) => store.clearAudit(limit),
  };
}

interface WorkerImageDriftState {
  version: 1;
  blocked: Record<string, WorkerImageDriftRecord>;
  driftAudit: WorkerImageDriftRecord[];
  verificationAudit: WorkerRuntimeVerificationAudit[];
  clearAudit: WorkerImageDriftClearAudit[];
}

export function createSqliteWorkerImageDriftStore(database: GatewayDatabase): WorkerImageDriftStore {
  return {
    recordVerification(entry) {
      const state = readState(database);
      state.verificationAudit = [entry, ...state.verificationAudit].slice(0, AUDIT_LIMIT);
      writeState(database, state);
    },
    block(entry) {
      const state = readState(database);
      state.blocked = { ...state.blocked, [entry.slotId]: entry };
      state.driftAudit = [entry, ...state.driftAudit].slice(0, AUDIT_LIMIT);
      writeState(database, state);
    },
    isBlocked(slotId) {
      return readState(database).blocked[slotId] !== undefined;
    },
    blockedSlotIds() {
      return Object.keys(readState(database).blocked).sort();
    },
    driftAudit(limit = AUDIT_LIMIT) {
      assertLimit(limit);
      return readState(database).driftAudit.slice(0, limit);
    },
    verificationAudit(limit = AUDIT_LIMIT) {
      assertLimit(limit);
      return readState(database).verificationAudit.slice(0, limit);
    },
    clear(input) {
      const state = readState(database);
      if (state.blocked[input.slotId] === undefined) {
        throw workerImageError("worker_image_drift_not_blocked", "Worker slot is not blocked by image drift");
      }
      const { [input.slotId]: _removed, ...blocked } = state.blocked;
      const entry: WorkerImageDriftClearAudit = {
        slotId: input.slotId,
        reason: input.reason,
        operatorUserDigest: digest(["worker-image-drift-operator", input.operatorUserId].join("\0")),
        clearedAt: (input.now ?? (() => new Date()))().toISOString(),
      };
      writeState(database, {
        ...state,
        blocked,
        clearAudit: [entry, ...state.clearAudit].slice(0, AUDIT_LIMIT),
      });
    },
    clearAudit(limit = AUDIT_LIMIT) {
      assertLimit(limit);
      return readState(database).clearAudit.slice(0, limit);
    },
  };
}

function readState(database: GatewayDatabase): WorkerImageDriftState {
  const encoded = database.getMeta(DRIFT_META_KEY);
  if (!encoded) return emptyState();
  try {
    const parsed = JSON.parse(encoded) as Partial<WorkerImageDriftState>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyState();
    return {
      version: STATE_VERSION,
      blocked: isRecord(parsed.blocked) ? parsed.blocked as Record<string, WorkerImageDriftRecord> : {},
      driftAudit: Array.isArray(parsed.driftAudit) ? parsed.driftAudit : [],
      verificationAudit: Array.isArray(parsed.verificationAudit) ? parsed.verificationAudit : [],
      clearAudit: Array.isArray(parsed.clearAudit) ? parsed.clearAudit : [],
    };
  } catch {
    return emptyState();
  }
}

function writeState(database: GatewayDatabase, state: WorkerImageDriftState): void {
  database.setMeta(DRIFT_META_KEY, JSON.stringify(state));
}

function emptyState(): WorkerImageDriftState {
  return {
    version: STATE_VERSION,
    blocked: {},
    driftAudit: [],
    verificationAudit: [],
    clearAudit: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIMIT) {
    throw workerImageError("worker_image_drift_audit_limit_invalid", "Worker image drift audit limit is invalid");
  }
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}
