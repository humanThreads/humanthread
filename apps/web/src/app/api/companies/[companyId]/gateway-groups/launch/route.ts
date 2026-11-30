import { readGatewayManagementLaunchTarget, readGatewayProjectBinding } from "@humanthread/db";
import { z } from "zod";

import { issueGatewayLaunchGrant } from "@/lib/local-gateway/launch-grant";
import { resolveGatewayLaunchSigningKey } from "@/lib/local-gateway/launch-signing-key";
import { resolveWorkerManagementScope } from "@/lib/orchestration/worker-resource-scope";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const querySchema = z.object({
  groupId: z.string().regex(/^[a-f0-9]{32}$/u),
  projectId: z.string().trim().min(1).max(191).optional(),
  target: z.enum(["versions"]).optional(),
}).strict();

export async function GET(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await resolveWorkerManagementScope({ userId: actor.userId, companyId });
    const url = new URL(request.url);
    const input = querySchema.parse({
      groupId: url.searchParams.get("groupId") ?? "",
      ...(url.searchParams.has("projectId")
        ? { projectId: url.searchParams.get("projectId") ?? "" }
        : {}),
      ...(url.searchParams.has("target") ? { target: url.searchParams.get("target") } : {}),
    });
    const now = new Date();
    const target = await readGatewayManagementLaunchTarget({
      companyId,
      gatewayGroupId: input.groupId,
      now,
    });
    if (!target) return failure(404, "gateway_management_target_unavailable", "网关当前不在线或不属于该企业。");
    if (input.projectId) {
      const binding = await readGatewayProjectBinding({ companyId, projectId: input.projectId });
      if (!binding || "code" in binding || binding.gatewayGroupId !== target.gatewayGroupId) {
        return failure(404, "gateway_management_project_unavailable", "项目未绑定到所选网关。");
      }
    }
    const signingKey = resolveGatewayLaunchSigningKey();
    const { grant } = issueGatewayLaunchGrant({
      userId: actor.userId,
      companyId,
      haGroupId: target.gatewayGroupId,
      nodeId: target.node.id,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }, signingKey.signer);
    const exposure = target.exposure;
    const targetPath = input.target === "versions" ? "/management/versions" : "/";
    const proxyPath = `/gateway/${encodeURIComponent(target.gatewayGroupId)}${targetPath === "/" ? "/" : targetPath}${input.projectId ? `?projectId=${encodeURIComponent(input.projectId)}` : ""}`;
    const directUrl = new URL(target.endpoint);
    directUrl.pathname = targetPath;
    if (input.projectId) directUrl.searchParams.set("projectId", input.projectId);
    directUrl.hash = `grant=${encodeURIComponent(grant)}`;
    const proxyOnly = exposure?.proxyEnabled === true && exposure.ingressEnabled !== true;
    const acceptsHtml = (request.headers.get("accept") ?? "").includes("text/html");
    if (acceptsHtml && !proxyOnly) {
      // The browser, not the platform, decides whether the user is on the intranet.
      const html = `<!doctype html><meta charset="utf-8"><title>正在打开网关</title><script>(function(){const direct=${JSON.stringify(directUrl.toString())};const proxy=${JSON.stringify(proxyPath)};const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),1500);fetch(direct.split("#")[0]+"/gateway/health",{mode:"no-cors",cache:"no-store",signal:controller.signal}).then(()=>{clearTimeout(timer);location.replace(direct)}).catch(()=>{clearTimeout(timer);location.replace(proxy)})})();</script>`;
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy": `default-src 'none'; script-src 'unsafe-inline'; connect-src ${new URL(target.endpoint).origin}`,
          "x-content-type-options": "nosniff",
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: proxyOnly ? proxyPath : directUrl.toString(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return failureFromError(error);
  }
}

async function canReachGateway(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(endpoint, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(800),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

function failureFromError(error: unknown): Response {
  const message = error instanceof Error ? error.message : "";
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "validation_failed";
  if (message === "Workbench API authentication required") {
    return failure(401, "unauthorized", "需要登录后进入网关。");
  }
  if (code === "authorization_denied") {
    return failure(403, "authorization_denied", "只有公司管理员可以进入网关配置。");
  }
  if (error instanceof z.ZodError) {
    return failure(400, "gateway_management_launch_invalid", "网关入口参数无效。");
  }
  return failure(503, "gateway_management_launch_unavailable", "网关管理入口暂时不可用。");
}

function failure(status: number, errorCode: string, message: string): Response {
  return Response.json({ errorCode, message }, {
    status,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}
