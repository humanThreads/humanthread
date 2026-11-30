import { z } from "zod";
import {
  buildLoopConfigurationWaitDto,
  loopConfigurationWaitingReasonSchema,
  loopDefinitionScopeSchema,
  projectResourcePolicySchema,
  workerBranchPatternSchema,
  type LoopConfigurationWaitDto,
} from "@humanthread/shared";

const boundedId = z.string().trim().min(1).max(96);
const commandId = z.string().trim().min(1).max(128);
const description = z.string().max(10_000).nullable().optional();
const workerPoolId = z.string().regex(/^[a-f0-9]{32}$/u);
const workerStageConfigurationSchema = z.object({
  siteId: z.string().regex(/^[a-f0-9]{32}$/u),
  model: z.string().trim().min(1).max(191),
  reasoningEffort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]),
  requireGitDelivery: z.boolean().optional(),
}).strict();

export const createLoopDraftRequestSchema = z.object({
  commandId,
  spaceId: boundedId,
  scope: loopDefinitionScopeSchema.optional().default("task"),
  name: z.string().trim().min(1).max(191),
  description,
  graph: z.unknown(),
}).strict();

export const loopDefinitionListQuerySchema = z.object({
  spaceId: boundedId,
}).strict();

export const updateLoopDraftRequestSchema = z.object({
  commandId,
  expectedRevision: z.number().int().positive(),
  name: z.string().trim().min(1).max(191),
  description,
  graph: z.unknown(),
}).strict();

export const publishLoopDefinitionRequestSchema = z.object({
  commandId,
  expectedRevision: z.number().int().positive(),
}).strict();

export const activateLoopVersionRequestSchema = z.object({
  commandId,
  expectedRevision: z.number().int().positive(),
  activeVersionId: boundedId,
}).strict();

export const loopDefinitionLifecycleRequestSchema = z.object({
  commandId,
  expectedRevision: z.number().int().positive(),
  mode: z.enum(["archive", "delete"]),
}).strict();

export const loopBindingRequestSchema = z.object({
  commandId,
  expectedVersion: z.number().int().positive().optional(),
  loopDefinitionId: boundedId,
  activeVersionId: boundedId,
  bindingRole: z.enum(["task_development", "milestone_release"]).optional(),
  status: z.enum(["enabled", "disabled"]),
  triggerPolicy: z.object({
    manual: z.boolean(),
    taskEvents: z.array(z.string().trim().min(1).max(96)).max(32),
  }).strict(),
  parameterOverrides: z.record(z.string(), z.unknown()),
  notificationPolicy: z.record(z.string(), z.unknown()),
  automationGrantIds: z.array(boundedId).max(32),
  allowedAgentProfileIds: z.array(boundedId).max(32),
  allowedProviders: z.array(z.enum(["codex", "claude"])).max(2),
  workerStageConfigurations: z.record(z.string().trim().min(1).max(96), workerStageConfigurationSchema).optional(),
}).strict();

export const projectWorkerResourceRequestSchema = z.object({
  commandId,
  expectedVersion: z.number().int().positive(),
  workerPoolId,
  resourcePolicy: projectResourcePolicySchema,
  workerRepositoryUrl: z.url().max(1024),
  workerBranchPolicy: z.object({
    allowedBranches: z.array(workerBranchPatternSchema).min(1).max(64),
  }).strict(),
  workerImageRepository: z.string().trim().min(1).max(1024).optional(),
  workerImageTag: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,190}$/u).optional(),
  workerImageDigest: z.string().trim().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict().superRefine((request, context) => {
  if (!request.resourcePolicy.allowedWorkerPoolIds.includes(request.workerPoolId)) {
    context.addIssue({
      code: "custom",
      path: ["resourcePolicy", "allowedWorkerPoolIds"],
      message: "The selected Worker Pool must be authorized by the Project ResourcePolicy",
    });
  }
});

export const disableLoopBindingRequestSchema = z.object({
  commandId,
  bindingId: boundedId,
  expectedVersion: z.number().int().positive(),
}).strict();

export const loopTriggerRequestSchema = z.object({
  commandId,
  bindingId: boundedId,
  payload: z.record(z.string(), z.unknown()),
}).strict();

export function loopApiError(error: unknown): {
  status: number;
  body: {
    ok: false;
    code: string;
    error: string;
    issues?: z.core.$ZodIssue[];
    currentRevision?: number;
    repair?: LoopConfigurationWaitDto;
  };
} {
  if (error instanceof z.ZodError) {
    return {
      status: 400,
      body: { ok: false, code: "validation_failed", error: "Invalid Loop request", issues: error.issues },
    };
  }
  const message = error instanceof Error ? error.message : "";
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const resourcePolicyReason = loopConfigurationWaitingReasonSchema.safeParse(code);
  const resourcePolicyFailure = resourcePolicyReason.success
    && code !== "workspace_missing"
    && code !== "workspace_stale"
    && code !== "runtime_missing"
    && code !== "runtime_unauthenticated"
    && code !== "provider_not_allowed"
    && code !== "profile_not_allowed"
    && code !== "worker_offline"
    && code !== "repository_credential_unverified"
    && code !== "grant_missing"
    && !code.startsWith("plugin_");
  const repair = resourcePolicyFailure && error && typeof error === "object"
    ? buildLoopConfigurationWaitDto({
        waitingReason: resourcePolicyReason.data,
        configurationVersion: typeof Reflect.get(error, "configurationVersion") === "string"
          ? Reflect.get(error, "configurationVersion")
          : "policy:unavailable",
        projectId: typeof Reflect.get(error, "projectId") === "string"
          ? Reflect.get(error, "projectId")
          : "current",
      })
    : undefined;
  const status = message === "Workbench API authentication required"
    ? 401
    : message.toLowerCase().includes("access denied")
      || code === "authorization_denied"
      || code === "policy_denied"
      ? 403
      : code === "not_found"
        ? 404
        : code === "version_conflict" || code === "budget_exhausted" || repair
          ? 409
          : code === "validation_failed" || error instanceof SyntaxError
            ? 400
            : 500;
  if (status === 500) {
    return { status, body: { ok: false, code: "internal_error", error: "Loop request failed" } };
  }
  const revisionCandidate = error && typeof error === "object" && "currentRevision" in error
    ? Reflect.get(error, "currentRevision")
    : undefined;
  const currentRevision = typeof revisionCandidate === "number" && Number.isInteger(revisionCandidate)
    ? revisionCandidate
    : undefined;
  const visibleError = repair
    ? resourcePolicyErrorCopy(repair.code)
    : message || "Loop request failed";
  return {
    status,
    body: {
      ok: false,
      code: code || (status === 401 ? "authentication_required" : status === 403 ? "authorization_denied" : "validation_failed"),
      error: visibleError,
      ...(currentRevision === undefined ? {} : { currentRevision }),
      ...(repair ? { repair } : {}),
    },
  };
}

function resourcePolicyErrorCopy(code: LoopConfigurationWaitDto["code"]): string {
  const copy: Partial<Record<LoopConfigurationWaitDto["code"], string>> = {
    worker_pool_not_allowed: "项目未授权当前 Worker Pool，请调整资源授权后继续。",
    worker_capability_mismatch: "Worker 能力与节点要求不一致，请同步能力后继续。",
    resource_limit_exceeded: "运行资源或预算超过项目上限，请调整授权后继续。",
    network_not_allowed: "运行所需网络目标不在项目白名单内，请调整授权后继续。",
    data_boundary_violation: "运行所需资产或凭证超出项目数据边界，请调整授权后继续。",
    resource_policy_invalid: "项目资源策略无效，请重新保存策略后继续。",
  };
  return copy[code] ?? "项目资源授权需要修复后继续。";
}
