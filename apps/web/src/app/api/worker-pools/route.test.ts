import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));
vi.mock("@humanthread/db", () => ({
  createWorkerPool: vi.fn(),
  listWorkerPools: vi.fn(),
}));

describe("/api/worker-pools", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({
      userId: "user_owner",
      authKind: "web_session",
      webSessionId: "a".repeat(32),
    });
  });

  it("lists only Worker pools belonging to the signed-in user", async () => {
    const { listWorkerPools } = await import("@humanthread/db");
    vi.mocked(listWorkerPools).mockResolvedValue([]);

    const response = await GET(new Request("http://localhost/api/worker-pools"));

    expect(response.status).toBe(200);
    expect(listWorkerPools).toHaveBeenCalledWith({
      actorUserId: "user_owner",
      scope: { ownerType: "personal", ownerUserId: "user_owner", companyId: null },
    });
    await expect(response.json()).resolves.toEqual({ pools: [] });
  });

  it("retires legacy Worker Pool creation without creating a bootstrap token", async () => {
    const { createWorkerPool } = await import("@humanthread/db");

    const response = await POST(new Request("http://localhost/api/worker-pools", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "disaster-gpu",
        maxConcurrentRuns: 2,
        configuration: { gpuConcurrency: 1 },
      }),
    }));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      code: "legacy_worker_path_retired",
      error: "Worker 创建与部署已下线，请在公司管理的执行网关中管理 Worker。",
      repairRoute: "/companies",
    });
    expect(createWorkerPool).not.toHaveBeenCalled();
  });
});
