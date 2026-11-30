import { NextResponse } from "next/server";
import { z } from "zod";
import { inviteExpertToTask } from "@/lib/orchestration/expert-collaboration-actions";
import { resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../lib/desktop/desktop-cors";

const schema = z.object({
  capabilityId: z.string().trim().length(32),
  capabilityVersionId: z.string().trim().length(32),
  objective: z.string().trim().min(1).max(8_000),
  clientCommandId: z.string().trim().min(1).max(128),
});
const METHODS = ["OPTIONS", "POST"] as const;

export function OPTIONS(request: Request) {
  return createDesktopCorsPreflightResponse(request, METHODS);
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const body = schema.parse(await request.json());
    const projectId = await resolveTaskChatProject({ taskId });
    const result = await inviteExpertToTask({ actorUserId: actor.userId, projectId, taskId, ...body });
    return applyDesktopCors(NextResponse.json({ ok: true, result }, { status: 201 }), request, METHODS);
  } catch (error) {
    return applyDesktopCors(taskApiErrorResponse(error), request, METHODS);
  }
}
