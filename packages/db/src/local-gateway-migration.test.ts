import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it } from "vitest";

import {
  buildGatewayMigrationExchange,
  dispatchGatewayMigrationBatch,
  listGatewayMigrationBatches,
  loadGatewayMigrationBatch,
  planGatewayMigrationManifest,
  prepareGatewayMigrationBatch,
  purgeGatewayMigrationBatch,
  recordGatewayMigrationReceipt,
  replayGatewayMigrationBatch,
  rollbackGatewayMigrationBatch,
  type GatewayMigrationDb,
  type GatewayMigrationDependencies,
} from "./local-gateway-migration";

const COMPANY = "company-a";
const PROJECT = "project-alpha";
const HA_GROUP = "a".repeat(32);
const GATEWAY = "c".repeat(32);
const COMMAND = "1".repeat(32);
const NOW = new Date("2026-11-04T08:00:00.000Z");

function md5(value: string): string {
  // Test-only mirror of the platform MD5 identifier rule.
  return createHash("md5").update(value).digest("hex");
}

type Row = Record<string, unknown>;

class FakeDb {
  projects: Row[] = [];
  bindings: Row[] = [];
  groups: Row[] = [];
  nodes: Row[] = [];
  sites: Row[] = [];
  secrets: Row[] = [];
  loopBindings: Row[] = [];
  siteProjections: Row[] = [];
  credentialProjections: Row[] = [];
  tasks: Row[] = [];
  pools: Row[] = [];
  events: Row[] = [];
  sequences = new Map<string, number>();
  inbox: Row[] = [];

  transactionCalls = 0;

  db: GatewayMigrationDb = {
    $transaction: async (callback) => {
      this.transactionCalls += 1;
      return callback(this.tx());
    },
  };

  private tx() {
    const match = (row: Row, where: Row | undefined): boolean => {
      if (!where) return true;
      return Object.entries(where).every(([key, value]) => {
        if (key.includes("_") && value && typeof value === "object" && !Array.isArray(value)) {
          const composite = value as Row;
          const fields = key.split("_");
          return fields.every((field) => row[field] === composite[field]);
        }
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const operator = value as Row;
          if ("in" in operator) return (operator.in as unknown[]).includes(row[key]);
          if ("not" in operator) return row[key] !== operator.not;
        }
        return row[key] === value;
      });
    };
    const orderBy = (rows: Row[], value: unknown): Row[] => {
      if (!value) return rows;
      const clauses = Array.isArray(value) ? value : [value];
      return [...rows].sort((left, right) => {
        for (const clause of clauses as Row[]) {
          const [field, direction] = Object.entries(clause)[0]!;
          const leftValue = left[field] instanceof Date ? (left[field] as Date).getTime() : left[field];
          const rightValue = right[field] instanceof Date ? (right[field] as Date).getTime() : right[field];
          if (leftValue === rightValue) continue;
          const result = (leftValue as number) < (rightValue as number) ? -1 : 1;
          return direction === "asc" ? result : -result;
        }
        return 0;
      });
    };
    const delegate = (rows: Row[], key = "id") => ({
      findUnique: async (args: { where: Row }) => rows.find((row) => match(row, args.where)) ?? null,
      findFirst: async (args: { where: Row }) => rows.find((row) => match(row, args.where)) ?? null,
      findMany: async (args: { where?: Row; orderBy?: unknown; take?: number } = {}) => {
        let result = rows.filter((row) => match(row, args.where));
        result = orderBy(result, args.orderBy);
        if (args.take) result = result.slice(0, args.take);
        return result;
      },
      count: async (args: { where: Row }) => rows.filter((row) => match(row, args.where)).length,
      create: async (args: { data: Row }) => {
        const row = { ...args.data };
        rows.push(row);
        return row;
      },
      createMany: async (args: { data: Row[] }) => {
        this.events.push(...args.data);
        return { count: args.data.length };
      },
      updateMany: async (args: { where: Row; data: Row }) => {
        const matched = rows.filter((row) => match(row, args.where));
        for (const row of matched) Object.assign(row, args.data);
        return { count: matched.length };
      },
    });
    return {
      project: delegate(this.projects),
      projectLoopBinding: delegate(this.loopBindings),
      gatewayProjectBinding: delegate(this.bindings),
      gatewayHaGroup: delegate(this.groups),
      gatewayNode: delegate(this.nodes),
      gatewayModelSiteProjection: delegate(this.siteProjections),
      gatewayCredentialProjection: delegate(this.credentialProjections),
      workerModelSite: delegate(this.sites),
      projectEnvironmentSecret: delegate(this.secrets),
      workerPool: delegate(this.pools),
      task: delegate(this.tasks),
      orchestrationEvent: delegate(this.events, "id"),
      orchestrationAggregateSequence: {
        upsert: async (args: {
          where: { aggregateType_aggregateId: { aggregateType: string; aggregateId: string } };
          create: { sequence: number };
          update: { sequence: { increment: number } };
        }) => {
          const key = `${args.where.aggregateType_aggregateId.aggregateType}:${args.where.aggregateType_aggregateId.aggregateId}`;
          const current = this.sequences.get(key);
          const next = current === undefined ? args.create.sequence : current + args.update.sequence.increment;
          this.sequences.set(key, next);
          return { sequence: next };
        },
      },
      gatewayEventInbox: delegate(this.inbox, "id"),
    } as never;
  }
}

function fixture(): { fake: FakeDb; deps: GatewayMigrationDependencies } {
  const fake = new FakeDb();
  fake.projects.push({ id: PROJECT, companyId: COMPANY });
  fake.bindings.push({
    id: md5("binding"),
    companyDigest: md5(`gateway-company\0${COMPANY}`),
    projectDigest: md5(`gateway-project\0${PROJECT}`),
    haGroupId: HA_GROUP,
    status: "active",
    configVersion: 3,
  });
  fake.groups.push({ id: HA_GROUP, companyDigest: md5(`gateway-company\0${COMPANY}`), status: "ready" });
  fake.nodes.push({
    id: GATEWAY,
    haGroupId: HA_GROUP,
    companyDigest: md5(`gateway-company\0${COMPANY}`),
    status: "online",
    role: "leader",
    lastSeenAt: new Date(NOW.getTime() - 10_000),
    revokedAt: null,
  });
  fake.sites.push({
    id: "5".repeat(32),
    companyId: COMPANY,
    name: "迁移站点",
    provider: "codex",
    endpoint: "https://models.example.com/v1",
    models: [{ name: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
    apiKeyEncrypted: "encrypted-model-key",
    status: "active",
  });
  fake.loopBindings.push({
    id: md5("loop"),
    projectId: PROJECT,
    status: "active",
    workerStageConfigurations: {
      implement: { siteId: "5".repeat(32), model: "gpt-5.6-terra", reasoningEffort: "high" },
    },
  });
  fake.secrets.push({
    id: "6".repeat(32),
    projectDigest: md5(`gateway-project\0${PROJECT}`),
    name: "DB_PASSWORD",
    encryptedValue: "encrypted-db-secret",
    valueFingerprint: "f".repeat(64),
    status: "active",
    version: 2,
  });
  fake.tasks.push({ id: "task-1", projectId: PROJECT, status: "active" });
  fake.pools.push({ id: "7".repeat(32), bootstrapTokenEncrypted: "encrypted-bootstrap" });
  fake.projects[0]!.workerPoolId = "7".repeat(32);
  const deps: GatewayMigrationDependencies = {
    db: fake.db,
    now: NOW,
    createId: md5,
    resolveModelSiteApiKey: async () => "upstream-secret-value",
    resolveEnvironmentValues: async () => ({ DB_PASSWORD: "database-secret-value" }),
  };
  return { fake, deps };
}

function receiptFor(batch: Awaited<ReturnType<typeof prepareGatewayMigrationBatch>>, now = NOW) {
  return {
    schemaVersion: 1 as const,
    batchId: batch.batchId,
    gatewayId: GATEWAY,
    companyDigest: batch.manifest.companyDigest,
    haGroupId: batch.haGroupId,
    projectDigest: batch.manifest.projectDigest,
    bindingVersion: batch.bindingVersion,
    entries: batch.manifest.entries
      .filter((entry) => entry.kind !== "route")
      .map((entry) => ({
        sourceRef: entry.sourceRef,
        kind: entry.kind as "model_site" | "environment_credential",
        name: entry.name,
        purpose: entry.kind === "environment_credential" ? "database" as const : "other" as const,
        version: entry.version,
        scopeRef: "9".repeat(32),
        gatewayRef: md5(`gateway-ref\0${entry.sourceRef}`),
        routeVersion: entry.kind === "model_site" ? 1 : null,
        result: "applied" as const,
      })),
    restartVerified: true,
    backup: { digest: "8".repeat(64), verified: true },
    completedAt: now.toISOString(),
  };
}

describe("平台网关迁移清单与事件状态", () => {
  it("lists model sites, routes and environment credentials without plaintext or ciphertext", () => {
    const { deps } = fixture();
    const manifest = planGatewayMigrationManifest({
      companyId: COMPANY,
      projectId: PROJECT,
      project: { id: PROJECT, companyId: COMPANY },
      bindings: [{ id: md5("binding"), haGroupId: HA_GROUP, status: "active", configVersion: 3 }],
      group: { id: HA_GROUP, companyDigest: md5(`gateway-company\0${COMPANY}`) },
      nodes: [{ id: GATEWAY, status: "online", role: "leader", lastSeenAt: new Date(NOW.getTime() - 10_000) }],
      sites: [{
        id: "5".repeat(32),
        name: "迁移站点",
        provider: "codex",
        apiKeyEncrypted: "encrypted-model-key",
        status: "active",
      }],
      secrets: [{
        id: "6".repeat(32),
        name: "DB_PASSWORD",
        encryptedValue: "encrypted-db-secret",
        version: 2,
        status: "active",
      }],
      routeRows: [{
        workerStageConfigurations: {
          implement: { siteId: "5".repeat(32), model: "gpt-5.6-terra", reasoningEffort: "high" },
        },
      }],
      siteProjections: [],
      credentialProjections: [],
      activeTasks: [{ id: "task-1" }],
      now: NOW,
    });
    expect(manifest.counts).toEqual({ modelSites: 1, routes: 1, environmentCredentials: 1, dependencyTasks: 1 });
    expect(manifest.blockers).toEqual([]);
    expect(manifest.entries.map((entry) => entry.kind).sort()).toEqual([
      "environment_credential",
      "model_site",
      "route",
    ]);
    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toContain("encrypted-model-key");
    expect(serialized).not.toContain("encrypted-db-secret");
    expect(serialized).not.toContain("upstream-secret-value");
    expect(serialized).not.toContain("database-secret-value");
    for (const entry of manifest.entries) {
      expect(entry.sourceRef).toMatch(/^[a-f0-9]{32}$/u);
      expect(entry.platformRef).toMatch(/^[a-f0-9]{32}$/u);
    }
    expect(deps).toBeDefined();
  });

  it("fails closed when the gateway is offline, bindings are ambiguous, or legacy ciphertext is missing", () => {
    const base = {
      companyId: COMPANY,
      projectId: PROJECT,
      project: { id: PROJECT, companyId: COMPANY },
      group: { id: HA_GROUP, companyDigest: md5(`gateway-company\0${COMPANY}`) },
      sites: [{ id: "5".repeat(32), name: "站点", provider: "codex", apiKeyEncrypted: "cipher", status: "active" }],
      secrets: [],
      routeRows: [{ workerStageConfigurations: { implement: { siteId: "5".repeat(32), model: "m", reasoningEffort: "high" } } }],
      siteProjections: [],
      credentialProjections: [],
      activeTasks: [],
      now: NOW,
    };
    const offline = planGatewayMigrationManifest({
      ...base,
      bindings: [{ id: md5("binding"), haGroupId: HA_GROUP, status: "active", configVersion: 1 }],
      nodes: [],
    });
    expect(offline.blockers.map((blocker) => blocker.code)).toContain("migration_gateway_offline");

    const ambiguous = planGatewayMigrationManifest({
      ...base,
      bindings: [
        { id: md5("binding-1"), haGroupId: HA_GROUP, status: "active", configVersion: 1 },
        { id: md5("binding-2"), haGroupId: HA_GROUP, status: "active", configVersion: 1 },
      ],
      nodes: [{ id: GATEWAY, status: "online", role: "leader", lastSeenAt: NOW }],
    });
    expect(ambiguous.blockers.map((blocker) => blocker.code)).toContain("gateway_project_binding_ambiguous");

    const missing = planGatewayMigrationManifest({
      ...base,
      sites: [{ id: "5".repeat(32), name: "站点", provider: "codex", apiKeyEncrypted: "", status: "active" }],
      bindings: [{ id: md5("binding"), haGroupId: HA_GROUP, status: "active", configVersion: 1 }],
      nodes: [{ id: GATEWAY, status: "online", role: "leader", lastSeenAt: NOW }],
    });
    expect(missing.entries[0]?.status).toBe("blocked");
    expect(missing.blockers.map((blocker) => blocker.code)).toContain("migration_legacy_secret_missing");
  });
});

describe("平台迁移批次事件流", () => {
  let fake: FakeDb;
  let deps: GatewayMigrationDependencies;

  beforeEach(() => {
    ({ fake, deps } = fixture());
  });

  it("is idempotent by commandId and rebuilds the same batch from events", async () => {
    const first = await prepareGatewayMigrationBatch({
      companyId: COMPANY,
      projectId: PROJECT,
      actorUserId: "user-1",
      commandId: COMMAND,
    }, deps);
    const replay = await prepareGatewayMigrationBatch({
      companyId: COMPANY,
      projectId: PROJECT,
      actorUserId: "user-1",
      commandId: COMMAND,
    }, deps);
    expect(replay.batchId).toBe(first.batchId);
    expect(replay.status).toBe("created");
    expect(fake.events).toHaveLength(1);

    const reopened = replayGatewayMigrationBatch({
      batchId: first.batchId,
      companyId: COMPANY,
      events: [...fake.events],
    });
    expect(reopened.status).toBe("created");
    expect(reopened.manifest.entries).toEqual(first.manifest.entries);
    expect(await loadGatewayMigrationBatch({ batchId: first.batchId, companyId: COMPANY }, deps)).toMatchObject({
      batchId: first.batchId,
      status: "created",
    });
    expect((await listGatewayMigrationBatches({ companyId: COMPANY }, deps)).map((batch) => batch.batchId))
      .toEqual([first.batchId]);
  });

  it("dispatches, serves a plaintext exchange once, verifies the receipt, purges and keeps audit only", async () => {
    const created = await prepareGatewayMigrationBatch({
      companyId: COMPANY,
      projectId: PROJECT,
      actorUserId: "user-1",
      commandId: COMMAND,
    }, deps);
    const dispatched = await dispatchGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "2".repeat(32),
    }, deps);
    expect(dispatched.status).toBe("dispatched");

    const packages = await buildGatewayMigrationExchange({ companyId: COMPANY, gatewayId: GATEWAY }, deps);
    expect(packages).toHaveLength(1);
    expect(packages[0]?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "model_site", apiKey: "upstream-secret-value" }),
      expect.objectContaining({ kind: "environment_credential", value: "database-secret-value" }),
    ]));
    expect(packages[0]?.expiresAt).toBe(new Date(NOW.getTime() + 10 * 60_000).toISOString());

    const receipt = receiptFor(created);
    const receiptEvent = {
      id: "e".repeat(32),
      sequence: 1,
      idempotencyKey: "migration-receipt-1",
      occurredAt: NOW.toISOString(),
    };
    const succeeded = await recordGatewayMigrationReceipt({
      gatewayId: GATEWAY,
      receipt,
      event: receiptEvent,
    }, deps);
    expect(succeeded.status).toBe("succeeded");
    expect(succeeded.receipt).toMatchObject({ restartVerified: true, backupVerified: true });
    const duplicate = await recordGatewayMigrationReceipt({
      gatewayId: GATEWAY,
      receipt,
      event: receiptEvent,
    }, deps);
    expect(duplicate.status).toBe("succeeded");

    const cleaned = await purgeGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "3".repeat(32),
    }, deps);
    expect(cleaned.status).toBe("cleaned");
    expect(cleaned.cleanup).toMatchObject({
      modelSites: { before: 1, after: 0 },
      environmentCredentials: { before: 1, after: 0 },
      bootstrapTokens: { before: 1, after: 0 },
    });
    expect(fake.sites[0]?.apiKeyEncrypted).toBe("");
    expect(fake.secrets[0]?.encryptedValue).toBe("");
    expect(fake.pools[0]?.bootstrapTokenEncrypted).toBe("");
    expect(JSON.stringify(fake.events)).not.toContain("upstream-secret-value");
    expect(JSON.stringify(fake.events)).not.toContain("database-secret-value");
    expect(JSON.stringify(fake.events)).not.toContain("encrypted-model-key");
  });

  it("rejects receipt mismatch and never purges before a verified receipt", async () => {
    const created = await prepareGatewayMigrationBatch({
      companyId: COMPANY,
      projectId: PROJECT,
      actorUserId: "user-1",
      commandId: COMMAND,
    }, deps);
    await expect(purgeGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "4".repeat(32),
    }, deps)).rejects.toMatchObject({ code: "migration_cleanup_blocked" });
    await dispatchGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "5".repeat(32),
    }, deps);
    const mismatch = await recordGatewayMigrationReceipt({
      gatewayId: GATEWAY,
      receipt: { ...receiptFor(created), bindingVersion: 99 },
      event: { id: "f".repeat(32), sequence: 1, idempotencyKey: "migration-receipt-f", occurredAt: NOW.toISOString() },
    }, deps);
    expect(mismatch.status).toBe("failed");
    expect(mismatch.lastErrorCode).toBe("migration_receipt_mismatch");
    expect(fake.sites[0]?.apiKeyEncrypted).toBe("encrypted-model-key");
  });

  it("allows rollback before cleanup and blocks it after cleanup", async () => {
    const created = await prepareGatewayMigrationBatch({
      companyId: COMPANY,
      projectId: PROJECT,
      actorUserId: "user-1",
      commandId: COMMAND,
    }, deps);
    const rolledBack = await rollbackGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "6".repeat(32),
      reason: "网关切换失败",
    }, deps);
    expect(rolledBack.status).toBe("rolled_back");
    expect(fake.sites[0]?.apiKeyEncrypted).toBe("encrypted-model-key");

    await dissolveBatchToSuccess(created.batchId);
    const cleaned = await purgeGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "7".repeat(32),
    }, deps);
    expect(cleaned.status).toBe("cleaned");
    await expect(rollbackGatewayMigrationBatch({
      batchId: created.batchId,
      companyId: COMPANY,
      actorUserId: "user-1",
      commandId: "8".repeat(32),
      reason: "已清理",
    }, deps)).rejects.toMatchObject({ code: "migration_cleanup_blocked" });

    async function dissolveBatchToSuccess(batchId: string) {
      // Build a fresh dispatched→succeeded history for the cleanup assertion.
      fake.events.length = 0;
      fake.sequences.clear();
      fake.sites[0]!.apiKeyEncrypted = "encrypted-model-key";
      const fresh = await prepareGatewayMigrationBatch({
        companyId: COMPANY,
        projectId: PROJECT,
        actorUserId: "user-1",
        commandId: "9".repeat(32),
      }, deps);
      expect(fresh.batchId).toBe(batchId);
      await dispatchGatewayMigrationBatch({
        batchId,
        companyId: COMPANY,
        actorUserId: "user-1",
        commandId: "a".repeat(32),
      }, deps);
      const succeeded = await recordGatewayMigrationReceipt({
        gatewayId: GATEWAY,
        receipt: receiptFor(fresh),
        event: { id: "b".repeat(32), sequence: 2, idempotencyKey: "migration-receipt-b", occurredAt: NOW.toISOString() },
      }, deps);
      expect(succeeded.status).toBe("succeeded");
    }
  });
});
