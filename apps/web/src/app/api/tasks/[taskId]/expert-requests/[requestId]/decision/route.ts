import { NextResponse } from "next/server";
import { z } from "zod";
import { decideExpertRequest } from "@/lib/orchestration/expert-collaboration-actions";
import { resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../../../lib/desktop/desktop-cors";

const schema = z.object({
  decision: z.enum(["accepted", "rework", "needs_input"]),
  reason: z.string().trim().min(1).max(2_000),
  expectedRevision: z.number().int().positive(),
});
const METHODS = ["OPTIONS", "POST"] as const;

export function OPTIONS(request: Request) {
  return createDesktopCorsPreflightResponse(request, METHODS);
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string; requestId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId, requestId } = await context.params;
    const body = schema.parse(await request.json());
    const projectId = await resolveTaskChatProject({ taskId });
    const result = await decideExpertRequest({ actorUserId: actor.userId, projectId, taskId, requestId, ...body });
    return applyDesktopCors(NextResponse.json({ ok: true, result }), request, METHODS);
  } catch (error) {
    return applyDesktopCors(taskApiErrorResponse(error), request, METHODS);
  }
}
