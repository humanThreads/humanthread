import { listWorkerPools } from "@humanthread/db";

import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { resolveWorkerManagementScope, resolveWorkerProjectScope } from "../../../lib/orchestration/worker-resource-scope";

export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId")?.trim();
    const companyId = url.searchParams.get("companyId")?.trim() || undefined;
    const scope = projectId
      ? await resolveWorkerProjectScope({ userId: actor.userId, projectId })
      : (await resolveWorkerManagementScope({ userId: actor.userId, ...(companyId === undefined ? {} : { companyId }) })).scope;
    const pools = await listWorkerPools({ actorUserId: actor.userId, scope });
    return Response.json({ pools });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(_request: Request): Promise<Response> {
  return Response.json({
    ok: false,
    code: "legacy_worker_path_retired",
    error: "Worker 创建与部署已下线，请在公司管理的执行网关中管理 Worker。",
    repairRoute: "/companies",
  }, { status: 410 });
}

function failure(error: unknown): Response {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "validation_failed";
  const status = error instanceof Error && error.message === "Workbench API authentication required"
    ? 401
    : code === "authorization_denied" || code === "worker_pool_unauthorized" ? 403 : code === "worker_pool_conflict" ? 409 : 400;
  return Response.json({ errorCode: code, message: error instanceof Error ? error.message : "Worker pool request failed" }, { status });
}
