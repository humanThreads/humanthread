import { NextResponse } from "next/server";
import { z } from "zod";
import { addTaskToGroupConversation } from "@/lib/orchestration/group-conversation-service";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../lib/desktop/desktop-cors";

const schema = z.object({ taskId: z.string().trim().min(1).max(96) });
const METHODS = ["OPTIONS", "POST"] as const;

export function OPTIONS(request: Request) { return createDesktopCorsPreflightResponse(request, METHODS); }

export async function POST(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { conversationId } = await context.params;
    const body = schema.parse(await request.json());
    const result = await addTaskToGroupConversation({ actorUserId: actor.userId, conversationId, taskId: body.taskId });
    return applyDesktopCors(NextResponse.json({ ok: true, result }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}
