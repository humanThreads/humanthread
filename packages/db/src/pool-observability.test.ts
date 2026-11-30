import { describe, expect, it, vi } from "vitest";
import { createPoolObserver } from "./pool-observability";

function pool(active = 2, idle = 3, queued = 4) {
  return {
    activeConnections: vi.fn(() => active), idleConnections: vi.fn(() => idle),
    totalConnections: vi.fn(() => active + idle), taskQueueSize: vi.fn(() => queued),
    query: vi.fn(), getConnection: vi.fn(), end: vi.fn(),
  };
}

describe("真实连接池脱敏采样", () => {
  it("模块重新加载后共享进程observer，独立工厂仍彼此隔离", async () => {
    const first = await import("./pool-observability");
    const remove = first.databasePoolObserver.register(pool(7, 2, 1));
    try {
      vi.resetModules();
      const second = await import("./pool-observability");
      expect(second.databasePoolObserver).toBe(first.databasePoolObserver);
      expect(second.databasePoolObserver.snapshot()).toEqual({ state: "ready", poolCount: 1, active: 7, idle: 2, total: 9, queued: 1 });
      const localFirst = first.createPoolObserver();
      const localSecond = second.createPoolObserver();
      expect(localFirst).not.toBe(localSecond);
      const removeLocal = localFirst.register(pool());
      expect(localSecond.snapshot()).toEqual({ state: "uninitialized", poolCount: 0 });
      expect(second.databasePoolObserver.snapshot()).toMatchObject({ active: 7, poolCount: 1 });
      removeLocal();
    } finally {
      remove();
      vi.resetModules();
    }
    expect((await import("./pool-observability")).databasePoolObserver.snapshot()).toEqual({ state: "uninitialized", poolCount: 0 });
  });
  it("未注册不伪报零，采样动态读取公开内存方法而不操作连接", () => {
    const observer = createPoolObserver();
    expect(observer.snapshot()).toEqual({ state: "uninitialized", poolCount: 0 });
    const driver = pool();
    observer.register(driver);
    expect(observer.snapshot()).toEqual({ state: "ready", poolCount: 1, active: 2, idle: 3, total: 5, queued: 4 });
    driver.activeConnections.mockReturnValue(6);
    driver.totalConnections.mockReturnValue(9);
    expect(observer.snapshot()).toMatchObject({ active: 6, total: 9 });
    expect(driver.query).not.toHaveBeenCalled();
    expect(driver.getConnection).not.toHaveBeenCalled();
    expect(driver.end).not.toHaveBeenCalled();
  });

  it("恢复期间聚合新旧池，按注册身份注销且注销幂等", () => {
    const observer = createPoolObserver();
    const removeOld = observer.register(pool(1, 2, 3));
    const removeNew = observer.register(pool(4, 5, 6));
    expect(observer.snapshot()).toEqual({ state: "ready", poolCount: 2, active: 5, idle: 7, total: 12, queued: 9 });
    removeOld(); removeOld();
    expect(observer.snapshot()).toEqual({ state: "ready", poolCount: 1, active: 4, idle: 5, total: 9, queued: 6 });
    removeNew();
    expect(observer.snapshot()).toEqual({ state: "uninitialized", poolCount: 0 });
  });

  it("任一池读取失败或不支持时不输出部分和或敏感异常", () => {
    const observer = createPoolObserver();
    observer.register(pool());
    const driver = pool();
    driver.activeConnections.mockImplementation(() => { throw new Error("敏感连接参数"); });
    const remove = observer.register(driver);
    expect(observer.snapshot()).toEqual({ state: "unavailable", poolCount: 2 });
    expect(JSON.stringify(observer.snapshot())).not.toContain("敏感");
    remove();
    observer.register({});
    expect(observer.snapshot()).toEqual({ state: "unavailable", poolCount: 2 });
  });

  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("非法计数%s不伪报为零", (value) => {
    const observer = createPoolObserver();
    const driver = pool(); driver.taskQueueSize.mockReturnValue(value);
    observer.register(driver);
    expect(observer.snapshot()).toEqual({ state: "unavailable", poolCount: 1 });
  });

  it("缺失方法与抛错getter不影响业务，求和溢出也不可用", () => {
    const observer = createPoolObserver();
    observer.register({ get activeConnections() { throw new Error("敏感"); } });
    expect(observer.snapshot()).toEqual({ state: "unavailable", poolCount: 1 });
    const overflow = createPoolObserver();
    overflow.register(pool(Number.MAX_SAFE_INTEGER, 0, 0)); overflow.register(pool(1, 0, 0));
    expect(overflow.snapshot()).toEqual({ state: "unavailable", poolCount: 2 });
  });
});
