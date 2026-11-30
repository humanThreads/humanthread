import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createSqliteGatewaySettingsStore } from "./store";
import type { SelectedWorkerImageVersion } from "../version/worker-image-catalog";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function databasePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-settings-"));
  paths.push(root);
  return join(root, "gateway.db");
}

function saveInput(expectedVersion = 0) {
  return {
    expectedVersion,
    workerRuntime: {
      kind: "kubernetes" as const,
      image: `harbor.internal/humanthread/worker@sha256:${"a".repeat(64)}`,
      dataRoot: "/data",
      namespace: "humanthread",
      dataClaim: "worker-data",
      imagePullSecret: "harbor-registry",
      // 日志卷：配置后 Worker 可写挂载 /logs；未配置保留 null。
      logsClaim: "gateway-logs",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
    },
    modelAliases: ["standard", "fast"],
    residentSlots: 3,
    elasticLimit: 2,
    actor: {
      userId: "user-1",
      companyId: "company-1",
      haGroupId: "a".repeat(32),
    },
    now: new Date("2026-11-01T08:00:00.000Z"),
  };
}

describe("local gateway settings store", () => {
  it("binds a Worker image version without replacing the persisted runtime", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    const runtime = saveInput().workerRuntime;
    store.save(saveInput());

    const selected = store.selectWorkerImageVersion({
      expectedVersion: 1,
      workerImageVersion: selectedVersion("2"),
      actor: saveInput().actor,
      now: new Date("2026-11-01T09:00:00.000Z"),
    });

    expect(selected).toMatchObject({
      version: 2,
      workerRuntime: runtime,
      workerImageVersion: { versionId: "2".repeat(32) },
      restartRequired: false,
    });
    expect(store.audit()[0]).toMatchObject({
      version: 2,
      changedFields: ["workerImageVersion"],
    });
    database.close();
  });

  it("does not create a new settings version when the selected Worker image is unchanged", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    store.save(saveInput(), selectedVersion("1"));

    const current = store.selectWorkerImageVersion({
      expectedVersion: 1,
      workerImageVersion: selectedVersion("1"),
      actor: saveInput().actor,
      now: new Date("2026-11-01T09:00:00.000Z"),
    });

    expect(current.version).toBe(1);
    expect(current.restartRequired).toBe(true);
    expect(store.audit()).toHaveLength(1);
    database.close();
  });

  it("persists the selected Worker version and exposes previous selections from redacted audit", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    const first = store.save(saveInput(), selectedVersion("1"));
    expect(first).toMatchObject({
      version: 1,
      workerImageVersion: { versionId: "1".repeat(32), imageReference: selectedVersion("1").imageReference },
    });
    const second = store.save({
      ...saveInput(1),
      workerRuntime: { ...saveInput(1).workerRuntime, image: selectedVersion("2").imageReference },
      now: new Date("2026-11-01T09:00:00.000Z"),
    }, selectedVersion("2"));
    expect(second.workerImageVersion?.versionId).toBe("2".repeat(32));
    expect(store.workerImageHistory()).toMatchObject([
      { versionId: "2".repeat(32), settingsVersion: 2 },
      { versionId: "1".repeat(32), settingsVersion: 1 },
    ]);
    database.close();
  });
  it("preserves versioned settings and restart intent across reopen", async () => {
    const path = await databasePath();
    const first = await openGatewayDatabase({ path, mode: "single" });
    const firstStore = createSqliteGatewaySettingsStore(first);
    const saved = firstStore.save(saveInput());
    expect(saved).toMatchObject({
      version: 1,
      source: "persisted",
      restartRequired: true,
      concurrency: { residentSlots: 3, elasticLimit: 2 },
    });
    first.close();

    const second = await openGatewayDatabase({ path, mode: "single" });
    const secondStore = createSqliteGatewaySettingsStore(second);
    expect(secondStore.read({ fallback: fallback() })).toEqual(saved);
    expect(secondStore.read({ fallback: fallback() }).workerRuntime).toMatchObject({
      namespace: "humanthread",
      dataClaim: "worker-data",
    });
    second.close();
  });

  it("acknowledges a restart only after persisted settings are applied", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    store.save(saveInput());

    expect(store.read({ fallback: fallback() }).restartRequired).toBe(true);
    store.acknowledgeRestart();
    expect(store.read({ fallback: fallback() }).restartRequired).toBe(false);
    database.close();

    const reopened = await openGatewayDatabase({ path, mode: "single" });
    expect(createSqliteGatewaySettingsStore(reopened).read({ fallback: fallback() }).restartRequired).toBe(false);
    reopened.close();
  });

  it("uses environment values only until an explicit local configuration is saved", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);

    expect(store.read({ fallback: fallback() })).toMatchObject({
      version: 0,
      source: "environment",
      restartRequired: false,
      workerRuntime: { kind: "docker", dataVolume: "worker-data" },
    });
    database.close();
  });

  it("rejects stale writes without overwriting the latest configuration", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    store.save(saveInput());

    expect(() => store.save({ ...saveInput(), residentSlots: 5 })).toThrow(/does not match 1/u);
    expect(store.read({ fallback: fallback() }).concurrency.residentSlots).toBe(3);
    database.close();
  });

  it("rejects mutable images and invalid slot capacity", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    const input = saveInput();

    expect(() => store.save({
      ...input,
      workerRuntime: { ...input.workerRuntime, image: "harbor.internal/worker:latest" },
    })).toThrow(/immutable digest/u);
    expect(() => store.save({ ...input, residentSlots: 1_024, elasticLimit: 1 }))
      .toThrow(/exceeds 1024/u);
    database.close();
  });

  it("writes redacted audit metadata without raw actor or setting values", async () => {
    const path = await databasePath();
    const database = await openGatewayDatabase({ path, mode: "single" });
    const store = createSqliteGatewaySettingsStore(database);
    store.save(saveInput());

    const [entry] = store.audit();
    expect(entry).toMatchObject({
      version: 1,
      changedFields: ["workerRuntime", "modelAliases", "residentSlots", "elasticLimit"],
      occurredAt: "2026-11-01T08:00:00.000Z",
    });
    expect(entry?.actorUserIdDigest).toMatch(/^[a-f0-9]{32}$/u);
    expect(JSON.stringify(entry)).not.toContain("user-1");
    expect(JSON.stringify(entry)).not.toContain("harbor.internal");
    database.close();
  });
});

function selectedVersion(digit: string): SelectedWorkerImageVersion {
  const digest = `sha256:${digit.repeat(64)}`;
  return {
    versionId: digit.repeat(32),
    sourceId: "f".repeat(32),
    sourceName: "标准 Worker",
    versionTag: `2026110${digit}`,
    repository: "registry.internal/worker",
    digest,
    imageReference: `registry.internal/worker@${digest}`,
  };
}

function fallback() {
  return {
    workerRuntime: {
      kind: "docker" as const,
      image: `registry.internal/worker@sha256:${"b".repeat(64)}`,
      dataRoot: "/data",
      dataVolume: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
    },
    modelAliases: ["standard"],
    residentSlots: 1,
    elasticLimit: 0,
  };
}
