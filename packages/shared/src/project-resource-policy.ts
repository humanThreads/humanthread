import { createHash } from "node:crypto";

import { z } from "zod";
import {
  loopConfigurationWaitingReasonSchema,
  type LoopConfigurationWaitingReason,
} from "./loop-engine";

const md5IdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const packageIdentitySchema = z.object({
  packageId: z.string().trim().min(3).max(191),
  version: z.string().trim().min(1).max(128),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  nodeType: z.string().trim().min(3).max(191),
  protocolVersion: z.literal(1).default(1),
}).strict();
const networkTargetSchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().positive().max(65_535),
  protocol: z.enum(["tcp", "https"]),
}).strict();

export const PROJECT_RESOURCE_POLICY_SCHEMA_VERSION = 1 as const;

export const projectResourceAssetKindSchema = z.enum(["text", "image", "video", "node"]);
export const projectResourceSecretScopeSchema = z.enum(["project", "company"]);

export const projectResourcePolicySchema = z.object({
  schemaVersion: z.literal(PROJECT_RESOURCE_POLICY_SCHEMA_VERSION),
  allowedWorkerPoolIds: z.array(md5IdSchema).max(64).transform((values) => [...new Set(values)].sort()),
  allowedPackageVersions: z.array(packageIdentitySchema).max(512).transform((values) => {
    const unique = new Map(values.map((value) => [
      [value.packageId, value.version, value.digest, value.nodeType, value.protocolVersion].join("\0"),
      value,
    ]));
    return [...unique.values()].sort((left, right) => (
      [left.packageId, left.version, left.nodeType, left.digest].join("\0")
        .localeCompare([right.packageId, right.version, right.nodeType, right.digest].join("\0"))
    ));
  }),
  limits: z.object({
    maxConcurrency: z.number().int().positive().max(128),
    maxCpu: z.number().int().positive().max(1_024),
    maxMemoryMb: z.number().int().positive().max(4_194_304),
    maxGpu: z.number().int().nonnegative().max(128),
    /** Omitted legacy policies fail closed for non-zero disk requests. */
    maxDiskMb: z.number().int().positive().max(16_777_216).optional(),
    maxDurationMs: z.number().int().positive().max(7 * 24 * 60 * 60 * 1_000),
    maxCostUsd: z.number().nonnegative().finite().max(1_000_000),
  }).strict(),
  network: z.object({
    mode: z.enum(["none", "allowlisted"]),
    targets: z.array(networkTargetSchema).max(256),
  }).strict(),
  dataBoundaries: z.object({
    allowedAssetKinds: z.array(projectResourceAssetKindSchema).max(32).transform(sortUnique),
    desktopCrossProjectRead: z.literal(false),
    allowedSecretScopes: z.array(projectResourceSecretScopeSchema).max(8).transform(sortUnique),
  }).strict(),
  approval: z.object({
    requiredForNewPermissions: z.boolean(),
    requiredForProduction: z.boolean(),
  }).strict(),
}).strict().superRefine((policy, context) => {
  if (policy.network.mode === "none" && policy.network.targets.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["network", "targets"],
      message: "A disabled network cannot declare targets",
    });
  }
});

export type ProjectResourcePolicy = z.infer<typeof projectResourcePolicySchema>;
export type ProjectResourcePackageIdentity = z.infer<typeof packageIdentitySchema>;
export type ProjectResourceNetworkTarget = z.infer<typeof networkTargetSchema>;
export function projectResourcePolicyDigest(rawPolicy: unknown): `sha256:${string}` {
  const policy = projectResourcePolicySchema.parse(rawPolicy);
  return `sha256:${createHash("sha256").update(canonicalJson(policy)).digest("hex")}`;
}

export type ProjectResourceDenialReason =
  | "worker_pool_not_allowed"
  | "worker_capability_mismatch"
  | "resource_limit_exceeded"
  | "network_not_allowed"
  | "data_boundary_violation"
  | "resource_policy_invalid";

export type ProjectResourceDecision =
  | { allowed: true }
  | { allowed: false; reason: ProjectResourceDenialReason; repairAction: string };

export type ProjectResourceDecisionInput = {
  workerPoolId: string;
  workerCompanyId: string;
  projectCompanyId: string;
  worker: {
    status: string;
    health: string;
    processEpoch: string;
    concurrency: number;
    cpu: number;
    memoryMb: number;
    gpu: number;
    diskMb: number;
    assetKinds: string[];
    secretScopes: string[];
    networkTargets: ProjectResourceNetworkTarget[];
    packages: ProjectResourcePackageIdentity[];
  };
  required: {
    concurrency: number;
    cpu: number;
    memoryMb: number;
    gpu: number;
    diskMb: number;
    /** Execution timeout and spend are project budgets, not Worker capacity. */
    durationMs?: number;
    costUsd?: number;
    assetKinds: string[];
    secretScopes: string[];
    networkTargets: ProjectResourceNetworkTarget[];
    packages: ProjectResourcePackageIdentity[];
  };
};

export const LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION = 1 as const;

export const loopConfigurationWaitDtoSchema = z.object({
  schemaVersion: z.literal(LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION),
  code: loopConfigurationWaitingReasonSchema,
  waitingReason: loopConfigurationWaitingReasonSchema,
  repairAction: z.string().trim().min(1).max(512),
  configurationVersion: z.string().trim().min(1).max(256),
  repairRoute: z.string().trim().min(1).max(512),
}).strict();

export type LoopConfigurationWaitDto = z.infer<typeof loopConfigurationWaitDtoSchema>;

export const projectResourcePolicySummarySchema = z.object({
  schemaVersion: z.literal(PROJECT_RESOURCE_POLICY_SCHEMA_VERSION),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  workerPoolCount: z.number().int().nonnegative().max(64),
  limits: z.object({
    maxConcurrency: z.number().int().positive().max(128),
    maxCpu: z.number().int().positive().max(1_024),
    maxMemoryMb: z.number().int().positive().max(4_194_304),
    maxGpu: z.number().int().nonnegative().max(128),
    maxDiskMb: z.number().int().positive().max(16_777_216).optional(),
    maxDurationMs: z.number().int().positive().max(7 * 24 * 60 * 60 * 1_000),
    maxCostUsd: z.number().nonnegative().finite().max(1_000_000),
  }).strict(),
  networkMode: z.enum(["none", "allowlisted"]),
  assetKinds: z.array(projectResourceAssetKindSchema),
  secretScopes: z.array(projectResourceSecretScopeSchema),
  approval: z.object({
    requiredForNewPermissions: z.boolean(),
    requiredForProduction: z.boolean(),
  }).strict(),
}).strict();

export type ProjectResourcePolicySummary = z.infer<typeof projectResourcePolicySummarySchema>;

const workerPoolResourceSummaryInputSchema = z.object({
  id: md5IdSchema,
  ownerType: z.enum(["personal", "company"]),
  displayName: z.string().trim().min(1).max(191),
  status: z.string().trim().min(1).max(64),
  health: z.string().trim().min(1).max(64),
  maxConcurrentRuns: z.number().int().nonnegative().max(16_384),
  currentRuns: z.number().int().nonnegative().max(16_384),
  capacity: z.number().int().nonnegative().max(16_384),
}).passthrough();

export const workerPoolResourceSummarySchema = z.object({
  id: md5IdSchema,
  ownerType: z.enum(["personal", "company"]),
  displayName: z.string().trim().min(1).max(191),
  status: z.string().trim().min(1).max(64),
  health: z.string().trim().min(1).max(64),
  capacity: z.object({
    maxConcurrentRuns: z.number().int().nonnegative().max(16_384),
    currentRuns: z.number().int().nonnegative().max(16_384),
    availableRuns: z.number().int().nonnegative().max(16_384),
  }).strict(),
}).strict();

export type WorkerPoolResourceSummary = z.infer<typeof workerPoolResourceSummarySchema>;

const resourceRepairActions: Record<LoopConfigurationWaitingReason, string> = {
  workspace_missing: "为项目绑定可用的工作区后重试",
  workspace_stale: "重新验证项目工作区后重试",
  runtime_missing: "启动并连接可用的执行运行时后重试",
  runtime_unauthenticated: "完成执行运行时认证后重试",
  provider_not_allowed: "调整绑定允许的模型提供方后重试",
  profile_not_allowed: "调整绑定允许的 Agent Profile 后重试",
  worker_offline: "启动 Worker 并等待健康检查通过后重试",
  repository_credential_unverified: "重新验证项目仓库凭证后重试",
  grant_missing: "为项目补充执行授权后重试",
  plugin_capability_missing: "在 Worker 安装并启用节点所需的精确插件版本",
  plugin_grant_missing: "为项目授权节点所需的插件版本后重试",
  plugin_installation_unavailable: "重新安装插件或选择可用版本后重试",
  plugin_scan_pending: "等待插件安全扫描通过后重试",
  worker_pool_not_allowed: "通过公司执行网关配置健康且启用的执行资源",
  worker_capability_mismatch: "在 Worker 安装并启用节点所需的精确插件版本",
  resource_limit_exceeded: "降低节点资源需求或为公司项目授权更高容量的 Worker",
  network_not_allowed: "将网络目标加入项目白名单或关闭网络访问",
  data_boundary_violation: "调整项目允许的资产或凭证作用域后重试",
  resource_policy_invalid: "通过执行网关核对项目执行资源后重试",
};

export function buildLoopConfigurationWaitDto(input: {
  waitingReason: LoopConfigurationWaitingReason;
  configurationVersion: string;
  projectId: string;
  readinessEvidence?: unknown;
}): LoopConfigurationWaitDto {
  const parsedReason = loopConfigurationWaitingReasonSchema.safeParse(input.waitingReason);
  const projectedConfigurationVersion = storedConfigurationVersion(input.readinessEvidence)
    ?? input.configurationVersion;
  const configurationVersion = typeof projectedConfigurationVersion === "string"
    && projectedConfigurationVersion.trim().length > 0
    && projectedConfigurationVersion.length <= 256
    ? projectedConfigurationVersion
    : input.configurationVersion;
  const code = parsedReason.success && isNonSensitiveProjection(input.readinessEvidence || !input.readinessEvidence)
    ? parsedReason.data
    : "resource_policy_invalid";
  const projectId = input.projectId.trim();
  return loopConfigurationWaitDtoSchema.parse({
    schemaVersion: LOOP_CONFIGURATION_WAIT_DTO_SCHEMA_VERSION,
    code,
    waitingReason: code,
    repairAction: resourceRepairActions[code],
    configurationVersion,
    repairRoute: code === "worker_pool_not_allowed"
      || code === "worker_capability_mismatch"
      || code === "resource_limit_exceeded"
      || code === "network_not_allowed"
      || code === "data_boundary_violation"
      || code === "resource_policy_invalid"
      ? `/projects/${projectId}/settings?tab=overview`
      : "/settings/agents",
  });
}

export function buildProjectResourcePolicySummary(rawPolicy: unknown): ProjectResourcePolicySummary {
  const policy = projectResourcePolicySchema.parse(rawPolicy);
  return projectResourcePolicySummarySchema.parse({
    schemaVersion: policy.schemaVersion,
    digest: projectResourcePolicyDigest(policy),
    workerPoolCount: policy.allowedWorkerPoolIds.length,
    limits: policy.limits,
    networkMode: policy.network.mode,
    assetKinds: policy.dataBoundaries.allowedAssetKinds,
    secretScopes: policy.dataBoundaries.allowedSecretScopes,
    approval: policy.approval,
  });
}

export function buildWorkerPoolResourceSummary(rawPool: unknown): WorkerPoolResourceSummary {
  const pool = workerPoolResourceSummaryInputSchema.parse(rawPool);
  return workerPoolResourceSummarySchema.parse({
    id: pool.id,
    ownerType: pool.ownerType,
    displayName: pool.displayName,
    status: pool.status,
    health: pool.health,
    capacity: {
      maxConcurrentRuns: pool.maxConcurrentRuns,
      currentRuns: pool.currentRuns,
      availableRuns: pool.capacity,
    },
  });
}

export function resolveProjectResourceDecision(
  input: ProjectResourceDecisionInput,
  rawPolicy: unknown,
): ProjectResourceDecision {
  const parsedPolicy = projectResourcePolicySchema.safeParse(rawPolicy);
  if (!parsedPolicy.success) {
    return denial("resource_policy_invalid", "重新保存项目资源策略后重试");
  }
  const policy = parsedPolicy.data;
  if (
    input.workerCompanyId !== input.projectCompanyId
    || !policy.allowedWorkerPoolIds.includes(input.workerPoolId)
    || input.worker.status !== "active"
    || !["idle", "running", "degraded"].includes(input.worker.health)
  ) {
    return policy.allowedWorkerPoolIds.length === 0
      ? denial("worker_pool_not_allowed", "为项目选择并授权一个公司 Worker Pool")
      : denial("worker_pool_not_allowed", "为公司项目授权一个健康且启用的 Worker Pool");
  }
  if (!requiredPackagesMatch(input.worker.packages, input.required.packages, policy.allowedPackageVersions)) {
    return denial("worker_capability_mismatch", "在 Worker 安装并启用节点所需的精确插件版本");
  }
  if (exceedsLimits(input.required, policy.limits)) {
    return denial("resource_limit_exceeded", "降低节点资源需求或为公司项目授权更高容量的 Worker");
  }
  const requiredNetwork = networkTargetsNotReachableByWorker(input.required.networkTargets, input.worker.networkTargets);
  if (requiredNetwork.length > 0) {
    return denial("network_not_allowed", "在 Worker 打通节点所需的网络目标后重试");
  }
  if (!networkAllowed(input.required.networkTargets, policy.network)) {
    return denial("network_not_allowed", "将网络目标加入项目白名单或关闭网络访问");
  }
  if (
    !input.required.assetKinds.every((kind) => policy.dataBoundaries.allowedAssetKinds.includes(kind as never))
    || !input.required.secretScopes.every((scope) => policy.dataBoundaries.allowedSecretScopes.includes(scope as never))
  ) {
    return denial("data_boundary_violation", "调整项目允许的资产或凭证作用域后重试");
  }
  if (
    exceedsWorkerCapacity(input.worker, input.required)
    || !input.required.assetKinds.every((kind) => input.worker.assetKinds.includes(kind))
    || !input.required.secretScopes.every((scope) => input.worker.secretScopes.includes(scope))
  ) {
    return denial("resource_limit_exceeded", "降低节点资源需求或为公司项目授权更高容量的 Worker");
  }
  return { allowed: true };
}

function requiredPackagesMatch(
  installed: ProjectResourcePackageIdentity[],
  required: ProjectResourcePackageIdentity[],
  allowed: ProjectResourcePackageIdentity[],
): boolean {
  const installedKeys = new Set(installed.map(packageKey));
  const allowedKeys = new Set(allowed.length === 0 ? installed.map(packageKey) : allowed.map(packageKey));
  return required.every((entry) => installedKeys.has(packageKey(entry)) && allowedKeys.has(packageKey(entry)));
}

function exceedsLimits(
  required: ProjectResourceDecisionInput["required"],
  limits: ProjectResourcePolicy["limits"],
): boolean {
  return required.concurrency > limits.maxConcurrency
    || required.cpu > limits.maxCpu
    || required.memoryMb > limits.maxMemoryMb
    || required.gpu > limits.maxGpu
    || required.diskMb > (limits.maxDiskMb ?? 0)
    || (required.durationMs ?? 0) > limits.maxDurationMs
    || (required.costUsd ?? 0) > limits.maxCostUsd;
}

function exceedsWorkerCapacity(
  worker: ProjectResourceDecisionInput["worker"],
  required: ProjectResourceDecisionInput["required"],
): boolean {
  return required.concurrency > worker.concurrency
    || required.cpu > worker.cpu
    || required.memoryMb > worker.memoryMb
    || required.gpu > worker.gpu
    || required.diskMb > worker.diskMb;
}

function networkAllowed(
  required: ProjectResourceNetworkTarget[],
  network: ProjectResourcePolicy["network"],
): boolean {
  if (required.length === 0) return true;
  if (network.mode === "none") return false;
  const allowed = new Set(network.targets.map(networkKey));
  return required.every((target) => allowed.has(networkKey(target)));
}

function networkTargetsNotReachableByWorker(
  required: ProjectResourceNetworkTarget[],
  workerTargets: ProjectResourceNetworkTarget[],
): ProjectResourceNetworkTarget[] {
  const reachable = new Set(workerTargets.map(networkKey));
  return required.filter((target) => !reachable.has(networkKey(target)));
}

function packageKey(value: ProjectResourcePackageIdentity): string {
  return [value.packageId, value.version, value.digest, value.nodeType, String(value.protocolVersion)].join("\0");
}

function networkKey(value: ProjectResourceNetworkTarget): string {
  return [value.host.toLowerCase(), String(value.port), value.protocol].join("\0");
}

function denial(reason: ProjectResourceDenialReason, repairAction: string): ProjectResourceDecision {
  return { allowed: false, reason, repairAction };
}

function storedConfigurationVersion(value: unknown): string | null {
  if (!isRecord(value) || !("configurationVersion" in value)) return null;
  return typeof value.configurationVersion === "string" ? value.configurationVersion : null;
}

function isNonSensitiveProjection(value: unknown): boolean {
  return !sensitiveProjectionKeyPattern.test(JSON.stringify(value));
}

const sensitiveProjectionKeyPattern = /token|password|secret|credential|authorization|cookie|api[_-]?key|dsn|database[_-]?url|private[_-]?key|ssh[_-]?key|basic[_-]?auth|access[_-]?key|client[_-]?secret|environment|connection/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new TypeError("ResourcePolicy must be a JSON value");
}
