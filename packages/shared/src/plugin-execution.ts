import { z } from "zod";

import { pluginDigestSchema, pluginPersistenceIdSchema } from "./plugin-installation";

const opaqueExecutionIdSchema = z.string().trim().min(1).max(128);
const pluginTextSchema = z.string().trim().min(1).max(512);
const pluginIsoDateTimeSchema = z.iso.datetime({ offset: true });

export const PLUGIN_EXECUTION_PROTOCOL_VERSION = 1 as const;

export const pluginExecutionStatusSchema = z.enum(["completed", "failed", "waiting", "cancelled"]);
export const pluginExecutionOutcomeSchema = z.enum(["success", "failure", "pass", "rework", "reject", "timeout"]);
export const pluginNetworkPolicySchema = z.enum(["none", "allowlisted", "internet"]);
export const pluginIsolationEngineSchema = z.enum(["linux_netns", "kubernetes_network_policy"]);

export const pluginIsolationCapabilitySchema = z.object({
  engine: pluginIsolationEngineSchema,
  network: pluginNetworkPolicySchema,
  healthy: z.boolean(),
}).strict();

export type PluginIsolationCapability = z.infer<typeof pluginIsolationCapabilitySchema>;

export const pluginWorkerCapabilitySchema = z.object({
  packageId: z.string().trim().min(3).max(191),
  version: z.string().trim().min(1).max(128),
  digest: pluginDigestSchema,
  nodeType: z.string().trim().min(3).max(191),
  protocolVersion: z.literal(PLUGIN_EXECUTION_PROTOCOL_VERSION),
  isolation: z.array(pluginIsolationCapabilitySchema).max(8),
  healthy: z.boolean(),
}).strict();

export type PluginWorkerCapability = z.infer<typeof pluginWorkerCapabilitySchema>;

export const pluginExecutionRequestSchema = z.object({
  protocolVersion: z.literal(PLUGIN_EXECUTION_PROTOCOL_VERSION),
  requestId: opaqueExecutionIdSchema,
  attemptId: opaqueExecutionIdSchema,
  deadlineAt: pluginIsoDateTimeSchema,
  traceId: opaqueExecutionIdSchema,
  packageId: z.string().trim().min(3).max(191),
  version: z.string().trim().min(1).max(128),
  digest: pluginDigestSchema,
  nodeType: z.string().trim().min(3).max(191),
  projectGrantId: pluginPersistenceIdSchema,
  input: z.unknown(),
  config: z.unknown(),
  resume: z.object({
    resumeToken: z.string().trim().min(16).max(512),
    reason: z.string().trim().min(1).max(512),
    wakeAt: pluginIsoDateTimeSchema,
    state: z.unknown(),
  }).strict().optional(),
}).strict();

export type PluginExecutionRequest = z.infer<typeof pluginExecutionRequestSchema>;

export const pluginExecutionResumeSchema = z.object({
  resumeToken: z.string().trim().min(16).max(512),
  reason: z.string().trim().min(1).max(512),
  wakeAt: pluginIsoDateTimeSchema,
  state: z.unknown(),
}).strict();

export type PluginExecutionResume = z.infer<typeof pluginExecutionResumeSchema>;

export const pluginExecutionArtifactSchema = z.object({
  name: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(191),
  checksum: pluginDigestSchema,
  storageRef: z.string().trim().min(1).max(512),
}).strict();

export const pluginExecutionEffectReceiptSchema = z.object({
  effectId: z.string().trim().min(1).max(191),
  idempotencyKey: z.string().trim().min(1).max(191),
  status: z.string().trim().min(1).max(64),
}).strict();

export const pluginExecutionUsageSchema = z.object({
  durationMs: z.number().finite().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  externalUnits: z.number().finite().nonnegative().optional(),
}).strict();

export const pluginExecutionFailureSchema = z.object({
  code: z.string().trim().min(1).max(96),
  message: z.string().trim().min(1).max(4_000),
  retryable: z.boolean(),
  evidenceRef: z.string().trim().min(1).max(512).optional(),
}).strict();

export const pluginExecutionLogSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string().trim().min(1).max(2_000),
  occurredAt: pluginIsoDateTimeSchema,
}).strict();

export const pluginExecutionResultSchema = z.object({
  status: pluginExecutionStatusSchema,
  outcome: pluginExecutionOutcomeSchema.optional(),
  output: z.unknown().optional(),
  artifacts: z.array(pluginExecutionArtifactSchema).max(100).optional(),
  effectReceipts: z.array(pluginExecutionEffectReceiptSchema).max(100).optional(),
  usage: pluginExecutionUsageSchema.optional(),
  failure: pluginExecutionFailureSchema.optional(),
  logs: z.array(pluginExecutionLogSchema).max(200).optional(),
  wait: z.object({
    resumeToken: z.string().trim().min(16).max(512),
    reason: z.string().trim().min(1).max(512),
    wakeAt: pluginIsoDateTimeSchema,
  }).strict().optional(),
}).strict().superRefine((result, context) => {
  const artifacts = result.artifacts ?? [];
  const names = artifacts.map((artifact) => artifact.name);
  if (new Set(names).size !== names.length) {
    context.addIssue({ code: "custom", message: "Plugin artifact names must be unique", path: ["artifacts"] });
  }
  const effectIds = (result.effectReceipts ?? []).map((receipt) => receipt.effectId);
  if (new Set(effectIds).size !== effectIds.length) {
    context.addIssue({ code: "custom", message: "Plugin effect receipt IDs must be unique", path: ["effectReceipts"] });
  }
  if (result.status === "completed" && result.outcome === "failure") {
    context.addIssue({ code: "custom", message: "Completed plugin results cannot use failure outcome", path: ["outcome"] });
  }
  if (result.status === "failed" && result.outcome !== undefined && result.outcome !== "failure" && result.outcome !== "timeout") {
    context.addIssue({ code: "custom", message: "Failed plugin results require failure or timeout outcome", path: ["outcome"] });
  }
  if ((result.status === "failed" || result.outcome === "failure" || result.outcome === "timeout") && result.failure === undefined) {
    context.addIssue({ code: "custom", message: "Failed plugin results require failure details", path: ["failure"] });
  }
  if (result.failure !== undefined && result.status !== "failed") {
    context.addIssue({ code: "custom", message: "Failure details require failed plugin status", path: ["failure"] });
  }
  if (result.status === "waiting" && result.wait === undefined) {
    context.addIssue({ code: "custom", message: "Waiting plugin results require wait details", path: ["wait"] });
  }
  if (result.status !== "waiting" && result.wait !== undefined) {
    context.addIssue({ code: "custom", message: "Wait details require waiting plugin status", path: ["wait"] });
  }
});

export type PluginExecutionResult = z.infer<typeof pluginExecutionResultSchema>;

export const workerPluginWaitSchema = z.object({
  resumeToken: z.string().trim().min(16).max(512),
  reason: z.string().trim().min(1).max(512),
  wakeAt: pluginIsoDateTimeSchema,
  state: z.unknown(),
}).strict();

export type WorkerPluginWait = z.infer<typeof workerPluginWaitSchema>;

export function pluginWorkerCapabilityKey(capability: PluginWorkerCapability): string {
  const parsed = pluginWorkerCapabilitySchema.parse(capability);
  return [parsed.packageId, parsed.version, parsed.digest, parsed.nodeType, parsed.protocolVersion].join("\0");
}

export function assertPluginWorkerCapabilityUnique(capabilities: readonly PluginWorkerCapability[]): void {
  const keys = capabilities.map(pluginWorkerCapabilityKey);
  if (new Set(keys).size !== keys.length) {
    throw new Error("Plugin Worker capabilities must have unique package, version, digest, node type, and protocol version");
  }
}

export function pluginTextSummary(value: string): string {
  return pluginTextSchema.parse(value);
}
