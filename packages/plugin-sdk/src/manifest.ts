import { z } from "zod";

export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1 as const;
export const PLUGIN_RUNTIME_PROTOCOL_VERSION = 1 as const;

const semverSchema = z.string().regex(
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
  "version must be valid SemVer",
);

const packageIdSchema = z.string().trim().min(3).max(191).regex(
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u,
  "packageId must be a stable lowercase package identifier",
);

export const pluginRelativePathSchema = z.string().min(1).max(512).refine(
  (value) => (
    !value.startsWith("/")
    && !value.includes("\\")
    && !/^[a-z]:/iu.test(value)
    && !/[\0-\x1f\x7f]/u.test(value)
    && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  ),
  "path must be relative and must not escape the package",
);

export const pluginDigestSchema = z.string().regex(
  /^sha256:[a-f0-9]{64}$/u,
  "digest must be a lowercase SHA-256 digest",
);

export const pluginPermissionSchema = z.enum([
  "workspace.read",
  "workspace.write",
  "network.allowlisted",
  "artifact.read",
  "artifact.write",
  "credential.use",
  "model.invoke",
  "media.read",
  "media.write",
  "process.spawn",
]);

export const pluginCredentialScopeSchema = z.object({
  name: z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
}).strict();

export const PLUGIN_SIGNATURE_ALGORITHM = "ed25519" as const;

const pluginSignatureValueSchema = z.string().min(8).max(8_192).regex(
  /^[A-Za-z0-9+/_=-]+$/u,
  "signature must be base64 or base64url",
).refine((value) => {
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/");
  return Buffer.from(normalized, "base64").byteLength === 64;
}, "signature must decode to a 64-byte Ed25519 signature");

export const pluginSignatureSchema = z.object({
  algorithm: z.literal(PLUGIN_SIGNATURE_ALGORITHM),
  keyId: z.string().trim().min(1).max(128),
  value: pluginSignatureValueSchema,
}).strict();

export const pluginCompatibilitySchema = z.object({
  min: semverSchema,
  max: semverSchema.optional(),
  excluded: z.array(semverSchema).max(64).optional(),
}).strict().superRefine((value, context) => {
  if (value.max !== undefined && compareSemver(value.min, value.max) > 0) {
    context.addIssue({ code: "custom", path: ["max"], message: "max must not be lower than min" });
  }
});

const jsonSchemaRef = z.object({
  path: pluginRelativePathSchema,
  dialect: z.literal("2020-12"),
  digest: pluginDigestSchema,
}).strict();

const nodeSchema = z.object({
  nodeType: z.string().min(1).max(191).regex(
    /^[a-z0-9][a-z0-9._-]*\.[a-z0-9][a-z0-9._-]*@[1-9]\d*$/u,
    "nodeType must be namespaced and versioned",
  ),
  displayName: z.string().trim().min(1).max(191),
  description: z.string().trim().min(1).max(4_000),
  executionTarget: z.enum(["platform", "worker"]),
  inputSchema: jsonSchemaRef,
  outputSchema: jsonSchemaRef,
  configSchema: jsonSchemaRef,
  uiSchema: jsonSchemaRef,
  permissions: z.array(pluginPermissionSchema).min(1).max(16),
  credentialScopes: z.array(pluginCredentialScopeSchema).min(1).max(32).optional(),
  resourceRequirements: z.object({
    cpu: z.number().positive().max(64).optional(),
    memoryMb: z.number().int().positive().max(262_144).optional(),
    gpu: z.boolean().optional(),
    diskMb: z.number().int().positive().max(1_048_576).optional(),
    network: z.enum(["none", "allowlisted", "internet"]).optional(),
    timeoutMs: z.number().int().positive().max(86_400_000),
  }).strict(),
  retryPolicy: z.object({
    maxAttempts: z.number().int().min(1).max(20),
    backoff: z.enum(["none", "fixed", "exponential"]),
    idempotency: z.enum(["safe", "conditional", "unsafe"]),
  }).strict().superRefine((value, context) => {
    if (value.idempotency === "unsafe" && value.maxAttempts !== 1) {
      context.addIssue({ code: "custom", path: ["maxAttempts"], message: "unsafe nodes must not retry automatically" });
    }
  }),
  costPolicy: z.object({
    meter: z.enum(["none", "duration", "usage", "external"]),
    currency: z.string().trim().min(3).max(8).optional(),
    unit: z.string().trim().min(1).max(64).optional(),
  }).strict(),
}).strict().superRefine((node, context) => {
  if (node.permissions.includes("credential.use") && node.credentialScopes === undefined) {
    context.addIssue({
      code: "custom",
      path: ["credentialScopes"],
      message: "credential.use requires explicit credentialScopes",
    });
  }
  if (!node.permissions.includes("credential.use") && node.credentialScopes !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["credentialScopes"],
      message: "credentialScopes requires credential.use",
    });
  }
  const names = (node.credentialScopes ?? []).map((scope) => scope.name);
  if (new Set(names).size !== names.length) {
    context.addIssue({
      code: "custom",
      path: ["credentialScopes"],
      message: "credentialScopes names must be unique",
    });
  }
});

export const pluginManifestSchema = z.object({
  schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
  packageId: packageIdSchema,
  version: semverSchema,
  displayName: z.string().trim().min(1).max(191),
  description: z.string().trim().min(1).max(4_000),
  license: z.object({
    spdx: z.string().trim().min(1).max(128),
    redistributable: z.boolean(),
    licenseFile: pluginRelativePathSchema,
  }).strict(),
  publisher: z.object({
    id: z.string().trim().min(1).max(128),
    displayName: z.string().trim().min(1).max(191),
    homepage: z.string().url().max(2_048).optional(),
    support: z.string().url().max(2_048).optional(),
  }).strict(),
  compatibleHumanThreadVersions: pluginCompatibilitySchema,
  runtime: z.object({
    kind: z.enum(["worker_process", "platform_container", "remote_connector"]),
    protocolVersion: z.literal(PLUGIN_RUNTIME_PROTOCOL_VERSION),
    entry: pluginRelativePathSchema,
    image: z.string().regex(/^[^@\s]+@sha256:[a-f0-9]{64}$/u).optional(),
    baseUrl: z.string().url().max(2_048).optional(),
  }).strict(),
  nodes: z.array(nodeSchema).min(1).max(128),
  integrity: z.object({
    digest: pluginDigestSchema,
    signature: pluginRelativePathSchema.optional(),
  }).strict(),
  /** 市场发布的 detached 签名；未签名包仅允许本地开发安装。 */
  signature: pluginSignatureSchema.optional(),
  /** 顶层 digest 必须与 integrity.digest 一致（兼容未来签名清单格式）。 */
  digest: pluginDigestSchema.optional(),
  /** 顶层兼容范围必须与 compatibleHumanThreadVersions 一致。 */
  compatibility: pluginCompatibilitySchema.optional(),
  /** 插件级声明的凭证作用域；节点声明必须是其子集。 */
  credentialScopes: z.array(pluginCredentialScopeSchema).min(1).max(32).optional(),
}).strict().superRefine((manifest, context) => {
  const nodeTypes = new Set<string>();
  for (const [index, node] of manifest.nodes.entries()) {
    const normalized = node.nodeType.toLowerCase();
    if (nodeTypes.has(normalized)) {
      context.addIssue({ code: "custom", path: ["nodes", index, "nodeType"], message: "nodeType must be unique ignoring case" });
    }
    nodeTypes.add(normalized);
    if (new Set(node.permissions).size !== node.permissions.length) {
      context.addIssue({ code: "custom", path: ["nodes", index, "permissions"], message: "permissions must be unique" });
    }
  }

  const expectedTarget = manifest.runtime.kind === "worker_process"
    ? "worker"
    : "platform";
  for (const [index, node] of manifest.nodes.entries()) {
    if (node.executionTarget !== expectedTarget) {
      context.addIssue({ code: "custom", path: ["nodes", index, "executionTarget"], message: `executionTarget must be ${expectedTarget} for ${manifest.runtime.kind}` });
    }
  }

  if (manifest.runtime.kind === "worker_process" && (manifest.runtime.image !== undefined || manifest.runtime.baseUrl !== undefined)) {
    context.addIssue({ code: "custom", path: ["runtime"], message: "worker_process cannot declare image or baseUrl" });
  }
  if (manifest.runtime.kind === "platform_container") {
    if (manifest.runtime.image === undefined) {
      context.addIssue({ code: "custom", path: ["runtime", "image"], message: "platform_container requires an immutable image digest" });
    }
    if (manifest.runtime.baseUrl !== undefined) {
      context.addIssue({ code: "custom", path: ["runtime", "baseUrl"], message: "platform_container cannot declare baseUrl" });
    }
  }
  if (manifest.runtime.kind === "remote_connector" && (manifest.runtime.image !== undefined || manifest.runtime.baseUrl !== undefined)) {
    context.addIssue({ code: "custom", path: ["runtime"], message: "remote_connector runtime values are provisioned by company policy" });
  }

  if (manifest.digest !== undefined && manifest.digest !== manifest.integrity.digest) {
    context.addIssue({ code: "custom", path: ["digest"], message: "digest must equal integrity.digest" });
  }
  if (manifest.compatibility !== undefined
    && !sameCompatibility(manifest.compatibility, manifest.compatibleHumanThreadVersions)) {
    context.addIssue({ code: "custom", path: ["compatibility"], message: "compatibility must equal compatibleHumanThreadVersions" });
  }
  if (manifest.credentialScopes !== undefined) {
    const declared = new Set(manifest.credentialScopes.map((scope) => `${scope.name}\0${scope.purpose}`));
    if (declared.size !== manifest.credentialScopes.length) {
      context.addIssue({ code: "custom", path: ["credentialScopes"], message: "credentialScopes must be unique" });
    }
    for (const [index, node] of manifest.nodes.entries()) {
      for (const [scopeIndex, scope] of (node.credentialScopes ?? []).entries()) {
        if (!declared.has(`${scope.name}\0${scope.purpose}`)) {
          context.addIssue({
            code: "custom",
            path: ["nodes", index, "credentialScopes", scopeIndex],
            message: "node credential scope must be declared in the package credentialScopes",
          });
        }
      }
    }
  }
});

function sameCompatibility(
  left: PluginCompatibility,
  right: PluginCompatibility,
): boolean {
  if (left.min !== right.min || left.max !== right.max) return false;
  const leftExcluded = [...(left.excluded ?? [])].sort();
  const rightExcluded = [...(right.excluded ?? [])].sort();
  return leftExcluded.length === rightExcluded.length
    && leftExcluded.every((value, index) => value === rightExcluded[index]);
}

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginCompatibility = z.infer<typeof pluginCompatibilitySchema>;
export type PluginCredentialScope = z.infer<typeof pluginCredentialScopeSchema>;
export type PluginSignature = z.infer<typeof pluginSignatureSchema>;

export type PluginCompatibilityResult = {
  compatible: true;
} | {
  compatible: false;
  code: "version_too_old" | "version_too_new" | "excluded_version";
};

export function checkHumanThreadCompatibility(
  humanThreadVersion: string,
  compatibility: PluginCompatibility,
): PluginCompatibilityResult {
  const version = semverSchema.parse(humanThreadVersion);
  if (compareSemver(version, compatibility.min) < 0) {
    return { compatible: false, code: "version_too_old" };
  }
  if (compatibility.max !== undefined && compareSemver(version, compatibility.max) > 0) {
    return { compatible: false, code: "version_too_new" };
  }
  if (compatibility.excluded?.some((excluded) => compareSemver(version, excluded) === 0)) {
    return { compatible: false, code: "excluded_version" };
  }
  return { compatible: true };
}

export function compareSemver(left: string, right: string): number {
  const leftVersion = parseSemver(left);
  const rightVersion = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = leftVersion.core[index]! - rightVersion.core[index]!;
    if (difference !== 0) return difference;
  }
  if (leftVersion.prerelease.length === 0 && rightVersion.prerelease.length === 0) return 0;
  if (leftVersion.prerelease.length === 0) return 1;
  if (rightVersion.prerelease.length === 0) return -1;

  const length = Math.max(leftVersion.prerelease.length, rightVersion.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftVersion.prerelease[index];
    const rightPart = rightVersion.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/u.test(leftPart);
    const rightNumeric = /^\d+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) - Number(rightPart);
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function parseSemver(value: string): { core: [number, number, number]; prerelease: string[] } {
  const withoutBuild = semverSchema.parse(value).split("+", 1)[0]!;
  const separator = withoutBuild.indexOf("-");
  const core = (separator === -1 ? withoutBuild : withoutBuild.slice(0, separator)).split(".").map(Number);
  const prerelease = separator === -1 ? [] : withoutBuild.slice(separator + 1).split(".");
  return { core: [core[0]!, core[1]!, core[2]!], prerelease };
}

export function withPackageIntegrity(
  manifest: PluginManifest,
  digest: string,
): PluginManifest {
  return pluginManifestSchema.parse({
    ...manifest,
    integrity: { ...manifest.integrity, digest },
  });
}
