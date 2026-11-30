import {
  createPublicKey,
  createHash,
  generateKeyPairSync,
  type JsonWebKey,
} from "node:crypto";

import {
  checkHumanThreadCompatibility,
  inspectPluginPackage as inspectOfflinePluginPackage,
  pluginManifestSchema,
  type PluginManifest,
  type PluginPackageResult,
} from "@humanthread/plugin-sdk";
import {
  pluginSignatureMessage,
  verifyPluginPackageSignature,
  type PluginInstallationStatus,
  type PluginTrustRootWindow,
  type WorkerPluginArchive,
} from "@humanthread/shared";

import { derivedPersistenceId } from "./bounded-id";
import { prisma } from "./prisma";
import { isPrismaUniqueConstraintError } from "./prisma-errors";

type PluginTrustRootRow = {
  id: string;
  companyId: string;
  publisherId: string;
  publicKeyJwk: unknown;
  fingerprint: string;
  notBefore: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

export interface PluginTrustRootSummary {
  id: string;
  companyId: string;
  publisherId: string;
  fingerprint: string;
  notBefore: string;
  expiresAt: string;
  revokedAt: string | null;
  status: "active" | "revoked";
  createdAt: string;
  updatedAt: string;
}

type PluginPackageVersionRow = {
  id: string;
  companyId: string;
  trustRootId: string;
  packageId: string;
  version: string;
  displayName: string;
  digest: string;
  manifest: unknown;
  permissions: unknown;
  publisherId: string;
  signatureStatus: string;
  signature: string;
  pluginArchive?: unknown;
  createdAt: Date;
};

interface PluginInstallationTx {
  pluginTrustRoot: {
    findMany(args: unknown): Promise<PluginTrustRootRow[]>;
    findUnique(args: unknown): Promise<PluginTrustRootRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<PluginTrustRootRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  pluginPackageVersion: {
    findUnique(args: unknown): Promise<PluginPackageVersionRow | null>;
    findMany(args: unknown): Promise<PluginPackageVersionRow[]>;
    create(args: { data: Record<string, unknown> }): Promise<PluginPackageVersionRow>;
  };
  commandReceipt: {
    findUnique(args: { where: { id: string } }): Promise<{ id: string; status: string; result: unknown } | null>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
  };
  companyPluginInstallation: {
    findFirst(args: unknown): Promise<CompanyPluginInstallationRow | null>;
    findMany(args: unknown): Promise<CompanyPluginInstallationRow[]>;
    create(args: { data: Record<string, unknown> }): Promise<CompanyPluginInstallationRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  companyPluginInstallationVersion: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findFirst(args: unknown): Promise<CompanyPluginInstallationVersionRow | null>;
    findMany(args: unknown): Promise<CompanyPluginInstallationVersionRow[]>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  companyPluginProjectGrant: {
    findFirst(args: unknown): Promise<CompanyPluginProjectGrantRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<CompanyPluginProjectGrantRow>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  project: {
    findUnique(args: unknown): Promise<{ id: string; companyId: string | null } | null>;
  };
  pluginInstallationAudit: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findMany(args: unknown): Promise<PluginInstallationAuditRow[]>;
  };
}

type CompanyPluginInstallationRow = {
  id: string;
  companyId: string;
  packageId: string;
  packageVersionId: string;
  displayName: string;
  status: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

type CompanyPluginInstallationVersionRow = {
  id: string;
  installationId: string;
  packageVersionId: string;
  status: string;
  activatedByUserId: string;
  activatedAt: Date;
  supersededAt: Date | null;
  createdAt: Date;
};

type PluginInstallationAuditRow = {
  id: string;
  installationId: string;
  actorUserId: string;
  action: string;
  revision: number;
  metadata: unknown;
  createdAt: Date;
};

type CompanyPluginProjectGrantRow = {
  id: string;
  installationId: string;
  installationVersionId: string;
  projectId: string;
  permissions: unknown;
  status: string;
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
};

interface PluginInstallationDb {
  $transaction<T>(callback: (tx: PluginInstallationTx) => Promise<T>): Promise<T>;
}

export interface PluginInstallationDependencies {
  db: PluginInstallationDb;
  createId: (parts: readonly string[]) => string;
  inspectPackage?: (archivePath: string) => Promise<PluginPackageResult>;
  verifySignature: (input: {
    publicKeyJwk: JsonWebKey;
    publisherId: string;
    digest: string;
    signature: string;
    trustRoot: PluginTrustRootWindow;
    now: Date;
  }) => void;
}

const DEFAULT_DEPENDENCIES: PluginInstallationDependencies = {
  db: prisma as unknown as PluginInstallationDb,
  createId: derivedPersistenceId,
  inspectPackage: inspectOfflinePluginPackage,
  verifySignature: verifyPluginPackageSignature,
};

export async function registerPluginTrustRoot(input: {
  companyId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  publisherId: string;
  publicKeyJwk: JsonWebKey;
  notBefore: Date;
  expiresAt: Date;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginTrustRootSummary> {
  const companyId = required(input.companyId, "companyId", 64);
  required(input.actorUserId, "actorUserId", 64);
  assertManager(input.actorRole);
  const publisherId = required(input.publisherId, "publisherId", 128);
  const now = validDate(input.now);
  const notBefore = validDate(input.notBefore);
  const expiresAt = validDate(input.expiresAt);
  if (expiresAt <= notBefore) throw pluginError("plugin_validation_failed", "Trust root expiry must be after its start");
  const publicKeyJwk = publicKeyMaterial(input.publicKeyJwk);
  const fingerprint = pluginTrustRootFingerprint(publicKeyJwk);

  return dependencies.db.$transaction(async (tx) => {
    const id = dependencies.createId(["plugin-trust-root", companyId, fingerprint]);
    assertPersistenceId(id);
    let row: PluginTrustRootRow;
    try {
      row = await tx.pluginTrustRoot.create({
        data: {
          id, companyId, publisherId, publicKeyJwk, fingerprint,
          notBefore, expiresAt, revokedAt: null, status: "active", createdAt: now, updatedAt: now,
        },
      });
    } catch (error) {
      if (isPrismaUniqueConstraintError(error)) {
        throw pluginError("plugin_trust_root_conflict", "Plugin trust root is already registered");
      }
      throw error;
    }
    return serializeTrustRoot(row);
  });
}

export async function listPluginTrustRoots(input: {
  companyId: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginTrustRootSummary[]> {
  const companyId = required(input.companyId, "companyId", 64);
  return dependencies.db.$transaction(async (tx) => {
    const rows = await tx.pluginTrustRoot.findMany({
      where: { companyId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    });
    return rows.map(serializeTrustRoot);
  });
}

export async function revokePluginTrustRoot(input: {
  companyId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  trustRootId: string;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<void> {
  const companyId = required(input.companyId, "companyId", 64);
  required(input.actorUserId, "actorUserId", 64);
  assertManager(input.actorRole);
  const trustRootId = persistenceId(input.trustRootId, "trustRootId");
  const now = validDate(input.now);
  await dependencies.db.$transaction(async (tx) => {
    const root = await tx.pluginTrustRoot.findUnique({ where: { id: trustRootId } });
    if (!root || root.companyId !== companyId) throw pluginError("plugin_trust_root_not_found", "Plugin trust root is unavailable");
    if (root.status === "revoked") return;
    const updated = await tx.pluginTrustRoot.updateMany({
      where: { id: trustRootId, companyId, status: "active" },
      data: { status: "revoked", revokedAt: now, updatedAt: now },
    });
    if (updated.count !== 1) throw pluginError("plugin_trust_root_conflict", "Plugin trust root changed while updating");
  });
}

export async function getPluginPackageVersionCatalog(input: {
  companyId: string;
  packageId?: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<RegisteredPluginPackageVersion[]> {
  const companyId = required(input.companyId, "companyId", 64);
  const packageId = input.packageId === undefined ? undefined : required(input.packageId, "packageId", 191);
  return dependencies.db.$transaction(async (tx) => {
    const rows = await tx.pluginPackageVersion.findMany({
      where: { companyId, ...(packageId ? { packageId } : {}) },
      orderBy: [{ packageId: "asc" }, { createdAt: "desc" }, { id: "asc" }],
    });
    return rows.map((row) => serializePackageVersion(row, false));
  });
}

export interface GatewayPluginPackage {
  id: string;
  companyId: string;
  packageId: string;
  version: string;
  displayName: string;
  digest: string;
  manifest: unknown;
  archive: {
    objectKey: string;
    sizeBytes: number;
    archiveSha256: string;
    provider: "local" | "oss" | "s3";
    scanStatus: "passed" | "pending_scan";
  };
  trustRoot: {
    keyId: string;
    publicKey: string;
    notBefore: string;
    notAfter: string;
    revokedAt: string | null;
  };
}

/** 供网关按签名请求下载已登记插件包；只返回该公司的包与公钥。 */
export async function getPluginPackageVersionForGateway(input: {
  companyId: string;
  packageVersionId: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<GatewayPluginPackage> {
  const companyId = required(input.companyId, "companyId", 64);
  const packageVersionId = persistenceId(input.packageVersionId, "packageVersionId");
  return dependencies.db.$transaction(async (tx) => {
    const row = await tx.pluginPackageVersion.findUnique({ where: { id: packageVersionId } });
    if (!row || row.companyId !== companyId) throw pluginError("plugin_version_not_found", "Plugin package version was not found");
    const archive = readPluginArchiveFacts(row.pluginArchive);
    if (!archive) throw pluginError("plugin_package_archive_missing", "Plugin package archive is unavailable");
    const root = await tx.pluginTrustRoot.findUnique({ where: { id: row.trustRootId } }) as PluginTrustRootRow | null;
    if (root === null || root.companyId !== companyId || root.status === "revoked" || root.revokedAt !== null) {
      throw pluginError("plugin_trust_root_not_found", "Plugin trust root is unavailable");
    }
    const publicKey = createPublicKey({ key: root.publicKeyJwk as JsonWebKey, format: "jwk" })
      .export({ type: "spki", format: "der" }).toString("base64");
    return {
      id: row.id,
      companyId: row.companyId,
      packageId: row.packageId,
      version: row.version,
      displayName: row.displayName,
      digest: row.digest,
      manifest: row.manifest,
      archive: {
        objectKey: archive.objectKey,
        sizeBytes: archive.sizeBytes,
        archiveSha256: archive.archiveSha256,
        provider: archive.provider,
        scanStatus: archive.scanStatus,
      },
      trustRoot: {
        keyId: root.id,
        publicKey,
        notBefore: root.notBefore.toISOString(),
        notAfter: root.expiresAt.toISOString(),
        revokedAt: (root as { revokedAt?: Date | null }).revokedAt?.toISOString() ?? null,
      },
    };
  });
}

/**
 * 统一归档摘要的前缀。
 *
 * 平台内部 inspected.archive.sha256 带 `sha256:` 前缀，
 * 而 HTTP 层与部分调用方传的是裸 hex；直接字符串比较会让注册永远失败。
 */
export function normalizeArchiveDigest(value: string): string {
  return value.startsWith("sha256:") ? value : `sha256:${value}`;
}

export async function registerPluginPackageArchive(input: {
  companyId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  packageVersionId: string;
  archivePath: string;
  signature: string;
  now: Date;
  archive?: {
    objectKey: string;
    byteSize: number;
    sha256: string;
    provider: "local" | "oss" | "s3";
    scanStatus: "passed" | "pending_scan";
  };
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<RegisteredPluginPackageVersion> {
  assertManager(input.actorRole);
  const packageVersionId = persistenceId(input.packageVersionId, "packageVersionId");
  const inspected = await (dependencies.inspectPackage ?? inspectOfflinePluginPackage)(required(input.archivePath, "archivePath", 4096));
  const expectedId = dependencies.createId([
    "plugin-package-version",
    input.companyId,
    inspected.manifest.packageId,
    inspected.manifest.version,
  ]);
  if (packageVersionId !== expectedId) {
    throw pluginError("plugin_validation_failed", "Plugin package version ID does not match the inspected manifest");
  }
  if (input.archive !== undefined
    && (inspected.archive.byteSize !== input.archive.byteSize
      || normalizeArchiveDigest(inspected.archive.sha256) !== normalizeArchiveDigest(input.archive.sha256))) {
    throw pluginError("plugin_archive_mismatch", "Uploaded plugin archive does not match its inspected bytes");
  }
  const result = await registerPluginPackageVersion({
    companyId: input.companyId,
    actorUserId: input.actorUserId,
    manifest: inspected.manifest,
    digest: inspected.digest,
    signature: input.signature,
    now: input.now,
    ...(input.archive === undefined ? {} : { archive: input.archive }),
  }, dependencies);
  if (result.id !== packageVersionId) {
    throw pluginError("plugin_validation_failed", "Registered plugin package version ID changed");
  }
  return result;
}

export interface RegisteredPluginPackageVersion {
  id: string;
  companyId: string;
  packageId: string;
  version: string;
  displayName: string;
  digest: string;
  publisherId: string;
  permissions: string[];
  signatureStatus: "trusted";
  signature: string;
  replayed: boolean;
  createdAt: string;
}

export interface InspectedPluginPackageArchive {
  packageVersionId: string;
  digest: string;
  manifest: PluginManifest;
  archive: {
    byteSize: number;
    sha256: string;
  };
}

export async function inspectPluginPackageArchive(input: {
  companyId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  archivePath: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<InspectedPluginPackageArchive> {
  const companyId = required(input.companyId, "companyId", 64);
  required(input.actorUserId, "actorUserId", 64);
  assertManager(input.actorRole);
  const inspected = await (dependencies.inspectPackage ?? inspectOfflinePluginPackage)(required(input.archivePath, "archivePath", 4096));
  const manifest = pluginManifestSchema.parse(inspected.manifest);
  if (manifest.integrity.digest !== inspected.digest) {
    throw pluginError("plugin_digest_mismatch", "Plugin digest does not match the manifest");
  }
  const compatibility = checkHumanThreadCompatibility("0.1.7", manifest.compatibleHumanThreadVersions);
  if (!compatibility.compatible) {
    throw pluginError("plugin_version_incompatible", "Plugin is not compatible with this HumanThread version");
  }
  const packageVersionId = dependencies.createId([
    "plugin-package-version",
    companyId,
    manifest.packageId,
    manifest.version,
  ]);
  assertPersistenceId(packageVersionId);
  return { packageVersionId, digest: inspected.digest, manifest, archive: inspected.archive };
}

export interface PluginInstallationCommandResult {
  installationId: string;
  revision: number;
  status: PluginInstallationStatus;
  packageId: string;
  version: string;
  digest: string;
  replayed: boolean;
}

export async function registerPluginPackageVersion(input: {
  companyId: string;
  actorUserId: string;
  manifest: unknown;
  digest: string;
  signature: string;
  now: Date;
  archive?: {
    objectKey: string;
    byteSize: number;
    sha256: string;
    provider: "local" | "oss" | "s3";
    scanStatus: "passed" | "pending_scan";
  };
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<RegisteredPluginPackageVersion> {
  const companyId = required(input.companyId, "companyId", 64);
  required(input.actorUserId, "actorUserId", 64);
  const now = validDate(input.now);
  const manifest = pluginManifestSchema.parse(input.manifest);
  const digest = required(input.digest, "digest", 100);
  if (manifest.integrity.digest !== digest) throw pluginError("plugin_digest_mismatch", "Plugin digest does not match the manifest");
  const compatibility = checkHumanThreadCompatibility("0.1.7", manifest.compatibleHumanThreadVersions);
  if (!compatibility.compatible) throw pluginError("plugin_version_incompatible", "Plugin is not compatible with this HumanThread version");
  const signature = required(input.signature, "signature", 4096);

  return dependencies.db.$transaction(async (tx) => {
    const existing = await tx.pluginPackageVersion.findUnique({
      where: { companyId_packageId_version: { companyId, packageId: manifest.packageId, version: manifest.version } },
    });
    if (existing) {
      if (existing.digest !== digest) {
        throw pluginError("plugin_version_digest_conflict", "Plugin version already exists with a different digest");
      }
      return serializePackageVersion(existing, true);
    }

    const roots = await tx.pluginTrustRoot.findMany({
      where: { companyId, publisherId: manifest.publisher.id },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    });
    const trustFailures: Array<Error & { code: string }> = [];
    const root = roots.find((candidate) => {
      try {
        dependencies.verifySignature({
          publicKeyJwk: candidate.publicKeyJwk as JsonWebKey,
          publisherId: manifest.publisher.id,
          digest,
          signature,
          trustRoot: candidate,
          now,
        });
        return true;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
          trustFailures.push(error as Error & { code: string });
        }
        return false;
      }
    });
    if (!root) {
      const statusFailure = trustFailures.find(({ code }) => [
        "plugin_trust_root_expired",
        "plugin_trust_root_not_yet_valid",
        "plugin_trust_root_revoked",
      ].includes(code));
      if (statusFailure) throw statusFailure;
      throw pluginError("plugin_signature_untrusted", "Plugin package signature is not trusted by this company");
    }

    const id = dependencies.createId(["plugin-package-version", companyId, manifest.packageId, manifest.version]);
    assertPersistenceId(id);
    const pluginArchive = input.archive === undefined ? undefined : pluginArchiveFacts(input.archive);
    const row = await tx.pluginPackageVersion.create({
      data: {
        id,
        companyId,
        trustRootId: root.id,
        packageId: manifest.packageId,
        version: manifest.version,
        displayName: manifest.displayName,
        digest,
        manifest,
        permissions: uniquePermissions(manifest),
        publisherId: manifest.publisher.id,
        signatureStatus: "trusted",
        signature,
        ...(pluginArchive === undefined ? {} : { pluginArchive }),
        createdAt: now,
      },
    });
    return serializePackageVersion(row, false);
  });
}

export async function listPluginInstallations(input: {
  companyId: string;
  userId: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<Array<{
  id: string;
  companyId: string;
  packageId: string;
  displayName: string;
  version: string;
  digest: string;
  status: "enabled" | "disabled" | "uninstalled";
  revision: number;
  grantedProjectCount: number;
  createdAt: string;
  updatedAt: string;
}>> {
  const companyId = required(input.companyId, "companyId", 64);
  required(input.userId, "userId", 64);
  return dependencies.db.$transaction(async (tx) => {
    const rows = await tx.companyPluginInstallation.findMany({
      where: { companyId },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      include: {
        packageVersion: { select: { version: true, digest: true } },
        _count: { select: { projectGrants: { where: { status: "active" } } } },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      companyId: row.companyId,
      packageId: row.packageId,
      displayName: row.displayName,
      version: String((row as any).packageVersion?.version ?? ""),
      digest: String((row as any).packageVersion?.digest ?? ""),
      status: row.status as "enabled" | "disabled" | "uninstalled",
      revision: row.revision,
      grantedProjectCount: Number((row as any)._count?.projectGrants ?? 0),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  });
}

export async function getPluginInstallationHistory(input: {
  companyId: string;
  installationId: string;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<{
  installationId: string;
  versions: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
}> {
  const companyId = required(input.companyId, "companyId", 64);
  const installationId = persistenceId(input.installationId, "installationId");
  return dependencies.db.$transaction(async (tx) => {
    const installation = await tx.companyPluginInstallation.findFirst({ where: { id: installationId, companyId } });
    if (!installation) throw pluginError("plugin_installation_not_found", "Plugin installation is unavailable");
    const versions = await tx.companyPluginInstallationVersion.findMany({
      where: { installationId },
      orderBy: [{ activatedAt: "desc" }, { id: "asc" }],
    });
    const audits = await tx.pluginInstallationAudit.findMany({
      where: { installationId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 100,
    });
    return {
      installationId,
      versions: versions.map((version) => ({
        id: version.id,
        packageVersionId: version.packageVersionId,
        status: version.status,
        activatedAt: version.activatedAt.toISOString(),
        supersededAt: version.supersededAt?.toISOString() ?? null,
      })),
      audits: audits.map((audit) => ({
        id: audit.id,
        actorUserId: audit.actorUserId,
        action: audit.action,
        revision: audit.revision,
        metadata: audit.metadata,
        createdAt: audit.createdAt.toISOString(),
      })),
    };
  });
}

export async function installPlugin(input: {
  commandId: string;
  companyId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  packageVersionId: string;
  displayName?: string;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  const commandId = required(input.commandId, "commandId", 128);
  const companyId = required(input.companyId, "companyId", 64);
  const actorUserId = required(input.actorUserId, "actorUserId", 64);
  if (input.actorRole !== "owner" && input.actorRole !== "admin") {
    throw pluginError("plugin_installation_unauthorized", "Plugin installation requires company owner or admin access");
  }
  const packageVersionId = persistenceId(input.packageVersionId, "packageVersionId");
  const now = validDate(input.now);

  return dependencies.db.$transaction(async (tx) => {
    const receipt = await tx.commandReceipt.findUnique({ where: { id: commandId } });
    if (receipt?.status === "completed") {
      return { ...(receipt.result as Omit<PluginInstallationCommandResult, "replayed">), replayed: true };
    }
    if (receipt) throw pluginError("plugin_command_in_progress", "Plugin installation command is already in progress");

    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: packageVersionId } });
    if (!packageVersion || packageVersion.companyId !== companyId || packageVersion.signatureStatus !== "trusted") {
      throw pluginError("plugin_version_not_found", "Plugin package version is unavailable");
    }
    const existing = await tx.companyPluginInstallation.findFirst({
      where: { companyId, packageVersionId },
    });
    if (existing) throw pluginError("plugin_installation_conflict", "Plugin package is already installed");

    await tx.commandReceipt.create({
      data: { id: commandId, aggregateType: "company_plugin_installation", aggregateId: companyId, status: "processing", createdAt: now },
    });
    const installationId = dependencies.createId(["company-plugin-installation", companyId, packageVersion.packageId]);
    const installationVersionId = dependencies.createId(["company-plugin-installation-version", installationId, packageVersion.id]);
    const auditId = dependencies.createId(["plugin-installation-audit", commandId, "installed"]);
    assertPersistenceId(installationId);
    assertPersistenceId(installationVersionId);
    assertPersistenceId(auditId);
    const displayName = optional(input.displayName, 191) ?? packageVersion.displayName;
    const installation = await tx.companyPluginInstallation.create({
      data: {
        id: installationId,
        companyId,
        packageId: packageVersion.packageId,
        packageVersionId: packageVersion.id,
        displayName,
        status: "enabled",
        revision: 1,
        createdByUserId: actorUserId,
        updatedByUserId: actorUserId,
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.companyPluginInstallationVersion.create({
      data: {
        id: installationVersionId,
        installationId,
        packageVersionId: packageVersion.id,
        status: "active",
        activatedByUserId: actorUserId,
        activatedAt: now,
        supersededAt: null,
        createdAt: now,
      },
    });
    await tx.pluginInstallationAudit.create({
      data: {
        id: auditId,
        installationId,
        actorUserId,
        action: "installed",
        revision: 1,
        metadata: { packageVersionId: packageVersion.id, version: packageVersion.version, digest: packageVersion.digest },
        createdAt: now,
      },
    });
    const result: PluginInstallationCommandResult = {
      installationId: installation.id,
      revision: installation.revision,
      status: "enabled",
      packageId: packageVersion.packageId,
      version: packageVersion.version,
      digest: packageVersion.digest,
      replayed: false,
    };
    await tx.commandReceipt.update({
      where: { id: commandId },
      data: { status: "completed", result, completedAt: now },
    });
    return result;
  });
}

export async function upgradePlugin(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  packageVersionId: string;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  const normalized = normalizeLifecycleInput(input);
  const packageVersionId = persistenceId(input.packageVersionId, "packageVersionId");
  return dependencies.db.$transaction(async (tx) => {
    const replay = await replayCompletedCommand(tx, normalized.commandId);
    if (replay) return replay;
    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: packageVersionId } });
    if (!packageVersion || packageVersion.companyId !== normalized.companyId || packageVersion.signatureStatus !== "trusted") {
      throw pluginError("plugin_version_not_found", "Plugin package version is unavailable");
    }
    assertCompatibleManifest(packageVersion.manifest);
    await reserveCommand(tx, normalized.commandId, normalized.companyId, normalized.now);
    const result = await activateInstallationVersion(tx, {
      ...normalized,
      action: "upgraded",
      packageVersion,
    }, dependencies);
    return result;
  });
}

export async function rollbackPlugin(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  installationVersionId: string;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  const normalized = normalizeLifecycleInput(input);
  const installationVersionId = persistenceId(input.installationVersionId, "installationVersionId");
  return dependencies.db.$transaction(async (tx) => {
    const replay = await replayCompletedCommand(tx, normalized.commandId);
    if (replay) return replay;
    const installation = await tx.companyPluginInstallation.findFirst({
      where: { id: normalized.installationId, companyId: normalized.companyId },
    });
    if (!installation) throw pluginError("plugin_installation_not_found", "Plugin installation is unavailable");
    if (installation.status !== "enabled") throw pluginError("plugin_installation_disabled", "Plugin installation is disabled");
    const history = await tx.companyPluginInstallationVersion.findFirst({
      where: { id: installationVersionId, installationId: installation.id },
    });
    if (!history || history.status === "revoked") {
      throw pluginError("plugin_rollback_target_invalid", "Plugin rollback target is invalid");
    }
    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: history.packageVersionId } });
    if (!packageVersion || packageVersion.companyId !== normalized.companyId || packageVersion.signatureStatus !== "trusted") {
      throw pluginError("plugin_version_not_found", "Plugin package version is unavailable");
    }
    assertCompatibleManifest(packageVersion.manifest);
    await reserveCommand(tx, normalized.commandId, normalized.companyId, normalized.now);
    return activateInstallationVersion(tx, {
      ...normalized,
      action: "rolled_back",
      packageVersion,
    }, dependencies);
  });
}

export async function grantPluginToProject(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  projectId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  now: Date;
  /**
   * remote_connector 端点策略。端点只能在这里显式配置，
   * 且必须落在 network 白名单内。
   */
  remoteConnector?: {
    baseUrl?: string | undefined;
    network?: string[] | undefined;
  } | undefined;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<CompanyPluginProjectGrantRow> {
  const commandId = required(input.commandId, "commandId", 128);
  const companyId = required(input.companyId, "companyId", 64);
  const installationId = persistenceId(input.installationId, "installationId");
  const projectId = required(input.projectId, "projectId", 64);
  const actorUserId = required(input.actorUserId, "actorUserId", 64);
  assertManager(input.actorRole);
  const now = validDate(input.now);

  return dependencies.db.$transaction(async (tx) => {
    const replay = await tx.commandReceipt.findUnique({ where: { id: commandId } });
    if (replay?.status === "completed") return replay.result as CompanyPluginProjectGrantRow;
    if (replay) throw pluginError("plugin_command_in_progress", "Plugin command is already in progress");
    const installation = await findEnabledInstallation(tx, installationId, companyId);
    const project = await tx.project.findUnique({ where: { id: projectId } });
    if (!project || project.companyId !== companyId) throw pluginError("plugin_project_scope_mismatch", "Project does not belong to the plugin company");
    const history = await tx.companyPluginInstallationVersion.findFirst({
      where: { installationId: installation.id, packageVersionId: installation.packageVersionId, status: "active" },
    });
    if (!history) throw pluginError("plugin_installation_version_not_found", "Plugin installation version is unavailable");
    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: history.packageVersionId } });
    if (!packageVersion) throw pluginError("plugin_version_not_found", "Plugin package version is unavailable");
    const existing = await tx.companyPluginProjectGrant.findFirst({ where: { installationId, projectId } });
    if (existing?.status === "active") {
      await completeCommand(tx, commandId, now, existing);
      return existing;
    }
    await reserveCommand(tx, commandId, companyId, now);
    const data = {
      installationId,
      installationVersionId: history.id,
      projectId,
      permissions: mergeProjectGrantPermissions({
        packagePermissions: packageVersion.permissions,
        requested: input.remoteConnector
          ? {
              ...(input.remoteConnector.baseUrl ? { remoteConnectorBaseUrl: input.remoteConnector.baseUrl } : {}),
              ...(input.remoteConnector.network ? { network: input.remoteConnector.network } : {}),
            }
          : undefined,
      }),
      status: "active",
      createdByUserId: actorUserId,
      updatedAt: now,
      revokedAt: null,
    };
    const grant = existing
      ? await updateExistingGrant(tx, existing.id, data)
      : await tx.companyPluginProjectGrant.create({
        data: { id: dependencies.createId(["plugin-project-grant", installationId, projectId]), ...data, createdAt: now },
      });
    await recordAudit(tx, dependencies, {
      commandId, installationId, actorUserId, action: "project_granted", revision: installation.revision, now,
      metadata: { projectId, installationVersionId: history.id },
    });
    await completeCommand(tx, commandId, now, grant);
    return grant;
  });
}

export async function revokePluginProjectGrant(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  projectId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<void> {
  const commandId = required(input.commandId, "commandId", 128);
  const companyId = required(input.companyId, "companyId", 64);
  const installationId = persistenceId(input.installationId, "installationId");
  const projectId = required(input.projectId, "projectId", 64);
  const actorUserId = required(input.actorUserId, "actorUserId", 64);
  assertManager(input.actorRole);
  const now = validDate(input.now);

  await dependencies.db.$transaction(async (tx) => {
    const replay = await tx.commandReceipt.findUnique({ where: { id: commandId } });
    if (replay?.status === "completed") return;
    if (replay) throw pluginError("plugin_command_in_progress", "Plugin command is already in progress");
    const installation = await findEnabledInstallation(tx, installationId, companyId);
    const grant = await tx.companyPluginProjectGrant.findFirst({ where: { installationId, projectId, status: "active" } });
    await reserveCommand(tx, commandId, companyId, now);
    if (grant) {
      await tx.companyPluginProjectGrant.updateMany({
        where: { id: grant.id, installationId, status: "active" },
        data: { status: "revoked", revokedAt: now, updatedAt: now },
      });
      await recordAudit(tx, dependencies, {
        commandId, installationId, actorUserId, action: "project_revoked", revision: installation.revision, now,
        metadata: { projectId },
      });
    }
    await completeCommand(tx, commandId, now, { revoked: true });
  });
}

export async function disablePlugin(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  return changeInstallationStatus({ ...input, targetStatus: "disabled", action: "disabled" }, dependencies);
}

export async function uninstallPlugin(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  return changeInstallationStatus({ ...input, targetStatus: "uninstalled", action: "uninstalled" }, dependencies);
}

export async function enablePlugin(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  now: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<PluginInstallationCommandResult> {
  return changeInstallationStatus({ ...input, targetStatus: "enabled", action: "enabled" }, dependencies);
}

async function changeInstallationStatus(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  now: Date;
  targetStatus: "enabled" | "disabled" | "uninstalled";
  action: "enabled" | "disabled" | "uninstalled";
}, dependencies: PluginInstallationDependencies): Promise<PluginInstallationCommandResult> {
  const normalized = normalizeLifecycleInput(input);
  return dependencies.db.$transaction(async (tx) => {
    const replay = await replayCompletedCommand(tx, normalized.commandId);
    if (replay) return replay;
    const installation = await tx.companyPluginInstallation.findFirst({
      where: {
        id: normalized.installationId,
        companyId: normalized.companyId,
        ...(input.targetStatus === "disabled" ? { status: "enabled" } : input.targetStatus === "enabled" ? { status: "disabled" } : {}),
      },
    });
    if (!installation) throw pluginError("plugin_installation_not_found", "Plugin installation is unavailable");
    if (input.targetStatus === "disabled" && installation.status !== "enabled") {
      throw pluginError("plugin_installation_disabled", "Plugin installation is disabled");
    }
    if (input.targetStatus === "enabled" && installation.status !== "disabled") {
      throw pluginError("plugin_installation_disabled", "Plugin installation is not disabled");
    }
    if (input.targetStatus === "uninstalled" && !["enabled", "disabled"].includes(installation.status)) {
      throw pluginError("plugin_installation_disabled", "Plugin installation is already uninstalled");
    }
    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: installation.packageVersionId } });
    if (!packageVersion) throw pluginError("plugin_version_not_found", "Plugin package version is unavailable");
    await reserveCommand(tx, normalized.commandId, normalized.companyId, normalized.now);
    const revision = normalized.expectedRevision + 1;
    const updated = await tx.companyPluginInstallation.updateMany({
      where: { id: installation.id, companyId: normalized.companyId, revision: normalized.expectedRevision, status: installation.status },
      data: { status: input.targetStatus, revision, updatedByUserId: normalized.actorUserId, updatedAt: normalized.now },
    });
    if (updated.count !== 1) throw pluginError("plugin_install_revision_conflict", "Plugin installation revision has changed");
    await recordAudit(tx, dependencies, {
      commandId: normalized.commandId, installationId: installation.id, actorUserId: normalized.actorUserId,
      action: input.action, revision, now: normalized.now, metadata: {},
    });
    const result: PluginInstallationCommandResult = {
      installationId: installation.id,
      revision,
      status: input.targetStatus,
      packageId: packageVersion.packageId,
      version: packageVersion.version,
      digest: packageVersion.digest,
      replayed: false,
    };
    await completeCommand(tx, normalized.commandId, normalized.now, result);
    return result;
  });
}

export async function resolveProjectPluginExecutionFacts(input: {
  companyId: string;
  projectId: string;
  packageId: string;
  version: string;
  digest: string;
  nodeType: string;
  projectGrantId: string;
  now: Date;
  expiresAt: Date;
}, dependencies: PluginInstallationDependencies = DEFAULT_DEPENDENCIES): Promise<{
  installationId: string;
  packageVersionId: string;
  installationVersionId: string;
  projectId: string;
  projectGrantId: string;
  packageId: string;
  version: string;
  digest: string;
  publisherId: string;
  nodeType: string;
  entry: string;
  permissions: string[];
  credentialScopes: Array<{
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
  }>;
  networkPolicy: "none" | "allowlisted" | "internet";
  /** 策略下发的 remote_connector 端点；未配置时为 undefined。 */
  provisionedBaseUrl?: string;
  resourceRequirements: {
    cpu?: number;
    memoryMb?: number;
    gpu?: boolean;
    diskMb?: number;
    network?: "none" | "allowlisted" | "internet";
    timeoutMs: number;
  };
  pluginPackage: {
    objectKey: string;
    sizeBytes: number;
    archiveSha256: string;
    provider: "local" | "oss" | "s3";
    scanStatus: "passed" | "pending_scan";
    expiresAt: string;
  };
} | null> {
  const companyId = required(input.companyId, "companyId", 64);
  const projectId = required(input.projectId, "projectId", 64);
  const packageId = required(input.packageId, "packageId", 191);
  const version = required(input.version, "version", 128);
  const digest = required(input.digest, "digest", 100);
  const nodeType = required(input.nodeType, "nodeType", 191);
  const projectGrantId = required(input.projectGrantId, "projectGrantId", 32);
  const now = validDate(input.now);
  const expiresAt = validDate(input.expiresAt);
  if (expiresAt <= now) throw pluginError("plugin_validation_failed", "Plugin package lease expiry must be in the future");
  return dependencies.db.$transaction(async (tx) => {
    const installation = await tx.companyPluginInstallation.findFirst({
      where: { companyId, packageId, status: "enabled" },
    });
    if (!installation) return null;
    const history = await tx.companyPluginInstallationVersion.findFirst({
      where: { installationId: installation.id, packageVersionId: installation.packageVersionId, status: "active" },
    });
    if (!history) return null;
    const packageVersion = await tx.pluginPackageVersion.findUnique({ where: { id: history.packageVersionId } });
    if (!packageVersion || packageVersion.companyId !== companyId || packageVersion.version !== version || packageVersion.digest !== digest) return null;
    const manifest = pluginManifestSchema.safeParse(packageVersion.manifest);
    if (!manifest.success || manifest.data.packageId !== packageId || manifest.data.version !== version
      || manifest.data.publisher.id !== packageVersion.publisherId) return null;
    // remote_connector 也是合法形态：它不执行本地代码，只按公司策略端点发起 HTTPS 调用。
    const runtimeKind = manifest.data.runtime.kind;
    if (runtimeKind !== "worker_process" && runtimeKind !== "remote_connector") return null;
    const node = manifest.data.nodes.find((candidate) => candidate.nodeType === nodeType
      && candidate.executionTarget === (runtimeKind === "remote_connector" ? "platform" : "worker"));
    if (!node) return null;
    const grant = await tx.companyPluginProjectGrant.findFirst({
      where: { id: projectGrantId, installationId: installation.id, installationVersionId: history.id, projectId, status: "active" },
    });
    if (!grant) return null;
    const declaredPermissions = new Set(node.permissions);
    const grantedPermissions = Array.isArray(grant.permissions)
      ? grant.permissions.filter((entry): entry is string => typeof entry === "string")
      : [];
    const permissions = [...new Set(grantedPermissions.filter((permission) => declaredPermissions.has(permission as typeof node.permissions[number])))].sort();
    const pluginPackage = readPluginArchiveFacts(packageVersion.pluginArchive);
    if (!pluginPackage) return null;
    // remote_connector 的端点只能来自项目授权策略，且必须落在授权允许的地址内。
    // 授权里没配就保持 undefined，执行时以 endpoint_not_provisioned 失败，
    // 绝不回退到 manifest 或任何猜测值。
    const provisionedBaseUrl = runtimeKind === "remote_connector"
      ? readGrantedRemoteConnectorEndpoint(grant.permissions)
      : undefined;
    return {
      installationId: installation.id,
      packageVersionId: packageVersion.id,
      installationVersionId: history.id,
      projectId,
      projectGrantId,
      packageId,
      version,
      digest,
      publisherId: manifest.data.publisher.id,
      nodeType: node.nodeType,
      entry: manifest.data.runtime.entry,
      permissions,
      credentialScopes: (node.credentialScopes ?? []).map((scope) => ({ ...scope })),
      networkPolicy: node.resourceRequirements.network ?? "none",
      ...(provisionedBaseUrl === undefined ? {} : { provisionedBaseUrl }),
      resourceRequirements: {
        ...(node.resourceRequirements.cpu === undefined ? {} : { cpu: node.resourceRequirements.cpu }),
        ...(node.resourceRequirements.memoryMb === undefined ? {} : { memoryMb: node.resourceRequirements.memoryMb }),
        ...(node.resourceRequirements.gpu === undefined ? {} : { gpu: node.resourceRequirements.gpu }),
        ...(node.resourceRequirements.diskMb === undefined ? {} : { diskMb: node.resourceRequirements.diskMb }),
        ...(node.resourceRequirements.network === undefined ? {} : { network: node.resourceRequirements.network }),
        timeoutMs: node.resourceRequirements.timeoutMs,
      },
      pluginPackage: { ...pluginPackage, expiresAt: expiresAt.toISOString() },
    };
  });
}

function readPluginArchiveFacts(value: unknown): {
  objectKey: string;
  sizeBytes: number;
  archiveSha256: string;
  provider: WorkerPluginArchive["provider"];
  scanStatus: WorkerPluginArchive["scanStatus"];
} | null {
  if (!isRecord(value)
    || typeof value.objectKey !== "string" || !value.objectKey.trim() || value.objectKey.startsWith("/") || value.objectKey.includes("..")
    || !Number.isInteger(value.sizeBytes) || Number(value.sizeBytes) < 1 || Number(value.sizeBytes) > 256 * 1024 * 1024
    || typeof value.archiveSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.archiveSha256)
    || !["local", "oss", "s3"].includes(String(value.provider))
    || !["passed", "pending_scan"].includes(String(value.scanStatus))) return null;
  return {
    objectKey: value.objectKey,
    sizeBytes: Number(value.sizeBytes),
    archiveSha256: value.archiveSha256,
    provider: value.provider as WorkerPluginArchive["provider"],
    scanStatus: value.scanStatus as WorkerPluginArchive["scanStatus"],
  };
}

function pluginArchiveFacts(input: {
  objectKey: string;
  byteSize: number;
  sha256: string;
  provider: "local" | "oss" | "s3";
  scanStatus: "passed" | "pending_scan";
}): {
  objectKey: string;
  sizeBytes: number;
  archiveSha256: string;
  provider: "local" | "oss" | "s3";
  scanStatus: "passed" | "pending_scan";
} {
  const facts = readPluginArchiveFacts({
    objectKey: input.objectKey,
    sizeBytes: input.byteSize,
    archiveSha256: input.sha256,
    provider: input.provider,
    scanStatus: input.scanStatus,
  });
  if (!facts) throw pluginError("plugin_validation_failed", "Plugin archive storage facts are invalid");
  return {
    objectKey: facts.objectKey,
    sizeBytes: facts.sizeBytes,
    archiveSha256: facts.archiveSha256,
    provider: facts.provider,
    scanStatus: facts.scanStatus,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function uniquePermissions(manifest: PluginManifest): string[] {
  return [...new Set(manifest.nodes.flatMap((node) => node.permissions))].sort();
}

function normalizeLifecycleInput(input: {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  actorRole: "owner" | "admin" | "member" | "viewer" | null | undefined;
  expectedRevision: number;
  now: Date;
}): {
  commandId: string;
  companyId: string;
  installationId: string;
  actorUserId: string;
  expectedRevision: number;
  now: Date;
} {
  const commandId = required(input.commandId, "commandId", 128);
  const companyId = required(input.companyId, "companyId", 64);
  const installationId = persistenceId(input.installationId, "installationId");
  const actorUserId = required(input.actorUserId, "actorUserId", 64);
  if (input.actorRole !== "owner" && input.actorRole !== "admin") {
    throw pluginError("plugin_installation_unauthorized", "Plugin lifecycle management requires company owner or admin access");
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw pluginError("plugin_validation_failed", "expectedRevision is invalid");
  }
  return { commandId, companyId, installationId, actorUserId, expectedRevision: input.expectedRevision, now: validDate(input.now) };
}

async function replayCompletedCommand(
  tx: PluginInstallationTx,
  commandId: string,
): Promise<PluginInstallationCommandResult | null> {
  const receipt = await tx.commandReceipt.findUnique({ where: { id: commandId } });
  if (!receipt) return null;
  if (receipt.status === "completed") {
    return { ...(receipt.result as Omit<PluginInstallationCommandResult, "replayed">), replayed: true };
  }
  throw pluginError("plugin_command_in_progress", "Plugin command is already in progress");
}

async function reserveCommand(
  tx: PluginInstallationTx,
  commandId: string,
  companyId: string,
  now: Date,
): Promise<void> {
  await tx.commandReceipt.create({
    data: {
      id: commandId,
      aggregateType: "company_plugin_installation",
      aggregateId: companyId,
      status: "processing",
      createdAt: now,
    },
  });
}

function assertCompatibleManifest(value: unknown): void {
  const parsed = pluginManifestSchema.safeParse(value);
  if (!parsed.success) throw pluginError("plugin_version_incompatible", "Plugin manifest is invalid");
  const compatibility = checkHumanThreadCompatibility("0.1.7", parsed.data.compatibleHumanThreadVersions);
  if (!compatibility.compatible) throw pluginError("plugin_version_incompatible", "Plugin is not compatible with this HumanThread version");
}

async function activateInstallationVersion(
  tx: PluginInstallationTx,
  input: {
    commandId: string;
    companyId: string;
    installationId: string;
    actorUserId: string;
    expectedRevision: number;
    action: "upgraded" | "rolled_back";
    packageVersion: PluginPackageVersionRow;
    now: Date;
  },
  dependencies: PluginInstallationDependencies,
): Promise<PluginInstallationCommandResult> {
  const installation = await tx.companyPluginInstallation.findFirst({
    where: { id: input.installationId, companyId: input.companyId },
  });
  if (!installation) throw pluginError("plugin_installation_not_found", "Plugin installation is unavailable");
  if (installation.status !== "enabled") throw pluginError("plugin_installation_disabled", "Plugin installation is disabled");
  const nextRevision = input.expectedRevision + 1;
  const updated = await tx.companyPluginInstallation.updateMany({
    where: {
      id: installation.id,
      companyId: input.companyId,
      revision: input.expectedRevision,
      status: "enabled",
    },
    data: {
      packageVersionId: input.packageVersion.id,
      revision: nextRevision,
      updatedByUserId: input.actorUserId,
      updatedAt: input.now,
    },
  });
  if (updated.count !== 1) throw pluginError("plugin_install_revision_conflict", "Plugin installation revision has changed");

  await tx.companyPluginInstallationVersion.updateMany({
    where: { installationId: installation.id, status: "active" },
    data: { status: "superseded", supersededAt: input.now },
  });
  const existingTarget = await tx.companyPluginInstallationVersion.findFirst({
    where: { installationId: installation.id, packageVersionId: input.packageVersion.id },
  });
  const historyId = existingTarget?.id ?? dependencies.createId([
    "company-plugin-installation-version",
    installation.id,
    input.packageVersion.id,
    input.commandId,
  ]);
  assertPersistenceId(historyId);
  if (existingTarget) {
    await tx.companyPluginInstallationVersion.updateMany({
      where: { id: existingTarget.id, installationId: installation.id },
      data: {
        status: "active",
        activatedByUserId: input.actorUserId,
        activatedAt: input.now,
        supersededAt: null,
      },
    });
  } else {
    await tx.companyPluginInstallationVersion.create({
      data: {
        id: historyId,
        installationId: installation.id,
        packageVersionId: input.packageVersion.id,
        status: "active",
        activatedByUserId: input.actorUserId,
        activatedAt: input.now,
        supersededAt: null,
        createdAt: input.now,
      },
    });
  }
  const auditId = dependencies.createId(["plugin-installation-audit", input.commandId, input.action]);
  assertPersistenceId(auditId);
  await tx.pluginInstallationAudit.create({
    data: {
      id: auditId,
      installationId: installation.id,
      actorUserId: input.actorUserId,
      action: input.action,
      revision: nextRevision,
      metadata: {
        packageVersionId: input.packageVersion.id,
        version: input.packageVersion.version,
        digest: input.packageVersion.digest,
      },
      createdAt: input.now,
    },
  });
  const result: PluginInstallationCommandResult = {
    installationId: installation.id,
    revision: nextRevision,
    status: "enabled",
    packageId: input.packageVersion.packageId,
    version: input.packageVersion.version,
    digest: input.packageVersion.digest,
    replayed: false,
  };
  await tx.commandReceipt.update({
    where: { id: input.commandId },
    data: { status: "completed", result, completedAt: input.now },
  });
  return result;
}

function assertManager(role: "owner" | "admin" | "member" | "viewer" | null | undefined): void {
  if (role !== "owner" && role !== "admin") {
    throw pluginError("plugin_installation_unauthorized", "Plugin management requires company owner or admin access");
  }
}

async function findEnabledInstallation(
  tx: PluginInstallationTx,
  installationId: string,
  companyId: string,
): Promise<CompanyPluginInstallationRow> {
  const installation = await tx.companyPluginInstallation.findFirst({ where: { id: installationId, companyId } });
  if (!installation) throw pluginError("plugin_installation_not_found", "Plugin installation is unavailable");
  if (installation.status !== "enabled") throw pluginError("plugin_installation_disabled", "Plugin installation is disabled");
  return installation;
}

async function updateExistingGrant(
  tx: PluginInstallationTx,
  grantId: string,
  data: Record<string, unknown>,
): Promise<CompanyPluginProjectGrantRow> {
  const updated = await tx.companyPluginProjectGrant.updateMany({ where: { id: grantId }, data });
  if (updated.count !== 1) throw pluginError("plugin_project_grant_conflict", "Plugin project grant changed while updating");
  const grant = await tx.companyPluginProjectGrant.findFirst({ where: { id: grantId } });
  if (!grant) throw pluginError("plugin_project_grant_conflict", "Plugin project grant is unavailable after update");
  return grant;
}

async function recordAudit(
  tx: PluginInstallationTx,
  dependencies: PluginInstallationDependencies,
  input: {
    commandId: string;
    installationId: string;
    actorUserId: string;
    action: string;
    revision: number;
    metadata: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  const id = dependencies.createId(["plugin-installation-audit", input.commandId, input.action]);
  assertPersistenceId(id);
  await tx.pluginInstallationAudit.create({
    data: {
      id,
      installationId: input.installationId,
      actorUserId: input.actorUserId,
      action: input.action,
      revision: input.revision,
      metadata: input.metadata,
      createdAt: input.now,
    },
  });
}

async function completeCommand(
  tx: PluginInstallationTx,
  commandId: string,
  now: Date,
  result: unknown,
): Promise<void> {
  await tx.commandReceipt.update({
    where: { id: commandId },
    data: { status: "completed", result, completedAt: now },
  });
}

function serializePackageVersion(row: PluginPackageVersionRow, replayed: boolean): RegisteredPluginPackageVersion {
  return {
    id: row.id,
    companyId: row.companyId,
    packageId: row.packageId,
    version: row.version,
    displayName: row.displayName,
    digest: row.digest,
    publisherId: row.publisherId,
    permissions: Array.isArray(row.permissions)
      ? row.permissions.filter((permission): permission is string => typeof permission === "string")
      : [],
    signatureStatus: "trusted",
    signature: row.signature,
    replayed,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeTrustRoot(row: PluginTrustRootRow): PluginTrustRootSummary {
  return {
    id: row.id,
    companyId: row.companyId,
    publisherId: row.publisherId,
    fingerprint: row.fingerprint,
    notBefore: row.notBefore.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    status: row.status === "revoked" ? "revoked" : "active",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function publicKeyMaterial(value: JsonWebKey): JsonWebKey {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw pluginError("plugin_validation_failed", "Plugin trust root public key is invalid");
  }
  const allowed = new Set(["kty", "crv", "x", "y"]);
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !allowed.has(key)) || typeof candidate.x !== "string") {
    throw pluginError("plugin_validation_failed", "Plugin trust root must contain public key material only");
  }
  if (candidate.kty !== "OKP" || candidate.crv !== "Ed25519") {
    throw pluginError("plugin_validation_failed", "Plugin trust root must be an Ed25519 public key");
  }
  const publicJwk = { kty: "OKP" as const, crv: "Ed25519" as const, x: candidate.x };
  try {
    createPublicKey({ key: publicJwk, format: "jwk" });
  } catch {
    throw pluginError("plugin_validation_failed", "Plugin trust root public key is invalid");
  }
  return publicJwk;
}

function required(value: unknown, field: string, maxLength: number): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > maxLength) throw pluginError("plugin_validation_failed", `${field} is invalid`);
  return normalized;
}

function optional(value: unknown, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return required(value, "displayName", maxLength);
}

function persistenceId(value: unknown, field: string): string {
  const id = required(value, field, 32);
  assertPersistenceId(id);
  return id;
}

function validDate(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw pluginError("plugin_validation_failed", "Timestamp is invalid");
  return value;
}

function assertPersistenceId(id: string): void {
  if (!/^[a-f0-9]{32}$/u.test(id)) throw pluginError("plugin_validation_failed", "Plugin persistence ID must be a 32-character MD5 digest");
}

function pluginError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export { pluginSignatureMessage };

export function pluginTrustRootFingerprint(publicKeyJwk: JsonWebKey): string {
  return createHash("sha256").update(JSON.stringify(publicKeyJwk)).digest("hex");
}

export function generatePluginTrustRootFixture(): { publicKeyJwk: JsonWebKey; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyJwk: publicKey.export({ format: "jwk" }),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

/**
 * 从项目授权的 permissions JSON 里读出 remote_connector 端点。
 *
 * 双重约束：必须显式配置，且必须落在授权声明的 network 允许列表内。
 * 任一不满足就返回 undefined——宁可让执行失败，也不能让数据发往未授权域名。
 */
export function readGrantedRemoteConnectorEndpoint(permissions: unknown): string | undefined {
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return undefined;
  const record = permissions as { remoteConnectorBaseUrl?: unknown; network?: unknown };
  if (typeof record.remoteConnectorBaseUrl !== "string" || !record.remoteConnectorBaseUrl.trim()) return undefined;
  const allowed = Array.isArray(record.network)
    ? record.network.filter((item): item is string => typeof item === "string")
    : [];
  if (allowed.length === 0) return undefined;
  const target = record.remoteConnectorBaseUrl.trim();
  let targetOrigin: string;
  try {
    targetOrigin = new URL(target).origin;
  } catch {
    return undefined;
  }
  const permitted = allowed.some((entry) => {
    try {
      return new URL(entry).origin === targetOrigin;
    } catch {
      return false;
    }
  });
  return permitted ? target : undefined;
}

/**
 * 把用户配置的 remote_connector 端点合并进项目授权权限。
 *
 * 端点必须同时给出 network 白名单，且端点 origin 必须落在白名单内——
 * 这与执行期的校验口径一致，避免「配置时放行、执行时拒绝」的割裂。
 */
export function mergeProjectGrantPermissions(input: {
  packagePermissions: unknown;
  requested: { remoteConnectorBaseUrl?: string; network?: string[] } | undefined;
}): Record<string, unknown> {
  const base = input.packagePermissions && typeof input.packagePermissions === "object" && !Array.isArray(input.packagePermissions)
    ? { ...(input.packagePermissions as Record<string, unknown>) }
    : {};
  const requested = input.requested;
  if (!requested) return base;
  const baseUrl = typeof requested.remoteConnectorBaseUrl === "string" ? requested.remoteConnectorBaseUrl.trim() : "";
  if (!baseUrl) return base;
  const network = (requested.network ?? []).map((entry) => entry.trim()).filter(Boolean);
  if (network.length === 0) {
    throw pluginError("plugin_validation_failed", "remote connector endpoint requires a network allowlist");
  }
  let targetOrigin: string;
  try {
    targetOrigin = new URL(baseUrl).origin;
  } catch {
    throw pluginError("plugin_validation_failed", "remote connector endpoint is not a valid URL");
  }
  const permitted = network.some((entry) => {
    try {
      return new URL(entry).origin === targetOrigin;
    } catch {
      return false;
    }
  });
  if (!permitted) {
    throw pluginError("plugin_validation_failed", "remote connector endpoint is not in the network allowlist");
  }
  base.remoteConnectorBaseUrl = baseUrl;
  base.network = network;
  return base;
}
