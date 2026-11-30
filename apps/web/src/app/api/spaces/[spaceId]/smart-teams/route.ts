import { z } from "zod";
import { SmartTeamManagementError } from "@humanthread/orchestration-core";
import { limitedSmartTeamJson, sameOriginSmartTeamWrite } from "@/lib/orchestration/smart-team-http";
import { resolveSpaceTeamPermission, smartTeamSpaceService } from "@/lib/orchestration/smart-team-space-project";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
const teamIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const expectedRevision = z.number().int().min(1).max(2147483647);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), templateId: z.string().min(1).max(64).optional(), name: z.string().trim().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal("save"), teamId: teamIdSchema, expectedRevision, definition: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ action: z.literal("preview"), teamId: teamIdSchema }).strict(),
  z.object({ action: z.literal("publish"), teamId: teamIdSchema, expectedRevision }).strict(),
  z.object({ action: z.literal("delete"), teamId: teamIdSchema, expectedRevision }).strict(),
  z.object({ action: z.literal("grant"), teamId: teamIdSchema, projectId: z.string().min(1).max(64) }).strict(),
]);
type Context = { params: Promise<{ spaceId: string }> };
const headers = { "cache-control": "no-store" };
function reply(result: unknown, status = 200) { return Response.json({ ok: true, result }, { status, headers }); }
function failure(status: number, code: string, error: string, issues?: unknown) {
  return Response.json({ ok: false, code, error, ...(issues === undefined ? {} : { issues }) }, { status, headers });
}
function handle(error: unknown) {
  if (error instanceof SmartTeamManagementError) {
    const status = { forbidden: 403, not_found: 404, stale_revision: 409, invalid_definition: 422,
      invalid_member: 422, invalid_template: 400, invalid_draft: 400, has_runs: 409 }[error.code] ?? 400;
    return failure(status, error.code, error.message, error.issues);
  }
  if (error instanceof Error && error.message === "Workbench API authentication required") return failure(401, "unauthenticated", "请先登录 HumanThread");
  return failure(500, "internal_error", "智能团队暂时不可用，请稍后重试");
}
async function context(request: Request, ctx: Context) {
  const [{ spaceId }, actor] = await Promise.all([ctx.params, resolveWorkbenchApiActor(request)]);
  return { spaceId, userId: actor.userId };
}

export async function GET(request: Request, ctx: Context) {
  try {
    const { spaceId, userId } = await context(request, ctx);
    const permission = await resolveSpaceTeamPermission({ spaceId, userId });
    if (!permission) return failure(403, "forbidden", "没有该空间的智能团队权限");
    const query = new URL(request.url).searchParams;
    const teamId = query.get("teamId");
    if (teamId !== null) {
      if (!teamIdSchema.safeParse(teamId).success) return failure(400, "invalid_request", "团队标识无效");
      const team = await smartTeamSpaceService.get(spaceId, userId, teamId);
      const options = permission === "manage" ? await smartTeamSpaceService.memberOptions(spaceId, userId) : [];
      return reply({ mayManage: permission === "manage", team, options });
    }
    return reply({ mayManage: permission === "manage", teams: await smartTeamSpaceService.list(spaceId, userId) });
  } catch (error) { return handle(error); }
}

export async function POST(request: Request, ctx: Context) {
  try {
    if (!sameOriginSmartTeamWrite(request)) return failure(403, "forbidden", "禁止跨站修改团队");
    const { spaceId, userId } = await context(request, ctx);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return failure(415, "invalid_request", "需要 JSON 请求");
    let body: unknown;
    try { body = await limitedSmartTeamJson(request, 512 * 1024); } catch (error) {
      return error instanceof RangeError ? failure(413, "invalid_request", "团队草稿超出大小限制") : failure(400, "invalid_request", "团队请求不是有效 JSON");
    }
    const parsed = actionSchema.safeParse(body);
    if (!parsed.success) return failure(400, "invalid_request", "团队操作参数无效");
    const command = parsed.data;
    switch (command.action) {
      case "create": return reply(await smartTeamSpaceService.create(spaceId, userId, { ...(command.templateId && { templateId: command.templateId }), ...(command.name && { name: command.name }) }), 201);
      case "save": return reply(await smartTeamSpaceService.save(spaceId, userId, command.teamId, command.expectedRevision, command.definition));
      case "preview": return reply({ issues: await smartTeamSpaceService.preview(spaceId, userId, command.teamId) });
      case "publish": return reply(await smartTeamSpaceService.publish(spaceId, userId, command.teamId, command.expectedRevision));
      case "delete": return reply(await smartTeamSpaceService.delete(spaceId, userId, command.teamId, command.expectedRevision));
      case "grant": return reply(await smartTeamSpaceService.grantProject(spaceId, userId, command.teamId, command.projectId));
    }
  } catch (error) { return handle(error); }
}
