import { describe, expect, it, vi } from "vitest";
import { DATABASE_ROUTES, getDatabaseRoute, withDatabaseRoute, type DatabaseRoute } from "./query-context";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe("固定路由数据库上下文", () => {
  it("重复加载的独立模块实例共享ALS，模拟源码与dist同时导入", async () => {
    vi.resetModules();
    const source = await import("./query-context");
    vi.resetModules();
    const built = await import("./query-context");
    expect(source.withDatabaseRoute).not.toBe(built.withDatabaseRoute);
    await source.withDatabaseRoute("page:/projects", async () => {
      await Promise.resolve();
      expect(built.getDatabaseRoute()).toBe("page:/projects");
      expect(built.withDatabaseRoute("page:/tasks", source.getDatabaseRoute)).toBe("page:/tasks");
      expect(source.getDatabaseRoute()).toBe("page:/projects");
    });
    expect(source.getDatabaseRoute()).toBe("background");
    expect(built.getDatabaseRoute()).toBe("background");
  });

  it("并发异步链互相隔离且无上下文默认后台", async () => {
    const first = deferred(); const second = deferred();
    const a = withDatabaseRoute("page:/projects", async () => {
      await first.promise;
      expect(getDatabaseRoute()).toBe("page:/projects");
      second.release();
      await Promise.resolve();
      return getDatabaseRoute();
    });
    const b = withDatabaseRoute("page:/tasks", async () => {
      first.release();
      await second.promise;
      return getDatabaseRoute();
    });
    expect(getDatabaseRoute()).toBe("background");
    expect(await Promise.all([a, b])).toEqual(["page:/projects", "page:/tasks"]);
    expect(getDatabaseRoute()).toBe("background");
  });

  it("嵌套及同步异步异常恢复父上下文，显式后台可脱离请求", async () => {
    await withDatabaseRoute("page:/documents", async () => {
      expect(withDatabaseRoute("background", () => getDatabaseRoute())).toBe("background");
      expect(() => withDatabaseRoute("page:/dashboard", () => { throw new Error("同步失败"); })).toThrow("同步失败");
      await expect(withDatabaseRoute("page:/tasks/[taskId]", async () => { throw new Error("异步失败"); })).rejects.toThrow("异步失败");
      expect(getDatabaseRoute()).toBe("page:/documents");
    });
    expect(getDatabaseRoute()).toBe("background");
  });

  it("固定模板均可用，未知URL及用户标识仅降级后台", () => {
    expect(DATABASE_ROUTES).toContain("GET /api/tasks/[taskId]/collections/[collection]");
    for (const route of DATABASE_ROUTES) expect(withDatabaseRoute(route, getDatabaseRoute)).toBe(route);
    for (const value of ["GET /api/tasks/user_123?token=secret", "https://host/projects/secret", "__proto__", "toString"]) {
      expect(withDatabaseRoute(value as DatabaseRoute, getDatabaseRoute)).toBe("background");
    }
    expect(withDatabaseRoute("page:/projects", () => 7)).toBe(7);
  });
});
