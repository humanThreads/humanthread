/**
 * U10：插件市场安装门禁。
 *
 * 只有签名、Digest、清单 schema、HumanThread 兼容范围、项目授权和资源要求
 * 全部通过才登记安装；任一失败都返回稳定错误码，不落地部分状态。
 *
 * 注意：网关当前没有 `@humanthread/plugin-sdk` 运行时依赖（包依赖不在本单元改动范围），
 * 因此这里按同一份 Manifest v1 合同做最小严格校验；离线包解包校验复用 installer。
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import { verifyDetachedSignature, type VersionTrustRoot } from "../version/signature";
import { compareVersionNumbers, VERSION_DIGEST_PATTERN } from "../version/types";
import { assertSafeArchiveEntries, pluginError, type PluginArchiveEntry } from "./installer";

const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const PACKAGE_ID_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const BASE64_PATTERN = /^[A-Za-z0-9+/_=-]{8,8192}$/u;
const PINNED_IMAGE_PATTERN = /^[^@\s]+@sha256:[a-f0-9]{64}$/u;

export const PLUGIN_PERMISSIONS = [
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
] as const;

const credentialScopeSchema = z.object({
  name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
}).strict();

const compatibilitySchema = z.object({
  min: z.string().regex(SEMVER_PATTERN),
  max: z.string().regex(SEMVER_PATTERN).optional(),
  excluded: z.array(z.string().regex(SEMVER_PATTERN)).max(64).optional(),
}).strict();

const resourceRequirementsSchema = z.object({
  cpu: z.number().positive().max(64).optional(),
  memoryMb: z.number().int().positive().max(262_144).optional(),
  diskMb: z.number().int().positive().max(1_048_576).optional(),
  timeoutMs: z.number().int().positive().max(86_400_000).optional(),
}).strict();

const nodeSchema = z.object({
  nodeType: z.string().min(1).max(191),
  executionTarget: z.enum(["platform", "worker"]).optional(),
  permissions: z.array(z.enum(PLUGIN_PERMISSIONS)).min(1).max(16),
  credentialScopes: z.array(credentialScopeSchema).min(1).max(32).optional(),
  resourceRequirements: resourceRequirementsSchema,
}).catchall(z.unknown());

const marketplaceManifestSchema = z.object({
  schemaVersion: z.literal(1),
  packageId: z.string().min(3).max(191).regex(PACKAGE_ID_PATTERN),
  version: z.string().regex(SEMVER_PATTERN),
  displayName: z.string().min(1).max(191),
  description: z.string().min(1).max(4_000),
  publisher: z.object({ id: z.string().min(1).max(128) }).catchall(z.unknown()).optional(),
  compatibleHumanThreadVersions: compatibilitySchema,
  runtime: z.object({
    kind: z.enum(["worker_process", "platform_container", "remote_connector"]),
    protocolVersion: z.literal(1),
    entry: z.string().min(1).max(512).optional(),
    image: z.string().regex(PINNED_IMAGE_PATTERN).optional(),
  }).catchall(z.unknown()),
  nodes: z.array(nodeSchema).min(1).max(128),
  integrity: z.object({
    digest: z.string().regex(VERSION_DIGEST_PATTERN),
    signature: z.unknown().optional(),
  }).catchall(z.unknown()),
  signature: z.object({
    algorithm: z.literal("ed25519"),
    keyId: z.string().min(1).max(128),
    value: z.string().regex(BASE64_PATTERN),
  }).strict().optional(),
  digest: z.string().regex(VERSION_DIGEST_PATTERN).optional(),
}).catchall(z.unknown());

export type MarketplacePluginManifest = z.infer<typeof marketplaceManifestSchema>;
export type MarketplaceCredentialScope = z.infer<typeof credentialScopeSchema>;

export interface MarketplacePackageInput {
  readonly archive: {
    readonly digest: string;
    readonly entries?: readonly PluginArchiveEntry[] | undefined;
  };
  readonly manifest: unknown;
  readonly signature: { readonly keyId: string; readonly value: string } | null;
}

export interface MarketplaceResourceLimits {
  readonly maxCpu?: number | undefined;
  readonly maxMemoryMb?: number | undefined;
  readonly maxDiskMb?: number | undefined;
  readonly maxTimeoutMs?: number | undefined;
}

export interface MarketplaceInstallAuditEntry {
  readonly action: "installed";
  readonly packageId: string;
  readonly version: string;
  readonly digest: string;
  readonly projectId: string;
  readonly signatureKeyId: string;
  readonly at: string;
}

export interface MarketplaceInstallDependencies {
  readonly trustRoots: readonly VersionTrustRoot[];
  readonly humanThreadVersion: string;
  /** 项目管理员实际授权的能力集合；越权安装直接拒绝。 */
  readonly grantedPermissions: (projectId: string) => readonly string[];
  readonly resourceLimits?: MarketplaceResourceLimits | undefined;
  readonly now?: Date | (() => Date) | undefined;
  readonly recordAudit?: ((entry: MarketplaceInstallAuditEntry) => void) | undefined;
}

export interface InstalledPlugin {
  /** 32 位小写 MD5 安装标识。 */
  readonly installationId: string;
  readonly packageId: string;
  readonly version: string;
  readonly digest: string;
  readonly projectId: string;
  readonly permissions: readonly string[];
  readonly credentialScopes: readonly MarketplaceCredentialScope[];
  readonly signatureKeyId: string;
  readonly installedAt: string;
}

/**
 * 市场安装入口：先验签再解析清单，避免把未签名的清单字段当作授权依据。
 */
export async function installMarketplacePlugin(
  input: { readonly package: MarketplacePackageInput; readonly projectId: string },
  dependencies: MarketplaceInstallDependencies,
): Promise<InstalledPlugin> {
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (projectId.length === 0) {
    throw pluginError("plugin_project_required", "插件安装必须指定项目");
  }
  const archiveDigest = input.package.archive.digest;
  if (typeof archiveDigest !== "string" || !VERSION_DIGEST_PATTERN.test(archiveDigest)) {
    throw pluginError("plugin_digest_mismatch", "插件包 digest 非法，无法校验完整性");
  }

  const parsed = marketplaceManifestSchema.safeParse(input.package.manifest);
  if (!parsed.success) {
    throw pluginError("plugin_schema_invalid", `插件清单不符合 Manifest v1 合同：${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  const manifest = parsed.data;

  const signatureKeyId = verifyMarketplaceSignature({
    manifest,
    archiveDigest,
    signature: input.package.signature,
    trustRoots: dependencies.trustRoots,
    now: resolveNow(dependencies.now),
  });

  const manifestDigest = manifest.digest ?? manifest.integrity.digest;
  if (manifest.integrity.digest !== archiveDigest || manifestDigest !== archiveDigest) {
    throw pluginError(
      "plugin_digest_mismatch",
      `插件清单 digest 与制品不一致：${manifest.integrity.digest} != ${archiveDigest}`,
    );
  }

  if (!isCompatible(manifest.compatibleHumanThreadVersions, dependencies.humanThreadVersion)) {
    throw pluginError(
      "plugin_incompatible",
      `插件 ${manifest.packageId}@${manifest.version} 与网关版本 ${dependencies.humanThreadVersion} 不兼容`,
    );
  }

  const entries = input.package.archive.entries;
  if (entries !== undefined) {
    assertSafeArchiveEntries(entries);
  }

  const credentialScopes: MarketplaceCredentialScope[] = [];
  const permissions = new Set<string>();
  for (const node of manifest.nodes) {
    for (const permission of node.permissions) permissions.add(permission);
    if (node.permissions.includes("credential.use") && (node.credentialScopes === undefined || node.credentialScopes.length === 0)) {
      throw pluginError("plugin_scope_missing", `节点 ${node.nodeType} 使用 credential.use 但未声明 credentialScopes`);
    }
    for (const scope of node.credentialScopes ?? []) {
      if (!credentialScopes.some((declared) => declared.name === scope.name && declared.purpose === scope.purpose)) {
        credentialScopes.push({ name: scope.name, purpose: scope.purpose });
      }
    }
  }

  const granted = new Set(dependencies.grantedPermissions(projectId));
  for (const permission of permissions) {
    if (permission === "credential.use") continue;
    if (!granted.has(permission)) {
      throw pluginError("plugin_permission_denied", `项目 ${projectId} 未授权插件能力：${permission}`);
    }
  }

  assertResourceRequirements(manifest, dependencies.resourceLimits);

  const installedAt = resolveNow(dependencies.now).toISOString();
  const installed: InstalledPlugin = {
    installationId: createHash("md5")
      .update(`plugin-install\0${projectId}\0${manifest.packageId}\0${manifest.version}\0${archiveDigest}`)
      .digest("hex"),
    packageId: manifest.packageId,
    version: manifest.version,
    digest: archiveDigest,
    projectId,
    permissions: [...permissions],
    credentialScopes,
    signatureKeyId,
    installedAt,
  };
  dependencies.recordAudit?.({
    action: "installed",
    packageId: installed.packageId,
    version: installed.version,
    digest: installed.digest,
    projectId,
    signatureKeyId,
    at: installedAt,
  });
  return installed;
}

function verifyMarketplaceSignature(input: {
  manifest: MarketplacePluginManifest;
  archiveDigest: string;
  signature: { keyId: string; value: string } | null;
  trustRoots: readonly VersionTrustRoot[];
  now: Date;
}): string {
  if (input.signature === null || input.signature.value.trim().length === 0) {
    throw pluginError("plugin_signature_invalid", "插件包缺少签名");
  }
  const root = input.trustRoots.find((candidate) => candidate.keyId === input.signature!.keyId);
  if (!root) {
    throw pluginError("plugin_signature_untrusted", `未知的插件信任根 keyId：${input.signature.keyId}`);
  }
  const publisherId = input.manifest.publisher?.id;
  if (root.publisherId !== undefined && root.publisherId !== publisherId) {
    throw pluginError("plugin_signature_untrusted", "插件信任根发布者与清单发布者不一致");
  }
  try {
    return verifyDetachedSignature({
      payload: Buffer.from(`humanthread-plugin-v1\0${input.archiveDigest}`, "utf8"),
      signature: input.signature.value,
      trustRoots: input.trustRoots,
      keyId: input.signature.keyId,
      now: input.now,
    }).keyId;
  } catch (error) {
    if (isVersionTrustRootError(error)) {
      throw pluginError("plugin_signature_untrusted", "插件签名信任根不可用");
    }
    throw pluginError("plugin_signature_invalid", "插件包签名无效");
  }
}

function isVersionTrustRootError(error: unknown): boolean {
  return error !== null && typeof error === "object"
    && "code" in error
    && String((error as { code: string }).code).startsWith("version_trust_root");
}

function isCompatible(
  compatibility: { min: string; max?: string | undefined; excluded?: string[] | undefined },
  humanThreadVersion: string,
): boolean {
  try {
    if (compareVersionNumbers(humanThreadVersion, compatibility.min) < 0) return false;
    if (compatibility.max !== undefined && compareVersionNumbers(humanThreadVersion, compatibility.max) > 0) return false;
    return !(compatibility.excluded ?? []).some((excluded) => compareVersionNumbers(humanThreadVersion, excluded) === 0);
  } catch {
    return false;
  }
}

function assertResourceRequirements(
  manifest: MarketplacePluginManifest,
  limits: MarketplaceResourceLimits | undefined,
): void {
  if (!limits) return;
  for (const node of manifest.nodes) {
    const requirements = node.resourceRequirements;
    if (limits.maxCpu !== undefined && requirements.cpu !== undefined && requirements.cpu > limits.maxCpu) {
      throw pluginError("plugin_resource_insufficient", `节点 ${node.nodeType} CPU 需求超过项目上限`);
    }
    if (limits.maxMemoryMb !== undefined && requirements.memoryMb !== undefined && requirements.memoryMb > limits.maxMemoryMb) {
      throw pluginError("plugin_resource_insufficient", `节点 ${node.nodeType} 内存需求超过项目上限`);
    }
    if (limits.maxDiskMb !== undefined && requirements.diskMb !== undefined && requirements.diskMb > limits.maxDiskMb) {
      throw pluginError("plugin_resource_insufficient", `节点 ${node.nodeType} 磁盘需求超过项目上限`);
    }
    if (limits.maxTimeoutMs !== undefined && requirements.timeoutMs !== undefined && requirements.timeoutMs > limits.maxTimeoutMs) {
      throw pluginError("plugin_resource_insufficient", `节点 ${node.nodeType} 超时需求超过项目上限`);
    }
  }
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === "function") return now();
  return now ?? new Date();
}
