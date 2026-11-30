import { createHash } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { GatewaySettingsStore } from "../settings/store";
import type { SelectedWorkerImageVersion } from "./worker-image-catalog";
import {
  assertWorkerImageContract,
  isPinnedWorkerImageReference,
  isValidWorkerImageDigest,
  workerImageError,
  type ContractedSelectedWorkerImageVersion,
  type GatewayWorkerCompatibility,
  type WorkerImageCompatibilityContract,
} from "./worker-image-contract";

/**
 * Worker 基础镜像升级、回滚与版本生命周期的审计（设计文档 §8.1/§8.2）。
 *
 * 设计约束：
 * - 切换只改“后续启动的 Worker 使用的选择”，运行中槽位/任务继续使用其冻结版本，
 *   因此升级路径不持有 runtime，结构上不可能重启旧槽位。
 * - 升级先预检，再拉取并校验 digest；任何失败都保留旧 digest（失败即回滚）。
 * - 回滚只改选择引用，本身不迁移/降级数据库 schema。
 * - 每次变更落审计：动作、操作人摘要、旧/新版本、原因、结果与是否回滚。
 */

const LIFECYCLE_META_KEY = "worker.image.lifecycle";
const LIFECYCLE_LIMIT = 100;
const SCHEMA_VERSION = 1;

export type WorkerImageSettingsPort = Pick<
  GatewaySettingsStore,
  "read" | "selectWorkerImageVersion" | "workerImageHistory"
>;

export type WorkerImageUpgradeActor = {
  userId: string;
  companyId: string;
  haGroupId: string;
};

export type WorkerImageLifecycleAction = "upgrade" | "rollback";

export interface WorkerImageLifecycleOperation {
  operationId: string;
  action: WorkerImageLifecycleAction;
  idempotencyKey: string | null;
  fromVersionId: string | null;
  fromDigest: string | null;
  toVersionId: string;
  toDigest: string;
  toVersionTag: string;
  reason: string | null;
  actorUserDigest: string;
  occurredAt: string;
  result: "applied" | "failed";
  failureCode: string | null;
  rolledBack: boolean;
  schemaDowngraded: false;
}

export type WorkerImageUpgradeCheckKey = "release" | "digest" | "contract" | "schema" | "disk" | "image" | "tasks";

export interface WorkerImageUpgradeCheck {
  key: WorkerImageUpgradeCheckKey;
  status: "pass" | "fail";
  detail: string;
}

export interface PreflightWorkerImageUpgradeInput {
  target: ContractedSelectedWorkerImageVersion;
  gateway: GatewayWorkerCompatibility;
  current: SelectedWorkerImageVersion | null;
  diskFreeBytes: number;
  requiredDiskBytes: number;
  imageAvailable: boolean;
  runningTaskCount: number;
  allowRolling: boolean;
}

export interface PreflightWorkerImageUpgradeResult {
  ok: boolean;
  code?: string;
  checks: readonly WorkerImageUpgradeCheck[];
}

export function preflightWorkerImageUpgrade(
  input: PreflightWorkerImageUpgradeInput,
): PreflightWorkerImageUpgradeResult {
  const checks: WorkerImageUpgradeCheck[] = [];
  const fail = (key: WorkerImageUpgradeCheckKey, code: string, detail: string): PreflightWorkerImageUpgradeResult => {
    checks.push({ key, status: "fail", detail });
    return { ok: false, code, checks };
  };

  if (input.current && input.current.versionId === input.target.versionId
    && input.current.digest === input.target.digest) {
    return fail("release", "worker_image_already_current", "目标版本已是当前生效版本");
  }
  checks.push({ key: "release", status: "pass", detail: `目标版本 ${input.target.versionTag}` });

  if (!isPinnedWorkerImageReference(input.target.imageReference)
    || !isValidWorkerImageDigest(input.target.digest)
    || !input.target.imageReference.endsWith(`@${input.target.digest}`)
    || !/^[a-f0-9]{32}$/u.test(input.target.versionId)) {
    return fail("digest", "worker_image_digest_required", "镜像必须使用 sha256 digest 固定引用");
  }
  checks.push({ key: "digest", status: "pass", detail: `digest ${input.target.digest}` });

  let contract: WorkerImageCompatibilityContract;
  try {
    contract = assertWorkerImageContract({
      digest: input.target.digest,
      contract: input.target.contract,
      gateway: input.gateway,
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "worker_image_contract_incompatible";
    if (code === "worker_image_schema_incompatible") {
      return fail("schema", code, "镜像要求的 DB schema 高于网关当前 schema");
    }
    return fail("contract", code, "镜像兼容契约与网关不一致");
  }
  checks.push({ key: "contract", status: "pass", detail: `契约版本 ${contract.contractVersion}` });
  checks.push({ key: "schema", status: "pass", detail: "schema 向前兼容，回滚不迁移 schema" });

  if (!Number.isFinite(input.diskFreeBytes) || input.diskFreeBytes < input.requiredDiskBytes) {
    return fail("disk", "worker_image_upgrade_disk_insufficient", "升级所需磁盘空间不足");
  }
  checks.push({ key: "disk", status: "pass", detail: "磁盘空间满足" });

  if (!input.imageAvailable) {
    return fail("image", "worker_image_unavailable", "目标镜像在镜像目录/本地 registry 中不可用");
  }
  checks.push({ key: "image", status: "pass", detail: "镜像可用" });

  if (input.runningTaskCount > 0 && !input.allowRolling) {
    return fail("tasks", "worker_image_upgrade_tasks_running", "存在运行中任务且未允许滚动切换");
  }
  checks.push({
    key: "tasks",
    status: "pass",
    detail: input.runningTaskCount > 0 ? "滚动切换：运行中任务保留旧版本" : "无运行中任务",
  });

  return { ok: true, checks };
}

export interface WorkerImageUpgradeDependencies {
  database: GatewayDatabase;
  settings: WorkerImageSettingsPort;
  gateway: GatewayWorkerCompatibility;
  inspectImage(input: { imageReference: string; digest: string }): Promise<{ available: boolean }>;
  pullImage(input: { imageReference: string; digest: string }): Promise<{ digest: string }>;
  diskFreeBytes(): number | Promise<number>;
  runningTaskCount(): number | Promise<number>;
  now?: () => Date;
}

export interface WorkerImageUpgradeInput {
  expectedVersion: number;
  target: ContractedSelectedWorkerImageVersion;
  actor: WorkerImageUpgradeActor;
  requiredDiskBytes?: number;
  allowRolling?: boolean;
  reason?: string | null;
  idempotencyKey?: string | null;
  probe?: (input: { target: ContractedSelectedWorkerImageVersion }) => Promise<boolean>;
}

export interface WorkerImageUpgradeSuccess {
  ok: true;
  idempotent: boolean;
  settings: WorkerImageSettingsSnapshot;
  previous: SelectedWorkerImageVersion | null;
  target: SelectedWorkerImageVersion;
}

export interface WorkerImageUpgradeFailure {
  ok: false;
  code: string;
  checks: readonly WorkerImageUpgradeCheck[];
  rolledBack: boolean;
  settings: WorkerImageSettingsSnapshot;
}

export type WorkerImageUpgradeResult = WorkerImageUpgradeSuccess | WorkerImageUpgradeFailure;

export interface WorkerImageSettingsSnapshot {
  version: number;
  workerImageVersion: SelectedWorkerImageVersion | null;
}

export async function applyWorkerImageUpgrade(
  dependencies: WorkerImageUpgradeDependencies,
  input: WorkerImageUpgradeInput,
): Promise<WorkerImageUpgradeResult> {
  const now = dependencies.now ?? (() => new Date());
  const current = readSettings(dependencies.settings);
  const previous = current.workerImageVersion;

  const idempotent = findIdempotentOperation(dependencies.database, input.idempotencyKey, "upgrade");
  if (idempotent) {
    if (idempotent.result === "applied") {
      return {
        ok: true,
        idempotent: true,
        settings: current,
        previous,
        target: targetSelection(input.target),
      };
    }
    return {
      ok: false,
      code: idempotent.failureCode ?? "worker_image_upgrade_failed",
      checks: [],
      rolledBack: idempotent.rolledBack,
      settings: current,
    };
  }

  if (input.expectedVersion !== current.version) {
    return {
      ok: false,
      code: "gateway_settings_version_conflict",
      checks: [],
      rolledBack: false,
      settings: current,
    };
  }

  let checks: readonly WorkerImageUpgradeCheck[] = [];
  const failure = (code: string, rolledBack: boolean): WorkerImageUpgradeFailure => {
    appendOperation(dependencies.database, operationFor({
      action: "upgrade",
      input,
      previous,
      occurredAt: now().toISOString(),
      actorUserDigest: digestActor(input.actor),
      result: "failed",
      failureCode: code,
      rolledBack,
    }));
    return {
      ok: false,
      code,
      checks,
      rolledBack,
      settings: readSettings(dependencies.settings),
    };
  };

  const diskFreeBytes = await dependencies.diskFreeBytes();
  const runningTaskCount = await dependencies.runningTaskCount();
  let imageAvailable = false;
  try {
    imageAvailable = (await dependencies.inspectImage({
      imageReference: input.target.imageReference,
      digest: input.target.digest,
    })).available;
  } catch {
    imageAvailable = false;
  }
  const preflight = preflightWorkerImageUpgrade({
    target: input.target,
    gateway: dependencies.gateway,
    current: previous,
    diskFreeBytes,
    requiredDiskBytes: input.requiredDiskBytes ?? 0,
    imageAvailable,
    runningTaskCount,
    allowRolling: input.allowRolling ?? false,
  });
  checks = preflight.checks;
  if (!preflight.ok) {
    return failure(preflight.code ?? "worker_image_upgrade_failed", false);
  }

  let pulledDigest: string;
  try {
    pulledDigest = (await dependencies.pullImage({
      imageReference: input.target.imageReference,
      digest: input.target.digest,
    })).digest;
  } catch {
    return failure("worker_image_pull_failed", true);
  }
  if (!isValidWorkerImageDigest(pulledDigest) || pulledDigest !== input.target.digest) {
    return failure("worker_image_digest_mismatch", true);
  }

  let updated: WorkerImageSettingsSnapshot;
  try {
    updated = snapshotSettings(dependencies.settings.selectWorkerImageVersion({
      expectedVersion: input.expectedVersion,
      workerImageVersion: targetSelection(input.target),
      actor: { ...input.actor },
      now: now(),
    }));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "worker_image_upgrade_failed";
    return { ok: false, code, checks, rolledBack: false, settings: readSettings(dependencies.settings) };
  }

  if (input.probe) {
    let healthy = false;
    try {
      healthy = await input.probe({ target: input.target });
    } catch {
      healthy = false;
    }
    if (!healthy) {
      let rolledBack = false;
      if (previous) {
        try {
          updated = snapshotSettings(dependencies.settings.selectWorkerImageVersion({
            expectedVersion: updated.version,
            workerImageVersion: previous,
            actor: { ...input.actor },
            now: now(),
          }));
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }
      appendOperation(dependencies.database, operationFor({
        action: "upgrade",
        input,
        previous,
        occurredAt: now().toISOString(),
        actorUserDigest: digestActor(input.actor),
        result: "failed",
        failureCode: "worker_image_upgrade_probe_failed",
        rolledBack,
      }));
      return {
        ok: false,
        code: "worker_image_upgrade_probe_failed",
        checks,
        rolledBack,
        settings: readSettings(dependencies.settings),
      };
    }
  }

  appendOperation(dependencies.database, operationFor({
    action: "upgrade",
    input,
    previous,
    occurredAt: now().toISOString(),
    actorUserDigest: digestActor(input.actor),
    result: "applied",
    failureCode: null,
    rolledBack: false,
  }));
  return {
    ok: true,
    idempotent: false,
    settings: updated,
    previous,
    target: targetSelection(input.target),
  };
}

export interface WorkerImageRollbackInput {
  expectedVersion: number;
  target: ContractedSelectedWorkerImageVersion;
  reason: string;
  actor: WorkerImageUpgradeActor;
  idempotencyKey?: string | null;
}

export interface WorkerImageRollbackSuccess {
  ok: true;
  idempotent: boolean;
  settings: WorkerImageSettingsSnapshot;
  previous: SelectedWorkerImageVersion;
  target: SelectedWorkerImageVersion;
  schemaDowngraded: false;
}

export interface WorkerImageRollbackFailure {
  ok: false;
  code: string;
  settings: WorkerImageSettingsSnapshot;
}

export type WorkerImageRollbackResult = WorkerImageRollbackSuccess | WorkerImageRollbackFailure;

export async function rollbackWorkerImageVersion(
  dependencies: WorkerImageUpgradeDependencies,
  input: WorkerImageRollbackInput,
): Promise<WorkerImageRollbackResult> {
  const now = dependencies.now ?? (() => new Date());
  const current = readSettings(dependencies.settings);
  const previous = current.workerImageVersion;
  const target = targetSelection(input.target);

  const idempotent = findIdempotentOperation(dependencies.database, input.idempotencyKey, "rollback");
  if (idempotent) {
    if (idempotent.result === "applied") {
      return {
        ok: true,
        idempotent: true,
        settings: current,
        previous: previous ?? target,
        target,
        schemaDowngraded: false,
      };
    }
    return { ok: false, code: idempotent.failureCode ?? "worker_image_rollback_failed", settings: current };
  }

  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) {
    return { ok: false, code: "worker_image_rollback_reason_required", settings: current };
  }
  if (!previous) {
    return { ok: false, code: "worker_image_rollback_unavailable", settings: current };
  }
  if (previous.versionId === target.versionId && previous.digest === target.digest) {
    return { ok: true, idempotent: true, settings: current, previous, target, schemaDowngraded: false };
  }

  if (!isPinnedWorkerImageReference(target.imageReference) || !isValidWorkerImageDigest(target.digest)) {
    return { ok: false, code: "worker_image_rollback_target_invalid", settings: current };
  }
  const history = dependencies.settings.workerImageHistory();
  if (!history.some((entry) => entry.versionId === target.versionId && entry.digest === target.digest)) {
    return { ok: false, code: "worker_image_rollback_target_invalid", settings: current };
  }
  if (!input.target.contract) {
    return { ok: false, code: "worker_image_rollback_target_invalid", settings: current };
  }
  if (input.target.contract.contractVersion !== dependencies.gateway.contractVersion) {
    return { ok: false, code: "worker_image_rollback_incompatible", settings: current };
  }
  if (!Number.isSafeInteger(input.target.contract.schemaVersion) || input.target.contract.schemaVersion < 1) {
    return { ok: false, code: "worker_image_rollback_target_invalid", settings: current };
  }
  if (input.target.contract.schemaVersion > dependencies.gateway.schemaVersion) {
    return { ok: false, code: "worker_image_schema_incompatible", settings: current };
  }
  if (input.expectedVersion !== current.version) {
    return { ok: false, code: "gateway_settings_version_conflict", settings: current };
  }

  let updated: WorkerImageSettingsSnapshot;
  try {
    updated = snapshotSettings(dependencies.settings.selectWorkerImageVersion({
      expectedVersion: input.expectedVersion,
      workerImageVersion: target,
      actor: { ...input.actor },
      now: now(),
    }));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "worker_image_rollback_failed";
    return { ok: false, code, settings: readSettings(dependencies.settings) };
  }

  appendOperation(dependencies.database, operationFor({
    action: "rollback",
    input: {
      target: input.target,
      reason,
      idempotencyKey: input.idempotencyKey ?? null,
    },
    previous,
    occurredAt: now().toISOString(),
    actorUserDigest: digestActor(input.actor),
    result: "applied",
    failureCode: null,
    rolledBack: false,
  }));
  return {
    ok: true,
    idempotent: false,
    settings: updated,
    previous,
    target,
    schemaDowngraded: false,
  };
}

export function workerImageLifecycleAudit(
  database: GatewayDatabase,
  limit = LIFECYCLE_LIMIT,
): readonly WorkerImageLifecycleOperation[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > LIFECYCLE_LIMIT) {
    throw workerImageError("worker_image_lifecycle_limit_invalid", "Worker image lifecycle audit limit is invalid");
  }
  return readState(database).operations.slice(0, limit);
}

function readSettings(settings: WorkerImageSettingsPort): WorkerImageSettingsSnapshot {
  return snapshotSettings(settings.read({
    fallback: { workerRuntime: null, modelAliases: [], residentSlots: 1, elasticLimit: 0 },
  }));
}

function snapshotSettings(view: { version: number; workerImageVersion: SelectedWorkerImageVersion | null }): WorkerImageSettingsSnapshot {
  return {
    version: view.version,
    workerImageVersion: view.workerImageVersion ? { ...view.workerImageVersion } : null,
  };
}

function targetSelection(target: ContractedSelectedWorkerImageVersion): SelectedWorkerImageVersion {
  const { contract: _contract, ...selection } = target;
  return {
    versionId: selection.versionId,
    sourceId: selection.sourceId,
    sourceName: selection.sourceName,
    versionTag: selection.versionTag,
    repository: selection.repository,
    digest: selection.digest,
    imageReference: selection.imageReference,
  };
}

function operationFor(input: {
  action: WorkerImageLifecycleAction;
  input: { target: ContractedSelectedWorkerImageVersion; reason?: string | null; idempotencyKey?: string | null };
  previous: SelectedWorkerImageVersion | null;
  occurredAt: string;
  actorUserDigest: string;
  result: "applied" | "failed";
  failureCode: string | null;
  rolledBack: boolean;
}): WorkerImageLifecycleOperation {
  return {
    operationId: digest([
      "worker-image-lifecycle",
      input.action,
      input.previous?.versionId ?? "",
      input.input.target.versionId,
      input.occurredAt,
      input.actorUserDigest,
    ].join("\0")),
    action: input.action,
    idempotencyKey: input.input.idempotencyKey?.trim() || null,
    fromVersionId: input.previous?.versionId ?? null,
    fromDigest: input.previous?.digest ?? null,
    toVersionId: input.input.target.versionId,
    toDigest: input.input.target.digest,
    toVersionTag: input.input.target.versionTag,
    reason: input.input.reason?.trim() || null,
    actorUserDigest: input.actorUserDigest,
    occurredAt: input.occurredAt,
    result: input.result,
    failureCode: input.failureCode,
    rolledBack: input.rolledBack,
    schemaDowngraded: false,
  };
}

function findIdempotentOperation(
  database: GatewayDatabase,
  idempotencyKey: string | null | undefined,
  action: WorkerImageLifecycleAction,
): WorkerImageLifecycleOperation | null {
  const key = idempotencyKey?.trim();
  if (!key) return null;
  return readState(database).operations.find((operation) => (
    operation.idempotencyKey === key && operation.action === action
  )) ?? null;
}

interface WorkerImageLifecycleState {
  version: 1;
  operations: WorkerImageLifecycleOperation[];
}

function readState(database: GatewayDatabase): WorkerImageLifecycleState {
  const encoded = database.getMeta(LIFECYCLE_META_KEY);
  if (!encoded) return { version: SCHEMA_VERSION, operations: [] };
  try {
    const parsed = JSON.parse(encoded) as Partial<WorkerImageLifecycleState>;
    if (!parsed || !Array.isArray(parsed.operations)) return { version: SCHEMA_VERSION, operations: [] };
    return {
      version: SCHEMA_VERSION,
      operations: parsed.operations as WorkerImageLifecycleOperation[],
    };
  } catch {
    return { version: SCHEMA_VERSION, operations: [] };
  }
}

function appendOperation(database: GatewayDatabase, operation: WorkerImageLifecycleOperation): void {
  const state = readState(database);
  const operations = [operation, ...state.operations].slice(0, LIFECYCLE_LIMIT);
  database.setMeta(LIFECYCLE_META_KEY, JSON.stringify({ version: SCHEMA_VERSION, operations }));
}

function digestActor(actor: WorkerImageUpgradeActor): string {
  return digest(["worker-image-actor", actor.userId, actor.companyId, actor.haGroupId].join("\0"));
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}
