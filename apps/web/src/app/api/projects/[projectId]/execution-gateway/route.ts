import {
  bindGatewayProject,
  listGatewayGroups,
  readGatewayProjectBinding,
  unbindGatewayProject,
} from "@humanthread/db";
import { z } from "zod";

import { resolveWorkerProjectManagementScope } from "@/lib/orchestration/worker-resource-scope";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const bindSchema = z.object({
  gatewayId: z.string().regex(/^[a-f0-9]{32}$/u),
}).strict();

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    const [{ projectId }, actor] = await Promise.all([context.params, resolveWorkbenchApiActor(request)]);
    const management = await requireCompanyProjectManager(actor.userId, projectId);
    const [binding, groups] = await Promise.all([
      readGatewayProjectBinding({ companyId: management.companyId, projectId }),
      listGatewayGroups({ companyId: management.companyId }),
    ]);
    if (binding && "code" in binding) return gatewayFailure(binding.code);
    return Response.json({
      ok: true,
      result: {
        binding,
        groups,
      },
    }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    const [{ projectId }, actor, body] = await Promise.all([
      context.params,
      resolveWorkbenchApiActor(request),
      request.json(),
    ]);
    const management = await requireCompanyProjectManager(actor.userId, projectId);
    const input = bindSchema.parse(body);
    const result = await bindGatewayProject({
      gatewayId: input.gatewayId,
      companyId: management.companyId,
      projectId,
      actorId: actor.userId,
      now: new Date(),
    });
    if ("code" in result) return gatewayFailure(result.code);
    return Response.json({ ok: true, result }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  try {
    const [{ projectId }, actor] = await Promise.all([context.params, resolveWorkbenchApiActor(request)]);
    const management = await requireCompanyProjectManager(actor.userId, projectId);
    const result = await unbindGatewayProject({
      companyId: management.companyId,
      projectId,
      actorId: actor.userId,
      now: new Date(),
    });
    if ("code" in result) return gatewayFailure(result.code);
    return Response.json({ ok: true, result }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

async function requireCompanyProjectManager(userId: string, projectId: string): Promise<{ companyId: string }> {
  const management = await resolveWorkerProjectManagementScope({ userId, projectId });
  if (management.scope.ownerType !== "company" || !management.scope.companyId) {
    throw Object.assign(new Error("项目必须归属公司后才能绑定执行网关"), {
      code: "gateway_project_company_required",
    });
  }
  return { companyId: management.scope.companyId };
}

function gatewayFailure(code: string): Response {
  const status = code === "gateway_not_found" || code === "gateway_project_not_bound"
    ? 404
    : [
        "gateway_project_binding_ambiguous",
        "gateway_project_has_active_tasks",
      ].includes(code)
      ? 409
      : code === "gateway_company_mismatch"
        ? 403
        : 400;
  return Response.json({
    ok: false,
    code,
    error: gatewayMessage(code),
  }, { status, headers: NO_STORE_HEADERS });
}

function gatewayMessage(code: string): string {
  return ({
    gateway_company_mismatch: "项目与执行网关不属于同一公司。",
    gateway_not_found: "执行网关不存在、已撤销或已归档。",
    gateway_project_binding_ambiguous: "项目存在多个活动网关绑定，请先清理冲突绑定。",
    gateway_project_has_active_tasks: "项目仍有执行中的任务，暂不能切换或解绑执行网关。",
    gateway_project_not_bound: "项目尚未绑定执行网关。",
  } as Record<string, string>)[code] ?? "执行网关项目绑定操作失败。";
}

function failure(error: unknown): Response {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && error.code.startsWith("gateway_")) {
    return gatewayFailure(error.code);
  }
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : error instanceof z.ZodError
      ? "validation_failed"
      : "request_failed";
  const status = error instanceof Error && error.message === "Workbench API authentication required"
    ? 401
    : code === "authorization_denied" || /access denied/iu.test(error instanceof Error ? error.message : "")
      ? 403
      : error instanceof z.ZodError || code === "validation_failed" || code === "gateway_project_company_required"
        ? 400
        : 500;
  return Response.json({
    ok: false,
    code: status === 401 ? "unauthorized" : code,
    error: error instanceof Error ? error.message : "执行网关项目绑定操作失败",
  }, { status, headers: NO_STORE_HEADERS });
}
