import { databasePoolObserver, type createPoolObserver } from "./pool-observability";

type DisposableAdapter = { dispose(): Promise<void>; underlyingDriver?(): unknown };

/** 组合工厂：不主动连接，只观测Prisma正常connect得到的真实池。 */
export function observeMariaDbAdapterFactory<T extends DisposableAdapter>(
  factory: { provider: "mysql"; adapterName: string; connect(): Promise<T> },
  observer: ReturnType<typeof createPoolObserver> = databasePoolObserver,
) {
  return {
    provider: factory.provider,
    adapterName: factory.adapterName,
    async connect(): Promise<T> {
      const adapter = await factory.connect();
      let driver: unknown;
      try { driver = adapter.underlyingDriver?.(); } catch { /* 观测失败不得阻断成功连接。 */ }
      const unregister = observer.register(driver);
      return new Proxy(adapter, {
        get(target, property) {
          if (property === "dispose") {
            return async () => {
              try { await target.dispose(); } finally { unregister(); }
            };
          }
          // Prisma适配器方法可能使用私有字段，必须绑定原实例。
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}
