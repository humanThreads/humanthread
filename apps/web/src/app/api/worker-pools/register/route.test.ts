import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "./route";

const PROCESS_EPOCH = "0123456789abcdef0123456789abcdef";
const PREVIOUS_PROCESS_EPOCH = "fedcba9876543210fedcba9876543210";

vi.mock("@humanthread/db", () => ({
  authenticateWorkerPoolBootstrapToken: vi.fn(),
  createWorkerPoolSession: vi.fn(),
  supersedeWorkerProcessRuns: vi.fn(),
  WORKER_POOL_SESSION_DURATION_MS: 15 * 60 * 1_000,
}));

const activePool = {
  id: "a".repeat(32), ownerType: "personal" as const, ownerUserId: "user_owner", companyId: null, displayName: "disaster-gpu",
  status: "active" as const, maxConcurrentRuns: 2, health: "offline" as const, capacity: 0, currentRuns: 0, runtime: "docker" as const,
  taskGroupName: null, aliveInstanceCount: 0, instances: [], configuration: {}, tokenVersion: 1,
  lastSeenAt: null, revokedAt: null, createdAt: "2026-08-23T08:00:00.000Z", updatedAt: "2026-08-23T08:00:00.000Z",
};

async function requestBodyOf(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe("POST /api/worker-pools/register", () => {
  beforeEach(() => vi.clearAllMocks());

  it("exchanges a valid pool bootstrap token for an expiring instance session", async () => {
    const { authenticateWorkerPoolBootstrapToken, createWorkerPoolSession } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue({
      id: "a".repeat(32),
      ownerType: "personal",
      ownerUserId: "user_owner",
      companyId: null,
      displayName: "disaster-gpu",
      status: "active",
      maxConcurrentRuns: 2,
      health: "offline",
      capacity: 0,
      currentRuns: 0,
      runtime: "docker",
      taskGroupName: null,
      aliveInstanceCount: 0,
      instances: [],
      configuration: { gpu: true },
      tokenVersion: 1,
      lastSeenAt: null,
      revokedAt: null,
      createdAt: "2026-08-23T08:00:00.000Z",
      updatedAt: "2026-08-23T08:00:00.000Z",
    });
    vi.mocked(createWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: new Date("2026-08-23T09:00:00.000Z"),
      previousProcessEpoch: null,
    });

    const pluginCapabilities = [{
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"d".repeat(64)}`,
      nodeType: "io.humanthread.examples.video.trim@1",
      protocolVersion: 1,
      isolation: [{ engine: "linux_netns", network: "none", healthy: true }],
      healthy: true,
    }];
    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-pool-token": "htwp_bootstrap_value",
      },
      body: JSON.stringify({
        instanceId: "disaster-worker-1",
        poolName: "disaster-gpu",
        runtime: "kubernetes",
        taskGroupName: "ht-agnet",
        capabilities: { gpu: true, unity: true },
        pluginCapabilities,
        resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
        assetKinds: ["text", "image", "video"],
        secretScopes: ["project", "company"],
        networkPolicies: [{
          engine: "linux_netns",
          network: "allowlisted",
          targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
        }],
        requestedConcurrency: 2,
        processEpoch: PROCESS_EPOCH,
        codexProfile: "standard-verified",
        codexVersion: "0.160.0",
      }),
    }));

    expect(response.status).toBe(200);
    expect(authenticateWorkerPoolBootstrapToken).toHaveBeenCalledWith(expect.objectContaining({
      token: "htwp_bootstrap_value",
    }));
    expect(createWorkerPoolSession).toHaveBeenCalledWith(expect.objectContaining({
      poolId: "a".repeat(32),
      instanceId: "disaster-worker-1",
      poolName: "disaster-gpu",
      runtime: "kubernetes",
      taskGroupName: "ht-agnet",
      requestedConcurrency: 2,
      processEpoch: PROCESS_EPOCH,
      capabilities: {
        gpu: true,
        unity: true,
        pluginCapabilities,
        assetKinds: ["image", "text", "video"],
        secretScopes: ["company", "project"],
      },
      resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
      networkPolicies: [{
        engine: "linux_netns",
        network: "allowlisted",
        targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
      }],
      // 版本问题的排查入口：会话表要能直接看出这台 Worker 用哪个 Codex。
      codexProfile: "standard-verified",
      codexVersion: "0.160.0",
    }));
    await expect(response.json()).resolves.toEqual({
      poolId: "a".repeat(32),
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: "2026-08-23T09:00:00.000Z",
    });
  });

  it("rejects a deployment label that does not match the token-owned pool", async () => {
    const { authenticateWorkerPoolBootstrapToken, createWorkerPoolSession } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue({
      id: "a".repeat(32), ownerType: "personal", ownerUserId: "user_owner", companyId: null, displayName: "standard-linux", status: "active",
      maxConcurrentRuns: 2, health: "offline", capacity: 0, currentRuns: 0, runtime: "docker", taskGroupName: null, aliveInstanceCount: 0, configuration: {}, tokenVersion: 1,
      instances: [],
      lastSeenAt: null, revokedAt: null, createdAt: "2026-08-23T08:00:00.000Z", updatedAt: "2026-08-23T08:00:00.000Z",
    });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-pool-token": "htwp_bootstrap_value" },
      body: JSON.stringify({ instanceId: "disaster-worker-1", poolName: "disaster-gpu", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH }),
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "worker_pool_configuration_required" });
    expect(createWorkerPoolSession).not.toHaveBeenCalled();
  });

  it("rejects a registration that omits the worker process generation", async () => {
    const { authenticateWorkerPoolBootstrapToken, createWorkerPoolSession } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue({
      id: "a".repeat(32), ownerType: "personal", ownerUserId: "user_owner", companyId: null, displayName: "disaster-gpu", status: "active",
      maxConcurrentRuns: 2, health: "offline", capacity: 0, currentRuns: 0, runtime: "docker", taskGroupName: null, aliveInstanceCount: 0, configuration: {}, tokenVersion: 1,
      instances: [],
      lastSeenAt: null, revokedAt: null, createdAt: "2026-08-23T08:00:00.000Z", updatedAt: "2026-08-23T08:00:00.000Z",
    });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-pool-token": "htwp_bootstrap_value" },
      body: JSON.stringify({ instanceId: "disaster-worker-1", poolName: "disaster-gpu", capabilities: {}, requestedConcurrency: 1 }),
    }));

    expect(response.status).toBe(400);
    expect(createWorkerPoolSession).not.toHaveBeenCalled();
  });

  it("forwards the worker process generation into the session", async () => {
    const { authenticateWorkerPoolBootstrapToken, createWorkerPoolSession } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue({
      id: "a".repeat(32), ownerType: "personal", ownerUserId: "user_owner", companyId: null, displayName: "disaster-gpu", status: "active",
      maxConcurrentRuns: 2, health: "offline", capacity: 0, currentRuns: 0, runtime: "docker", taskGroupName: null, aliveInstanceCount: 0, configuration: {}, tokenVersion: 1,
      instances: [],
      lastSeenAt: null, revokedAt: null, createdAt: "2026-08-23T08:00:00.000Z", updatedAt: "2026-08-23T08:00:00.000Z",
    });
    vi.mocked(createWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: new Date("2026-08-23T09:00:00.000Z"),
      previousProcessEpoch: null,
    });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-worker-pool-token": "htwp_bootstrap_value" },
      body: JSON.stringify({ instanceId: "disaster-worker-1", poolName: "disaster-gpu", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH }),
    }));

    expect(response.status).toBe(200);
    expect(createWorkerPoolSession).toHaveBeenCalledWith(expect.objectContaining({ processEpoch: PROCESS_EPOCH }));
  });

  it("supersedes the replaced process generation after an instance re-registers", async () => {
    const {
      authenticateWorkerPoolBootstrapToken,
      createWorkerPoolSession,
      supersedeWorkerProcessRuns,
    } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue(activePool);
    vi.mocked(createWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: new Date("2026-08-23T09:00:00.000Z"),
      previousProcessEpoch: PREVIOUS_PROCESS_EPOCH,
    });
    vi.mocked(supersedeWorkerProcessRuns).mockResolvedValue({ superseded: 1 });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-pool-token": "htwp_bootstrap_value",
      },
      body: JSON.stringify({
        instanceId: "disaster-worker-1",
        poolName: "disaster-gpu",
        capabilities: {},
        requestedConcurrency: 1,
        processEpoch: PROCESS_EPOCH,
      }),
    }));

    // 注册响应必须先回到 Worker：收敛旧世代的在途 run 属于后台工作。
    expect(response.status).toBe(200);
    expect(supersedeWorkerProcessRuns).toHaveBeenCalledWith({
      workerPoolId: "a".repeat(32),
      instanceId: "disaster-worker-1",
      previousProcessEpoch: PREVIOUS_PROCESS_EPOCH,
      occurredAt: expect.any(Date),
    });
    expect(requestBodyOf(response)).resolves.toMatchObject({ sessionId: "b".repeat(32) });
  });

  it("does not supersede when the instance keeps the same process generation", async () => {
    const {
      authenticateWorkerPoolBootstrapToken,
      createWorkerPoolSession,
      supersedeWorkerProcessRuns,
    } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue(activePool);
    vi.mocked(createWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: new Date("2026-08-23T09:00:00.000Z"),
      previousProcessEpoch: PROCESS_EPOCH,
    });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-pool-token": "htwp_bootstrap_value",
      },
      body: JSON.stringify({
        instanceId: "disaster-worker-1",
        poolName: "disaster-gpu",
        capabilities: {},
        requestedConcurrency: 1,
        processEpoch: PROCESS_EPOCH,
      }),
    }));

    expect(response.status).toBe(200);
    expect(supersedeWorkerProcessRuns).not.toHaveBeenCalled();
  });

  it("does not supersede on the first registration of an instance", async () => {
    const {
      authenticateWorkerPoolBootstrapToken,
      createWorkerPoolSession,
      supersedeWorkerProcessRuns,
    } = await import("@humanthread/db");
    vi.mocked(authenticateWorkerPoolBootstrapToken).mockResolvedValue(activePool);
    vi.mocked(createWorkerPoolSession).mockResolvedValue({
      sessionId: "b".repeat(32),
      sessionToken: "htwps_session_value",
      expiresAt: new Date("2026-08-23T09:00:00.000Z"),
      previousProcessEpoch: null,
    });

    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-worker-pool-token": "htwp_bootstrap_value",
      },
      body: JSON.stringify({
        instanceId: "disaster-worker-1",
        poolName: "disaster-gpu",
        capabilities: {},
        requestedConcurrency: 1,
        processEpoch: PROCESS_EPOCH,
      }),
    }));

    expect(response.status).toBe(200);
    expect(supersedeWorkerProcessRuns).not.toHaveBeenCalled();
  });

  it("rejects a registration without a pool token before looking up a pool", async () => {
    const { authenticateWorkerPoolBootstrapToken } = await import("@humanthread/db");
    const response = await POST(new Request("http://localhost/api/worker-pools/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instanceId: "disaster-worker-1",
        capabilities: { gpu: true },
        requestedConcurrency: 1,
      }),
    }));

    expect(response.status).toBe(401);
    expect(authenticateWorkerPoolBootstrapToken).not.toHaveBeenCalled();
  });
});
