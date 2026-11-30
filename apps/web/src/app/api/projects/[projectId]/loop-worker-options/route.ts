import { listGatewayModelSiteProjections, readGatewayProjectBinding } from "@humanthread/db";
import { NextResponse } from "next/server";

import { resolveWorkerProjectManagementScope } from "@/lib/orchestration/worker-resource-scope";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    const [{ projectId }, actor] = await Promise.all([context.params, resolveWorkbenchApiActor(request)]);
    const management = await resolveWorkerProjectManagementScope({ userId: actor.userId, projectId });
    if (management.scope.ownerType !== "company" || !management.scope.companyId) {
      return Response.json({ ok: true, result: { sites: [] } }, { headers: NO_STORE_HEADERS });
    }
    const binding = await readGatewayProjectBinding({ companyId: management.scope.companyId, projectId });
    if (!binding) return Response.json({ ok: true, result: { sites: [] } }, { headers: NO_STORE_HEADERS });
    if ("code" in binding) {
      return NextResponse.json({ ok: false, code: binding.code, error: "执行网关项目绑定不可用。" }, {
        status: binding.code === "gateway_not_found" ? 404 : 409,
        headers: NO_STORE_HEADERS,
      });
    }
    const sites = (await listGatewayModelSiteProjections({
      companyId: management.scope.companyId,
      gatewayGroupId: binding.gatewayGroupId,
    }))
      .filter((site) => site.models.length > 0)
      .flatMap((site) => {
        const provider = workerProvider(site.provider, site.protocol);
        return provider ? [{
          id: site.siteId,
          name: site.name,
          provider,
          status: "active" as const,
          models: site.models,
        }] : [];
      });
    return Response.json({ ok: true, result: { sites } }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "request_failed";
    const status = code === "authorization_denied" ? 403 : 400;
    return NextResponse.json({ ok: false, code, error: "无法读取项目执行网关模型站点。" }, {
      status,
      headers: NO_STORE_HEADERS,
    });
  }
}

function workerProvider(
  provider: string,
  protocol: "openai_responses" | "anthropic_messages",
): "codex" | "deepseek" | "claude" | null {
  if (protocol === "anthropic_messages") return "claude";
  const normalized = provider.trim().toLowerCase();
  if (normalized === "claude" || normalized === "anthropic") return "claude";
  if (normalized === "deepseek") return "deepseek";
  if (normalized === "codex" || normalized === "openai" || normalized === "openai-compatible") return "codex";
  return null;
}
