import { statfs, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
  gatewayMigrationPackageSchema,
  gatewayMigrationReceiptSchema,
  type GatewayMigrationPackage,
  type GatewayMigrationReceipt,
  type GatewayMigrationReceiptEntry,
} from "./contract";

import { createSqliteModelSiteStore, type ModelSiteStore } from "../model/site-store";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import {
  credentialScopeFingerprint,
  credentialScopeHmacFingerprint,
  type CredentialEncryptionKey,
} from "../vault/crypto";
import { createSqliteVaultStore, type VaultStore } from "../vault/store";
import {
  MigrationBackupError,
  restoreEncryptedBackup,
  writeEncryptedBackup,
} from "./backup";

/**
 * Receiver-side migration error. Codes are stable and shared with the platform.
 */
export class MigrationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export interface MigrationReceiverScope {
  companyId: string;
  /** 32-char lowercase hex digest of the company HA group id. */
  haGroupId: string;
  /** 32-char lowercase hex gateway node id. */
  gatewayId: string;
  /** Optional: set by single-project callers (tests/tools); runtime pulls stay project-agnostic. */
  projectId?: string;
  databasePath: string;
  dataDir: string;
  backupDir: string;
}

export interface MigrationReceiverDependencies {
  database: GatewayDatabase;
  vault: VaultStore;
  siteStore: ModelSiteStore;
  masterKey: CredentialEncryptionKey;
  resolveProjectHaGroup: (projectId: string) => Promise<string | null>;
  openDatabase?: (path: string) => Promise<GatewayDatabase>;
  freeBytes?: () => Promise<number>;
  now?: () => Date;
}

type ResolvedScope = MigrationReceiverScope & { projectId: string };

function resolveScope(scope: MigrationReceiverScope, projectId: string): ResolvedScope {
  if (scope.projectId !== undefined && scope.projectId !== projectId) {
    throw bindingMismatch("Migration package targets another project");
  }
  return { ...scope, projectId };
}

const MIN_FREE_BYTES = 64 * 1024 * 1024;
const PER_ENTRY_BYTES = 2 * 1024 * 1024;

function nowOf(dependencies: MigrationReceiverDependencies): Date {
  return (dependencies.now ?? (() => new Date()))();
}

async function openDatabaseWith(
  dependencies: MigrationReceiverDependencies,
  path: string,
  dataDir: string,
): Promise<GatewayDatabase> {
  if (dependencies.openDatabase) return dependencies.openDatabase(path);
  return openGatewayDatabase({ path, mode: "single", dataDir });
}

function storesFor(
  dependencies: MigrationReceiverDependencies,
  database: GatewayDatabase,
  scope: ResolvedScope,
): { vault: VaultStore; siteStore: ModelSiteStore } {
  const vault = createSqliteVaultStore(database);
  const siteStore = createSqliteModelSiteStore({
    database,
    vault,
    masterKey: dependencies.masterKey,
    scope: { companyId: scope.companyId, haGroupId: scope.haGroupId, nodeId: scope.gatewayId },
    resolveProjectHaGroup: dependencies.resolveProjectHaGroup,
    now: () => nowOf(dependencies),
  });
  return { vault, siteStore };
}

function bindingMismatch(message: string): MigrationError {
  return new MigrationError("migration_binding_mismatch", message);
}

async function assertBinding(
  dependencies: MigrationReceiverDependencies,
  scope: ResolvedScope,
): Promise<void> {
  const boundHaGroup = await dependencies.resolveProjectHaGroup(scope.projectId);
  if (!boundHaGroup) throw bindingMismatch("Project has no active execution gateway binding");
  if (boundHaGroup !== scope.haGroupId) throw bindingMismatch("Project is bound to another HA group");
}

function receiptFromRow(row: Record<string, unknown>): GatewayMigrationReceipt {
  const parsed = gatewayMigrationReceiptSchema.safeParse(
    typeof row.receipt_json === "string" ? JSON.parse(row.receipt_json) : null,
  );
  if (!parsed.success) throw new MigrationError("migration_receipt_mismatch", "Stored migration receipt is invalid");
  return parsed.data;
}

function scopeRef(
  dependencies: MigrationReceiverDependencies,
  scope: ResolvedScope,
  name: string,
): string {
  return credentialScopeHmacFingerprint({
    companyId: scope.companyId,
    projectId: scope.projectId,
    name,
  }, dependencies.masterKey);
}

async function applyEntry(
  dependencies: MigrationReceiverDependencies,
  scope: ResolvedScope,
  entry: GatewayMigrationPackage["entries"][number],
  actorUserId: string,
): Promise<GatewayMigrationReceiptEntry> {
  const { siteStore, vault } = storesFor(dependencies, dependencies.database, scope);
  if (entry.kind === "model_site") {
    const view = await siteStore.create({
      projectId: scope.projectId,
      name: entry.name,
      provider: entry.provider,
      protocol: entry.protocol,
      endpoint: entry.endpoint,
      models: entry.models,
      credentialName: entry.credentialName,
      apiKey: entry.apiKey,
      timeoutMs: entry.timeoutMs,
      maxRetries: entry.maxRetries,
      maxConcurrency: entry.maxConcurrency,
      priority: entry.priority,
      actorUserId,
    });
    return {
      sourceRef: entry.sourceRef,
      kind: "model_site",
      name: entry.name,
      purpose: "other",
      version: view.credentialVersion,
      scopeRef: scopeRef(dependencies, scope, entry.credentialName),
      gatewayRef: view.siteId,
      routeVersion: view.routes[0]?.routeVersion ?? null,
      result: "applied",
    };
  }
  const metadata = await vault.put({
    companyId: scope.companyId,
    projectId: scope.projectId,
    name: entry.name,
    purpose: entry.purpose,
    plaintext: entry.value,
    expectedVersion: null,
    masterKey: dependencies.masterKey,
    actorUserId,
  });
  return {
    sourceRef: entry.sourceRef,
    kind: "environment_credential",
    name: entry.name,
    purpose: metadata.purpose,
    version: metadata.version,
    scopeRef: scopeRef(dependencies, scope, entry.name),
    gatewayRef: credentialScopeFingerprint({
      companyId: scope.companyId,
      projectId: scope.projectId,
      name: entry.name,
    }).slice(0, 32),
    routeVersion: null,
    result: "applied",
  };
}

async function verifyEntries(
  dependencies: MigrationReceiverDependencies,
  database: GatewayDatabase,
  scope: ResolvedScope,
  receipt: GatewayMigrationReceipt,
): Promise<void> {
  const stores = storesFor(dependencies, database, scope);
  for (const entry of receipt.entries) {
    if (entry.kind === "model_site") {
      const sites = await stores.siteStore.list({ projectId: scope.projectId });
      const site = sites.find((candidate) => candidate.siteId === entry.gatewayRef);
      if (!site) throw new MigrationError("migration_receipt_mismatch", "Migrated model site is not readable");
      if (site.credentialVersion !== entry.version) {
        throw new MigrationError("migration_receipt_mismatch", "Migrated model site credential version changed");
      }
      continue;
    }
    const metadata = await stores.vault.readMetadata({
      companyId: scope.companyId,
      projectId: scope.projectId,
      name: entry.name,
    });
    if (!metadata || metadata.version !== entry.version || metadata.status !== "configured") {
      throw new MigrationError("migration_receipt_mismatch", "Migrated credential is not readable");
    }
    const value = await stores.vault.readLatest({
      companyId: scope.companyId,
      projectId: scope.projectId,
      name: entry.name,
      masterKey: dependencies.masterKey,
    });
    if (!value || value.version !== entry.version) {
      throw new MigrationError("migration_receipt_mismatch", "Migrated credential cannot be decrypted");
    }
  }
}

async function verifyRestart(
  dependencies: MigrationReceiverDependencies,
  scope: ResolvedScope,
  receipt: GatewayMigrationReceipt,
): Promise<boolean> {
  const reopened = await openDatabaseWith(dependencies, scope.databasePath, scope.dataDir);
  try {
    dbSetIdentityFrom(dependencies.database, reopened);
    await verifyEntries(dependencies, reopened, scope, receipt);
    return true;
  } finally {
    reopened.close();
  }
}

/** SQLite identity is persisted in the same file, so a reopened handle already sees it. */
function dbSetIdentityFrom(_source: GatewayDatabase, _target: GatewayDatabase): void {
  // The identity row lives in gateway_identity and is restored with the file.
}

async function verifyBackup(
  dependencies: MigrationReceiverDependencies,
  scope: ResolvedScope,
  receipt: GatewayMigrationReceipt,
): Promise<{ digest: string; verified: boolean }> {
  const backupPath = join(scope.backupDir, `${receipt.batchId}.json`);
  dependencies.database.pragma("wal_checkpoint(TRUNCATE)");
  const written = await writeEncryptedBackup({
    databasePath: scope.databasePath,
    destination: backupPath,
    key: dependencies.masterKey,
    now: nowOf(dependencies),
  });
  const scratchPath = join(scope.dataDir, `restore-${receipt.batchId}.db`);
  try {
    await restoreEncryptedBackup({
      backupPath,
      destination: scratchPath,
      key: dependencies.masterKey,
    });
    const restored = await openDatabaseWith(dependencies, scratchPath, scope.dataDir);
    try {
      await verifyEntries(dependencies, restored, scope, receipt);
    } finally {
      restored.close();
    }
  } finally {
    await unlink(scratchPath).catch(() => undefined);
    await unlink(`${scratchPath}-wal`).catch(() => undefined);
    await unlink(`${scratchPath}-shm`).catch(() => undefined);
  }
  return { digest: written.digest, verified: true };
}

async function assertCapacity(
  dependencies: MigrationReceiverDependencies,
  databasePath: string,
  entryCount: number,
): Promise<void> {
  const required = Math.max(MIN_FREE_BYTES, entryCount * PER_ENTRY_BYTES);
  const freeBytes = dependencies.freeBytes
    ? await dependencies.freeBytes()
    : await statfs(databasePath).then((stats) => Number(stats.bavail) * Number(stats.bsize));
  if (!Number.isFinite(freeBytes) || freeBytes < required) {
    throw new MigrationError("migration_capacity_exceeded", "Gateway does not have enough free space for the migration backup");
  }
}

async function markFailed(dependencies: MigrationReceiverDependencies, batchId: string): Promise<void> {
  dependencies.database.execute(
    "UPDATE gateway_migration_sessions SET status = 'failed', updated_at = ? WHERE batch_id = ?",
    nowOf(dependencies).toISOString(),
    batchId,
  );
}

/**
 * Applies one platform migration package exactly once.
 *
 * Ordering guarantees the platform can only purge its recoverable ciphertext
 * after `restartVerified` and `backup.verified` are both true.
 */
export async function receiveMigrationPackage(
  rawPackage: unknown,
  dependencies: MigrationReceiverDependencies,
  scope: MigrationReceiverScope,
): Promise<GatewayMigrationReceipt> {
  const parsed = gatewayMigrationPackageSchema.safeParse(rawPackage);
  if (!parsed.success) {
    throw new MigrationError("migration_package_invalid", "Migration package is invalid");
  }
  const pkg = parsed.data;
  if (pkg.companyId !== scope.companyId || pkg.projectId !== scope.projectId || pkg.haGroupId !== scope.haGroupId) {
    throw bindingMismatch("Migration package targets another company, HA group, or project");
  }
  const now = nowOf(dependencies);
  if (new Date(pkg.expiresAt).getTime() <= now.getTime()) {
    throw new MigrationError("migration_expired", "Migration package has expired");
  }
  const effectiveScope = resolveScope(scope, pkg.projectId);
  await assertBinding(dependencies, effectiveScope);

  const existing = dependencies.database.queryOne(
    "SELECT status, receipt_json FROM gateway_migration_sessions WHERE batch_id = ?",
    pkg.batchId,
  );
  if (existing) {
    const status = String(existing.status);
    if (status === "verified") return receiptFromRow(existing);
    if (status === "applying") {
      throw new MigrationError("migration_batch_in_progress", "Migration batch is already being applied");
    }
  }

  await assertCapacity(dependencies, effectiveScope.databasePath, pkg.entries.length);
  const timestamp = now.toISOString();
  const actorUserId = `migration:${pkg.batchId}`;

  if (existing) {
    dependencies.database.transaction(() => {
      dependencies.database.execute("DELETE FROM gateway_migration_receipts WHERE batch_id = ?", pkg.batchId);
      dependencies.database.execute(
        `UPDATE gateway_migration_sessions SET status = 'applying', entry_count = ?, updated_at = ? WHERE batch_id = ?`,
        pkg.entries.length,
        timestamp,
        pkg.batchId,
      );
    });
  } else {
    dependencies.database.execute(
      `INSERT INTO gateway_migration_sessions (
        batch_id, company_digest, ha_group_digest, project_digest, binding_version,
        status, entry_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'applying', ?, ?, ?)`,
      pkg.batchId,
      deriveGatewayPersistenceId("company", effectiveScope.companyId),
      effectiveScope.haGroupId,
      deriveGatewayPersistenceId("project", effectiveScope.projectId),
      pkg.bindingVersion,
      pkg.entries.length,
      timestamp,
      timestamp,
    );
  }

  const entries: GatewayMigrationReceiptEntry[] = [];
  try {
    for (const entry of pkg.entries) {
      entries.push(await applyEntry(dependencies, effectiveScope, entry, actorUserId));
    }
    dependencies.database.transaction(() => {
      for (const entry of entries) {
        dependencies.database.execute(
          `INSERT INTO gateway_migration_receipts (
            receipt_id, batch_id, source_ref, kind, name, purpose, version,
            scope_ref, gateway_ref, route_version, result, applied_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          deriveGatewayPersistenceId("migration-receipt", `${pkg.batchId}\0${entry.sourceRef}`),
          pkg.batchId,
          entry.sourceRef,
          entry.kind,
          entry.name,
          entry.purpose,
          entry.version,
          entry.scopeRef,
          entry.gatewayRef,
          entry.routeVersion,
          entry.result,
          timestamp,
        );
      }
    });
  } catch (error) {
    await markFailed(dependencies, pkg.batchId);
    throw error;
  }

  const receipt: GatewayMigrationReceipt = {
    schemaVersion: 1,
    batchId: pkg.batchId,
    gatewayId: effectiveScope.gatewayId,
    companyDigest: deriveGatewayPersistenceId("company", effectiveScope.companyId),
    haGroupId: effectiveScope.haGroupId,
    projectDigest: deriveGatewayPersistenceId("project", effectiveScope.projectId),
    bindingVersion: pkg.bindingVersion,
    entries,
    restartVerified: false,
    backup: { digest: "0".repeat(64), verified: false },
    completedAt: timestamp,
  };

  try {
    receipt.restartVerified = await verifyRestart(dependencies, effectiveScope, receipt);
    const backup = await verifyBackup(dependencies, effectiveScope, receipt);
    receipt.backup = backup;
  } catch (error) {
    await markFailed(dependencies, pkg.batchId);
    if (error instanceof MigrationBackupError) throw error;
    throw error;
  }

  dependencies.database.execute(
    `UPDATE gateway_migration_sessions SET
      status = 'verified', receipt_json = ?, backup_digest = ?,
      restart_verified = 1, updated_at = ?
    WHERE batch_id = ?`,
    JSON.stringify(receipt),
    receipt.backup.digest,
    nowOf(dependencies).toISOString(),
    pkg.batchId,
  );
  return receipt;
}

export interface MigrationVerification {
  receipt: GatewayMigrationReceipt;
  restartVerified: boolean;
  backupVerified: boolean;
}

/**
 * Re-verifies a previously applied batch against a fresh database handle and
 * the encrypted backup. Platform cleanup must not proceed before this passes.
 */
export async function verifyMigrationReceipt(input: {
  batchId: string;
  database: GatewayDatabase;
  masterKey: CredentialEncryptionKey;
  scope: MigrationReceiverScope;
}): Promise<MigrationVerification> {
  const row = input.database.queryOne(
    "SELECT status, receipt_json, backup_digest, restart_verified FROM gateway_migration_sessions WHERE batch_id = ?",
    input.batchId,
  );
  if (!row || String(row.status) !== "verified") {
    throw new MigrationError("migration_receipt_required", "A verified migration receipt is required");
  }
  const receipt = receiptFromRow(row);
  if (!input.scope.projectId) {
    throw new MigrationError("migration_package_invalid", "Migration verification requires a project scope");
  }
  const resolvedScope = { ...input.scope, projectId: input.scope.projectId };
  const dependencies: MigrationReceiverDependencies = {
    database: input.database,
    vault: createSqliteVaultStore(input.database),
    siteStore: createSqliteModelSiteStore({
      database: input.database,
      vault: createSqliteVaultStore(input.database),
      masterKey: input.masterKey,
      scope: { companyId: input.scope.companyId, haGroupId: input.scope.haGroupId, nodeId: input.scope.gatewayId },
      resolveProjectHaGroup: async () => input.scope.haGroupId,
    }),
    masterKey: input.masterKey,
    resolveProjectHaGroup: async () => input.scope.haGroupId,
    now: () => new Date(),
  };
  await verifyEntries(dependencies, input.database, resolvedScope, receipt);
  const backupPath = join(resolvedScope.backupDir, `${receipt.batchId}.json`);
  const scratchPath = join(resolvedScope.dataDir, `restore-verify-${receipt.batchId}.db`);
  let backupVerified = false;
  try {
    await restoreEncryptedBackup({
      backupPath,
      destination: scratchPath,
      key: input.masterKey,
    });
    const restored = await openDatabaseWith(dependencies, scratchPath, resolvedScope.dataDir);
    try {
      await verifyEntries(dependencies, restored, resolvedScope, receipt);
      backupVerified = true;
    } finally {
      restored.close();
    }
  } finally {
    await unlink(scratchPath).catch(() => undefined);
    await unlink(`${scratchPath}-wal`).catch(() => undefined);
    await unlink(`${scratchPath}-shm`).catch(() => undefined);
  }
  return { receipt, restartVerified: Number(row.restart_verified) === 1, backupVerified };
}
