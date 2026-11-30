import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, renderMetrics } from "./route";

vi.mock("@humanthread/db", () => ({
  databaseQueryObserver: { snapshot: vi.fn(() => []), routeSnapshot: vi.fn(() => []) },
  databasePoolObserver: { snapshot: vi.fn(() => ({ state: "ready", poolCount: 2, active: 3, idle: 4, total: 7, queued: 5 })) },
  prisma: {
    workerPool: { findMany: vi.fn() },
    agentRun: { count: vi.fn() },
  },
}));

describe("renderMetrics", () => {
  it("独立导出固定路由直方图且不改变模型总指标", () => {
    const body = renderMetrics({ pools: [], routeQueries: [{ route: "page:/tasks", model: "Task", operation: "findMany", count: 2, failed: 1, totalMs: 175, maxMs: 100, buckets: [0, 0, 2, 2, 2, 2] }] });
    expect(body).toContain('humanthread_db_route_operation_duration_seconds_bucket{route="page:/tasks",model="Task",operation="findMany",le="0.1"} 2');
    expect(body).toContain('humanthread_db_route_operation_duration_seconds_sum{route="page:/tasks",model="Task",operation="findMany"} 0.175');
    expect(body).toContain('humanthread_db_route_operation_failures_total{route="page:/tasks",model="Task",operation="findMany"} 1');
    expect(body).not.toContain('humanthread_db_operation_duration_seconds_count{');
  });
  it("导出真实进程连接池gauge，不增加连接配置或池对象标签", () => {
    const body = renderMetrics({ pools: [], databasePool: { state: "ready", poolCount: 2, active: 3, idle: 4, total: 7, queued: 5 } });
    for (const [name, count] of [["active_connections", 3], ["idle_connections", 4], ["total_connections", 7], ["queued_requests", 5], ["observed_pools", 2], ["available", 1]]) {
      expect(body).toContain(`# TYPE humanthread_db_pool_${name} gauge`);
      expect(body).toContain(`humanthread_db_pool_${name} ${count}\n`);
    }
    expect(body).not.toContain("host="); expect(body).not.toContain("user=");
  });

  it.each(["uninitialized", "unavailable"] as const)("%s明确不可用，不伪造零或部分池计数", (state) => {
    const body = renderMetrics({ pools: [], databasePool: { state, poolCount: state === "uninitialized" ? 0 : 2 } });
    expect(body).toContain("humanthread_db_pool_available 0\n");
    expect(body).not.toMatch(/^humanthread_db_pool_active_connections /m);
    expect(body).not.toMatch(/^humanthread_db_pool_idle_connections /m);
    expect(body).not.toMatch(/^humanthread_db_pool_total_connections /m);
    expect(body).not.toMatch(/^humanthread_db_pool_queued_requests /m);
  });
  it("输出模型操作级耗时直方图，不包含SQL和参数", () => {
    const body = renderMetrics({ pools: [], queries: [{ model: "Task", operation: "findMany", count: 2, failed: 1, totalMs: 175, maxMs: 100, buckets: [0, 0, 2, 2, 2, 2] }] });
    expect(body).toContain('humanthread_db_operation_duration_seconds_bucket{model="Task",operation="findMany",le="0.1"} 2');
    expect(body).toContain('humanthread_db_operation_duration_seconds_sum{model="Task",operation="findMany"} 0.175');
    expect(body).toContain('humanthread_db_operation_failures_total{model="Task",operation="findMany"} 1');
    expect(body).not.toContain("SELECT");
  });
  it("exposes queue depth per pool in Prometheus text format", () => {
    const body = renderMetrics({
      pools: [
        { id: "pool-filmcraft", displayName: "filmcraft", pendingTasks: 3 },
        { id: "pool-standard", displayName: "standard-linux", pendingTasks: 0 },
      ],
    });

    expect(body).toContain("# TYPE humanthread_pending_tasks gauge");
    expect(body).toContain('humanthread_pending_tasks{pool="filmcraft",pool_id="pool-filmcraft"} 3');
    expect(body).toContain('humanthread_pending_tasks{pool="standard-linux",pool_id="pool-standard"} 0');
  });

  it("escapes label values so a stray quote cannot corrupt the exposition", () => {
    const body = renderMetrics({ pools: [{ id: "p1", displayName: "a\"b\\c", pendingTasks: 1 }] });
    expect(body).toContain('pool="a\\"b\\\\c"');
  });
});

describe("GET /api/metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("counts queued tasks inside each pool's own project scope", async () => {
    vi.stubEnv("HUMANTHREAD_METRICS_TOKEN", "test-token");
    const { prisma } = await import("@humanthread/db");
    vi.mocked(prisma.workerPool.findMany).mockResolvedValue([
      { id: "p1", displayName: "filmcraft", ownerType: "company", ownerUserId: null, companyId: "c1" },
    ] as never);
    vi.mocked(prisma.agentRun.count).mockResolvedValue(2 as never);

    const response = await GET(new Request("http://localhost/api/metrics", { headers: { authorization: "Bearer test-token" } }));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toContain("humanthread_db_pool_active_connections 3\n");
    const { databasePoolObserver } = await import("@humanthread/db");
    expect(databasePoolObserver.snapshot).toHaveBeenCalledTimes(1);
    const { databaseQueryObserver } = await import("@humanthread/db");
    expect(databaseQueryObserver.routeSnapshot).toHaveBeenCalledTimes(1);
    expect(body).toContain('pool="filmcraft"');
    expect(body).toContain("} 2");
    // The count must be scoped to the pool's owner, matching the claim query.
    expect(vi.mocked(prisma.agentRun.count)).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: "queued",
        workerId: null,
        linuxWorkerPoolSessionId: null,
        project: { is: { ownerType: "company", ownerUserId: null, companyId: "c1" } },
      }),
    });
  });

  it("hides the route entirely while no token is provisioned", async () => {
    vi.stubEnv("HUMANTHREAD_METRICS_TOKEN", "");
    const { prisma } = await import("@humanthread/db");

    const response = await GET(new Request("http://localhost/api/metrics"));

    expect(response.status).toBe(404);
    expect(vi.mocked(prisma.workerPool.findMany)).not.toHaveBeenCalled();
    const { databasePoolObserver } = await import("@humanthread/db");
    expect(databasePoolObserver.snapshot).not.toHaveBeenCalled();
  });

  it("rejects a missing or wrong bearer token", async () => {
    vi.stubEnv("HUMANTHREAD_METRICS_TOKEN", "test-token");
    const { prisma } = await import("@humanthread/db");

    const missing = await GET(new Request("http://localhost/api/metrics"));
    const wrong = await GET(new Request("http://localhost/api/metrics", { headers: { authorization: "Bearer other" } }));

    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(vi.mocked(prisma.workerPool.findMany)).not.toHaveBeenCalled();
    const { databasePoolObserver } = await import("@humanthread/db");
    expect(databasePoolObserver.snapshot).not.toHaveBeenCalled();
  });
});
