import { AsyncLocalStorage } from "node:async_hooks";

/** 只允许固定入口模板；不得从请求URL、参数或用户标识构造标签。 */
export const DATABASE_ROUTES = Object.freeze([
  "background",
  "page:/dashboard",
  "page:/conversations",
  "page:/projects",
  "page:/tasks",
  "page:/tasks/[taskId]",
  "page:/documents",
  "GET /api/tasks",
  "GET /api/tasks/[taskId]",
  "GET /api/tasks/[taskId]/collections/[collection]",
  "GET /api/documents/[documentId]",
  "GET /api/desktop/projects",
  "GET /api/desktop/documents/tree",
] as const);

export type DatabaseRoute = typeof DATABASE_ROUTES[number];
const allowedRoutes: ReadonlySet<string> = new Set(DATABASE_ROUTES);
// Web可能同时加载源码和dist；进程共享存储，异步请求的值仍由ALS独立隔离。
const routeStorageKey = Symbol.for("humanthread.db.query-route-storage.v1");
const routeGlobals = globalThis as typeof globalThis & { [routeStorageKey]?: AsyncLocalStorage<DatabaseRoute> };
const routeStorage = routeGlobals[routeStorageKey] ??= new AsyncLocalStorage<DatabaseRoute>();

export function getDatabaseRoute(): DatabaseRoute {
  return routeStorage.getStore() ?? "background";
}

/** run隔离并发异步链；后台子任务创建时需显式包background以脱离父请求。 */
export function withDatabaseRoute<T>(route: DatabaseRoute, callback: () => T): T {
  return routeStorage.run(allowedRoutes.has(route) ? route : "background", callback);
}
