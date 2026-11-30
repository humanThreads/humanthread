export type PoolSnapshot =
  | { state: "uninitialized" | "unavailable"; poolCount: number }
  | { state: "ready"; poolCount: number; active: number; idle: number; total: number; queued: number };

type PoolCounts = { active: number; idle: number; total: number; queued: number };
const METHODS = {
  active: "activeConnections", idle: "idleConnections", total: "totalConnections", queued: "taskQueueSize",
} as const;

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 只调用驱动公开的同步内存计数；不记录池对象、配置或异常正文。 */
function readPool(driver: unknown): PoolCounts | null {
  try {
    if (typeof driver !== "object" || driver === null) return null;
    const counts = { active: 0, idle: 0, total: 0, queued: 0 };
    for (const key of Object.keys(METHODS) as Array<keyof PoolCounts>) {
      const method: unknown = Reflect.get(driver, METHODS[key]);
      if (typeof method !== "function") return null;
      const value: unknown = method.call(driver);
      if (!validCount(value)) return null;
      counts[key] = value;
    }
    return counts;
  } catch {
    return null;
  }
}

export function createPoolObserver() {
  const pools = new Map<object, unknown>();
  return {
    /** 每次连接有独立注销凭据，旧池dispose不会注销恢复后的新池。 */
    register(driver: unknown): () => void {
      const identity = {};
      pools.set(identity, driver);
      return () => { pools.delete(identity); };
    },
    snapshot(): PoolSnapshot {
      if (pools.size === 0) return { state: "uninitialized", poolCount: 0 };
      const sum = { active: 0, idle: 0, total: 0, queued: 0 };
      for (const driver of pools.values()) {
        const counts = readPool(driver);
        // 任一池未知则整组未知，不能把部分池的和作为完整进程计数。
        if (!counts) return { state: "unavailable", poolCount: pools.size };
        for (const key of Object.keys(sum) as Array<keyof PoolCounts>) {
          sum[key] += counts[key];
          if (!validCount(sum[key])) return { state: "unavailable", poolCount: pools.size };
        }
      }
      return { state: "ready", poolCount: pools.size, ...sum };
    },
  };
}

// Web源导入与@humanthread/db制品导入可同时存在；与进程Prisma runtime共享同一池观测实例。
const POOL_OBSERVER_KEY = Symbol.for("humanthread.database.pool-observer.v1");
const processRegistry = globalThis as typeof globalThis & {
  [POOL_OBSERVER_KEY]?: ReturnType<typeof createPoolObserver>;
};
export const databasePoolObserver = processRegistry[POOL_OBSERVER_KEY] ??= createPoolObserver();
