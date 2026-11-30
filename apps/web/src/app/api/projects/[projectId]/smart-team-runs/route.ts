import { z } from "zod";
import { dispatchSmartTeamTask, SmartTeamDispatchError, type SmartTeamDispatchRequest } from "@/lib/orchestration/smart-team-dispatch";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { limitedSmartTeamJson, sameOriginSmartTeamWrite } from "@/lib/orchestration/smart-team-http";

export const runtime = "nodejs";
const headers = { "cache-control": "no-store" };
const text = (max: number) => z.string().trim().min(1).max(max);
const dispatch = z.object({
  commandId: z.string().regex(/^[a-zA-Z0-9:_-]{1,96}$/), teamId: z.string().regex(/^[a-f0-9]{32}$/),
  expectedTeamVersion: z.number().int().min(1).max(2147483647), milestoneId: text(96), title: text(191), objective: text(4000),
  scope: z.array(text(500)).min(1).max(20), acceptanceCriteria: z.array(text(500)).min(1).max(20), priority: z.number().int().min(0).max(3),
  budgetCents: z.number().int().min(0).max(100_000_000).optional(), dueAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();
const fail = (status: number, code: string, error: string) => Response.json({ ok: false, code, error }, { status, headers });

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    if (!sameOriginSmartTeamWrite(request)) return fail(403, "forbidden", "禁止跨站派发任务");
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "invalid_request", "需要 JSON 请求");
    let body: unknown;
    try { body = await limitedSmartTeamJson(request, 64 * 1024); }
    catch (error) {
      return error instanceof RangeError ? fail(413, "invalid_request", "派发请求超出大小限制") : fail(400, "invalid_request", "派发请求不是有效 JSON");
    }
    const parsed = dispatch.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_request", "派发数据不完整或格式无效");
    const { budgetCents, dueAt, ...required } = parsed.data;
    const command: SmartTeamDispatchRequest = { ...required, ...(budgetCents !== undefined && { budgetCents }), ...(dueAt && { dueAt }) };
    return Response.json({ ok: true, result: await dispatchSmartTeamTask({ projectId, userId: actor.userId }, command) }, { status: 201, headers });
  } catch (error) {
    if (error instanceof SmartTeamDispatchError) {
      const status = { forbidden: 403, invalid_request: 400, invalid_milestone: 422, executor_not_configured: 422, team_version_changed: 409, command_conflict: 409 }[error.code];
      return fail(status, error.code, error.message);
    }
    if (error instanceof Error && error.message === "Workbench API authentication required") return fail(401, "unauthenticated", "请先登录 HumanThread");
    return fail(500, "internal_error", "派发结果暂未确认，请使用同一请求重试");
  }
}
