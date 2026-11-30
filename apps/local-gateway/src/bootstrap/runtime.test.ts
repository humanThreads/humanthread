import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { initializeGatewayRuntime, pickRoleModel } from "./runtime";
import { handleWorkerHttpRequest } from "../worker/worker-http";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { openGatewayDatabase } from "../persistence/sqlite";
import { createSqliteGatewaySettingsStore } from "../settings/store";
import { createSqliteBudgetLedger } from "../model/budget-ledger";
import { createSqliteTemporaryKeyStore, issueTaskModelKey } from "../model/temporary-key";

const paths: string[] = [];

async function seedWorkerImageSelection(root: string) {
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  createSqliteGatewaySettingsStore(database).save({
    expectedVersion: 0,
    workerRuntime: {
      kind: "docker",
      image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      dataRoot: join(root, "worker-data"),
      dataVolume: "worker-data",
      gatewayEndpoint: "http://127.0.0.1:43180",
    },
    modelAliases: [],
    residentSlots: 1,
    elasticLimit: 0,
    actor: { userId: "seed", companyId: "company-a", haGroupId: "a".repeat(32) },
  });
  const store = createSqliteGatewaySettingsStore(database);
  store.selectWorkerImageVersion({
    expectedVersion: 1,
    runtimeSource: "environment",
    workerImageVersion: {
    versionId: "1".repeat(32),
    sourceId: "2".repeat(32),
    sourceName: "标准 Worker",
    versionTag: "20261103",
    repository: "registry.internal/worker",
    digest: `sha256:${"a".repeat(64)}`,
    imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    },
    actor: { userId: "seed", companyId: "company-a", haGroupId: "a".repeat(32) },
  });
  database.close();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("角色模型优先级选择", () => {
  it("按角色书写顺序与模型顺序选首个可用项", () => {
    const priorities = [
      { roleKey: "writer", modelRefs: ["unavailable-a", "available-b"] },
      { roleKey: "reviewer", modelRefs: ["available-c"] },
    ];
    expect(pickRoleModel(priorities, new Set(["available-b", "available-c"]))).toBe("available-b");
  });

  it("第一个角色的模型都不可用时才看下一个角色", () => {
    const priorities = [
      { roleKey: "writer", modelRefs: ["x", "y"] },
      { roleKey: "reviewer", modelRefs: ["z"] },
    ];
    expect(pickRoleModel(priorities, new Set(["z"]))).toBe("z");
  });

  it("全部不可用时返回 null 交给调用方回退默认模型", () => {
    expect(pickRoleModel([{ roleKey: "writer", modelRefs: ["a"] }], new Set())).toBeNull();
    expect(pickRoleModel(undefined, new Set(["a"]))).toBeNull();
    expect(pickRoleModel([], new Set(["a"]))).toBeNull();
  });
});

describe("gateway runtime bootstrap", () => {
  it("applies persisted Worker runtime settings on restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-persisted-settings-"));
    paths.push(root);
    const dataRoot = join(root, "worker-data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataRoot, { recursive: true }));
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
    createSqliteGatewaySettingsStore(database).save({
      expectedVersion: 0,
      workerRuntime: {
        kind: "docker",
        image: `registry.internal/worker@sha256:${"e".repeat(64)}`,
        dataRoot,
        dataVolume: "persisted-worker-data",
        gatewayEndpoint: "http://persisted-gateway:43180",
      },
      modelAliases: ["persisted-model"],
      residentSlots: 4,
      elasticLimit: 3,
      actor: { userId: "user-1", companyId: "company-a", haGroupId: "a".repeat(32) },
    });
    database.close();

    const start = vi.fn(async ({ slotId }: { slotId: string }) => ({ runtimeId: `runtime-${slotId}` }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "environment-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: { start, restart: start, destroy: async () => undefined },
      },
    });

    expect(runtime.settings.read({ fallback: { workerRuntime: null, modelAliases: [], residentSlots: 1, elasticLimit: 0 } }))
      .toMatchObject({
        workerRuntime: { dataVolume: "persisted-worker-data" },
        concurrency: { residentSlots: 4, elasticLimit: 3 },
        restartRequired: false,
      });
    expect(runtime.workerSupervisor).not.toBeNull();
    runtime.close();
  });

  it("按明文 slot_id 解析引导令牌并签发短期会话", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-bootstrap-"));
    paths.push(root);
    const dataRoot = join(root, "worker-data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataRoot, { recursive: true }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-bootstrap",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "environment-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: { start: async () => ({ runtimeId: "r" }), restart: async () => ({ runtimeId: "r" }), destroy: async () => undefined },
      },
    });
    const slotId = "28e2925c3bc83ed5cdf089bbc21e48ba";
    const token = runtime.workerBootstrapSlots.ensure(slotId);
    expect(token.startsWith("htboot_")).toBe(true);
    // 同一槽位重复取用必须拿到同一令牌：引导令牌长期稳定。
    expect(runtime.workerBootstrapSlots.ensure(slotId)).toBe(token);
    expect(runtime.workerBootstrapSlots.resolve(token)).toBe(slotId);
    expect(runtime.workerBootstrapSlots.resolve("htboot_unknown")).toBeNull();

    // 表里 slot_id 存明文，不能拿哈希匹配。
    const stored = runtime.database.queryOne(
      "SELECT slot_id FROM gateway_worker_bootstrap_tokens WHERE slot_id = ?",
      slotId,
    );
    expect(stored?.slot_id).toBe(slotId);
    runtime.close();
  });

  it("creates and preserves the device identity before reporting readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-bootstrap-"));
    paths.push(root);

    const first = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    const firstIdentity = first.database.getIdentity();
    expect(firstIdentity?.publicKey).toContain("BEGIN PUBLIC KEY");
    expect(firstIdentity?.encryptedPrivateKey).not.toContain("BEGIN PRIVATE KEY");
    first.close();

    const second = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-2",
      maintenance: async () => ({ mode: "normal" }),
    });
    expect(second.database.getIdentity()).toEqual(firstIdentity);
    second.close();
  });

  it("starts without fabricated model-site scope before company registration", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-unregistered-scope-"));
    paths.push(root);

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "",
      maintenance: async () => ({ mode: "normal" }),
    });

    await expect(runtime.projectBindings.list()).resolves.toEqual([]);
    await expect(runtime.modelSites.list({ projectId: "project-a" })).resolves.toEqual([]);
    await expect(runtime.projectBindings.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台" }],
    })).rejects.toMatchObject({ code: "gateway_project_scope_unconfigured" });
    expect(runtime.modelRelay).toBeNull();
    expect(runtime.database.queryAll("SELECT * FROM gateway_project_bindings")).toHaveLength(0);
    expect(runtime.database.queryAll("SELECT * FROM gateway_model_sites")).toHaveLength(0);
    runtime.close();
  });

  it("registers the local identity with the platform before becoming ready", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-registration-"));
    paths.push(root);
    const registration = vi.fn(async () => ({
      nodeId: "b".repeat(32),
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      installationId: "installation-1",
      role: "leader" as const,
      endpoint: "http://127.0.0.1:43180",
      lastSequence: 1,
    }));

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      platform: {
        apiBaseUrl: "https://platform.internal/ht-stage",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: vi.fn(),
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
    });

    expect(registration).toHaveBeenCalledWith(expect.objectContaining({
      apiBaseUrl: "https://platform.internal/ht-stage",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      installationId: "installation-1",
      role: "leader",
      endpoint: "http://127.0.0.1:43180",
      bindingToken: "htgw_fixture-binding-token",
      privateKey: expect.anything(),
    }));
    expect(await runtime.readiness()).toMatchObject({
      status: "blocked",
      checks: { storage: "passed", worker: "failed" },
      reason: "worker:worker_runtime_not_configured",
    });
    runtime.close();
  });

  it("registers a browser-issued binding before exposing a ready Worker gateway", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-browser-binding-"));
    paths.push(root);
    const dataRoot = join(root, "worker-data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataRoot, { recursive: true }));
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "gateway-binding-1");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "http://127.0.0.1:43180");
      input.database.setMeta("platform.lastSequence", "0");
      return {
        nodeId: "b".repeat(32),
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        installationId: "gateway-binding-1",
        role: "leader" as const,
        endpoint: "http://127.0.0.1:43180",
        lastSequence: 0,
      };
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: { gatewayId: "b".repeat(32), status: "online", epoch: 1, observedAt: new Date().toISOString() },
      }))
      .mockResolvedValue(Response.json({ ok: true, result: { applied: 0 } }));

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "gateway-binding-1",
      companyId: "company-a",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: fetchMock,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 1,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
    });

    expect(registration).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      installationId: "gateway-binding-1",
      bindingToken: "htgw_fixture-binding-token",
    }));
    expect(runtime.workerSupervisor).toBeDefined();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await expect(runtime.readiness()).resolves.toMatchObject({
      status: "ready",
      checks: { storage: "passed", worker: "passed", platform: "passed" },
    });
    runtime.close();
  });

  it("clears the heartbeat timer when the runtime closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-heartbeat-close-"));
    paths.push(root);
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const setInterval = vi.spyOn(globalThis, "setInterval").mockReturnValue(timer);
    const clearInterval = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: vi.fn(),
      },
      registration: vi.fn(async () => ({})),
      maintenance: async () => ({ mode: "normal" }),
    });

    expect(setInterval).toHaveBeenCalled();
    runtime.close();

    expect(clearInterval).toHaveBeenCalledWith(timer);
  });

  it("fails readiness when the platform heartbeat remains stale after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-stale-heartbeat-"));
    paths.push(root);
    const initial = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    const identity = initial.database.getIdentity();
    const persistedIdentity = initial.database.getIdentity();
    expect(persistedIdentity).not.toBeNull();
    initial.database.setMeta("platform.nodeId", persistedIdentity!.nodeId);
    initial.database.setMeta("platform.companyId", "company-a");
    initial.database.setMeta("platform.haGroupId", "a".repeat(32));
    initial.database.setMeta("platform.installationId", "installation-1");
    initial.database.setMeta("platform.role", "leader");
    initial.database.setMeta("platform.endpoint", "http://127.0.0.1:43180");
    initial.database.setMeta("platform.lastSequence", "4");
    initial.database.setMeta("platform.lastHeartbeatAt", new Date(Date.now() - 91_000).toISOString());
    initial.close();

    const dataRoot = join(root, "worker-data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataRoot, { recursive: true }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: vi.fn(async () => {
          return Response.json({
            ok: false,
            errorCode: "temporarily_unavailable",
          }, { status: 503 });
        }),
      },
      registration: vi.fn(async (input: {
        database: { setMeta(key: string, value: string): void };
      }) => {
        input.database.setMeta("platform.nodeId", "b".repeat(32));
        input.database.setMeta("platform.companyId", "company-a");
        input.database.setMeta("platform.haGroupId", "a".repeat(32));
        input.database.setMeta("platform.installationId", "installation-1");
        input.database.setMeta("platform.role", "leader");
        input.database.setMeta("platform.endpoint", "http://127.0.0.1:43180");
        input.database.setMeta("platform.lastSequence", "4");
        return {};
      }),
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 1,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
    });

    expect(identity).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await runtime.readiness()).toMatchObject({
      status: "blocked",
      checks: { storage: "passed", worker: "passed", platform: "failed" },
      reason: "platform:temporarily_unavailable",
    });
    runtime.close();
  });

  it("uses the configured public endpoint when a persisted registration beats", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-public-endpoint-"));
    paths.push(root);
    const initial = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    const persistedIdentity = initial.database.getIdentity();
    expect(persistedIdentity).not.toBeNull();
    initial.database.setMeta("platform.nodeId", persistedIdentity!.nodeId);
    initial.database.setMeta("platform.companyId", "company-a");
    initial.database.setMeta("platform.haGroupId", "a".repeat(32));
    initial.database.setMeta("platform.installationId", "installation-1");
    initial.database.setMeta("platform.role", "leader");
    initial.database.setMeta("platform.endpoint", "http://127.0.0.1:43180");
    initial.database.setMeta("platform.lastSequence", "4");
    initial.close();

    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      result: { gatewayId: persistedIdentity!.nodeId, status: "online", epoch: 1, observedAt: new Date().toISOString() },
    }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.example.cn",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: fetchMock,
      },
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const heartbeat = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(JSON.parse(String(heartbeat[1].body))).toMatchObject({
      endpoint: "https://gateway.example.cn",
      endpointHints: ["https://gateway.example.cn"],
    });
    runtime.close();
  });

  it("uses the persisted registration identity when restart config has the same node under a different installation id", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-registration-identity-"));
    paths.push(root);
    const initial = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    const persistedIdentity = initial.database.getIdentity();
    expect(persistedIdentity).not.toBeNull();
    initial.database.setMeta("platform.nodeId", persistedIdentity!.nodeId);
    initial.database.setMeta("platform.companyId", "company-a");
    initial.database.setMeta("platform.haGroupId", "a".repeat(32));
    initial.database.setMeta("platform.installationId", "installation-1");
    initial.database.setMeta("platform.role", "leader");
    initial.database.setMeta("platform.endpoint", "https://gateway.example.cn");
    initial.database.setMeta("platform.lastSequence", "7");
    initial.close();

    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      result: { gatewayId: persistedIdentity!.nodeId, status: "online", epoch: 1, observedAt: new Date().toISOString() },
    }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-2",
      companyId: "company-a",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.example.cn",
        bindingToken: "",
        heartbeatIntervalMs: 60_000,
        fetch: fetchMock,
      },
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://platform.internal/api/gateway/heartbeat");
    expect(new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).get("x-gateway-id"))
      .toBe(persistedIdentity!.nodeId);
    await expect(runtime.readiness()).resolves.toMatchObject({
      status: "blocked",
      checks: { storage: "passed", worker: "failed" },
    });
    runtime.close();
  });

  it("keeps serving only after registration fails closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-registration-failure-"));
    paths.push(root);

    await expect(initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
      },
      registration: async () => { throw new Error("registration_unavailable"); },
      maintenance: async () => ({ mode: "normal" }),
    })).rejects.toThrow(/registration_unavailable/u);
  });

  it("returns blocked readiness and skips worker probing during maintenance", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-maintenance-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "blocked" }),
    });
    const report = await runtime.readiness();
    expect(report).toEqual({
      status: "blocked",
      checks: { storage: "failed", worker: "not_run" },
      reason: "storage:storage_maintenance",
    });
    runtime.close();
  });

  it("can enter maintenance without decrypting a damaged identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-damaged-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    database.setIdentity({
      nodeId: "a".repeat(32),
      publicKey: "fixture-public-key",
      encryptedPrivateKey: "invalid-ciphertext",
    });
    database.close();

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      maintenance: async () => ({ mode: "blocked" }),
    });
    expect((await runtime.readiness()).status).toBe("blocked");
    runtime.close();
  });

  it("injects a private model relay into the running gateway and lists only model aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-model-runtime-"));
    paths.push(root);
    const modelConfigFile = join(root, "model-routes.json");
    await writeFile(modelConfigFile, JSON.stringify({
      version: 1,
      routes: [{
        channelId: "channel-primary",
        provider: "openai",
        protocol: "openai_responses",
        model: "gpt-5.2",
        priority: 10,
        sameModelCompatible: false,
        routeVersion: 1,
        upstreamBaseUrl: "https://provider.internal/v1/",
        unitPriceMicroUsdPerMillionTokens: { input: 1, output: 2 },
      }],
    }), "utf8");

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      modelConfigFile,
      maintenance: async () => ({ mode: "normal" }),
    });

    expect(runtime.modelRelay).toMatchObject({ handle: expect.any(Function) });
    expect(runtime.modelAliases).toEqual(["gpt-5.2"]);
    await expect(runtime.scheduler.enqueue({
      taskId: "task-route",
      projectId: "project-1",
      projectSlug: "humanthread",
      haGroupId: "a".repeat(32),
      priority: 10,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-route",
      modelRouteRef: "gpt-5.2",
      modelPolicy: { provider: "openai", model: "gpt-5.2", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    })).resolves.toMatchObject({ taskId: "task-route" });
    runtime.close();
  });

  it("uses local project bindings and model sites as the runtime relay authority", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-site-runtime-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      maintenance: async () => ({ mode: "normal" }),
    });
    await runtime.projectBindings.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台" }],
    });
    await runtime.modelSites.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-upstream-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });

    await runtime.refreshModelRouting();
    await runtime.scheduler.enqueue({
      taskId: "task-local-site",
      projectId: "project-a",
      projectSlug: "project-a",
      haGroupId: "a".repeat(32),
      priority: 10,
      enqueuedAt: "2026-11-02T10:00:00.000Z",
      idempotencyKey: "intent-local-site",
      modelRouteRef: "gpt-5.2",
      modelPolicy: { provider: "openai", model: "gpt-5.2", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100133",
      budgetVersion: 1,
    });

    expect(runtime.modelRelay).toMatchObject({ handle: expect.any(Function) });
    expect(runtime.modelAliases).toEqual(["gpt-5.2"]);
    runtime.close();
  });

  it("serves a locally configured upstream with the Vault key and the frozen site route", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-site-e2e-"));
    paths.push(root);
    let upstreamRequest: Request | undefined;
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
      modelUpstreamFetch: async (input, init) => {
        upstreamRequest = new Request(input, init);
        return Response.json({
          id: "response-local-site",
          output: [],
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    await runtime.projectBindings.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台" }],
    });
    const site = await runtime.modelSites.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-local-site-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });
    await runtime.refreshModelRouting();
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-local-site",
      haGroupId: "a".repeat(32),
      projectSlug: "project-a",
      taskShortId: "HT100133",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    await createSqliteBudgetLedger(runtime.database).addBudget({
      taskId: createHash("sha256")
        .update(`gateway-model-scope-v1\0task-local-site`, "utf8")
        .digest("hex"),
      budgetVersion: 1,
      limitMicroUsd: 10_000,
    });
    const assignment = {
      workerKind: "linux" as const,
      agentRunId: "agent-run-local-site",
      taskId: lease.taskId,
      slotId: lease.slotId,
      projectId: "project-a",
      loopRunId: "loop-run-local-site",
      loopNodeRunId: "node-run-local-site",
      loopNodeAttemptId: "attempt-local-site",
      attemptNo: 1,
      leaseGeneration: 1,
      acceptedThroughSequence: 0,
      prompt: "Run local site task",
      executionSnapshot: {
        version: 1,
        workerPoolId: "b".repeat(32),
        resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
        model: {
          provider: "openai",
          siteId: site.siteId,
          routeId: site.routes[0]!.routeId,
          endpoint: "https://provider.internal/v1/",
          apiKeyReference: "e".repeat(32),
          model: "gpt-5.2",
          reasoningEffort: "high",
        },
        resources: { gpu: false, unityBuild: false },
        deliveryPolicy: { requireGitDelivery: false },
        grants: [],
        logPolicy: { redactCredentials: true },
      },
      credentialRequirements: [],
      executionCredentials: { apiKey: "" },
    };
    await runtime.registerExecutionAssignment({ taskId: lease.taskId, slotId: lease.slotId, assignment });
    const key = await runtime.issueExecutionModelKey({ assignment });

    const response = await runtime.modelRelay!.handle(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "x-request-id": "request-local-site",
      },
      body: JSON.stringify({ model: "gpt-5.2", input: "hello" }),
    }));

    const responseBody = await response.clone().json();
    expect(response.status, JSON.stringify(responseBody)).toBe(200);
    expect(responseBody).not.toHaveProperty("error");
    expect(upstreamRequest?.url).toBe("https://provider.internal/v1/responses");
    expect(upstreamRequest?.headers.get("authorization")).toBe("Bearer fixture-local-site-key");
    runtime.close();
  });

  it("refreshes local routing and revokes only keys from a rotated, disabled, or deleted model site", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-site-change-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      maintenance: async () => ({ mode: "normal" }),
    });
    await runtime.projectBindings.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台" }],
    });
    const site = await runtime.modelSites.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-upstream-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });
    const otherSiteId = "e".repeat(32);
    const insertKey = (siteId: string, taskDigest: string, keyHash: string) => {
      runtime.database.execute(`
        INSERT INTO gateway_task_model_keys (
          key_hash, task_id, company_id, gateway_id, project_id,
          ha_group_id, node_id, site_id, route_id,
          route_version, provider, model, scope_version,
          expires_with_task, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'openai', 'gpt-5.2', 1, 1, ?, NULL)
      `, keyHash, taskDigest, "a".repeat(64), "b".repeat(64), "c".repeat(64),
      "a".repeat(32), "b".repeat(32), siteId, "d".repeat(32), "2026-11-02T10:00:00.000Z");
    };
    insertKey(site.siteId, "f".repeat(64), "1".repeat(64));
    insertKey(otherSiteId, "2".repeat(64), "3".repeat(64));

    await runtime.handleModelSiteChanged({ siteId: site.siteId, reason: "rotated" });
    expect(runtime.modelRelay).not.toBeNull();
    expect(runtime.database.queryOne(
      "SELECT revoked_at FROM gateway_task_model_keys WHERE key_hash = ?",
      "1".repeat(64),
    )?.revoked_at).not.toBeNull();
    expect(runtime.database.queryOne(
      "SELECT revoked_at FROM gateway_task_model_keys WHERE key_hash = ?",
      "3".repeat(64),
    )?.revoked_at).toBeNull();

    const disabled = await runtime.modelSites.setEnabled({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: site.revision,
      enabled: false,
      actorUserId: "user-a",
    });
    await runtime.handleModelSiteChanged({ siteId: site.siteId, reason: "disabled" });
    await runtime.modelSites.softDelete({
      siteId: site.siteId,
      projectId: "project-a",
      expectedRevision: disabled.revision,
      actorUserId: "user-a",
    });
    await runtime.handleModelSiteChanged({ siteId: site.siteId, reason: "deleted" });
    expect(runtime.modelRelay).toBeNull();
    expect(runtime.modelAliases).toEqual([]);
    runtime.close();
  });

  it("revokes the shared runtime key registry after an in-flight site request settles", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-site-lease-"));
    paths.push(root);
    const upstreamStarted = Promise.withResolvers<void>();
    const releaseUpstream = Promise.withResolvers<void>();
    let upstreamCalls = 0;
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
      modelUpstreamFetch: async () => {
        upstreamCalls += 1;
        upstreamStarted.resolve();
        await releaseUpstream.promise;
        return Response.json({ output: [], usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });
    await runtime.projectBindings.replace({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      projects: [{ projectId: "project-a", name: "交付平台" }],
    });
    const site = await runtime.modelSites.create({
      projectId: "project-a",
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      endpoint: "https://provider.internal/v1/",
      credentialName: "MODEL_API_KEY",
      apiKey: "fixture-upstream-key",
      models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
      timeoutMs: 60_000,
      maxRetries: 2,
      maxConcurrency: 8,
      priority: 10,
      actorUserId: "user-a",
    });
    await runtime.refreshModelRouting();
    const key = await issueTaskModelKey({
      taskId: "task-site-lease",
      companyId: "company-a",
      gatewayId: runtime.database.getIdentity()!.nodeId,
      haGroupId: "a".repeat(32),
      nodeId: runtime.database.getIdentity()!.nodeId,
      projectId: "project-a",
      siteId: site.siteId,
      routeId: site.routes[0]!.routeId,
      routeVersion: site.routes[0]!.routeVersion,
      provider: "openai",
      model: "gpt-5.2",
      expiresWithTask: true,
    }, createSqliteTemporaryKeyStore(runtime.database));
    const budgetTaskId = (await createSqliteTemporaryKeyStore(runtime.database).findActive(key.keyHash))!.taskId;
    await createSqliteBudgetLedger(runtime.database).addBudget({
      taskId: budgetTaskId,
      budgetVersion: 1,
      limitMicroUsd: 10_000,
    });

    const first = runtime.modelRelay!.handle(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key.token}`,
        "x-request-id": "request-first",
      },
      body: JSON.stringify({ model: "gpt-5.2", input: "first" }),
    }));
    await upstreamStarted.promise;
    await vi.waitFor(() => {
      expect(runtime.database.queryAll(
        "SELECT request_id FROM gateway_budget_reservations",
      )).toHaveLength(1);
    });
    const revocation = runtime.handleModelSiteChanged({ siteId: site.siteId, reason: "rotated" });
    const rejected = await runtime.modelRelay!.handle(new Request("http://gateway.local/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key.token}`,
        "x-request-id": "request-second",
      },
      body: JSON.stringify({ model: "gpt-5.2", input: "second" }),
    }));
    expect(rejected.status).toBe(401);
    expect(upstreamCalls).toBe(1);
    releaseUpstream.resolve();
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(revocation).resolves.toBeUndefined();
    expect(await createSqliteTemporaryKeyStore(runtime.database).findActive(key.keyHash)).toBeNull();
    expect(await createSqliteBudgetLedger(runtime.database).listUsage(budgetTaskId)).toHaveLength(1);
    runtime.close();
  });

  it("synchronizes signed project bindings before refreshing model routing", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-project-sync-"));
    paths.push(root);
    const keys = generateKeyPairSync("ed25519");
    let initialSyncSettled = false;
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/project-bindings") {
        return Response.json({
          ok: true,
          result: initialSyncSettled
            ? [{
                projectId: "project-a",
                name: "交付平台",
                configVersion: 3,
                credentialRequirements: [{
                  name: "DATABASE_URL",
                  purpose: "database",
                  executionTargets: ["worker"],
                  status: "missing",
                  revision: 2,
                  sourceType: "humanthread",
                  reference: "DATABASE_URL",
                }],
              }]
            : [],
        });
      }
      return Response.json({ ok: true });
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        fetch: platformFetch,
      },
      registration: async () => ({ registered: true }),
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => expect(platformFetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/gateway/project-bindings" }),
      expect.objectContaining({ method: "GET" }),
    ));
    initialSyncSettled = true;
    await expect(runtime.syncProjectBindings()).resolves.toEqual({ synced: true, count: 1 });
    expect(await runtime.projectBindings.list()).toEqual([
      {
        projectId: "project-a",
        name: "交付平台",
        configVersion: 1,
        credentialRequirements: [{
          name: "DATABASE_URL",
          purpose: "database",
          executionTargets: ["worker"],
          status: "missing",
          revision: 2,
          sourceType: "humanthread",
          reference: "DATABASE_URL",
        }],
      },
    ]);
    expect(platformFetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/gateway/project-bindings" }),
      expect.objectContaining({ method: "GET" }),
    );
    runtime.close();
  });

  it("persists redacted project binding sync failure and success status", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-project-sync-status-"));
    paths.push(root);
    let bindingResponse = new Response(JSON.stringify({ ok: false }), { status: 401 });
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/project-bindings") return bindingResponse.clone();
      return Response.json({ ok: true, result: { accepted: 0, duplicates: 0, rejected: [] } });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-1");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => {
      expect(runtime.projectBindingSyncStatus()).toMatchObject({
        status: "error",
        lastErrorCode: "platform_rejected",
        projectCount: 0,
      });
    });
    expect(runtime.projectBindingSyncStatus().lastAttemptAt).toEqual(expect.any(String));

    bindingResponse = Response.json({
      ok: true,
      result: [{ projectId: "project-a", name: "交付平台", configVersion: 1 }],
    });
    await expect(runtime.syncProjectBindings()).resolves.toMatchObject({ synced: true, count: 1 });
    expect(runtime.projectBindingSyncStatus()).toMatchObject({
      status: "success",
      lastErrorCode: null,
      projectCount: 1,
    });
    expect(runtime.projectBindingSyncStatus().lastSuccessAt).toEqual(expect.any(String));
    expect(JSON.stringify(runtime.projectBindingSyncStatus())).not.toMatch(/signature|nonce|privateKey|publicKey/iu);
    runtime.close();
  });

  it("refreshes project bindings on the platform sync interval without restarting the gateway", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-project-sync-interval-"));
    paths.push(root);
    const callbacks: Array<() => void> = [];
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: TimerHandler) => {
      if (typeof callback === "function") callbacks.push(callback as () => void);
      return timer;
    }) as typeof setInterval);
    let boundProjects: Array<{ projectId: string; name: string; configVersion: number }> = [];
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/project-bindings") {
        return Response.json({ ok: true, result: boundProjects });
      }
      return Response.json({ ok: true, result: { accepted: 0, duplicates: 0, rejected: [] } });
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        heartbeatIntervalMs: 10_000,
        fetch: platformFetch,
      },
      registration: async () => ({ registered: true }),
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => expect(platformFetch).toHaveBeenCalled());
    await expect(runtime.projectBindings.list()).resolves.toEqual([]);
    boundProjects = [{ projectId: "project-new", name: "新增项目", configVersion: 1 }];
    for (const callback of callbacks.slice()) callback();

    await vi.waitFor(async () => {
      await expect(runtime.projectBindings.list()).resolves.toEqual([
        { projectId: "project-new", name: "新增项目", configVersion: 1, credentialRequirements: [] },
      ]);
    });
    expect(platformFetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/gateway/project-bindings" }),
      expect.objectContaining({ method: "GET" }),
    );
    runtime.close();
  });

  it("retries a failed project binding sync on the next interval without blocking readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-project-sync-retry-"));
    paths.push(root);
    const workerDataRoot = join(root, "worker-data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(workerDataRoot, { recursive: true }));
    const callbacks: Array<() => void> = [];
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: TimerHandler) => {
      if (typeof callback === "function") callbacks.push(callback as () => void);
      return timer;
    }) as typeof setInterval);
    let projectBindingRequests = 0;
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/project-bindings") {
        projectBindingRequests += 1;
        if (projectBindingRequests === 1) throw new Error("platform temporarily unavailable");
        return Response.json({
          ok: true,
          result: [{ projectId: "project-recovered", name: "恢复项目", configVersion: 1 }],
        });
      }
      return Response.json({
        ok: true,
        result: { gatewayId: "b".repeat(32), status: "online", epoch: 1, observedAt: new Date().toISOString() },
      });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-1");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        heartbeatIntervalMs: 10_000,
        projectSyncIntervalMs: 10_000,
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: workerDataRoot,
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
    });

    await vi.waitFor(() => expect(projectBindingRequests).toBe(1));
    for (const callback of callbacks.slice()) callback();
    await vi.waitFor(async () => {
      await expect(runtime.projectBindings.list()).resolves.toEqual([
        { projectId: "project-recovered", name: "恢复项目", configVersion: 1, credentialRequirements: [] },
      ]);
    });
    await expect(runtime.readiness()).resolves.toMatchObject({
      status: "ready",
      checks: { platform: "passed" },
    });
    runtime.close();
  });

  it("dispatches already queued tasks when the platform intent sync is unreachable", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-offline-dispatch-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const start = vi.fn(async ({ slotId }: { slotId: string }) => ({ runtimeId: `runtime-${slotId}` }));
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/task-intents") {
        return Response.json({ ok: false, errorCode: "platform_unreachable" }, { status: 503 });
      }
      if (url.pathname === "/api/gateway/project-bindings") {
        return Response.json({ ok: true, result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 1,
          credentialRequirements: [],
        }] });
      }
      return Response.json({ ok: true, result: {} });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-offline-dispatch");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-offline-dispatch",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        intentPollIntervalMs: 60_000,
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start,
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });

    try {
      await runtime.projectBindings.replace({
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        projects: [{ projectId: "project-a", name: "交付平台" }],
      });
      await runtime.modelSites.create({
        projectId: "project-a",
        name: "Fixture Model",
        provider: "fixture",
        protocol: "openai_responses",
        endpoint: "https://provider.internal/v1/",
        credentialName: "MODEL_API_KEY",
        apiKey: "fixture-upstream-key",
        models: [{ model: "fixture-model", displayName: "Fixture Model" }],
        timeoutMs: 60_000,
        maxRetries: 0,
        maxConcurrency: 1,
        priority: 10,
        actorUserId: "user-a",
      });
      await runtime.refreshModelRouting();
      await runtime.scheduler.enqueue({
        taskId: "task-offline-queued",
        projectId: "project-a",
        projectSlug: "humanthread",
        haGroupId: "a".repeat(32),
        priority: 10,
        enqueuedAt: "2026-11-04T00:00:00.000Z",
        idempotencyKey: "intent-offline-queued",
        modelRouteRef: "fixture-model",
        modelPolicy: { provider: "fixture", model: "fixture-model", fallback: "compatible_channel_only" },
        workflowVersionRef: "workflow-offline-queued",
        pluginVersionRefs: [],
        credentialRequirements: [],
        taskShortId: "HT100150",
        budgetVersion: 1,
      });
      runtime.database.execute(
        "INSERT INTO gateway_task_budgets (task_id, budget_version, limit_micro_usd, updated_at) VALUES (?, ?, ?, ?)",
        "task-offline-queued",
        1,
        10_000_000,
        "2026-11-04T00:00:00.000Z",
      );

      await expect(runtime.syncTaskIntents()).resolves.toMatchObject({ synced: false });

      expect(start).toHaveBeenCalledTimes(1);
      expect(runtime.database.queryAll("SELECT * FROM gateway_scheduler_queue")).toHaveLength(0);
    } finally {
      runtime.close();
    }
  });

  it("persists an unsent dispatcher queue across a gateway restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-queue-runtime-"));
    paths.push(root);
    const first = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await first.scheduler.enqueue({
      taskId: "task-durable",
      projectId: "project-1",
      projectSlug: "humanthread",
      haGroupId: "a".repeat(32),
      priority: 10,
      enqueuedAt: "2026-10-29T00:00:00.000Z",
      idempotencyKey: "intent-durable",
      modelRouteRef: "route-1",
      modelPolicy: { provider: "fixture", model: "fixture", fallback: "compatible_channel_only" },
      workflowVersionRef: "workflow-1",
      pluginVersionRefs: [],
      credentialRequirements: [],
      taskShortId: "HT100001",
      budgetVersion: 1,
    });
    first.close();

    const second = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await expect(second.scheduler.dispatchNext({
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      now: new Date("2026-10-29T00:00:01.000Z"),
    })).resolves.toEqual({ status: "not_dispatched", reason: "worker_unavailable" });
    second.close();
  });

  it("polls signed task intents and enqueues them only after a valid platform response", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-intent-poll-"));
    paths.push(root);
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/task-intents") {
        return Response.json({ ok: true, result: [{
          taskId: "task-intent-1",
          projectId: "project-a",
          projectSlug: "humanthread",
          loopRunId: "loop-run-intent-1",
          haGroupId: "a".repeat(32),
          budgetVersion: 1,
          modelRouteRef: "route-intent-1",
          modelPolicy: { provider: "fixture", model: "fixture-model", fallback: "compatible_channel_only" },
          workflowVersionRef: "workflow-intent-1",
          pluginVersionRefs: [],
          credentialRequirements: [{ name: "DATABASE_URL", purpose: "database", version: 2 }],
          taskShortId: "HT100134",
          priority: 10,
          idempotencyKey: "intent-poll-1",
        }] });
      }
      return Response.json({ ok: true, result: {} });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-intent-poll");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-intent-poll",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
    });

    await expect(runtime.syncTaskIntents()).resolves.toEqual({ synced: true, count: 1 });
    const rows = runtime.database.queryAll("SELECT * FROM gateway_scheduler_queue");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      task_ref: "task-intent-1",
      project_ref: "project-a",
      idempotency_key: "intent-poll-1",
    });
    expect(String(rows[0]?.credential_requirements_json)).toContain("DATABASE_URL");
    await expect(runtime.syncTaskIntents()).resolves.toEqual({ synced: true, count: 1 });
    expect(runtime.database.queryAll("SELECT * FROM gateway_scheduler_queue")).toHaveLength(1);
    runtime.close();
  });

  it("dispatches a synchronized task intent into the selected Worker image", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-intent-dispatch-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const start = vi.fn(async ({ slotId }: { slotId: string }) => ({ runtimeId: `runtime-${slotId}` }));
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/task-intents") {
        return Response.json({ ok: true, result: [{
          taskId: "task-intent-dispatch",
          projectId: "project-a",
          projectSlug: "humanthread",
          loopRunId: "loop-run-intent-dispatch",
          haGroupId: "a".repeat(32),
          budgetVersion: 1,
          budgetLimitMicroUsd: 10_000_000,
          modelRouteRef: "fixture-model",
          modelPolicy: {
            provider: "fixture",
            model: "fixture-model",
            fallback: "compatible_channel_only",
          },
          workflowVersionRef: "workflow-intent-dispatch",
          pluginVersionRefs: [],
          credentialRequirements: [],
          taskShortId: "HT100137",
          priority: 10,
          idempotencyKey: "intent-dispatch-1",
        }] });
      }
      if (url.pathname === "/api/gateway/project-bindings") {
        return Response.json({ ok: true, result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 1,
          credentialRequirements: [],
        }] });
      }
      return Response.json({ ok: true, result: {} });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-intent-dispatch");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-intent-dispatch",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        intentPollIntervalMs: 60_000,
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start,
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });

    try {
      await runtime.projectBindings.replace({
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        projects: [{ projectId: "project-a", name: "交付平台" }],
      });
      await runtime.modelSites.create({
        projectId: "project-a",
        name: "Fixture Model",
        provider: "fixture",
        protocol: "openai_responses",
        endpoint: "https://provider.internal/v1/",
        credentialName: "MODEL_API_KEY",
        apiKey: "fixture-upstream-key",
        models: [{ model: "fixture-model", displayName: "Fixture Model" }],
        timeoutMs: 60_000,
        maxRetries: 0,
        maxConcurrency: 1,
        priority: 10,
        actorUserId: "user-a",
      });
      await runtime.refreshModelRouting();
      await runtime.syncTaskIntents();
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      }));
      expect(runtime.database.queryOne(
        "SELECT budget_version, limit_micro_usd FROM gateway_task_budgets WHERE task_id = ?",
        "task-intent-dispatch",
      )).toMatchObject({ budget_version: 1, limit_micro_usd: 10_000_000 });
      expect(runtime.database.queryAll("SELECT * FROM gateway_scheduler_queue")).toHaveLength(0);
      expect(runtime.database.queryOne(
        "SELECT image_reference, image_digest, image_version_id FROM gateway_worker_slots",
      )).toMatchObject({
        image_reference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        image_digest: `sha256:${"a".repeat(64)}`,
        image_version_id: "1".repeat(32),
      });
    } finally {
      runtime.close();
    }
  });

  it.each(["legacy", "pinned", "unknown-site", "missing-pin", "wrong-provider", "ambiguous-site"] as const)("handles the %s platform model route before handing the assignment to a Worker", async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-assignment-dispatch-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const taskId = "task-assignment-dispatch";
    const slotId = "d".repeat(32);
    let pinnedSiteId = "f".repeat(32);
    let pinnedRouteId: string | undefined;
    const start = vi.fn(async ({ slotId: startedSlot }: { slotId: string }) => ({ runtimeId: `runtime-${startedSlot}` }));
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/task-intents") {
        return Response.json({ ok: true, result: [{
          taskId,
          projectId: "project-a",
          projectSlug: "humanthread",
          loopRunId: "loop-run-assignment",
          haGroupId: "a".repeat(32),
          budgetVersion: 1,
          budgetLimitMicroUsd: 10_000_000,
          modelRouteRef: "fixture-model",
          modelPolicy: {
             provider: mode === "wrong-provider" ? "deepseek" : "codex",
             model: "fixture-model", fallback: "compatible_channel_only",
             ...(mode !== "legacy" && { siteId: pinnedSiteId }),
           },
          workflowVersionRef: "workflow-assignment",
          pluginVersionRefs: [],
          credentialRequirements: [],
          taskShortId: "HT100138",
          priority: 10,
          idempotencyKey: "intent-assignment-1",
        }] });
      }
      if (url.pathname === "/api/gateway/project-bindings") {
        return Response.json({ ok: true, result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 1,
          credentialRequirements: [],
        }] });
      }
      if (url.pathname === "/api/gateway/execution-assignments") {
        expect(url.searchParams.get("taskId")).toBe(taskId);
        return Response.json({ ok: true, result: { assignment: {
          schemaVersion: 1,
          workerKind: "linux",
          taskId,
          projectId: "project-a",
          projectSlug: "humanthread",
          taskShortId: "HT100138",
          agentRunId: "agent-run-assignment",
          loopRunId: "loop-run-assignment",
          loopNodeRunId: "node-run-assignment",
          loopNodeAttemptId: "attempt-assignment",
          attemptNo: 1,
          leaseGeneration: 0,
          acceptedThroughSequence: 0,
          prompt: "Deliver the fixture task",
          credentialRequirements: [],
          executionContext: {
            repository: {
              url: "https://gitlab.internal/openclaw/humanthread.git",
              branch: "task/task-assignment",
              branchPolicy: { allowedBranches: ["task/*"] },
            },
            modelPolicy: {
               provider: mode === "legacy" ? "fixture" : mode === "wrong-provider" ? "deepseek" : "codex",
               model: "fixture-model", fallback: "compatible_channel_only",
               ...(mode !== "legacy" && mode !== "missing-pin" && { siteId: pinnedSiteId }),
             },
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: true },
            grants: [],
            resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
          },
          executionCredentials: { apiKey: "" },
        } } });
      }
      return Response.json({ ok: true, result: {} });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-assignment-dispatch");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-assignment-dispatch",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        intentPollIntervalMs: 60_000,
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start,
          restart: vi.fn(async ({ slotId: restartedSlot }) => ({ runtimeId: `runtime-${restartedSlot}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });

    try {
      await runtime.projectBindings.replace({
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        projects: [{ projectId: "project-a", name: "交付平台" }],
      });
      const modelSite = {
        projectId: "project-a",
        name: "Fixture Model",
        provider: "codex",
        protocol: "openai_responses",
        endpoint: "https://provider.internal/v1/",
        credentialName: "MODEL_API_KEY",
        apiKey: "fixture-upstream-key",
        models: [{ model: "fixture-model", displayName: "Fixture Model" }],
        timeoutMs: 60_000,
        maxRetries: 0,
        maxConcurrency: 1,
        priority: 10,
        actorUserId: "user-a",
      } as const;
      const chosen = await runtime.modelSites.create({ ...modelSite, models: [...modelSite.models] });
      pinnedRouteId = chosen.routes[0]!.routeId;
      if (mode !== "unknown-site") pinnedSiteId = chosen.siteId;
      if (mode !== "legacy") await runtime.modelSites.create({
        ...modelSite,
        name: "Identical model at another site",
        credentialName: "OTHER_MODEL_API_KEY",
        models: [...modelSite.models],
      });
      await runtime.refreshModelRouting();
      // Valid storage disallows duplicate model rows per site. Feed the resolver a
      // repeated scoped route to prove it also fails closed if storage returns one.
      if (mode === "ambiguous-site") {
        const routes = await runtime.modelSites.listEnabledRoutes({ companyId: "company-a", haGroupId: "a".repeat(32), projectId: "project-a" });
        const duplicate = routes.find(({ siteId }) => siteId === pinnedSiteId)!;
        vi.spyOn(runtime.modelSites, "listEnabledRoutes").mockResolvedValue([...routes, duplicate]);
      }
      const originalSlots = runtime.database.queryAll("SELECT * FROM gateway_worker_slots");
      const syncResult = await runtime.syncTaskIntents();
      expect(syncResult).toEqual({ synced: true, count: 1 });

      if (mode !== "legacy" && mode !== "pinned") {
        expect(start).not.toHaveBeenCalled();
        expect(runtime.database.queryAll("SELECT * FROM gateway_worker_tasks")).toHaveLength(0);
        expect(runtime.database.queryAll("SELECT * FROM gateway_worker_slots")).toEqual(originalSlots);
        expect(runtime.database.queryAll("SELECT * FROM gateway_worker_execution_assignments")).toHaveLength(0);
        const queued = runtime.database.queryAll("SELECT model_policy_json FROM gateway_scheduler_queue");
        expect(queued).toHaveLength(1);
        expect(JSON.parse(String(queued[0]?.model_policy_json))).toMatchObject({ siteId: pinnedSiteId });
        expect(runtime.database.getMeta("execution.assignment.lastErrorCode")).toBe(
          mode === "ambiguous-site" ? "gateway_execution_model_route_ambiguous"
            : mode === "missing-pin" ? "gateway_execution_model_policy_mismatch" : "gateway_execution_model_route_unavailable",
        );
        return;
      }

      const stored = runtime.database.queryOne(
        "SELECT slot_id, assignment_json FROM gateway_worker_execution_assignments WHERE task_id = ?",
        deriveGatewayPersistenceId("task", taskId),
      );
      expect(stored).toMatchObject({ slot_id: expect.stringMatching(/^[a-f0-9]{32}$/u) });
      const assignment = JSON.parse(String(stored?.assignment_json));
      expect(assignment).toMatchObject({
        workerKind: "linux",
        taskId,
        agentRunId: "agent-run-assignment",
        loopRunId: "loop-run-assignment",
        loopNodeRunId: "node-run-assignment",
        loopNodeAttemptId: "attempt-assignment",
        attemptNo: 1,
        prompt: "Deliver the fixture task",
        executionCredentials: { apiKey: "" },
        executionSnapshot: {
          version: 1,
          workerPoolId: expect.stringMatching(/^[a-f0-9]{32}$/u),
          resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
          repository: {
            url: "https://gitlab.internal/openclaw/humanthread.git",
            branch: "task/task-assignment",
            branchPolicy: { allowedBranches: ["task/*"] },
          },
          model: {
            provider: "codex",
            model: "fixture-model",
            reasoningEffort: "high",
            endpoint: "http://127.0.0.1:43180/v1/",
          },
          deliveryPolicy: { requireGitDelivery: true },
          logPolicy: { redactCredentials: true },
        },
      });
      expect(assignment.executionSnapshot.model.siteId).toBe(chosen.siteId);
      expect(assignment.executionSnapshot.model.routeId).toBe(pinnedRouteId);
      expect(assignment.leaseGeneration).toBeGreaterThan(0);
      expect(JSON.stringify(stored)).not.toMatch(/fixture-upstream-key|apiKey":"(?!")/u);

      const sessionToken = await runtime.issueWorkerSession({
        taskId,
        attemptId: `${taskId}:attempt:1`,
        projectId: "project-a",
        slotId: String(stored?.slot_id),
      });
      const response = await handleWorkerHttpRequest(new Request("http://gateway.local/worker/claim", {
        method: "GET",
        headers: { authorization: `Bearer ${sessionToken.token}` },
      }), {
        supervisor: runtime.workerSupervisor!,
        resolveSession: async (token) => {
          const session = await runtime.workerSessions.authenticate(`Bearer ${token}`);
          if (!session) return null;
          const task = runtime.database.queryOne(
            "SELECT fencing_epoch FROM gateway_worker_tasks WHERE task_id = ? AND slot_id = ?",
            session.taskId,
            session.slotId,
          );
          const fencingEpoch = Number(task?.fencing_epoch ?? 0);
          return fencingEpoch > 0 ? { ...session, fencingEpoch } : null;
        },
        resolveExecutionAssignment: (session) => runtime.resolveExecutionAssignment({
          taskId: session.taskId,
          slotId: session.slotId,
        }),
        issueExecutionModelKey: (input) => runtime.issueExecutionModelKey(input),
      });

      expect(response.status).toBe(200);
      const claimed = await response.json();
      expect(claimed).toMatchObject({
        assignment: {
          taskId,
          agentRunId: "agent-run-assignment",
          executionCredentials: { apiKey: expect.stringMatching(/^htmk_/u) },
        },
      });
      expect(JSON.stringify(claimed)).not.toMatch(/fixture-upstream-key|MODEL_API_KEY/u);
    } finally {
      runtime.close();
    }
  });

  it("runs task intent polling on startup and clears its timer on close", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-intent-timer-"));
    paths.push(root);
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const setInterval = vi.spyOn(globalThis, "setInterval").mockReturnValue(timer);
    const clearInterval = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    const platformFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/api/gateway/task-intents") return Response.json({ ok: true, result: [] });
      return Response.json({ ok: true, result: {} });
    });
    const registration = vi.fn(async (input: {
      database: { setMeta(key: string, value: string): void };
    }) => {
      input.database.setMeta("platform.nodeId", "b".repeat(32));
      input.database.setMeta("platform.companyId", "company-a");
      input.database.setMeta("platform.haGroupId", "a".repeat(32));
      input.database.setMeta("platform.installationId", "installation-intent-timer");
      input.database.setMeta("platform.role", "leader");
      input.database.setMeta("platform.endpoint", "https://gateway.internal");
      input.database.setMeta("platform.lastSequence", "0");
      return {};
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-intent-timer",
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "https://gateway.internal",
        bindingToken: "fixture-binding-token",
        intentPollIntervalMs: 10_000,
        fetch: platformFetch,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
    });

    await vi.waitFor(() => expect(platformFetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/gateway/task-intents" }),
      expect.objectContaining({ method: "GET" }),
    ));
    expect(setInterval).toHaveBeenCalled();
    runtime.close();
    expect(clearInterval).toHaveBeenCalledWith(timer);
  });

  it("fails startup instead of serving a relay with an invalid route file", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-invalid-model-runtime-"));
    paths.push(root);
    const modelConfigFile = join(root, "model-routes.json");
    await writeFile(modelConfigFile, JSON.stringify({ version: 1, routes: [] }), "utf8");

    await expect(initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      modelConfigFile,
      maintenance: async () => ({ mode: "normal" }),
    })).rejects.toThrow(/invalid/u);
  });

  it("starts the gateway with an explicitly unconfigured relay on a first Kubernetes install", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-missing-model-runtime-"));
    paths.push(root);

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      modelConfigFile: join(root, "model-routes.json"),
      maintenance: async () => ({ mode: "normal" }),
    });

    expect(runtime.modelRelay).toBeNull();
    expect(runtime.modelAliases).toEqual([]);
    runtime.close();
  });

  it("exposes a Worker supervisor and reports Worker readiness only when its /data runtime is configured", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-runtime-"));
    paths.push(root);
    const dataRoot = join(root, "data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataRoot, { recursive: true }));
    const idleRuntime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 1,
        runtime: {
          start: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          restart: async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }),
          destroy: async () => undefined,
        },
      },
    });
    expect(idleRuntime.workerSupervisor).not.toBeNull();
    expect(await idleRuntime.readiness()).toMatchObject({
      status: "ready",
      checks: { storage: "passed", worker: "passed" },
    });
    idleRuntime.close();

    const unconfigured = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-2",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    expect(unconfigured.workerSupervisor).toBeNull();
    expect(await unconfigured.readiness()).toMatchObject({
      status: "blocked",
      checks: { storage: "passed", worker: "failed" },
      reason: "worker:worker_runtime_not_configured",
    });
    unconfigured.close();
  });

  it("opens a vault backed by the runtime master key and encrypted SQLite storage", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-vault-runtime-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    const metadata = await runtime.vault.put({
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
    });
    expect(metadata).toMatchObject({ version: 1, status: "configured" });
    const row = runtime.database.queryOne("SELECT ciphertext FROM gateway_environment_credentials");
    expect(JSON.stringify(row)).not.toContain("fixture-vault-value");
    expect(await runtime.vault.readLatest({
      projectId: "project-a",
      name: "GIT_TOKEN",
    })).toMatchObject({ version: 1, value: "fixture-vault-value" });
    runtime.close();
  });

  it("authenticates a registered worker session as the sole source of task credential scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-vault-session-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await runtime.registerCredentialAssignment({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    const token = runtime.workerSessions.issue({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    }, { ttlMs: 60_000 });

    await expect(runtime.workerSessions.authenticate(`Bearer ${token}`, runtime.credentials))
      .resolves.toMatchObject({ taskId: "task-a", projectId: "project-a" });
    runtime.close();
  });

  it("issues a task-scoped Worker session after reserving a slot and starts only that Worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-session-start-"));
    paths.push(root);
    const dataRoot = join(root, "worker-data");
    await seedWorkerImageSelection(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-a",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100132",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    const session = await runtime.issueWorkerSession({
      taskId: lease.taskId,
      attemptId: "attempt-a",
      projectId: "project-a",
      slotId: lease.slotId,
    });

    expect(session.token).toMatch(/^htws_/u);
    expect(session.expiresAt).toEqual(expect.any(String));
    await expect(runtime.workerSessions.authenticate(`Bearer ${session.token}`))
      .resolves.toMatchObject({ taskId: "task-a", slotId: lease.slotId });

    await runtime.startWorker({
      taskId: "task-a",
      fencingEpoch: 1,
      gatewaySession: {
        endpoint: "http://127.0.0.1:43180",
        token: session.token,
      },
    });
    expect(runtime.workerSupervisor!.getSlot(lease.slotId)?.lifecycle).toBe("running");
    runtime.close();
  });

  it("stores and resolves the complete secret-free execution assignment for one task slot", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-execution-assignment-"));
    paths.push(root);
    const dataRoot = join(root, "worker-data");
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-execution",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100132",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    const assignment = {
      workerKind: "linux" as const,
      agentRunId: "agent-run-execution",
      taskId: lease.taskId,
      slotId: lease.slotId,
      projectId: "project-execution",
      loopRunId: "loop-run-1",
      loopNodeRunId: "node-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      leaseGeneration: 1,
      acceptedThroughSequence: 0,
      prompt: "Run the task",
      executionSnapshot: {
        version: 1,
        workerPoolId: "b".repeat(32),
        resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
        resources: { gpu: false, unityBuild: false },
        deliveryPolicy: { requireGitDelivery: false },
        grants: [],
        logPolicy: { redactCredentials: true },
      },
      credentialRequirements: [],
      executionCredentials: { apiKey: "" },
    };

    await expect(runtime.registerExecutionAssignment({
      taskId: lease.taskId,
      slotId: lease.slotId,
      assignment,
    })).resolves.toEqual(assignment);
    await expect(runtime.resolveExecutionAssignment({
      taskId: lease.taskId,
      slotId: lease.slotId,
    })).resolves.toEqual(assignment);
    const stored = runtime.database.queryOne(
      "SELECT assignment_json FROM gateway_worker_execution_assignments WHERE task_id = ? AND slot_id = ?",
      deriveGatewayPersistenceId("task", lease.taskId),
      lease.slotId,
    );
    expect(JSON.parse(String(stored?.assignment_json))).toEqual(assignment);
    expect(JSON.stringify(stored)).not.toMatch(/apiKey":"(?!")/u);
    await expect(runtime.issueExecutionModelKey({ assignment })).rejects.toMatchObject({
      code: "gateway_execution_model_scope_invalid",
    });
    runtime.close();
  });

  it("freezes the exact site and route from the assignment without reselecting by model name", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-execution-model-key-"));
    paths.push(root);
    const modelConfigFile = join(root, "model-routes.json");
    await writeFile(modelConfigFile, JSON.stringify({
      version: 1,
      routes: [{
        channelId: "channel-primary",
        siteId: "d".repeat(32),
        routeId: "f".repeat(32),
        provider: "codex",
        protocol: "openai_responses",
        model: "gpt-5.2-codex",
        priority: 1,
        sameModelCompatible: false,
        routeVersion: 1,
        upstreamBaseUrl: "https://provider.internal/v1/",
        unitPriceMicroUsdPerMillionTokens: { input: 1_000_000, output: 2_000_000 },
      }],
    }), "utf8");
    const dataRoot = join(root, "worker-data");
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      modelConfigFile,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-execution",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100132",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    const assignment = {
      workerKind: "linux" as const,
      agentRunId: "agent-run-execution",
      taskId: lease.taskId,
      slotId: lease.slotId,
      projectId: "project-execution",
      loopRunId: "loop-run-1",
      loopNodeRunId: "node-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      leaseGeneration: 1,
      acceptedThroughSequence: 0,
      prompt: "Run the task",
      executionSnapshot: {
        version: 1,
        workerPoolId: "b".repeat(32),
        resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
        model: {
          provider: "codex",
          siteId: "d".repeat(32),
          routeId: "f".repeat(32),
          endpoint: "https://codex.example.com/v1",
          apiKeyReference: "e".repeat(32),
          model: "gpt-5.2-codex",
          reasoningEffort: "high",
        },
        resources: { gpu: false, unityBuild: false },
        deliveryPolicy: { requireGitDelivery: false },
        grants: [],
        logPolicy: { redactCredentials: true },
      },
      credentialRequirements: [],
      executionCredentials: { apiKey: "" },
    };
    await runtime.registerExecutionAssignment({
      taskId: lease.taskId,
      slotId: lease.slotId,
      assignment,
    });

    const key = await runtime.issueExecutionModelKey({ assignment });
    expect(key).toMatch(/^htmk_[A-Za-z0-9_-]{43}$/u);
    expect(runtime.database.queryOne(`
      SELECT site_id, route_id, provider, model, revoked_at
      FROM gateway_task_model_keys
    `)).toEqual({
      site_id: "d".repeat(32),
      route_id: "f".repeat(32),
      // 模型密钥按模型中继的 provider 命名保存（codex → openai），
      // 否则中继按 candidate.provider 匹配路由时找不到候选。
      provider: "openai",
      model: "gpt-5.2-codex",
      revoked_at: null,
    });
    expect(JSON.stringify(runtime.database.queryOne("SELECT * FROM gateway_task_model_keys"))).not.toContain(key);
    await runtime.workerSupervisor!.releaseTask({
      taskId: lease.taskId,
      fencingEpoch: 1,
      reason: "succeeded",
    });
    runtime.close();
  });

  it("persists a Worker result and flushes it to the signed platform endpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-report-runtime-"));
    paths.push(root);
    const registration = vi.fn(async () => ({
      nodeId: "b".repeat(32),
      companyId: "company-a",
      haGroupId: "a".repeat(32),
      installationId: "installation-1",
      role: "leader" as const,
      endpoint: "http://127.0.0.1:43180",
      lastSequence: 1,
    }));
    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      result: { accepted: 1, duplicates: 0, rejected: [] },
    }));
    const dataRoot = join(root, "worker-data");
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      platform: {
        apiBaseUrl: "https://platform.internal",
        companyId: "company-a",
        haGroupId: "a".repeat(32),
        role: "leader",
        endpoint: "http://127.0.0.1:43180",
        bindingToken: "htgw_fixture-binding-token",
        heartbeatIntervalMs: 60_000,
        fetch: fetchMock,
      },
      registration,
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot,
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    runtime.database.setMeta("platform.nodeId", "b".repeat(32));
    runtime.database.setMeta("platform.companyId", "company-a");
    runtime.database.setMeta("platform.lastSequence", "1");
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-report",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100132",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    const report = {
      kind: "result" as const,
      agentRunId: "agent-run-report",
      loopRunId: "loop-run-report",
      loopNodeRunId: "node-run-report",
      loopNodeAttemptId: "attempt-report",
      attemptNo: 1,
      leaseGeneration: 1,
      result: {
        outcome: "success" as const,
        output: { deliverable: "result.json" },
        artifactRefs: ["artifacts/result.json"],
        effectReceipts: [{ effectId: "effect-report" }],
      },
    };

    await runtime.reports.put({ taskId: lease.taskId, slotId: lease.slotId, report });
    await expect(runtime.flushExecutionReports()).resolves.toEqual({ sent: 1, failed: 0 });

    const eventRequest = fetchMock.mock.calls.at(-1) as unknown as [URL, RequestInit];
    expect(new URL(String(eventRequest[0])).pathname).toBe("/api/gateway/events");
    expect(JSON.parse(String(eventRequest[1].body))).toMatchObject({
      companyId: "company-a",
      events: [{
        type: "task.completed",
        taskId: lease.taskId,
        payload: { result: { artifactRefs: ["artifacts/result.json"] } },
      }],
    });
    expect(runtime.database.queryOne(`
      SELECT delivery_state FROM gateway_worker_execution_report_outbox
    `)).toEqual({ delivery_state: "delivered" });
    runtime.close();
  });

  it("revokes the short-lived Worker session when Kubernetes startup fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-session-start-failure-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
        runtime: {
          start: vi.fn(async () => { throw new Error("kubectl apply failed"); }),
          restart: vi.fn(async () => ({ runtimeId: "unused" })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    const lease = await runtime.workerSupervisor!.prepareTask({
      taskId: "task-a",
      haGroupId: "a".repeat(32),
      projectSlug: "humanthread",
      taskShortId: "HT100132",
      capabilities: ["command.execute"],
      fencingEpoch: 1,
    });
    const session = await runtime.issueWorkerSession({
      taskId: "task-a",
      attemptId: "attempt-a",
      projectId: "project-a",
      slotId: lease.slotId,
    });

    await expect(runtime.startWorker({
      taskId: "task-a",
      fencingEpoch: 1,
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
        token: session.token,
      },
    })).rejects.toThrow("kubectl apply failed");
    await expect(runtime.workerSessions.authenticate(`Bearer ${session.token}`)).resolves.toBeNull();
    runtime.close();
  });

  it("destroys the task Worker runtime when the reservation is released", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-release-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const destroy = vi.fn(async () => undefined);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy,
        },
      },
    });
    try {
      const lease = await runtime.workerSupervisor!.prepareTask({
        taskId: "task-a",
        haGroupId: "a".repeat(32),
        projectSlug: "humanthread",
        taskShortId: "HT100132",
        capabilities: ["command.execute"],
        fencingEpoch: 1,
      });
      const session = await runtime.issueWorkerSession({
        taskId: lease.taskId,
        attemptId: "attempt-a",
        projectId: "project-a",
        slotId: lease.slotId,
      });
      await runtime.startWorker({
        taskId: lease.taskId,
        fencingEpoch: 1,
        gatewaySession: { endpoint: "http://127.0.0.1:43180", token: session.token },
      });

      await runtime.workerSupervisor!.releaseTask({ taskId: lease.taskId, fencingEpoch: 1, reason: "succeeded" });

      expect(destroy).toHaveBeenCalledWith({ slotId: lease.slotId, runtimeId: `runtime-${lease.slotId}` });
      expect(runtime.workerSupervisor!.getSlot(lease.slotId)).toMatchObject({ currentTaskId: null, runtimeId: null });
    } finally {
      runtime.close();
    }
  });

  it("revokes the task credential binding and Worker session when the reservation is released", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-credential-release-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    try {
      const lease = await runtime.workerSupervisor!.prepareTask({
        taskId: "task-a",
        haGroupId: "a".repeat(32),
        projectSlug: "humanthread",
        taskShortId: "HT100134",
        capabilities: ["command.execute"],
        fencingEpoch: 1,
      });
      const session = await runtime.issueWorkerSession({
        taskId: lease.taskId,
        attemptId: "attempt-a",
        projectId: "project-a",
        slotId: lease.slotId,
      });
      await runtime.startWorker({
        taskId: lease.taskId,
        fencingEpoch: 1,
        gatewaySession: { endpoint: "http://127.0.0.1:43180", token: session.token },
      });

      await runtime.workerSupervisor!.releaseTask({ taskId: lease.taskId, fencingEpoch: 1, reason: "succeeded" });

      await expect(runtime.workerSessions.authenticate(`Bearer ${session.token}`)).resolves.toBeNull();
      await expect(runtime.credentials.request({
        workerSessionId: `task-session:${lease.taskId}:attempt-a`,
        attemptId: "attempt-a",
        taskId: lease.taskId,
        projectId: "project-a",
        slotId: lease.slotId,
        credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
      })).rejects.toMatchObject({ code: "credential_not_granted" });
      expect(runtime.database.queryOne(`
        SELECT revoked_at FROM gateway_task_credential_assignments
        WHERE worker_session_id = ?
      `, deriveGatewayPersistenceId("worker-session", `task-session:${lease.taskId}:attempt-a`)))
        .toMatchObject({ revoked_at: expect.any(String) });
    } finally {
      runtime.close();
    }
  });

  it("starts a task Worker with its short-lived gateway session", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-worker-start-session-"));
    paths.push(root);
    await seedWorkerImageSelection(root);
    const start = vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` }));
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      worker: {
        dataRoot: join(root, "worker-data"),
        residentSlots: 1,
        elasticLimit: 0,
        runtime: {
          start,
          restart: vi.fn(async ({ slotId }) => ({ runtimeId: `runtime-${slotId}` })),
          destroy: vi.fn(async () => undefined),
        },
      },
    });
    try {
      const lease = await runtime.workerSupervisor!.prepareTask({
        taskId: "task-a",
        haGroupId: "a".repeat(32),
        projectSlug: "humanthread",
        taskShortId: "HT100132",
        capabilities: ["command.execute"],
        fencingEpoch: 1,
      });
      const session = await runtime.issueWorkerSession({
        taskId: lease.taskId,
        attemptId: "attempt-a",
        projectId: "project-a",
        slotId: lease.slotId,
      });

      await runtime.startWorker({
        taskId: lease.taskId,
        fencingEpoch: 1,
        gatewaySession: { endpoint: "http://127.0.0.1:43180", token: session.token },
      });

      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        slotId: lease.slotId,
        taskPath: expect.stringContaining("/humanthread/HT100132"),
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
        gatewaySession: { endpoint: "http://127.0.0.1:43180", token: session.token },
      }));
    } finally {
      runtime.close();
    }
  });

  it("restores a hash-only worker session and its task credential binding after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-session-restart-"));
    paths.push(root);
    const first = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await first.registerCredentialAssignment({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    const token = first.workerSessions.issue({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    }, { ttlMs: 60_000 });
    expect(first.database.queryOne("SELECT token_hash FROM gateway_worker_sessions"))
      .not.toMatchObject({ token_hash: token });
    expect(first.database.queryOne("SELECT created_at, expires_at FROM gateway_worker_sessions"))
      .toMatchObject({ expires_at: expect.any(String) });
    first.close();

    const second = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await expect(second.workerSessions.authenticate(`Bearer ${token}`, second.credentials))
      .resolves.toMatchObject({ taskId: "task-a", attemptId: "attempt-a" });
    second.database.execute(
      "UPDATE gateway_worker_sessions SET expires_at = ? WHERE token_hash IS NOT NULL",
      "2000-01-01T00:00:00.000Z",
    );
    await expect(second.workerSessions.authenticate(`Bearer ${token}`, second.credentials))
      .resolves.toBeNull();
    second.close();
  });

  it("revokes the previous token when a worker session is rotated before restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-session-rotation-"));
    paths.push(root);
    const first = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await first.registerCredentialAssignment({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });
    const claims = {
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
    };
    const stale = first.workerSessions.issue(claims, { ttlMs: 60_000 });
    const current = first.workerSessions.issue(claims, { ttlMs: 60_000 });
    first.close();

    const second = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await expect(second.workerSessions.authenticate(`Bearer ${stale}`, second.credentials)).resolves.toBeNull();
    await expect(second.workerSessions.authenticate(`Bearer ${current}`, second.credentials))
      .resolves.toMatchObject({ taskId: "task-a" });
    second.close();
  });

  it("resolves plugin capability scope only from trusted assignment facts and rejects revoked credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-capability-runtime-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await runtime.vault.put({
      projectId: "project-a",
      name: "GIT_TOKEN",
      purpose: "git",
      plaintext: "fixture-vault-value",
      expectedVersion: null,
    });
    await runtime.registerCredentialAssignment({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginPackageId: "io.humanthread.fixture",
      pluginVersion: "1.0.0",
      pluginDigest: `sha256:${"b".repeat(64)}`,
      pluginNodeType: "fixture.work@1",
      pluginCredentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      credentialRequirements: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    });

    await expect(runtime.resolvePluginScope({
      workerSessionId: "session-a",
      taskId: "task-a",
      projectId: "project-a",
    })).resolves.toEqual({
      pluginId: "io.humanthread.fixture@1.0.0",
      taskId: "task-a",
      grantedCredentials: ["GIT_TOKEN"],
      declaredCredentials: ["GIT_TOKEN"],
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    await expect(runtime.resolvePluginScope({
      workerSessionId: "session-a",
      taskId: "task-b",
      projectId: "project-a",
    })).resolves.toBeNull();
    await runtime.vault.revoke({ projectId: "project-a", name: "GIT_TOKEN", version: 1 });
    await expect(runtime.credentials.request({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      credentials: [{ name: "GIT_TOKEN", purpose: "git", version: 1 }],
    })).rejects.toMatchObject({ code: "credential_unavailable" });
    runtime.close();
  });

  it("preserves every trusted credential purpose for a multi-slot plugin assignment", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-capability-multi-slot-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
    });
    await runtime.registerCredentialAssignment({
      workerSessionId: "session-a",
      attemptId: "attempt-a",
      taskId: "task-a",
      projectId: "project-a",
      slotId: "a".repeat(32),
      pluginPackageId: "io.humanthread.fixture",
      pluginVersion: "1.0.0",
      pluginDigest: `sha256:${"b".repeat(64)}`,
      pluginNodeType: "fixture.work@1",
      pluginCredentialScopes: [
        { name: "GIT_TOKEN", purpose: "git" },
        { name: "DB_PASSWORD", purpose: "database" },
      ],
      credentialRequirements: [
        { name: "GIT_TOKEN", purpose: "git", version: 1 },
        { name: "DB_PASSWORD", purpose: "database", version: 1 },
      ],
    });

    await expect(runtime.resolvePluginScope({
      workerSessionId: "session-a",
      taskId: "task-a",
      projectId: "project-a",
    })).resolves.toMatchObject({
      declaredCredentials: ["GIT_TOKEN", "DB_PASSWORD"],
      credentialScopes: [
        { name: "GIT_TOKEN", purpose: "git" },
        { name: "DB_PASSWORD", purpose: "database" },
      ],
    });
    runtime.close();
  });
});

describe("gateway runtime HA guard wiring", () => {
  it("fences worker session signing and credential writes without a current leader epoch", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-local-gateway-runtime-ha-"));
    paths.push(root);
    const assertLeader = vi.fn(async () => {
      throw Object.assign(new Error("旧主已被更高 epoch 取代"), { code: "gateway_fenced" });
    });
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-ha-1",
      companyId: "company-a",
      maintenance: async () => ({ mode: "normal" }),
      ha: {
        guard: { assertLeader },
        groupId: "a".repeat(32),
        currentEpoch: () => 3,
      },
    });
    try {
      await expect(runtime.issueWorkerSession({
        taskId: "task-1",
        attemptId: "attempt-1",
        projectId: "project-1",
        slotId: "slot-1",
      })).rejects.toMatchObject({ code: "gateway_fenced" });
      expect(assertLeader).toHaveBeenCalledWith({
        groupId: "a".repeat(32),
        epoch: 3,
        operation: "sign-session",
      });

      await expect(runtime.vault.put({
        projectId: "project-1",
        name: "GIT_TOKEN",
        purpose: "git",
        plaintext: "fixture-plaintext-value",
        expectedVersion: null,
      })).rejects.toMatchObject({ code: "gateway_fenced" });
      expect(assertLeader).toHaveBeenCalledWith({
        groupId: "a".repeat(32),
        epoch: 3,
        operation: "credential-write",
      });
    } finally {
      runtime.close();
    }
  });
});
