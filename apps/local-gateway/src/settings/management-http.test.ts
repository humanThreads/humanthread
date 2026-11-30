import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  issueLaunchGrant,
  type LaunchGrantClaims,
  type LaunchTicketStore,
} from "./launch-ticket";
import {
  handleManagementHttpRequest,
  handleWorkerImageSelectionRequest,
} from "./management-http";
import { readManagementSession } from "./management-http";
import type { GatewaySettingsStore, GatewaySettingsView } from "./store";
import type { WorkerImageCatalogSource } from "../version/worker-image-catalog";

function fixture() {
  const platformKeys = generateKeyPairSync("ed25519");
  const gatewayKeys = generateKeyPairSync("ed25519");
  const claims: LaunchGrantClaims = {
    version: 1,
    jti: "ticket-0123456789abcdef",
    audience: "gateway",
    userId: "user-1",
    companyId: "company-1",
    haGroupId: "a".repeat(32),
    nodeId: "b".repeat(32),
    purpose: "admin",
    path: "/",
    issuedAt: "2026-11-01T08:00:00.000Z",
    expiresAt: "2026-11-01T08:01:00.000Z",
  };
  return { platformKeys, gatewayKeys, claims };
}

describe("local gateway management HTTP", () => {
  it("exchanges a ticket for an HttpOnly same-site management session", async () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = issueLaunchGrant(claims, platformKeys.privateKey);
    const sessionStore = memorySessionStore();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, { sessionStore, now: new Date("2026-11-01T08:00:30.000Z") }));

    expect(response.status).toBe(201);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("humanthread_gateway_admin_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("ticket-0123456789abcdef");
    await expect(response.json()).resolves.toEqual({ ok: true, path: "/", settings: expect.any(Object) });
  });

  it("returns the signed project path after exchanging its ticket", async () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = issueLaunchGrant({ ...claims, path: "/?projectId=project-1" }, platformKeys.privateKey);
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore(),
      now: new Date("2026-11-01T08:00:30.000Z"),
    }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      path: "/?projectId=project-1",
      settings: expect.any(Object),
    });
  });

  it("returns only redacted settings to a matching management session", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const sessionStore = memorySessionStore("session-1", "user-1");
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/settings", {
      headers: { cookie: "humanthread_gateway_admin_session=session-1" },
    }), dependencies(platformKeys.publicKey, gatewayKeys, { sessionStore }));

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('"version":1');
    expect(text).not.toMatch(/privateKey|encrypted|credentialValue|apiKey/iu);
  });

  it("recognizes only a session scoped to the current gateway node", () => {
    const { gatewayKeys } = fixture();
    const managementDependencies = dependencies(generateKeyPairSync("ed25519").publicKey, gatewayKeys, {
      sessionStore: memorySessionStore("session-1", "user-1"),
    });
    const request = new Request("http://gateway.local/", {
      headers: { cookie: "humanthread_gateway_admin_session=session-1" },
    });

    expect(readManagementSession(request, managementDependencies)).toMatchObject({
      companyId: "company-1",
      nodeId: "b".repeat(32),
    });
    expect(readManagementSession(request, {
      ...managementDependencies,
      scope: { ...managementDependencies.scope, nodeId: "c".repeat(32) },
    })).toBeNull();
  });

  it("rejects a missing or expired management session", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/settings"), {
      ...dependencies(platformKeys.publicKey, gatewayKeys, { sessionStore: memorySessionStore() }),
      now: new Date("2026-11-01T09:00:00.000Z"),
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "management_authentication_required" });
  });

  it("omits Secure from the Cookie only for a plain HTTP gateway", async () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = issueLaunchGrant(claims, platformKeys.privateKey);
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore(),
      now: new Date("2026-11-01T08:00:30.000Z"),
    }));

    expect(response.status).toBe(201);
    expect(response.headers.get("set-cookie")).not.toContain("Secure");
  });

  it("marks the management Cookie Secure behind an HTTPS proxy", async () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = issueLaunchGrant(claims, platformKeys.privateKey);
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/session", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ ticket }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore(),
      now: new Date("2026-11-01T08:00:30.000Z"),
    }));

    expect(response.status).toBe(201);
    expect(response.headers.get("set-cookie")).toContain("Secure");
  });

  it("saves settings with the authenticated actor and expected version", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const settings = settingsStore();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/settings", {
      method: "PUT",
      headers: {
        cookie: "humanthread_gateway_admin_session=session-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        workerRuntime: {
          kind: "kubernetes",
          image: `harbor.internal/worker@sha256:${"c".repeat(64)}`,
          dataRoot: "/data",
          namespace: "humanthread",
          dataClaim: "worker-data",
          imagePullSecret: "harbor-registry",
          gatewayEndpoint: "http://gateway.internal:43180",
        },
        workerImageVersionId: "1".repeat(32),
        modelAliases: ["standard"],
        residentSlots: 3,
        elasticLimit: 2,
      }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, { sessionStore: memorySessionStore("session-1", "user-1"), settings }));

    expect(response.status).toBe(200);
    expect(settings.save).toHaveBeenCalledWith(expect.objectContaining({
      expectedVersion: 1,
      actor: {
        userId: "user-1",
        companyId: "company-1",
        haGroupId: "a".repeat(32),
      },
    }), expect.objectContaining({
      versionId: "1".repeat(32),
      imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    }));
  });

  it("resolves a selected Worker version from the current company catalog before saving", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const settings = settingsStore();
    const workerImages = vi.fn(async () => catalog());
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/settings", {
      method: "PUT",
      headers: {
        cookie: "humanthread_gateway_admin_session=session-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        workerRuntime: dockerRuntime(),
        workerImageVersionId: "1".repeat(32),
        modelAliases: [],
        residentSlots: 1,
        elasticLimit: 0,
      }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore("session-1", "user-1"),
      settings,
      workerImages,
    }));

    expect(response.status).toBe(200);
    expect(workerImages).toHaveBeenCalledOnce();
    expect(settings.save).toHaveBeenCalledWith(expect.objectContaining({
      expectedVersion: 1,
    }), {
      versionId: "1".repeat(32),
      sourceId: "3".repeat(32),
      sourceName: "标准 Worker",
      versionTag: "20261103",
      repository: "registry.internal/worker",
      digest: `sha256:${"a".repeat(64)}`,
      imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    });
  });

  it("changes only the Worker image selection without rewriting the runtime", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const settings = settingsStore();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/worker-image", {
      method: "PUT",
      headers: {
        cookie: "humanthread_gateway_admin_session=session-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        workerImageVersionId: "1".repeat(32),
      }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore("session-1", "user-1"),
      settings,
    }));

    expect(response.status).toBe(200);
    expect(settings.selectWorkerImageVersion).toHaveBeenCalledWith({
      expectedVersion: 1,
      workerImageVersion: {
        versionId: "1".repeat(32),
        sourceId: "3".repeat(32),
        sourceName: "标准 Worker",
        versionTag: "20261103",
        repository: "registry.internal/worker",
        digest: `sha256:${"a".repeat(64)}`,
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      },
      actor: {
        userId: "user-1",
        companyId: "company-1",
        haGroupId: "a".repeat(32),
      },
      now: new Date("2026-11-01T08:00:30.000Z"),
    });
    expect(settings.save).not.toHaveBeenCalled();
  });

  it("exposes Worker image selection without launch-ticket key dependencies", async () => {
    const settings = settingsStore();
    const workerImages = vi.fn(async () => catalog());

    const response = await handleWorkerImageSelectionRequest(new Request(
      "http://gateway.local/management/worker-image",
      {
        method: "PUT",
        headers: {
          cookie: "humanthread_gateway_admin_session=session-1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          expectedVersion: 1,
          workerImageVersionId: "1".repeat(32),
        }),
      },
    ), {
      scope: {
        companyId: "company-1",
        haGroupId: "a".repeat(32),
        nodeId: "b".repeat(32),
      },
      sessionStore: memorySessionStore("session-1", "user-1"),
      settings,
      workerImages,
      now: () => new Date("2026-11-01T08:00:30.000Z"),
    });

    expect(response.status).toBe(200);
    expect(workerImages).toHaveBeenCalledOnce();
    expect(settings.selectWorkerImageVersion).toHaveBeenCalledOnce();
  });

  it("rejects a Worker version owned by another company and leaves settings unchanged", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const settings = settingsStore();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/settings", {
      method: "PUT",
      headers: {
        cookie: "humanthread_gateway_admin_session=session-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        workerRuntime: dockerRuntime(),
        workerImageVersionId: "2".repeat(32),
        modelAliases: [],
        residentSlots: 1,
        elasticLimit: 0,
      }),
    }), dependencies(platformKeys.publicKey, gatewayKeys, {
      sessionStore: memorySessionStore("session-1", "user-1"),
      settings,
      workerImages: vi.fn(async () => catalog()),
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "worker_image_version_not_available" });
    expect(settings.save).not.toHaveBeenCalled();
  });

  it("does not expose worker or model runtime routes through the management API", async () => {
    const { platformKeys, gatewayKeys } = fixture();
    const response = await handleManagementHttpRequest(new Request("http://gateway.local/management/worker/start", {
      method: "POST",
      headers: { cookie: "humanthread_gateway_admin_session=session-1" },
    }), dependencies(platformKeys.publicKey, gatewayKeys, { sessionStore: memorySessionStore("session-1", "user-1") }));
    expect(response.status).toBe(404);
  });
});

function dependencies(platformPublicKey: ReturnType<typeof generateKeyPairSync>["publicKey"], gatewayKeys: ReturnType<typeof generateKeyPairSync>, overrides: {
  sessionStore?: ReturnType<typeof memorySessionStore>;
  settings?: GatewaySettingsStore;
  workerImages?: () => Promise<WorkerImageCatalogSource[]>;
  now?: Date;
} = {}) {
  const ticketStore: LaunchTicketStore = { consume: vi.fn(() => true) };
  return {
    platformPublicKey,
    gatewayPublicKey: gatewayKeys.publicKey,
    gatewayPrivateKey: gatewayKeys.privateKey,
    scope: {
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    },
    ticketStore,
    sessionStore: overrides.sessionStore ?? memorySessionStore(),
    settings: overrides.settings ?? settingsStore(),
    workerImages: overrides.workerImages ?? (async () => catalog()),
    now: () => overrides.now ?? new Date("2026-11-01T08:00:30.000Z"),
    ticketClock: () => overrides.now ?? new Date("2026-11-01T08:00:30.000Z"),
  };
}

function memorySessionStore(sessionId?: string, userId = "user-1") {
  return {
    create: vi.fn(() => sessionId ?? "session-1"),
    resolve: vi.fn((value: string) => value === (sessionId ?? "session-1") ? {
      sessionId: value,
      userId,
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      expiresAt: "2026-11-01T09:00:00.000Z",
    } : null),
    revoke: vi.fn(),
  };
}

function settingsStore(): GatewaySettingsStore & {
  save: ReturnType<typeof vi.fn>;
  selectWorkerImageVersion: ReturnType<typeof vi.fn>;
} {
  const view: GatewaySettingsView = {
    version: 1,
    updatedAt: "2026-11-01T08:00:00.000Z",
    restartRequired: true,
    source: "persisted",
    workerRuntime: {
      kind: "kubernetes",
      image: `harbor.internal/worker@sha256:${"d".repeat(64)}`,
      dataRoot: "/data",
      namespace: "humanthread",
      dataClaim: "worker-data",
      imagePullSecret: "harbor-registry",
      gatewayEndpoint: "http://gateway.internal:43180",
    },
    workerImageVersion: null,
    modelAliases: ["standard"],
    concurrency: { residentSlots: 3, elasticLimit: 2 },
  };
  return {
    read: vi.fn(() => view),
    save: vi.fn(() => ({ ...view, version: 2 })),
    selectWorkerImageVersion: vi.fn(() => ({ ...view, version: 2 })),
    acknowledgeRestart: vi.fn(),
    audit: vi.fn(() => []),
    workerImageHistory: vi.fn(() => []),
  };
}

function dockerRuntime() {
  return {
    kind: "docker" as const,
    image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    dataRoot: "/data",
    dataVolume: "worker-data",
    gatewayEndpoint: "http://gateway.internal:43180",
  };
}

function catalog(): WorkerImageCatalogSource[] {
  return [{
    id: "3".repeat(32),
    ownerType: "platform",
    companyId: null,
    name: "标准 Worker",
    repository: "registry.internal/worker",
    versions: [{
      id: "1".repeat(32),
      tag: "20261103",
      digest: `sha256:${"a".repeat(64)}`,
      publishedAt: "2026-11-03T00:00:00.000Z",
    }],
  }, {
    id: "4".repeat(32),
    ownerType: "company",
    companyId: "another-company",
    name: "其他公司 Worker",
    repository: "registry.internal/other-worker",
    versions: [{
      id: "2".repeat(32),
      tag: "other-company",
      digest: `sha256:${"b".repeat(64)}`,
      publishedAt: "2026-11-02T00:00:00.000Z",
    }],
  }];
}
