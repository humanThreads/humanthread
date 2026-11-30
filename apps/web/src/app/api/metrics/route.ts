import { databasePoolObserver, databaseQueryObserver, prisma, type PoolSnapshot } from "@humanthread/db";
import { timingSafeEqual } from "node:crypto";

/**
 * Prometheus metrics for cluster autoscaling.
 *
 * `humanthread_pending_tasks` is the queue depth of each Worker pool: the agent
 * runs that are queued but cannot be claimed yet. A Kubernetes pool's HPA uses
 * it so a burst of tasks adds replicas instead of waiting on CPU pressure. The
 * count mirrors the claim query in
 * `lib/orchestration/worker-commands.ts` — a task is pending only while it is
 * queued, unclaimed, graph-driven, and inside the pool's own project scope.
 *
 * The response names every Worker pool, which is tenant-visible information and
 * on a public deployment would be readable by anyone. The endpoint therefore
 * fails closed: without HUMANTHREAD_METRICS_TOKEN it answers 404 like any other
 * unknown route, and with it the caller must present that token as a bearer
 * credential.
 */

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

function authorized(request: Request): boolean {
  const expected = process.env.HUMANTHREAD_METRICS_TOKEN?.trim();
  if (!expected) return false;
  const provided = request.headers.get("authorization")?.trim() ?? "";
  const prefix = "Bearer ";
  if (!provided.startsWith(prefix)) return false;
  const supplied = provided.slice(prefix.length);
  // Length is compared first because timingSafeEqual rejects buffers of
  // different sizes; the comparison itself stays constant-time either way.
  return supplied.length === expected.length
    && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function metricLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\"", "\\\"");
}

export function renderMetrics(input: {
  pools: Array<{ id: string; displayName: string; pendingTasks: number }>;
  queries?: ReturnType<typeof databaseQueryObserver.snapshot>;
  routeQueries?: ReturnType<typeof databaseQueryObserver.routeSnapshot>;
  databasePool?: PoolSnapshot;
}): string {
  const lines = [
    "# HELP humanthread_pending_tasks Queued agent runs waiting for a Worker pool",
    "# TYPE humanthread_pending_tasks gauge",
  ];
  for (const pool of input.pools) {
    lines.push(
      `humanthread_pending_tasks{pool="${metricLabel(pool.displayName)}",pool_id="${metricLabel(pool.id)}"} ${pool.pendingTasks}`,
    );
  }
  lines.push(
    "# HELP humanthread_db_operation_duration_seconds Prisma model operation latency including pool wait",
    "# TYPE humanthread_db_operation_duration_seconds histogram",
    "# HELP humanthread_db_operation_failures_total Failed Prisma model operations",
    "# TYPE humanthread_db_operation_failures_total counter",
  );
  for (const query of input.queries ?? []) {
    const labels = `model="${metricLabel(query.model)}",operation="${metricLabel(query.operation)}"`;
    ["0.01", "0.05", "0.1", "0.5", "1", "+Inf"].forEach((bound, index) => {
      lines.push(`humanthread_db_operation_duration_seconds_bucket{${labels},le="${bound}"} ${query.buckets[index] ?? 0}`);
    });
    lines.push(
      `humanthread_db_operation_duration_seconds_sum{${labels}} ${query.totalMs / 1_000}`,
      `humanthread_db_operation_duration_seconds_count{${labels}} ${query.count}`,
      `humanthread_db_operation_failures_total{${labels}} ${query.failed}`,
    );
  }
  lines.push(
    "# HELP humanthread_db_route_operation_duration_seconds Prisma model operation latency by fixed entry template",
    "# TYPE humanthread_db_route_operation_duration_seconds histogram",
    "# HELP humanthread_db_route_operation_failures_total Failed Prisma model operations by fixed entry template",
    "# TYPE humanthread_db_route_operation_failures_total counter",
  );
  for (const query of input.routeQueries ?? []) {
    const labels = `route="${metricLabel(query.route)}",model="${metricLabel(query.model)}",operation="${metricLabel(query.operation)}"`;
    ["0.01", "0.05", "0.1", "0.5", "1", "+Inf"].forEach((bound, index) => {
      lines.push(`humanthread_db_route_operation_duration_seconds_bucket{${labels},le="${bound}"} ${query.buckets[index] ?? 0}`);
    });
    lines.push(
      `humanthread_db_route_operation_duration_seconds_sum{${labels}} ${query.totalMs / 1_000}`,
      `humanthread_db_route_operation_duration_seconds_count{${labels}} ${query.count}`,
      `humanthread_db_route_operation_failures_total{${labels}} ${query.failed}`,
    );
  }
  const databasePool = input.databasePool;
  if (databasePool) {
    lines.push(
      "# HELP humanthread_db_pool_available Whether every connected database pool can be sampled",
      "# TYPE humanthread_db_pool_available gauge",
      `humanthread_db_pool_available ${databasePool.state === "ready" ? 1 : 0}`,
      "# HELP humanthread_db_pool_observed_pools Connected database adapters registered in this process",
      "# TYPE humanthread_db_pool_observed_pools gauge",
      `humanthread_db_pool_observed_pools ${databasePool.poolCount}`,
    );
    if (databasePool.state === "ready") {
      const gauges = [
        ["active_connections", databasePool.active, "Active database connections"],
        ["idle_connections", databasePool.idle, "Idle database connections"],
        ["total_connections", databasePool.total, "Total database connections"],
        ["queued_requests", databasePool.queued, "Connection acquisition requests waiting in database pools"],
      ] as const;
      for (const [name, value, help] of gauges) {
        lines.push(`# HELP humanthread_db_pool_${name} ${help}`, `# TYPE humanthread_db_pool_${name} gauge`, `humanthread_db_pool_${name} ${value}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function GET(request: Request): Promise<Response> {
  if (!process.env.HUMANTHREAD_METRICS_TOKEN?.trim()) {
    // No token provisioned: behave as if the route does not exist rather than
    // exposing pool names.
    return new Response("Not Found", { status: 404 });
  }
  if (!authorized(request)) {
    return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
  }

  const pools = await prisma.workerPool.findMany({
    where: { status: "active", revokedAt: null },
    select: { id: true, displayName: true, ownerType: true, ownerUserId: true, companyId: true },
  });

  const pending = await Promise.all(
    pools.map(async (pool) => ({
      id: pool.id,
      displayName: pool.displayName,
      pendingTasks: await prisma.agentRun.count({
        where: {
          status: "queued",
          workerId: null,
          linuxWorkerPoolSessionId: null,
          taskId: null,
          loopNodeRunId: { not: null },
          loopRun: { engineKind: "graph_v1", status: "running" },
          project: {
            is: {
              ownerType: pool.ownerType,
              ownerUserId: pool.ownerUserId,
              companyId: pool.companyId,
            },
          },
        },
      }),
    })),
  );

  return new Response(renderMetrics({ pools: pending, queries: databaseQueryObserver.snapshot(), routeQueries: databaseQueryObserver.routeSnapshot(), databasePool: databasePoolObserver.snapshot() }), {
    status: 200,
    headers: { "content-type": CONTENT_TYPE, "cache-control": "no-store" },
  });
}
