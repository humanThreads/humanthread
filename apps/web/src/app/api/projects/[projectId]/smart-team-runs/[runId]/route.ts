import { z } from "zod";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { limitedSmartTeamJson, sameOriginSmartTeamWrite } from "@/lib/orchestration/smart-team-http";
import { actOnSmartTeamRun, SmartTeamRuntimeError } from "@/lib/orchestration/smart-team-runtime-commands";

export const runtime = "nodejs";
const headers = { "cache-control": "no-store" };
const text = (max: number) => z.string().trim().min(1).max(max);
const stepKey = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const id = z.string().regex(/^[a-zA-Z0-9:_-]{1,96}$/);
const counter = z.number().int().min(1).max(2147483647);
const base = { commandId: id };
const revision = { expectedRevision: counter };
const step = { stepKey, round: counter, attempt: counter };
const reason = text(2000);
const reviewed = { reviewedEvidence: z.array(z.object({ key: stepKey, artifactId: text(256), version: text(256), environment: text(256),
  producerStepKey: stepKey, producerRound: counter, producerAttempt: counter, recordedAt: text(256) }).strict()).max(128) };
const payload = z.union([
  z.object({ ...base, ...revision, type: z.enum(["pause", "resume"]) }).strict(),
  z.object({ ...base, ...revision, ...step, type: z.enum(["start_step", "retry_step"]) }).strict(),
  z.object({ ...base, ...step, type: z.literal("fail_step"), reason }).strict(),
  z.object({ ...base, ...step, type: z.literal("acknowledge_pause") }).strict(),
  z.object({ ...base, ...step, type: z.literal("complete_step"), evidence: z.array(z.object({ key: stepKey, artifactId: text(96) }).strict()).max(128) }).strict(),
  z.object({ ...base, ...revision, ...step, type: z.literal("reassign_step"), assigneeId: z.string().regex(/^[a-f0-9]{32}$/), reason }).strict(),
  z.object({ ...base, ...revision, ...step, type: z.literal("return_failed_step"), returnTo: stepKey, reason }).strict(),
  z.object({ ...base, ...revision, ...step, ...reviewed, type: z.literal("decide_gate"), decision: z.literal("approve"), outputs: z.array(z.never()).max(0).optional() }).strict(),
  z.object({ ...base, ...revision, ...step, ...reviewed, type: z.literal("decide_gate"), decision: z.literal("return"), returnTo: stepKey, reason }).strict(),
]);
const fail = (status: number, code: string, error: string) => Response.json({ ok: false, code, error }, { status, headers });

export async function POST(request: Request, context: { params: Promise<{ projectId: string; runId: string }> }) {
  try {
    if (!sameOriginSmartTeamWrite(request)) return fail(403, "forbidden", "禁止跨站更新任务流转");
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId, runId } = await context.params;
    if (!/^[a-f0-9]{32}$/.test(runId)) return fail(404, "not_found", "找不到此任务流转");
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "invalid_command", "需要 JSON 请求");
    let body: unknown;
    try { body = await limitedSmartTeamJson(request, 256 * 1024); }
    catch (error) {
      return error instanceof RangeError ? fail(413, "invalid_command", "任务流转请求超出大小限制") : fail(400, "invalid_command", "请求不是有效 JSON");
    }
    const parsed = payload.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_command", "流转操作参数无效");
    const data = parsed.data;
    if ("outputs" in data) delete data.outputs;
    const result = await actOnSmartTeamRun({ projectId, runId, userId: actor.userId }, data);
    return Response.json({ ok: true, result }, { headers });
  } catch (error) {
    if (error instanceof SmartTeamRuntimeError) {
      const status = error.code === "not_found" || error.code === "step_not_found" ? 404 : error.code === "forbidden" ? 403 :
        ["command_conflict", "stale_revision", "stale_attempt", "invalid_transition"].includes(error.code) ? 409 : 422;
      return fail(status, error.code, error.message);
    }
    if (error instanceof Error && error.message === "Workbench API authentication required") return fail(401, "unauthenticated", "请先登录 HumanThread");
    return fail(500, "internal_error", "暂时无法确认操作结果，请刷新任务后核对");
  }
}
