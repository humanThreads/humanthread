import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { GatewayDatabase } from "../persistence/sqlite";
import { createCredentialEncryptionKey, credentialScopeHmacFingerprint } from "../vault/crypto";
import type { CredentialEncryptionKey } from "../vault/crypto";
import type { MigrationReceiverDependencies, MigrationReceiverScope } from "./receiver";
import { pullGatewayMigrationPackages } from "./platform-client";

const COMPANY = "company-a";
const GATEWAY = "c".repeat(32);
const HA_GROUP = "a".repeat(32);
const BATCH = "b".repeat(32);

function fakeDatabase(): GatewayDatabase {
  const meta = new Map<string, string>();
  return {
    transaction: <T>(operation: () => T): T => operation(),
    getMeta: (key) => meta.get(key) ?? null,
    setMeta: (key, value) => { meta.set(key, value); },
  } as unknown as GatewayDatabase;
}

function deps(): { receiver: MigrationReceiverDependencies; scope: MigrationReceiverScope; key: CredentialEncryptionKey } {
  const masterKey = createCredentialEncryptionKey("client-fixture-master-key-32-bytes");
  return {
    key: masterKey,
    receiver: {
      database: fakeDatabase(),
      vault: {} as never,
      siteStore: {} as never,
      masterKey,
      resolveProjectHaGroup: async () => HA_GROUP,
      now: () => new Date("2026-11-04T00:10:00.000Z"),
    },
    scope: {
      companyId: COMPANY,
      haGroupId: HA_GROUP,
      gatewayId: GATEWAY,
      projectId: "project-alpha",
      databasePath: "/tmp/gateway.db",
      dataDir: "/tmp/gateway-data",
      backupDir: "/tmp/gateway-backups",
    },
  };
}

function packagePayload() {
  return {
    schemaVersion: 1 as const,
    batchId: BATCH,
    companyId: COMPANY,
    haGroupId: HA_GROUP,
    projectId: "project-alpha",
    bindingVersion: 2,
    issuedAt: "2026-11-04T00:00:00.000Z",
    expiresAt: "2026-11-04T00:10:00.000Z",
    entries: [{
      kind: "environment_credential" as const,
      sourceRef: "1".repeat(32),
      name: "DB_PASSWORD",
      purpose: "database" as const,
      value: "database-secret-value",
    }],
  };
}

describe("网关迁移平台客户端", () => {
  it("pulls the package over the signed channel and returns a secret-free receipt", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init: init ?? {} });
      if (String(url).includes("migration-exchange")) {
        return Response.json({ ok: true, result: { packages: [packagePayload()] } });
      }
      return Response.json({ ok: true, result: { batchId: BATCH, status: "succeeded" } });
    }) as unknown as typeof fetch;
    const { receiver, scope } = deps();
    const { privateKey } = generateKeyPairSync("ed25519");

    const result = await pullGatewayMigrationPackages({
      platformUrl: "https://platform.example.com",
      companyId: COMPANY,
      gatewayId: GATEWAY,
      database: fakeDatabase(),
      privateKey,
      receiver,
      scope,
      fetch,
      receive: async () => ({
        schemaVersion: 1,
        batchId: BATCH,
        gatewayId: GATEWAY,
        companyDigest: "2".repeat(32),
        haGroupId: HA_GROUP,
        projectDigest: "3".repeat(32),
        bindingVersion: 2,
        entries: [{
          sourceRef: "1".repeat(32),
          kind: "environment_credential",
          name: "DB_PASSWORD",
          purpose: "database",
          version: 1,
          scopeRef: credentialScopeHmacFingerprint({ companyId: COMPANY, projectId: "project-alpha", name: "DB_PASSWORD" }, createCredentialEncryptionKey("client-fixture-master-key-32-bytes")),
          gatewayRef: "4".repeat(32),
          routeVersion: null,
          result: "applied",
        }],
        restartVerified: true,
        backup: { digest: "5".repeat(64), verified: true },
        completedAt: "2026-11-04T00:10:00.000Z",
      }),
    });

    expect(result).toEqual({ ok: true, applied: 1, failed: 0 });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toContain("/api/gateway/migration-exchange?companyId=company-a");
    expect(String(requests[1]?.url)).toContain("/api/gateway/migration-receipt");
    const posted = JSON.parse(String(requests[1]?.init.body)) as {
      companyId: string;
      event: { id: string; sequence: number; idempotencyKey: string };
      receipt: { entries: unknown[] };
    };
    expect(posted.companyId).toBe(COMPANY);
    expect(posted.event.id).toMatch(/^[a-f0-9]{32}$/u);
    expect(posted.event.sequence).toBeGreaterThan(0);
    expect(posted.receipt.entries).toHaveLength(1);
    const serialized = JSON.stringify(posted);
    expect(serialized).not.toContain("database-secret-value");
  });

  it("fails closed when the platform is unreachable or returns an invalid payload", async () => {
    const { receiver, scope } = deps();
    const { privateKey } = generateKeyPairSync("ed25519");
    const unreachable = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await pullGatewayMigrationPackages({
      platformUrl: "https://platform.example.com",
      companyId: COMPANY,
      gatewayId: GATEWAY,
      database: fakeDatabase(),
      privateKey,
      receiver,
      scope,
      fetch: unreachable,
      receive: async () => { throw new Error("unreachable"); },
    })).toMatchObject({ ok: false, code: "platform_unreachable" });

    const invalid = (async () => Response.json({ ok: true, result: { packages: [{ bad: true }] } })) as unknown as typeof fetch;
    expect(await pullGatewayMigrationPackages({
      platformUrl: "https://platform.example.com",
      companyId: COMPANY,
      gatewayId: GATEWAY,
      database: fakeDatabase(),
      privateKey,
      receiver,
      scope,
      fetch: invalid,
      receive: async () => { throw new Error("unreachable"); },
    })).toMatchObject({ ok: false, code: "platform_response_invalid" });
  });
});
