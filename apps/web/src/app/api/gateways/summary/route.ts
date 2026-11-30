import { getWorkbenchGatewaySummary } from "@/lib/workbench/workbench-gateway-summary";
import { getWorkbenchSettingsContext } from "@/lib/workbench/workbench-settings-context";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 顶栏执行网关入口的摘要接口。
 *
 * 权限判断以此处为准：只统计当前账号作为 owner/admin 的公司，
 * 无权限用户拿到零摘要，前端据此不渲染入口。
 */
export async function GET(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const context = await getWorkbenchSettingsContext({ userId: actor.userId });
    const summary = await getWorkbenchGatewaySummary({ companies: context.companies });
    return Response.json({ summary }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Workbench API authentication required") {
      return Response.json(
        { errorCode: "unauthorized", message: "需要登录后读取网关状态。" },
        { status: 401, headers: { "cache-control": "no-store" } },
      );
    }
    // 导航组件不应因后端异常把错误抛到页面上，这里退化为空摘要。
    return Response.json(
      { summary: { totalGroups: 0, abnormalGroups: 0, companies: 0 } },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  }
}
