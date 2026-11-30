import { z } from "zod";

import { agentProviderSchema } from "./agent-provider";
import { reasoningEffortSchema } from "./loop-engine";
import { workerBranchPatternSchema } from "./worker-branch-policy";
import { pluginNetworkPolicySchema } from "./plugin-execution";

const md5IdSchema = z.string().regex(/^[a-f0-9]{32}$/u);

export const workerPluginArchiveSchema = z.object({
  objectKey: z.string().trim().min(1).max(1_024).refine((key) => !key.startsWith("/") && !key.includes("..")),
  sizeBytes: z.number().int().positive().max(256 * 1024 * 1024),
  archiveSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  provider: z.enum(["local", "oss", "s3"]),
  scanStatus: z.enum(["passed", "pending_scan"]),
  expiresAt: z.iso.datetime({ offset: true }),
}).strict();

export type WorkerPluginArchive = z.infer<typeof workerPluginArchiveSchema>;

function hasStrictWorkerModelEndpointFormat(value: string): boolean {
  const authority = /^https?:\/\/([^/?#]+)(?:\/[^?#]*)?$/u.exec(value)?.[1];
  return authority !== undefined && !authority.includes("@");
}

export const workerModelEndpointSchema = z.url()
  .trim()
  .min(1)
  .max(1024)
  .refine(hasStrictWorkerModelEndpointFormat, "Worker model endpoint must be an HTTP(S) URL without credentials, query, or fragment");

export function isWorkerModelEndpoint(value: string): boolean {
  return workerModelEndpointSchema.safeParse(value).success;
}

export const workerExecutionIdentitySchema = z.object({
  loopRunId: z.string().min(1).max(128),
  loopVersionId: z.string().min(1).max(128),
  taskId: z.string().min(1).max(128).nullable(),
  shortId: z.string().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u).nullable(),
  taskBranch: z.string().min(1).max(191),
  progressPath: z.string().min(1).max(1024).refine((path) => (
    !path.startsWith("/") && !path.includes("\\") && !/^[a-z]:/iu.test(path)
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  )).nullable(),
}).strict();

export type WorkerExecutionIdentity = z.infer<typeof workerExecutionIdentitySchema>;

export const workerExecutionSnapshotSchema = z.object({
  version: z.literal(1),
  workerPoolId: md5IdSchema,
  resourcePolicyVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  workerInstanceId: z.string().trim().min(1).max(191).optional(),
  repository: z.object({
    url: z.string().trim().min(1).max(1024),
    branch: z.string().trim().min(1).max(191),
    taskGit: z.object({
      taskId: z.string().trim().min(1).max(128),
      shortId: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
      baseBranch: z.string().trim().min(1).max(191),
    }).strict().optional(),
    /**
     * Platform-owned preflight. It is emitted by `worker.git.sync` and consumed
     * by the Worker before any Agent turn starts.
     */
    sync: z.object({
      version: z.literal(1),
      remote: z.literal("origin"),
      policy: z.literal("merge_source"),
      branch: z.string().trim().min(1).max(191),
    }).strict().optional(),
    branchPolicy: z.object({
      allowedBranches: z.array(workerBranchPatternSchema).min(1).max(64),
    }).strict(),
  }).strict().optional(),
  model: z.object({
    provider: agentProviderSchema,
    siteId: md5IdSchema,
    endpoint: workerModelEndpointSchema,
    apiKeyReference: md5IdSchema,
    routeId: md5IdSchema.optional(),
    model: z.string().trim().min(1).max(191),
    reasoningEffort: reasoningEffortSchema,
  }).strict().optional(),
  plugin: z.object({
    installationId: md5IdSchema,
    installationVersionId: md5IdSchema,
    packageVersionId: md5IdSchema,
    packageId: z.string().trim().min(3).max(191),
    version: z.string().trim().min(1).max(128),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    publisherId: z.string().trim().min(1).max(128),
    nodeType: z.string().trim().min(3).max(191),
    entry: z.string().trim().min(1).max(1_024).refine((path) => (
      !path.startsWith("/") && !path.includes("\\") && !/^[a-z]:/iu.test(path)
      && path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
    )),
    permissions: z.array(z.string().trim().min(1).max(128)).max(64),
    credentialScopes: z.array(z.object({
      name: z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
      purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    }).strict()).max(32),
    projectGrantId: md5IdSchema,
    networkPolicy: pluginNetworkPolicySchema,
    /**
     * remote_connector 的端点，只能由公司策略下发。
     * manifest 不允许声明 baseUrl——否则插件作者可以决定把数据发往自己的服务器。
     */
    provisionedBaseUrl: z.string().url().max(2_048).optional(),
    package: workerPluginArchiveSchema,
  }).strict().superRefine((plugin, context) => {
    const names = plugin.credentialScopes.map((scope) => scope.name);
    if (new Set(names).size !== names.length) {
      context.addIssue({
        code: "custom",
        path: ["credentialScopes"],
        message: "Plugin credential scopes must be unique",
      });
    }
    if (plugin.permissions.includes("credential.use") !== (plugin.credentialScopes.length > 0)) {
      context.addIssue({
        code: "custom",
        path: ["credentialScopes"],
        message: "Plugin credential scopes must match credential.use",
      });
    }
  }).optional(),
  resources: z.object({
    gpu: z.boolean(),
    unityBuild: z.boolean(),
  }).strict(),
  deliveryPolicy: z.object({
    requireGitDelivery: z.boolean(),
  }).strict(),
  grants: z.array(z.unknown()).max(256),
  logPolicy: z.object({
    redactCredentials: z.literal(true),
  }).strict(),
}).strict();

export type WorkerExecutionSnapshot = z.infer<typeof workerExecutionSnapshotSchema>;
