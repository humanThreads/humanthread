import { describe, expect, it, vi } from "vitest";
import { createQueryObserver } from "./query-observability";
import { withDatabaseRoute, type DatabaseRoute } from "./query-context";

describe("数据库调用脱敏观测", () => {
  it("源码与dist模拟实例共享默认observer和上下文但工厂保持独立", async () => {
    vi.resetModules();
    const source = await import("./query-observability");
    const sourceContext = await import("./query-context");
    vi.resetModules();
    const built = await import("./query-observability");
    const builtContext = await import("./query-context");
    expect(source.createQueryObserver).not.toBe(built.createQueryObserver);
    expect(sourceContext.withDatabaseRoute).not.toBe(builtContext.withDatabaseRoute);
    expect(source.databaseQueryObserver).toBe(built.databaseQueryObserver);
    const before = built.databaseQueryObserver.snapshot().find((row) => row.model === "Task" && row.operation === "count")?.count ?? 0;
    const routeBefore = built.databaseQueryObserver.routeSnapshot().find((row) => row.route === "page:/tasks" && row.model === "Task" && row.operation === "count")?.count ?? 0;
    await builtContext.withDatabaseRoute("page:/tasks", () => source.databaseQueryObserver.measure("Task", "count", async () => 1));
    expect(built.databaseQueryObserver.snapshot().find((row) => row.model === "Task" && row.operation === "count")?.count).toBe(before + 1);
    expect(built.databaseQueryObserver.routeSnapshot().find((row) => row.route === "page:/tasks" && row.model === "Task" && row.operation === "count")?.count).toBe(routeBefore + 1);
    const a = source.createQueryObserver(); const b = built.createQueryObserver();
    await a.measure("Task", "count", async () => 1);
    expect(a.snapshot()).toHaveLength(1);
    expect(b.snapshot()).toEqual([]);
  });

  it("交错完成的并发查询按启动上下文归属，嵌套查询不改父调用标签", async () => {
    const observer = createQueryObserver({ now: () => 0 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = withDatabaseRoute("page:/projects", () => observer.measure("Project", "findMany", async () => {
      await gate;
      await withDatabaseRoute("page:/documents", () => observer.measure("Document", "findMany", async () => null));
    }));
    const second = withDatabaseRoute("page:/tasks", () => observer.measure("Task", "findUnique", async () => {
      release(); await Promise.resolve();
    }));
    await Promise.all([first, second]);
    expect(observer.routeSnapshot().map(({ route, model }) => [route, model])).toEqual(expect.arrayContaining([
      ["page:/projects", "Project"], ["page:/documents", "Document"], ["page:/tasks", "Task"],
    ]));
    expect(observer.routeSnapshot()).toHaveLength(3);
  });

  it("路由指标分组但原snapshot仍按模型操作合并且副本隔离", async () => {
    const emit = vi.fn(); let time = 0;
    const observer = createQueryObserver({ now: () => time, slowQueryMs: 0, emit });
    await withDatabaseRoute("page:/tasks", () => observer.measure("Task", "findMany", async () => { time += 10; return 1; }));
    const error = new Error("private-user-secret");
    await expect(withDatabaseRoute("page:/projects", () => observer.measure("Task", "findMany", async () => { time += 50; throw error; }))).rejects.toBe(error);
    await observer.measure("Task", "findMany", async () => { time += 100; });
    expect(observer.snapshot()).toEqual([{ model: "Task", operation: "findMany", count: 3, failed: 1, totalMs: 160, maxMs: 100, buckets: [1, 2, 3, 3, 3, 3] }]);
    expect(observer.routeSnapshot()).toEqual([
      { route: "page:/tasks", model: "Task", operation: "findMany", count: 1, failed: 0, totalMs: 10, maxMs: 10, buckets: [1, 1, 1, 1, 1, 1] },
      { route: "page:/projects", model: "Task", operation: "findMany", count: 1, failed: 1, totalMs: 50, maxMs: 50, buckets: [0, 1, 1, 1, 1, 1] },
      { route: "background", model: "Task", operation: "findMany", count: 1, failed: 0, totalMs: 100, maxMs: 100, buckets: [0, 0, 1, 1, 1, 1] },
    ]);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ route: "page:/tasks" });
    expect(emit.mock.calls[1]?.[0]).toMatchObject({ route: "page:/projects", outcome: "failure" });
    expect(emit.mock.calls[2]?.[0]).not.toHaveProperty("route");
    const copy = observer.routeSnapshot(); copy[0]!.buckets[0] = 999; copy[0]!.count = 999;
    expect(observer.routeSnapshot()[0]?.count).toBe(1);
    expect(observer.routeSnapshot()[0]?.buckets[0]).toBe(1);
    expect(JSON.stringify([observer.snapshot(), observer.routeSnapshot(), emit.mock.calls])).not.toContain(error.message);
  });

  it("未知含敏感值的路由不会扩大标签基数，显式后台不输出route", async () => {
    const emit = vi.fn(); const observer = createQueryObserver({ now: () => 0, slowQueryMs: 0, emit });
    for (let index = 0; index < 100; index++) {
      await withDatabaseRoute(`GET /api/tasks/private_${index}?token=secret` as DatabaseRoute,
        () => observer.measure("Task", "findUnique", async () => null));
    }
    await withDatabaseRoute("page:/tasks", () => withDatabaseRoute("background",
      () => observer.measure("Task", "findUnique", async () => null)));
    expect(observer.routeSnapshot()).toHaveLength(1);
    expect(observer.routeSnapshot()[0]).toMatchObject({ route: "background", count: 101 });
    expect(emit.mock.calls.every(([observation]) => !("route" in observation))).toBe(true);
    expect(JSON.stringify(observer.routeSnapshot())).not.toMatch(/private_|token|secret/u);
  });

  it("聚合成功和失败耗时但不记录参数或异常内容", async () => {
    let time = 0;
    const emit = vi.fn();
    const observer = createQueryObserver({ now: () => time, slowQueryMs: 50, emit });
    await expect(observer.measure("Task", "findMany", async () => { time = 75; return [1]; })).resolves.toEqual([1]);
    const error = new Error("敏感参数不得输出");
    await expect(observer.measure("Task", "findMany", async () => { time = 175; throw error; })).rejects.toBe(error);
    expect(observer.snapshot()).toEqual([{ model: "Task", operation: "findMany", count: 2, failed: 1, totalMs: 175, maxMs: 100, buckets: [0, 0, 2, 2, 2, 2] }]);
    expect(emit.mock.calls).toEqual([
      [{ model: "Task", operation: "findMany", durationMs: 75, outcome: "success" }],
      [{ model: "Task", operation: "findMany", durationMs: 100, outcome: "failure" }],
    ]);
    expect(JSON.stringify(emit.mock.calls)).not.toContain(error.message);
  });

  it("快速调用不输出日志，日志接收器异常不影响业务", async () => {
    const emit = vi.fn(() => { throw new Error("接收失败"); });
    const observer = createQueryObserver({ now: () => 0, slowQueryMs: 0, emit });
    await expect(observer.measure("User", "findUnique", async () => "ok")).resolves.toBe("ok");
    expect(observer.snapshot()[0]?.count).toBe(1);
    const quiet = vi.fn();
    await createQueryObserver({ now: () => 0, slowQueryMs: 100, emit: quiet }).measure("User", "findUnique", async () => null);
    expect(quiet).not.toHaveBeenCalled();
  });
});
