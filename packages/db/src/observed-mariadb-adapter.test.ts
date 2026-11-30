import { describe, expect, it, vi } from "vitest";
import { createPoolObserver } from "./pool-observability";
import { observeMariaDbAdapterFactory } from "./observed-mariadb-adapter";

function fakeAdapter(active: number) {
  const driver = {
    activeConnections: () => active, idleConnections: () => 0,
    totalConnections: () => active, taskQueueSize: () => 0,
    query: vi.fn(), end: vi.fn(),
  };
  return {
    driver,
    underlyingDriver() { return this.driver; },
    dispose: vi.fn(async function (this: { driver: typeof driver }) { this.driver.end(); }),
    queryRaw: vi.fn(function (this: { driver: typeof driver }) { return this.driver.query(); }),
  };
}

function factory<T>(connect: () => Promise<T>) {
  return { provider: "mysql" as const, adapterName: "fake-mariadb", connect: vi.fn(connect) };
}

describe("MariaDB适配器连接池生命周期观测", () => {
  it("仅真正connect后注册池，代理保留原方法this与工厂标识", async () => {
    const observer = createPoolObserver();
    const adapter = fakeAdapter(2);
    const original = factory(async () => adapter);
    const wrapped = observeMariaDbAdapterFactory(original, observer);
    expect(wrapped.provider).toBe("mysql"); expect(wrapped.adapterName).toBe("fake-mariadb");
    expect(original.connect).not.toHaveBeenCalled();
    expect(observer.snapshot().state).toBe("uninitialized");
    const connected = await wrapped.connect();
    expect(observer.snapshot()).toMatchObject({ state: "ready", active: 2 });
    expect(adapter.driver.query).not.toHaveBeenCalled();
    connected.queryRaw();
    expect(adapter.driver.query).toHaveBeenCalledTimes(1);
    expect(connected.underlyingDriver()).toBe(adapter.driver);
    await connected.dispose();
    expect(adapter.driver.end).toHaveBeenCalledTimes(1);
    expect(observer.snapshot().state).toBe("uninitialized");
  });

  it("connect失败原异常不改且不注册；driver不可读不影响成功连接", async () => {
    const observer = createPoolObserver(); const error = new Error("原连接失败");
    const wrapped = observeMariaDbAdapterFactory(factory(async () => { throw error; }), observer);
    await expect(wrapped.connect()).rejects.toBe(error);
    expect(observer.snapshot().state).toBe("uninitialized");
    const adapter = { dispose: vi.fn().mockResolvedValue(undefined), underlyingDriver() { throw error; } };
    const connected = await observeMariaDbAdapterFactory(factory(async () => adapter), observer).connect();
    expect(observer.snapshot()).toEqual({ state: "unavailable", poolCount: 1 });
    await connected.dispose();
    expect(observer.snapshot().state).toBe("uninitialized");
  });

  it("恢复时新旧池并存，旧dispose未完成前不注销，完成后不误删新池", async () => {
    const observer = createPoolObserver(); const old = fakeAdapter(1); const replacement = fakeAdapter(4);
    let finish!: () => void;
    old.dispose.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const connect = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    const wrapped = observeMariaDbAdapterFactory(factory(connect), observer);
    const first = await wrapped.connect(); const second = await wrapped.connect();
    expect(observer.snapshot()).toMatchObject({ active: 5, poolCount: 2 });
    const disposing = first.dispose();
    expect(observer.snapshot()).toMatchObject({ active: 5, poolCount: 2 });
    finish(); await disposing;
    expect(observer.snapshot()).toMatchObject({ active: 4, poolCount: 1 });
    await second.dispose();
    expect(observer.snapshot().state).toBe("uninitialized");
  });

  it("dispose失败仍按身份注销且不覆盖原始异常", async () => {
    const observer = createPoolObserver(); const adapter = fakeAdapter(1); const error = new Error("原dispose失败");
    adapter.dispose.mockRejectedValue(error);
    const connected = await observeMariaDbAdapterFactory(factory(async () => adapter), observer).connect();
    await expect(connected.dispose()).rejects.toBe(error);
    expect(observer.snapshot()).toEqual({ state: "uninitialized", poolCount: 0 });
  });
});
