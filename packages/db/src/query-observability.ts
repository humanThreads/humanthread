import { performance } from "node:perf_hooks";
import { getDatabaseRoute, type DatabaseRoute } from "./query-context";

const BOUNDS_MS = [10, 50, 100, 500, 1_000, Infinity] as const;
export interface QueryAggregate {
  model: string;
  operation: string;
  count: number;
  failed: number;
  totalMs: number;
  maxMs: number;
  /** 累计桶边界：10、50、100、500、1000 毫秒及 +Inf。 */
  buckets: number[];
}
export interface RouteQueryAggregate extends QueryAggregate {
  route: DatabaseRoute;
}
export interface SlowQueryObservation {
  route?: DatabaseRoute;
  model: string;
  operation: string;
  durationMs: number;
  outcome: "success" | "failure";
}

/** 只接收模型和操作名，不接收 SQL、参数、结果或异常正文。进程内聚合不随请求数增长。 */
export function createQueryObserver(options: {
  now?: () => number;
  slowQueryMs?: number;
  emit?: (observation: SlowQueryObservation) => void;
} = {}) {
  const now = options.now ?? (() => performance.now());
  const slowQueryMs = options.slowQueryMs ?? 500;
  const aggregates = new Map<string, QueryAggregate>();
  const routeAggregates = new Map<string, RouteQueryAggregate>();
  function record(aggregate: QueryAggregate, durationMs: number, failed: boolean) {
    aggregate.count += 1;
    aggregate.failed += Number(failed);
    aggregate.totalMs += durationMs;
    aggregate.maxMs = Math.max(aggregate.maxMs, durationMs);
    BOUNDS_MS.forEach((bound, index) => { if (durationMs <= bound) aggregate.buckets[index]! += 1; });
  }
  return {
    async measure<T>(model: string, operation: string, query: () => PromiseLike<T>): Promise<T> {
      const route = getDatabaseRoute();
      const started = now();
      let failed = false;
      try {
        return await query();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        const durationMs = Math.max(0, now() - started);
        const key = `${model}:${operation}`;
        const aggregate = aggregates.get(key) ?? { model, operation, count: 0, failed: 0, totalMs: 0, maxMs: 0, buckets: BOUNDS_MS.map(() => 0) };
        record(aggregate, durationMs, failed);
        aggregates.set(key, aggregate);
        const routeKey = JSON.stringify([route, model, operation]);
        const routeAggregate = routeAggregates.get(routeKey) ?? { route, model, operation, count: 0, failed: 0, totalMs: 0, maxMs: 0, buckets: BOUNDS_MS.map(() => 0) };
        record(routeAggregate, durationMs, failed);
        routeAggregates.set(routeKey, routeAggregate);
        if (durationMs >= slowQueryMs && options.emit) {
          try {
            options.emit({ model, operation, durationMs, outcome: failed ? "failure" : "success", ...(route === "background" ? {} : { route }) });
          } catch {
            // 观测故障不得改变查询结果或覆盖原始业务异常。
          }
        }
      }
    },
    routeSnapshot(): RouteQueryAggregate[] {
      return [...routeAggregates.values()].map((aggregate) => ({ ...aggregate, buckets: [...aggregate.buckets] }));
    },
    snapshot(): QueryAggregate[] {
      return [...aggregates.values()].map((aggregate) => ({ ...aggregate, buckets: [...aggregate.buckets] }));
    },
  };
}

// 共享默认观测器，避免源码Prisma与dist metrics分别累计；工厂实例不进入registry。
const observerKey = Symbol.for("humanthread.db.query-observer.v1");
const observerGlobals = globalThis as typeof globalThis & { [observerKey]?: ReturnType<typeof createQueryObserver> };
export const databaseQueryObserver = observerGlobals[observerKey] ??= createQueryObserver({
  emit: (observation) => {
    if (process.env.HUMANTHREAD_DB_SLOW_QUERY_LOG === "true") {
      console.warn("database_slow_operation", observation);
    }
  },
});
