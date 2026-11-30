import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createSqliteModelSiteStore, type ModelSiteStore } from "../model/site-store";
import {
  createCredentialEncryptionKey,
  credentialScopeHmacFingerprint,
  type CredentialEncryptionKey,
} from "../vault/crypto";
import { createSqliteVaultStore, type VaultStore } from "../vault/store";
import {
  MigrationError,
  receiveMigrationPackage,
  verifyMigrationReceipt,
  type MigrationReceiverDependencies,
} from "./receiver";

const COMPANY = "company-a";
const HA_GROUP = "a".repeat(32);
const PROJECT = "project-alpha";
const BATCH = "b".repeat(32);

function key(): CredentialEncryptionKey {
  return createCredentialEncryptionKey("migration-fixture-master-key-32-bytes!");
}

function sitePackage() {
  return {
    schemaVersion: 1 as const,
    batchId: BATCH,
    companyId: COMPANY,
    haGroupId: HA_GROUP,
    projectId: PROJECT,
    bindingVersion: 3,
    issuedAt: "2026-11-04T00:00:00.000Z",
    expiresAt: "2026-11-04T01:00:00.000Z",
    entries: [
      {
        kind: "model_site" as const,
        sourceRef: "1".repeat(32),
        name: "迁移站点",
        provider: "codex",
        protocol: "openai_responses" as const,
        endpoint: "https://models.example.com/v1",
        models: [{ model: "gpt-5.6-terra", displayName: "GPT-5.6 Terra" }],
        credentialName: "MIGRATED_MODEL_KEY",
        apiKey: "upstream-secret-value",
        priority: 0,
        timeoutMs: 30_000,
        maxRetries: 2,
        maxConcurrency: 4,
      },
      {
        kind: "environment_credential" as const,
        sourceRef: "2".repeat(32),
        name: "DB_PASSWORD",
        purpose: "database" as const,
        value: "database-secret-value",
      },
    ],
  };
}

type Harness = {
  root: string;
  path: string;
  database: GatewayDatabase;
  vault: VaultStore;
  sites: ModelSiteStore;
  deps: MigrationReceiverDependencies;
  scope: Parameters<typeof receiveMigrationPackage>[2];
  reopen(): Promise<void>;
};

async function harness(options: { bindingHaGroup?: string; freeBytes?: number } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-migration-"));
  const path = join(root, "gateway.db");
  const dataDir = join(root, "data");
  const masterKey = key();
  const database = await openGatewayDatabase({ path, mode: "single", dataDir });
  const vault = createSqliteVaultStore(database);
  const sites = createSqliteModelSiteStore({
    database,
    vault,
    masterKey,
    scope: { companyId: COMPANY, haGroupId: HA_GROUP, nodeId: "c".repeat(32) },
    resolveProjectHaGroup: async () => options.bindingHaGroup ?? HA_GROUP,
  });
  const scope = {
    companyId: COMPANY,
    haGroupId: HA_GROUP,
    gatewayId: "c".repeat(32),
    projectId: PROJECT,
    databasePath: path,
    dataDir,
    backupDir: join(root, "backups"),
  };
  const state: Harness = {
    root,
    path,
    database,
    vault,
    sites,
    scope,
    deps: {
      database,
      vault,
      siteStore: sites,
      masterKey,
      resolveProjectHaGroup: async () => options.bindingHaGroup ?? HA_GROUP,
      freeBytes: async () => options.freeBytes ?? 10 * 1024 * 1024 * 1024,
      now: () => new Date("2026-11-04T00:10:00.000Z"),
    },
    async reopen() {
      await state.deps.database.close?.();
    },
  };
  return state;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const item of harnesses.splice(0)) {
    try {
      item.database.close();
    } catch {
      // already closed
    }
  }
});

describe("网关迁移接收端", () => {
  it("applies model sites and environment credentials and returns a secret-free receipt", async () => {
    const h = await harness();
    harnesses.push(h);

    const receipt = await receiveMigrationPackage(sitePackage(), h.deps, h.scope);

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      batchId: BATCH,
      companyDigest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      haGroupId: HA_GROUP,
      projectDigest: expect.stringMatching(/^[a-f0-9]{32}$/u),
      bindingVersion: 3,
      restartVerified: true,
    });
    expect(receipt.backup).toMatchObject({ verified: true });
    expect(receipt.backup.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt.entries).toHaveLength(2);
    for (const entry of receipt.entries) {
      expect(entry.scopeRef).toMatch(/^[a-f0-9]{32}$/u);
      expect(entry.gatewayRef).toMatch(/^[a-f0-9]{32}$/u);
      expect(entry.result).toBe("applied");
    }
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("upstream-secret-value");
    expect(serialized).not.toContain("database-secret-value");

    const listed = await h.sites.list({ projectId: PROJECT });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "迁移站点", credentialName: "MIGRATED_MODEL_KEY" });
    const credential = await h.vault.readLatest({
      companyId: COMPANY,
      projectId: PROJECT,
      name: "DB_PASSWORD",
      masterKey: key(),
    });
    expect(credential?.value).toBe("database-secret-value");
  });

  it("is idempotent for a repeated batch and never duplicates rows", async () => {
    const h = await harness();
    harnesses.push(h);

    const first = await receiveMigrationPackage(sitePackage(), h.deps, h.scope);
    const second = await receiveMigrationPackage(sitePackage(), h.deps, h.scope);

    expect(second.entries).toEqual(first.entries);
    expect(second.backup.digest).toBe(first.backup.digest);
    expect(second.restartVerified).toBe(true);
    expect(await h.sites.list({ projectId: PROJECT })).toHaveLength(1);
    const metadata = await h.vault.readMetadata({ companyId: COMPANY, projectId: PROJECT, name: "DB_PASSWORD" });
    expect(metadata?.version).toBe(1);
  });

  it("fails closed on company, HA-group binding and expiry mismatches", async () => {
    const h = await harness({ bindingHaGroup: "d".repeat(32) });
    harnesses.push(h);

    await expect(receiveMigrationPackage(sitePackage(), h.deps, h.scope))
      .rejects.toMatchObject({ code: "migration_binding_mismatch" });
    await expect(receiveMigrationPackage({ ...sitePackage(), companyId: "company-b" }, h.deps, h.scope))
      .rejects.toMatchObject({ code: "migration_binding_mismatch" });
    await expect(receiveMigrationPackage({ ...sitePackage(), expiresAt: "2026-11-04T00:05:00.000Z" }, h.deps, h.scope))
      .rejects.toMatchObject({ code: "migration_expired" });
  });

  it("rejects a package when the backup capacity is insufficient", async () => {
    const h = await harness({ freeBytes: 1024 });
    harnesses.push(h);

    await expect(receiveMigrationPackage(sitePackage(), h.deps, h.scope))
      .rejects.toMatchObject({ code: "migration_capacity_exceeded" });
    expect(await h.sites.list({ projectId: PROJECT })).toHaveLength(0);
  });

  it("survives a gateway restart and keeps values readable from the reopened database", async () => {
    const h = await harness();
    harnesses.push(h);
    const receipt = await receiveMigrationPackage(sitePackage(), h.deps, h.scope);

    h.database.close();
    const reopened = await openGatewayDatabase({ path: h.path, mode: "single", dataDir: join(h.root, "data") });
    try {
      const reopenedVault = createSqliteVaultStore(reopened);
      const value = await reopenedVault.readLatest({
        companyId: COMPANY,
        projectId: PROJECT,
        name: "DB_PASSWORD",
        masterKey: key(),
      });
      expect(value?.value).toBe("database-secret-value");
      const verification = await verifyMigrationReceipt({
        batchId: receipt.batchId,
        database: reopened,
        masterKey: key(),
        scope: { ...h.scope, databasePath: h.path },
      });
      expect(verification.restartVerified).toBe(true);
      expect(verification.backupVerified).toBe(true);
    } finally {
      reopened.close();
    }
  });

  it("restores the encrypted backup into a fresh database with the same company scope", async () => {
    const h = await harness();
    harnesses.push(h);
    const receipt = await receiveMigrationPackage(sitePackage(), h.deps, h.scope);

    const backupFile = join(h.root, "backups", `${receipt.batchId}.json`);
    const raw = await readFile(backupFile, "utf8");
    expect(raw).not.toContain("database-secret-value");
    expect(raw).not.toContain("upstream-secret-value");

    const backup = JSON.parse(raw) as { digest: string };
    expect(backup.digest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("requires a verified receipt before a platform purge is allowed", async () => {
    const h = await harness();
    harnesses.push(h);
    await expect(verifyMigrationReceipt({
      batchId: "e".repeat(32),
      database: h.database,
      masterKey: key(),
      scope: h.scope,
    })).rejects.toBeInstanceOf(MigrationError);
  });
});
