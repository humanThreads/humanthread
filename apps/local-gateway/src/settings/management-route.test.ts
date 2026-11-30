import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import {
  createSqliteLaunchTicketStore,
  issueLaunchGrant,
  type LaunchGrantClaims,
} from "./launch-ticket";
import { createSqliteManagementSessionStore, MANAGEMENT_SESSION_COOKIE } from "./management-session";
import {
  createGatewayManagementRouteDependencies,
  handleGatewayManagementRoute,
} from "./management-route";
import type { GatewaySettingsStore, GatewaySettingsView } from "./store";
import type { ModelSiteStore } from "../model/site-store";
import type { ProjectBindingStore } from "../model/project-bindings";
import type { VaultStore } from "../vault/store";

const paths: string[] = [];
const now = new Date("2026-11-01T08:00:30.000Z");

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("gateway management route", () => {
  it("discovers and caches the platform signing key for the first session exchange", async () => {
    const platformKeys = generateKeyPairSync("ed25519");
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const fetch = vi.fn(async () => discoveryResponse(platformKeys.publicKey, "platform-key-1"));
    const dependencies = routeDependencies(database, gatewayKeys, fetch);

    const response = await handleGatewayManagementRoute(sessionRequest(grant(platformKeys.privateKey)), dependencies);

    expect(response.status).toBe(201);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      "https://platform.example/api/gateway/management-key",
      expect.objectContaining({ headers: { accept: "application/json" } }),
    );
    expect(database.getMeta("management.platformKey")).toContain('"keyId":"platform-key-1"');
  });

  it("returns the signed project path when exchanging a launch grant for a session", async () => {
    const platformKeys = generateKeyPairSync("ed25519");
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const fetch = vi.fn(async () => discoveryResponse(platformKeys.publicKey, "platform-key-1"));
    const dependencies = routeDependencies(database, gatewayKeys, fetch);
    const ticket = issueLaunchGrant({
      ...claims(),
      path: "/?projectId=project-a",
      jti: "ticket-project-path-123456",
    }, platformKeys.privateKey);

    const response = await handleGatewayManagementRoute(sessionRequest(ticket), dependencies);

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      path: "/?projectId=project-a",
    });
  });

  it("refreshes a stale cached key once when the platform signing key rotates", async () => {
    const oldPlatformKeys = generateKeyPairSync("ed25519");
    const newPlatformKeys = generateKeyPairSync("ed25519");
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    database.setMeta("management.platformKey", discovery(oldPlatformKeys.publicKey, "platform-key-1"));
    const fetch = vi.fn(async () => discoveryResponse(newPlatformKeys.publicKey, "platform-key-2"));
    const dependencies = routeDependencies(database, gatewayKeys, fetch);

    const response = await handleGatewayManagementRoute(sessionRequest(grant(newPlatformKeys.privateKey)), dependencies);

    expect(response.status).toBe(201);
    expect(fetch).toHaveBeenCalledOnce();
    expect(database.getMeta("management.platformKey")).toContain('"keyId":"platform-key-2"');
  });

  it("rejects a malformed grant without calling platform discovery", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const fetch = vi.fn();
    const dependencies = routeDependencies(database, gatewayKeys, fetch);

    const response = await handleGatewayManagementRoute(sessionRequest("not-a-launch-grant"), dependencies);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "launch_ticket_invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes only once when both the cached and discovered keys reject the grant", async () => {
    const cachedPlatformKeys = generateKeyPairSync("ed25519");
    const discoveredPlatformKeys = generateKeyPairSync("ed25519");
    const signingPlatformKeys = generateKeyPairSync("ed25519");
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    database.setMeta("management.platformKey", discovery(cachedPlatformKeys.publicKey, "platform-key-1"));
    const fetch = vi.fn(async () => discoveryResponse(discoveredPlatformKeys.publicKey, "platform-key-2"));
    const dependencies = routeDependencies(database, gatewayKeys, fetch);

    const response = await handleGatewayManagementRoute(sessionRequest(grant(signingPlatformKeys.privateKey)), dependencies);

    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();
    expect(database.getMeta("management.platformKey")).toContain('"keyId":"platform-key-2"');
  });

  it("routes credential management only after management-session authentication", async () => {
    const platformKeys = generateKeyPairSync("ed25519");
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const fetch = vi.fn(async () => discoveryResponse(platformKeys.publicKey, "platform-key-1"));
    const vault = vaultStore();
    const projectBindings = projectBindingStore();
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, fetch),
      vault,
      projectBindings,
      credentialMasterKey: { version: 1 as const, bytes: Buffer.alloc(32, 1) },
    };

    const unauthenticated = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/credentials?projectId=project-a"),
      dependencies,
    );
    expect(unauthenticated.status).toBe(401);
    expect(vault.listMetadata).not.toHaveBeenCalled();

    const sessionResponse = await handleGatewayManagementRoute(
      sessionRequest(grant(platformKeys.privateKey)),
      dependencies,
    );
    expect(sessionResponse.status).toBe(201);
    const cookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const response = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/credentials?projectId=project-a", {
        headers: { cookie },
      }),
      dependencies,
    );

    expect(response.status).toBe(200);
    expect(vault.listMetadata).toHaveBeenCalledWith({
      companyId: claims().companyId,
      projectId: "project-a",
    });
  });

  it("serves settings from an existing session without platform discovery", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: "company_20260525154213_2dc7ba4b",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    }, now);
    const fetch = vi.fn();
    const dependencies = routeDependencies(database, gatewayKeys, fetch);

    const response = await handleGatewayManagementRoute(new Request("https://gateway.example/management/settings", {
      headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}` },
    }), dependencies);

    expect(response.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ settings: { version: 1 } });
  });

  it("routes Worker image selection through the authenticated signed catalog path", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: "company_20260525154213_2dc7ba4b",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    }, now);
    const settings = settingsStore();
    const workerImages = vi.fn(async () => [{
      id: "3".repeat(32),
      ownerType: "platform" as const,
      companyId: null,
      name: "标准 Worker",
      repository: "registry.internal/worker",
      versions: [{
        id: "1".repeat(32),
        tag: "20261103",
        digest: `sha256:${"a".repeat(64)}`,
        publishedAt: "2026-11-03T00:00:00.000Z",
      }],
    }]);
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, vi.fn()),
      settings,
      workerImages,
    };

    const response = await handleGatewayManagementRoute(new Request(
      "https://gateway.example/management/worker-image",
      {
        method: "PUT",
        headers: {
          cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          expectedVersion: 1,
          workerImageVersionId: "1".repeat(32),
        }),
      },
    ), dependencies);

    expect(response.status).toBe(200);
    expect(workerImages).toHaveBeenCalledOnce();
    expect(settings.selectWorkerImageVersion).toHaveBeenCalledWith(expect.objectContaining({
      expectedVersion: 1,
      workerImageVersion: expect.objectContaining({
        versionId: "1".repeat(32),
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      }),
    }));
  });

  it("serves model sites through the authenticated management session", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: "company_20260525154213_2dc7ba4b",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    }, now);
    const modelSites = modelSiteStore();
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, vi.fn()),
      modelSites,
    };

    const response = await handleGatewayManagementRoute(new Request(
      "https://gateway.example/management/model-sites?projectId=project-a",
      { headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}` } },
    ), dependencies);

    expect(response.status).toBe(200);
    expect(modelSites.list).toHaveBeenCalledWith({ projectId: "project-a" });
    await expect(response.json()).resolves.toMatchObject({ sites: [{ siteId: "c".repeat(32) }] });
  });

  it("does not let a model-site action impersonate the session exchange route", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const fetch = vi.fn();
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, fetch),
      modelSites: modelSiteStore(),
    };

    const response = await handleGatewayManagementRoute(new Request(
      "https://gateway.example/management/model-sites?projectId=project-a",
      { method: "POST" },
    ), dependencies);

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refreshes routing and revokes site-bound model keys after credentials are rotated or a site is disabled", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: "company_20260525154213_2dc7ba4b",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    }, now);
    const siteId = "c".repeat(32);
    const modelSites = modelSiteStore();
    modelSites.get.mockResolvedValue({ ...siteFixture(), status: "disabled" });
    modelSites.rotateCredential.mockResolvedValue(siteFixture());
    modelSites.setEnabled.mockResolvedValue({ ...siteFixture(), status: "disabled" });
    const onModelSiteChanged = vi.fn(async () => undefined);
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, vi.fn()),
      modelSites,
      onModelSiteChanged,
    };

    for (const [action, body] of [
      ["credential", { projectId: "project-a", expectedRevision: 1, credential: "fixture-rotated" }],
      ["enabled", { projectId: "project-a", expectedRevision: 1, enabled: false }],
    ] as const) {
      const response = await handleGatewayManagementRoute(new Request(
        `https://gateway.example/management/model-sites/${siteId}/${action}`,
        {
          method: "POST",
          headers: {
            cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      ), dependencies);
      expect(response.status).toBe(200);
    }

    expect(onModelSiteChanged).toHaveBeenNthCalledWith(1, { siteId, reason: "rotated" });
    expect(onModelSiteChanged).toHaveBeenNthCalledWith(2, { siteId, reason: "disabled" });
  });
});

async function databaseHandle(): Promise<GatewayDatabase> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-management-route-"));
  paths.push(root);
  return openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
}

  it("serves the log center view as JSON only to the current management session", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: claims().companyId,
      haGroupId: claims().haGroupId,
      nodeId: claims().nodeId,
    }, now);
    const foreignToken = sessionStore.create({
      userId: "user-2",
      companyId: "company_other",
      haGroupId: claims().haGroupId,
      nodeId: claims().nodeId,
    }, now);
    const loadView = vi.fn(async () => logsView());
    const dependencies = {
      ...routeDependencies(database, gatewayKeys, vi.fn()),
      logs: { loadView },
    };

    const anonymous = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/logs?format=json", {
        headers: { accept: "application/json" },
      }),
      dependencies,
    );
    expect(anonymous.status).toBe(401);
    expect(loadView).not.toHaveBeenCalled();

    const foreign = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/logs?format=json", {
        headers: { accept: "application/json", cookie: `${MANAGEMENT_SESSION_COOKIE}=${foreignToken}` },
      }),
      dependencies,
    );
    expect(foreign.status).toBe(401);
    expect(loadView).not.toHaveBeenCalled();

    const response = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/logs?format=json&task=HT100143", {
        headers: { accept: "application/json", cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}` },
      }),
      dependencies,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(loadView).toHaveBeenCalledWith(expect.objectContaining({ task: "HT100143" }));
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      view: { state: "ready", selected: { taskShortId: "HT100143" } },
    });
  });

  it("returns a stable unavailable code when the log index is not wired", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const sessionStore = createSqliteManagementSessionStore(database);
    const token = sessionStore.create({
      userId: "user-1",
      companyId: claims().companyId,
      haGroupId: claims().haGroupId,
      nodeId: claims().nodeId,
    }, now);
    const dependencies = routeDependencies(database, gatewayKeys, vi.fn());

    const response = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/logs?format=json", {
        headers: { accept: "application/json", cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}` },
      }),
      dependencies,
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_logs_index_unavailable" });
  });

function logsView(): import("../logs/console-view").ManagementLogsView {
  return {
    state: "ready",
    errorCode: null,
    logsRoot: "/logs",
    tasks: [{
      companyDigest: "b".repeat(32),
      project: "交付平台",
      taskShortId: "HT100143",
      lines: 1,
      lastTs: "2026-11-04T09:00:01.000Z",
      attempts: [{
        attempt: "attempt-1",
        lines: 1,
        bytes: 128,
        firstTs: "2026-11-04T09:00:01.000Z",
        lastTs: "2026-11-04T09:00:01.000Z",
        path: `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`,
      }],
    }],
    selected: { project: "交付平台", taskShortId: "HT100143", attempt: "attempt-1" },
    attempts: [],
    lines: [{
      offset: 0,
      size: 128,
      seq: 1,
      ts: "2026-11-04T09:00:01.000Z",
      level: "info",
      stream: "stdout",
      message: "worker started",
      redacted: false,
    }],
    offset: 0,
    nextOffset: 0,
    eof: true,
    filters: { level: null, keyword: null, from: null, to: null },
    context: null,
    generatedAt: "2026-11-04T09:05:00.000Z",
  };
}

function routeDependencies(
  database: GatewayDatabase,
  gatewayKeys: ReturnType<typeof generateKeyPairSync>,
  fetch: ReturnType<typeof vi.fn>,
): ReturnType<typeof createGatewayManagementRouteDependencies> {
  return {
    ...createGatewayManagementRouteDependencies({
    database,
    settings: settingsStore(),
    ticketStore: createSqliteLaunchTicketStore(database),
    sessionStore: createSqliteManagementSessionStore(database),
    scope: {
      companyId: claims().companyId,
      haGroupId: claims().haGroupId,
      nodeId: claims().nodeId,
    },
    gatewayPublicKey: gatewayKeys.publicKey,
    gatewayPrivateKey: gatewayKeys.privateKey,
    apiBaseUrl: "https://platform.example",
    fetch: fetch as typeof globalThis.fetch,
    now: () => now,
    }),
  };
}

function sessionRequest(ticket: string): Request {
  return new Request("https://gateway.example/management/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket }),
  });
}

function claims(): LaunchGrantClaims {
  return {
    version: 1,
    jti: "ticket-0123456789abcdef",
    audience: "gateway",
    userId: "user-1",
    companyId: "company_20260525154213_2dc7ba4b",
    haGroupId: "a".repeat(32),
    nodeId: "b".repeat(32),
    purpose: "admin",
    path: "/",
    issuedAt: "2026-11-01T08:00:00.000Z",
    expiresAt: "2026-11-01T08:01:00.000Z",
  };
}

function grant(platformPrivateKey: KeyObject): string {
  return issueLaunchGrant(claims(), platformPrivateKey);
}

function discoveryResponse(publicKey: KeyObject, keyId: string): Response {
  return Response.json({
    version: 1,
    algorithm: "Ed25519",
    keyId,
    publicKeyJwk: publicKey.export({ format: "jwk" }),
  });
}

function discovery(publicKey: KeyObject, keyId: string): string {
  return JSON.stringify({
    version: 1,
    algorithm: "Ed25519",
    keyId,
    publicKeyJwk: publicKey.export({ format: "jwk" }),
  });
}

function settingsStore(): GatewaySettingsStore & {
  selectWorkerImageVersion: ReturnType<typeof vi.fn>;
} {
  const view: GatewaySettingsView = {
    version: 1,
    updatedAt: "2026-11-01T08:00:00.000Z",
    restartRequired: false,
    source: "persisted",
    workerRuntime: null,
    workerImageVersion: null,
    modelAliases: [],
    concurrency: { residentSlots: 1, elasticLimit: 0 },
  };
  return {
    read: () => view,
    save: () => view,
    selectWorkerImageVersion: vi.fn(() => ({ ...view, version: 2 })),
    workerImageHistory: () => [],
    acknowledgeRestart: vi.fn(),
    audit: () => [],
  };
}

function modelSiteStore(): ModelSiteStore & {
  list: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  rotateCredential: ReturnType<typeof vi.fn>;
  setEnabled: ReturnType<typeof vi.fn>;
} {
  return {
    list: vi.fn(async () => [siteFixture()]),
    get: vi.fn(async () => siteFixture()),
    create: vi.fn(async () => { throw new Error("not used"); }),
    update: vi.fn(async () => { throw new Error("not used"); }),
    rotateCredential: vi.fn(async () => siteFixture()),
    setEnabled: vi.fn(async () => siteFixture()),
    softDelete: vi.fn(async () => { throw new Error("not used"); }),
    recordProbe: vi.fn(async () => { throw new Error("not used"); }),
    secretForRoute: vi.fn(async () => ({ value: "fixture", version: 1 })),
    listEnabledRoutes: vi.fn(async () => []),
    listAllEnabledRoutes: vi.fn(async () => []),
  };
}

function vaultStore(): VaultStore & { listMetadata: ReturnType<typeof vi.fn> } {
  return {
    put: vi.fn(),
    readLatest: vi.fn(),
    revoke: vi.fn(),
    readMetadata: vi.fn(async () => null),
    delete: vi.fn(async () => undefined),
    listMetadata: vi.fn(async () => []),
    listAudit: vi.fn(async () => []),
    listUsageSummary: vi.fn(async () => []),
  };
}

function projectBindingStore(): ProjectBindingStore {
  return {
    list: vi.fn(async () => [{ projectId: "project-a", name: "交付平台", configVersion: 1 }]),
    resolveHaGroup: vi.fn(async () => claims().haGroupId),
    replace: vi.fn(),
  };
}

function siteFixture() {
  return {
      siteId: "c".repeat(32),
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses" as const,
      endpointHost: "provider.internal",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      credentialVersion: 1,
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      routes: [],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      status: "enabled" as const,
      health: "unknown" as const,
      configVersion: 1,
      revision: 1,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      latestProbe: null,
      audit: [],
    } as const;
}

describe("gateway management model discovery route", () => {
  it("requires a session and discovers models for the authenticated project", async () => {
    const gatewayKeys = generateKeyPairSync("ed25519");
    const database = await databaseHandle();
    const modelSites = modelSiteStore();
    const body = {
      projectId: "project-a",
      endpoint: "https://provider.internal/v1/",
      protocol: "openai_responses",
      apiKey: "fixture-new-key",
    };
    const unauthorized = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/model-sites/discover-models", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { ...routeDependencies(database, gatewayKeys, vi.fn()), modelSites },
    );
    expect(unauthorized.status).toBe(401);

    const token = createSqliteManagementSessionStore(database).create({
      userId: "user-1",
      companyId: claims().companyId,
      haGroupId: claims().haGroupId,
      nodeId: claims().nodeId,
    }, now);
    const discoveryFetch = vi.fn(async () => Response.json({
      data: [{ id: "gpt-5.2", display_name: "GPT 5.2" }],
    }));
    const response = await handleGatewayManagementRoute(
      new Request("https://gateway.example/management/model-sites/discover-models", {
        method: "POST",
        headers: {
          cookie: `${MANAGEMENT_SESSION_COOKIE}=${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { ...routeDependencies(database, gatewayKeys, vi.fn()), modelSites, discoveryFetch },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    });
    expect(discoveryFetch).toHaveBeenCalledWith(new URL("https://provider.internal/v1/models"), expect.objectContaining({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({ authorization: "Bearer fixture-new-key" }),
    }));
    expect(modelSites.list).toHaveBeenCalledWith({ projectId: "project-a" });
  });
});
