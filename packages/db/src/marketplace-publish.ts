/**
 * 插件上架到市场。
 *
 * 与「种子数据」不同：这里的条目必须指向真实、已签名且校验通过的
 * 包版本，否则用户装上的是无法追溯的产物。
 */

import { createHash } from "node:crypto";

export interface PublishablePackageVersion {
  id: string;
  companyId: string;
  packageId: string;
  version: string;
  displayName: string;
  digest: string;
  publisherId: string;
  signatureStatus: string;
  manifest: unknown;
}

export interface MarketplaceEntryDraft {
  id: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  source: "online";
  trust: "trusted" | "unverified";
  compatibility: string;
  catalogKind: "runtime_dependency" | "business_scenario";
  /** 指向真实包版本，上架后据此可追溯到可安装产物。 */
  packageVersionId: string;
  digest: string;
}

export function marketplaceEntryId(packageId: string, version: string): string {
  return createHash("md5").update(`marketplace-entry\0${packageId}\0${version}`).digest("hex");
}

function readManifestFacts(manifest: unknown): { license: string | null; minVersion: string | null } {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { license: null, minVersion: null };
  }
  const record = manifest as { license?: unknown; compatibleHumanThreadVersions?: unknown };
  const license = record.license && typeof record.license === "object" && !Array.isArray(record.license)
    ? (record.license as { spdx?: unknown }).spdx
    : undefined;
  const compatibility = record.compatibleHumanThreadVersions && typeof record.compatibleHumanThreadVersions === "object"
    ? (record.compatibleHumanThreadVersions as { min?: unknown }).min
    : undefined;
  return {
    license: typeof license === "string" && license.trim() ? license.trim() : null,
    minVersion: typeof compatibility === "string" && compatibility.trim() ? compatibility.trim() : null,
  };
}

export function buildMarketplaceEntryFromPackage(input: {
  packageVersion: PublishablePackageVersion;
  catalogKind: "runtime_dependency" | "business_scenario";
}): MarketplaceEntryDraft {
  const pkg = input.packageVersion;
  // 签名未通过信任根验证的包不能上架：用户装到的产物无法证明来源。
  // 平台内部统一用 "trusted" 表示已验证（见 plugin-installations）。
  if (pkg.signatureStatus !== "trusted") {
    throw Object.assign(new Error("插件包签名未通过验证，不能上架"), { code: "plugin_signature_unverified" });
  }
  const facts = readManifestFacts(pkg.manifest);
  if (!facts.license) {
    throw Object.assign(new Error("插件清单缺少 license，不能上架"), { code: "plugin_license_missing" });
  }
  if (!facts.minVersion) {
    throw Object.assign(new Error("插件清单缺少兼容范围（compatibleHumanThreadVersions.min），不能上架"), {
      code: "plugin_compatibility_missing",
    });
  }
  return {
    id: marketplaceEntryId(pkg.packageId, pkg.version),
    name: pkg.packageId,
    version: pkg.version,
    publisher: pkg.publisherId,
    license: facts.license,
    source: "online",
    // 签名已验证即视为可信；revoke 由市场治理流程单独处理。
    trust: "trusted",
    compatibility: `>=${facts.minVersion}`,
    catalogKind: input.catalogKind,
    packageVersionId: pkg.id,
    digest: pkg.digest,
  };
}

export interface PublishMarketplacePluginInput {
  packageVersionId: string;
  catalogKind?: "runtime_dependency" | "business_scenario";
  actorUserId: string;
  now?: Date;
}

/**
 * 把已验证的包版本上架到市场。
 *
 * 前置条件：包版本必须存在、签名已验证。上架后条目指向该包版本，
 * 用户安装时可追溯到真实产物与摘要。
 */
export async function publishMarketplacePlugin(
  input: PublishMarketplacePluginInput,
  dependencies: { db?: unknown } = {},
): Promise<MarketplaceEntryDraft> {
  const { prisma } = await import("./prisma");
  const db = (dependencies.db ?? prisma) as {
    pluginPackageVersion: { findUnique(args: unknown): Promise<Record<string, unknown> | null> };
    marketplacePlugin: { upsert(args: unknown): Promise<Record<string, unknown>> };
    marketplaceAudit: { create(args: unknown): Promise<unknown> };
  };
  const row = await db.pluginPackageVersion.findUnique({ where: { id: input.packageVersionId } });
  if (!row) {
    throw Object.assign(new Error("插件包版本不存在"), { code: "plugin_version_not_found" });
  }
  const packageVersion: PublishablePackageVersion = {
    id: String(row.id),
    companyId: String(row.companyId),
    packageId: String(row.packageId),
    version: String(row.version),
    displayName: String(row.displayName),
    digest: String(row.digest),
    publisherId: String(row.publisherId),
    signatureStatus: String(row.signatureStatus),
    manifest: row.manifest,
  };
  const draft = buildMarketplaceEntryFromPackage({
    packageVersion,
    catalogKind: input.catalogKind ?? "business_scenario",
  });
  await db.marketplacePlugin.upsert({
    where: { name_version: { name: draft.name, version: draft.version } },
    update: {
      publisher: draft.publisher,
      license: draft.license,
      compatibility: draft.compatibility,
      catalogKind: draft.catalogKind,
      trust: draft.trust,
      packageVersionId: draft.packageVersionId,
      digest: draft.digest,
      revokedAt: null,
    },
    create: {
      id: draft.id,
      name: draft.name,
      version: draft.version,
      publisher: draft.publisher,
      license: draft.license,
      source: draft.source,
      trust: draft.trust,
      compatibility: draft.compatibility,
      catalogKind: draft.catalogKind,
      packageVersionId: draft.packageVersionId,
      digest: draft.digest,
    },
  });
  await db.marketplaceAudit.create({
    data: {
      id: createHash("md5").update(`audit\0publish\0${draft.id}\0${Date.now()}`).digest("hex"),
      pluginId: draft.id,
      action: "publish",
      reason: `published ${draft.name}@${draft.version}`,
      actorDigest: createHash("md5").update(`marketplace-actor\0${input.actorUserId}`).digest("hex"),
    },
  }).catch(() => undefined);
  return draft;
}
