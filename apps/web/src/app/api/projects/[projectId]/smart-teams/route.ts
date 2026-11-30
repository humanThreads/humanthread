import { listSmartTeamTemplates, SmartTeamManagementError } from "@humanthread/orchestration-core";
import { z } from "zod";
import { limitedSmartTeamJson, sameOriginSmartTeamWrite } from "@/lib/orchestration/smart-team-http";
import { resolveSmartTeamPermission, smartTeamProjectService } from "@/lib/orchestration/smart-team-project";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
const teamIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const expectedRevision = z.number().int().min(1).max(2147483647);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), templateId: z.string().min(1).max(64).optional(), name: z.string().trim().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal("save"), teamId: teamIdSchema, expectedRevision, definition: z.object({ name: z.unknown(), roles: z.unknown(), steps: z.unknown() }).passthrough() }).strict(),
  z.object({ action: z.literal("preview"), teamId: teamIdSchema }).strict(),
  z.object({ action: z.literal("publish"), teamId: teamIdSchema, expectedRevision }).strict(),
  z.object({ action: z.literal("delete"), teamId: teamIdSchema, expectedRevision }).strict(),
]);
type Context = { params: Promise<{ projectId: string }> };
const maxBodyBytes = 512 * 1024;
const headers = { "cache-control": "no-store" };

function reply(result: unknown, status = 200) {
  return Response.json({ ok: true, result }, { status, headers });
}
function failure(status: number, code: string, error: string, issues?: unknown) {
  return Response.json({ ok: false, code, error, ...(issues !== undefined && { issues }) }, { status, headers });
}
function handle(error: unknown) {
  if (error instanceof SmartTeamManagementError) {
    const status = { forbidden: 403, not_found: 404, stale_revision: 409, invalid_definition: 422,
      invalid_member: 422, invalid_template: 400, invalid_draft: 400, has_runs: 409 }[error.code];
    return failure(status, error.code, error.message, error.issues);
  }
  if (error instanceof Error && error.message === "Workbench API authentication required") {
    return failure(401, "unauthenticated", "请先登录 HumanThread");
  }
  return failure(500, "internal_error", "智能团队暂时不可用，请稍后重试");
}

async function resolveActor(request: Request, context: Context) {
  const [{ projectId }, actor] = await Promise.all([context.params, resolveWorkbenchApiActor(request)]);
  return { projectId, userId: actor.userId };
}

export async function GET(request: Request, context: Context) {
  try {
    const actor = await resolveActor(request, context);
    const permission = await resolveSmartTeamPermission(actor);
    if (!permission) throw new SmartTeamManagementError("forbidden");
    const mayManage = permission === "manage";
    const query = new URL(request.url).searchParams;
    const teamId = query.get("teamId");
    if (teamId !== null) {
      if (!teamIdSchema.safeParse(teamId).success) return failure(400, "invalid_request", "团队标识无效");
      const team = await smartTeamProjectService.get(actor, teamId);
      const options = mayManage ? await smartTeamProjectService.memberOptions(actor) : [];
      return reply({ mayManage, team, options });
    }
    return reply({ mayManage, teams: await smartTeamProjectService.list(actor), templates: listSmartTeamTemplates() });
  } catch (error) {
    return handle(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    if (!sameOriginSmartTeamWrite(request)) {
      return failure(403, "forbidden", "禁止跨站修改团队");
    }
    const actor = await resolveActor(request, context);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return failure(415, "invalid_request", "需要 JSON 请求");
    }
    let body: unknown;
    try {
      body = await limitedSmartTeamJson(request, maxBodyBytes);
    } catch (error) {
      return error instanceof RangeError ? failure(413, "invalid_request", "团队草稿超出大小限制") : failure(400, "invalid_request", "团队请求不是有效 JSON");
    }
    const parsed = actionSchema.safeParse(body);
    if (!parsed.success) return failure(400, "invalid_request", "团队操作参数无效");
    const command = parsed.data;
    switch (command.action) {
      case "create": {
        const { templateId, name } = command;
        return reply(await smartTeamProjectService.create(actor, { ...(templateId && { templateId }), ...(name && { name }) }), 201);
      }
      case "save": return reply(await smartTeamProjectService.save(actor, command.teamId, command.expectedRevision, command.definition));
      case "preview": return reply({ issues: await smartTeamProjectService.preview(actor, command.teamId) });
      case "publish": return reply(await smartTeamProjectService.publish(actor, command.teamId, command.expectedRevision));
      case "delete": return reply(await smartTeamProjectService.delete(actor, command.teamId, command.expectedRevision));
    }
  } catch (error) {
    return handle(error);
  }
}
