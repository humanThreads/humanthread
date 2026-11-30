import { z } from "zod";

import {
  pluginIsolationEngineSchema,
  pluginNetworkPolicySchema,
  pluginWorkerCapabilitySchema,
  type PluginWorkerCapability,
} from "./plugin-execution";

const workerPoolIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const workerPoolDisplayNameSchema = z.string().trim().min(1).max(191);
const workerPoolHealthSchema = z.enum(["idle", "running", "degraded", "offline", "revoked"]);
const workerResourceOwnerTypeSchema = z.enum(["personal", "company"]);
const workerPoolRuntimeSchema = z.enum(["docker", "kubernetes"]);
const workerProcessEpochSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const workerAssetKindSchema = z.enum(["text", "image", "video", "node"]);
const workerSecretScopeSchema = z.enum(["project", "company"]);
const sortedUnique = <T extends string>(values: T[]): T[] => [...new Set(values)].sort();

const workerNetworkTargetSchema = z.object({
  host: z.string().trim().min(1).max(253).refine(
    (value) => !/[\s/?#@]/u.test(value),
    "Network target must be a host name or address without credentials or a path",
  ),
  port: z.number().int().positive().max(65_535),
  protocol: z.enum(["tcp", "https"]),
}).strict();

export const workerResourceObservationSchema = z.object({
  cpu: z.number().int().positive().max(1_024),
  memoryMb: z.number().int().positive().max(4_194_304),
  gpu: z.number().int().nonnegative().max(128),
  diskMb: z.number().int().positive().max(16_777_216),
}).strict();

export const workerNetworkPolicyObservationSchema = z.object({
  engine: pluginIsolationEngineSchema,
  network: pluginNetworkPolicySchema,
  targets: z.array(workerNetworkTargetSchema).max(256).default([]),
}).strict().superRefine((policy, context) => {
  if (policy.network !== "allowlisted" && policy.targets.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["targets"],
      message: "Only an allowlisted network may declare targets",
    });
  }
});

export type WorkerResourceObservation = z.infer<typeof workerResourceObservationSchema>;
export type WorkerNetworkPolicyObservation = z.infer<typeof workerNetworkPolicyObservationSchema>;

export const workerPoolInstanceStatusSchema = z.object({
  instanceId: z.string().trim().min(1).max(191),
  health: workerPoolHealthSchema,
  requestedConcurrency: z.number().int().positive().max(128),
  currentRuns: z.number().int().nonnegative().max(16_384),
  lastSeenAt: z.iso.datetime().nullable(),
}).strict();

export const workerPoolStatusSchema = z.object({
  id: workerPoolIdSchema,
  ownerType: workerResourceOwnerTypeSchema,
  ownerUserId: z.string().trim().min(1).max(64).nullable(),
  companyId: z.string().trim().min(1).max(64).nullable(),
  displayName: workerPoolDisplayNameSchema,
  status: z.enum(["active", "revoked"]),
  maxConcurrentRuns: z.number().int().positive().max(128),
  health: workerPoolHealthSchema,
  capacity: z.number().int().nonnegative().max(16_384),
  currentRuns: z.number().int().nonnegative().max(16_384),
  runtime: workerPoolRuntimeSchema,
  taskGroupName: z.string().trim().min(1).max(191).nullable(),
  aliveInstanceCount: z.number().int().nonnegative().max(16_384),
  instances: z.array(workerPoolInstanceStatusSchema),
  configuration: z.record(z.string(), z.unknown()),
  tokenVersion: z.number().int().positive(),
  lastSeenAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict();

export type WorkerPoolStatus = z.infer<typeof workerPoolStatusSchema>;
export type WorkerPoolInstanceStatus = z.infer<typeof workerPoolInstanceStatusSchema>;

export function normalizePluginWorkerCapabilities(
  capabilities: readonly PluginWorkerCapability[],
): PluginWorkerCapability[] {
  const byIdentity = new Map<string, PluginWorkerCapability>();
  for (const raw of capabilities) {
    const capability = pluginWorkerCapabilitySchema.parse(raw);
    if (!capability.healthy) {
      throw Object.assign(new Error("Unhealthy plugin capabilities cannot be advertised"), {
        code: "plugin_capability_unhealthy",
      });
    }
    const identity = [
      capability.packageId,
      capability.version,
      capability.nodeType,
      capability.protocolVersion,
    ].join("\0");
    const existing = byIdentity.get(identity);
    if (existing && existing.digest !== capability.digest) {
      throw Object.assign(new Error("Plugin capability digest conflicts with another installed package"), {
        code: "plugin_capability_conflict",
      });
    }
    byIdentity.set(identity, capability);
  }
  return [...byIdentity.values()].sort((left, right) => capabilitySortKey(left).localeCompare(capabilitySortKey(right)));
}

export function pluginWorkerCapabilityIdentity(capability: PluginWorkerCapability): string {
  return [
    capability.packageId,
    capability.version,
    capability.digest,
    capability.nodeType,
    capability.protocolVersion,
  ].join("\0");
}

function capabilitySortKey(capability: PluginWorkerCapability): string {
  return [
    capability.packageId,
    capability.version,
    capability.digest,
    capability.nodeType,
    capability.protocolVersion,
  ].join("\0");
}

export const workerPoolRegistrationSchema = z.object({
  instanceId: z.string().trim().min(1).max(191),
  poolName: workerPoolDisplayNameSchema.optional(),
  runtime: workerPoolRuntimeSchema.default("docker"),
  taskGroupName: workerPoolDisplayNameSchema.optional(),
  capabilities: z.record(z.string(), z.unknown()),
  pluginCapabilities: z.array(pluginWorkerCapabilitySchema).max(512).superRefine((capabilities, context) => {
    try {
      normalizePluginWorkerCapabilities(capabilities);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Plugin capabilities are invalid",
      });
    }
  }).default([]),
  requestedConcurrency: z.number().int().positive().max(128),
  /** Missing observations remain unknown and fail closed during resource matching. */
  resources: workerResourceObservationSchema.optional(),
  networkPolicies: z.array(workerNetworkPolicyObservationSchema).max(8).default([]),
  assetKinds: z.array(workerAssetKindSchema).max(32).transform(sortedUnique).default([]),
  secretScopes: z.array(workerSecretScopeSchema).max(8).transform(sortedUnique).default([]),
  /**
   * Process generation of the registering Worker. The Worker mints a new value
   * on every process start, so the platform can tell a reconnect apart from a
   * replaced process instead of inferring death from an expired lease.
   */
  processEpoch: workerProcessEpochSchema,
  /**
   * Codex profile the Worker resolved from its image catalogue, and the exact
   * version it will run. Reported so a version problem can be attributed to a
   * session instead of guessed from the image tag.
   */
  codexProfile: z.string().trim().min(1).max(64).optional(),
  codexVersion: z.string().trim().min(1).max(32).optional(),
}).strict();

export type WorkerPoolRegistration = z.infer<typeof workerPoolRegistrationSchema>;
