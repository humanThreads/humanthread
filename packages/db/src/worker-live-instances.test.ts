import { describe, expect, it, vi } from "vitest";

import { listLiveWorkerInstancesForProject } from "./worker-live-instances";

const NOW = new Date("2026-10-15T06:00:00.000Z");

function dependencies(options: { poolId?: string | null; sessions?: Array<Record<string, unknown>> } = {}) {
  return {
    db: {
      project: {
        findUnique: vi.fn(async () => ({ workerPoolId: options.poolId === undefined ? "pool_1" : options.poolId })),
      },
      workerPoolSession: {
        findMany: vi.fn(async () => (options.sessions ?? []) as never),
      },
    },
  };
}

describe("live worker instances for a project", () => {
  it("counts only sessions that are active, unrevoked, and unexpired", async () => {
    const deps = dependencies();
    await listLiveWorkerInstancesForProject({ projectId: "project_1", now: NOW }, deps);

    // 存活口径必须与平台其它地方一致：只有心跳还在的会话才算活着，
    // 否则一个已经停跳的 Worker 会永久挡住项目收尾。
    expect(deps.db.workerPoolSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        workerPoolId: "pool_1",
        status: "active",
        revokedAt: null,
        expiresAt: { gt: NOW },
      },
    }));
  });

  it("reports no live instances for a project without a pool", async () => {
    const deps = dependencies({ poolId: null });

    await expect(listLiveWorkerInstancesForProject({ projectId: "project_1", now: NOW }, deps)).resolves.toEqual([]);
    expect(deps.db.workerPoolSession.findMany).not.toHaveBeenCalled();
  });

  it("returns the instances that are still alive", async () => {
    const deps = dependencies({
      sessions: [{
        instanceId: "ht-ht-abc-1",
        workerPoolId: "pool_1",
        runtime: "kubernetes",
        lastSeenAt: NOW,
        expiresAt: new Date(NOW.getTime() + 900_000),
      }],
    });

    await expect(listLiveWorkerInstancesForProject({ projectId: "project_1", now: NOW }, deps)).resolves.toEqual([
      expect.objectContaining({ instanceId: "ht-ht-abc-1", poolId: "pool_1", runtime: "kubernetes" }),
    ]);
  });
});
