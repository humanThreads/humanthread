import { resolveSmartTeamPermission } from "@/lib/orchestration/smart-team-project";
import { listProjectModelRefs } from "@/lib/orchestration/smart-team-models";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string }> };
const headers = { "cache-control": "no-store" };

function failure(status: number, code: string, error: string) {
  return Response.json({ ok: false, code, error }, { status, headers });
}

/** 只读接口：返回该项目可用的模型标识，供设计器下拉选择。 */
export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const [{ projectId }, actor] = await Promise.all([context.params, resolveWorkbenchApiActor(request)]);
    const permission = await resolveSmartTeamPermission({ projectId, userId: actor.userId });
    if (!permission) return failure(403, "forbidden", "没有该项目智能团队的访问权限");
    const models = await listProjectModelRefs({ projectId });
    return Response.json({ ok: true, result: { models } }, { headers });
  } catch (error) {
    if (error instanceof Error && error.message === "Workbench API authentication required") {
      return failure(401, "unauthenticated", "请先登录 HumanThread");
    }
    return failure(500, "internal_error", "模型清单暂时不可用，请稍后重试");
  }
}
