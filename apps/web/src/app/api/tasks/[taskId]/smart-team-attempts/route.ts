import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { limitedSmartTeamJson, sameOriginSmartTeamWrite } from "@/lib/orchestration/smart-team-http";
import { dispatchTaskToSmartTeam, SmartTeamTaskAttemptError } from "@/lib/tasks/smart-team-task-attempt";

export const runtime = "nodejs";
const headers = { "cache-control": "no-store" };
const bodySchema = z.object({
  commandId: z.string().trim().min(1).max(128),
  teamId: z.string().regex(/^[a-f0-9]{32}$/u),
  objective: z.string().trim().max(4_000).optional(),
  expectedArtifact: z.unknown().optional(),
}).strict();

function fail(status: number, code: string, error: string) {
  return NextResponse.json({ ok: false, code, error }, { status, headers });
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    if (!sameOriginSmartTeamWrite(request)) return fail(403, "forbidden", "禁止跨站派发任务");
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "invalid_request", "需要 JSON 请求");
    let body: unknown;
    try { body = await limitedSmartTeamJson(request, 64 * 1024); }
    catch (error) { return error instanceof RangeError ? fail(413, "invalid_request", "派发请求超出大小限制") : fail(400, "invalid_request", "派发请求不是有效 JSON"); }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_request", "派发数据不完整或格式无效");
    const { objective, expectedArtifact, ...required } = parsed.data;
    const result = await dispatchTaskToSmartTeam({
      actorUserId: actor.userId,
      taskId,
      ...required,
      ...(objective === undefined ? {} : { objective }),
      ...(expectedArtifact === undefined ? {} : { expectedArtifact }),
    });
    return NextResponse.json({ ok: true, result }, { status: 201, headers });
  } catch (error) {
    if (error instanceof SmartTeamTaskAttemptError) {
      const status = error.code === "smart_team_team_not_granted" ? 403 : error.code === "smart_team_attempt_missing" ? 404 : 422;
      return fail(status, error.code, error.message);
    }
    if (error instanceof Error && error.message === "Workbench API authentication required") return fail(401, "unauthenticated", "请先登录 HumanThread");
    return fail(500, "internal_error", "智能团队派发暂未确认，请使用同一请求重试");
  }
}
