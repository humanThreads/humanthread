import { createHash } from "node:crypto";

import { z } from "zod";

const gatewayIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const gatewayFingerprintSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const gatewayTimestampSchema = z.iso.datetime({ offset: true });
const gatewayIdentitySchema = z.string().trim().min(1).max(191);
const gatewayReferenceSchema = z.string().trim().min(1).max(191);
const gatewayEndpointSchema = z.url()
  .trim()
  .max(1_024)
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  }, "Gateway endpoint must be an HTTP(S) URL without credentials, query, or fragment");

export const gatewayHaGroupStatusSchema = z.enum(["degraded", "blocked_ha", "ready", "standby"]);
export const gatewayNodeRoleSchema = z.enum(["leader", "standby"]);
export const gatewayNodeStatusSchema = z.enum(["online", "offline", "draining", "revoked"]);
export const gatewayCredentialPurposeSchema = z.enum([
  "database",
  "git",
  "license",
  "mcp",
  "other",
]);
export const gatewayCredentialStatusSchema = z.enum([
  "configured",
  "missing",
  "rotation_required",
  "revoked",
]);

export const gatewayCredentialRequirementSchema = z.object({
  name: z.string().trim().min(1).max(191).regex(/^[A-Z][A-Z0-9_]*$/u),
  purpose: gatewayCredentialPurposeSchema,
  executionTargets: z.array(z.enum(["local_agent", "worker"]))
    .min(1)
    .max(2)
    .refine((targets) => new Set(targets).size === targets.length),
  status: gatewayCredentialStatusSchema,
  revision: z.number().int().positive(),
  sourceType: z.enum(["humanthread", "nacos", "project_file", "process"]),
  reference: z.string().trim().min(1).max(1_024),
}).strict();

export type GatewayCredentialRequirement = z.infer<typeof gatewayCredentialRequirementSchema>;

export const gatewayHaGroupSchema = z.object({
  id: gatewayIdSchema,
  companyId: gatewayIdentitySchema,
  displayName: z.string().trim().min(1).max(191),
  status: gatewayHaGroupStatusSchema,
  endpointHints: z.array(gatewayEndpointSchema).max(16),
  configVersion: z.number().int().positive(),
  createdAt: gatewayTimestampSchema,
  updatedAt: gatewayTimestampSchema,
}).strict();

export const gatewayNodeSchema = z.object({
  id: gatewayIdSchema,
  haGroupId: gatewayIdSchema,
  deviceId: gatewayIdentitySchema,
  publicKey: z.string().trim().min(1).max(16_384),
  fingerprint: gatewayFingerprintSchema,
  endpoint: gatewayEndpointSchema.nullable(),
  role: gatewayNodeRoleSchema,
  epoch: z.number().int().positive(),
  status: gatewayNodeStatusSchema,
  lastSeenAt: gatewayTimestampSchema.nullable(),
}).strict();

export const gatewayModelPolicySchema = z.object({
  provider: gatewayReferenceSchema,
  model: gatewayReferenceSchema,
  /** Optional opaque inventory identity; a pinned intent must not fall back to another site. */
  siteId: gatewayIdSchema.optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  fallback: z.literal("compatible_channel_only"),
}).strict();

export const gatewayTaskIntentSchema = z.object({
  taskId: gatewayIdentitySchema,
  projectId: gatewayIdentitySchema,
  projectSlug: gatewayReferenceSchema,
  loopRunId: gatewayIdentitySchema,
  haGroupId: gatewayIdSchema,
  budgetVersion: z.number().int().positive(),
  budgetLimitMicroUsd: z.number().int().nonnegative().default(0),
  modelRouteRef: gatewayReferenceSchema,
  modelPolicy: gatewayModelPolicySchema,
  workflowVersionRef: gatewayReferenceSchema,
  pluginVersionRefs: z.array(gatewayReferenceSchema).max(128),
  credentialRequirements: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    purpose: gatewayCredentialPurposeSchema,
    version: z.number().int().positive(),
  }).strict()).max(128),
  taskShortId: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
  priority: z.number().int().min(0).max(1_000),
  dueAt: gatewayTimestampSchema.optional(),
  idempotencyKey: gatewayReferenceSchema,
}).strict();

/**
 * 平台 → 执行网关的执行 assignment 下发契约。
 *
 * 平台只下发*身份与执行上下文*：LoopRun / LoopNodeRun / LoopNodeAttempt /
 * AgentRun 标识全部来自既有表，绝不合成；`prompt` 由平台按冻结的节点定义
 * 生成；`executionCredentials` 只能为空串，凭证值永远不随 assignment 下发。
 *
 * 网关本地才能确定的内容（模型站点的 siteId / routeId / endpoint、上游 Key
 * 引用、实际 Worker 池标识）由网关在登记前从本地冻结路由补齐，因此这里给出
 * 的是 `executionContext`，而不是最终的 worker executionSnapshot。
 */
export const gatewayExecutionAssignmentSchema = z.object({
  schemaVersion: z.literal(1),
  workerKind: z.literal("linux"),
  taskId: gatewayIdentitySchema,
  projectId: gatewayIdentitySchema,
  projectSlug: gatewayReferenceSchema,
  taskShortId: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
  agentRunId: gatewayIdentitySchema,
  loopRunId: gatewayIdentitySchema,
  loopNodeRunId: gatewayIdentitySchema,
  loopNodeAttemptId: gatewayIdentitySchema,
  attemptNo: z.number().int().positive(),
  /** 平台侧 AgentRun 的当前租约代次；网关登记时以本地 fencing epoch 覆盖。 */
  leaseGeneration: z.number().int().nonnegative(),
  acceptedThroughSequence: z.number().int().nonnegative(),
  prompt: z.string().min(1).max(200_000),
  credentialRequirements: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    purpose: gatewayCredentialPurposeSchema,
    version: z.number().int().positive(),
  }).strict()).max(128),
  executionContext: z.object({
    repository: z.object({
      url: z.string().trim().min(1).max(1_024),
      branch: z.string().trim().min(1).max(191),
      branchPolicy: z.object({
        allowedBranches: z.array(z.string().trim().min(1).max(191)).min(1).max(64),
      }).strict(),
    }).strict().nullable(),
    /** 平台冻结的模型策略；网关据此匹配本地模型路由。 */
    modelPolicy: gatewayModelPolicySchema,
    resources: z.object({
      gpu: z.boolean(),
      unityBuild: z.boolean(),
    }).strict(),
    deliveryPolicy: z.object({
      requireGitDelivery: z.boolean(),
    }).strict(),
    grants: z.array(z.unknown()).max(256),
    resourcePolicyVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
  }).strict(),
  executionCredentials: z.object({
    apiKey: z.literal(""),
  }).strict(),
}).strict();

export const gatewayEventSchema = z.object({
  id: gatewayIdSchema,
  companyId: gatewayIdentitySchema,
  gatewayId: gatewayIdSchema,
  sequence: z.number().int().nonnegative(),
  idempotencyKey: gatewayReferenceSchema,
  type: z.string().trim().regex(/^[a-z][a-z0-9_.-]{2,95}$/u),
  taskId: gatewayIdentitySchema.nullable(),
  occurredAt: gatewayTimestampSchema,
  payload: z.record(z.string(), z.unknown()),
}).strict();

export const gatewayUsageEventSchema = z.object({
  id: gatewayIdSchema,
  companyId: gatewayIdentitySchema,
  gatewayId: gatewayIdSchema,
  idempotencyKey: gatewayReferenceSchema,
  taskId: gatewayIdentitySchema,
  attemptId: gatewayIdentitySchema,
  requestId: gatewayIdentitySchema,
  model: gatewayReferenceSchema,
  channelRef: gatewayReferenceSchema,
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative().max(1_000_000),
  measurement: z.enum(["exact", "estimated"]),
  budgetVersion: z.number().int().positive(),
  occurredAt: gatewayTimestampSchema,
}).strict();

export const gatewayCredentialMetadataSchema = z.object({
  id: gatewayIdSchema,
  companyId: gatewayIdentitySchema,
  projectId: gatewayIdentitySchema,
  haGroupId: gatewayIdSchema,
  name: z.string().trim().min(1).max(191),
  purpose: gatewayCredentialPurposeSchema,
  version: z.number().int().positive(),
  fingerprint: gatewayFingerprintSchema,
  status: gatewayCredentialStatusSchema,
  updatedAt: gatewayTimestampSchema,
}).strict();

export type GatewayHaGroup = z.infer<typeof gatewayHaGroupSchema>;
export type GatewayNode = z.infer<typeof gatewayNodeSchema>;
export type GatewayTaskIntent = z.infer<typeof gatewayTaskIntentSchema>;
export type GatewayExecutionAssignment = z.infer<typeof gatewayExecutionAssignmentSchema>;
export type GatewayEvent = z.infer<typeof gatewayEventSchema>;
export type GatewayUsageEvent = z.infer<typeof gatewayUsageEventSchema>;
export type GatewayCredentialMetadata = z.infer<typeof gatewayCredentialMetadataSchema>;

export function deriveGatewayId(kind: string, opaqueId: string): string {
  const normalizedKind = kind.trim();
  const normalizedOpaqueId = opaqueId.trim();
  if (!normalizedKind) throw new Error("Gateway identifier kind is required");
  if (!normalizedOpaqueId) throw new Error("Gateway opaqueId is required");
  return createHash("md5")
    .update(`humanthread-gateway-id-v1\0${normalizedKind}\0${normalizedOpaqueId}`, "utf8")
    .digest("hex");
}

export function gatewayRequestBodyDigest(body: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

export function gatewayRequestTarget(url: URL): string {
  return `${url.pathname}${url.search}`;
}

export function gatewayRequestSigningMessage(input: {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
}): string {
  return [
    "humanthread-gateway-request-v1",
    input.method.trim().toUpperCase(),
    input.path.trim(),
    input.bodyDigest.trim(),
    input.timestamp.trim(),
    input.nonce.trim(),
    String(input.sequence),
  ].join("\n");
}
