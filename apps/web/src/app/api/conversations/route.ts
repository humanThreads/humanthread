import { NextResponse } from "next/server";
import { z } from "zod";
import { createGroupConversation } from "@/lib/orchestration/group-conversation-service";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../lib/desktop/desktop-cors";

const schema = z.object({
  projectId: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(191),
  participantUserIds: z.array(z.string().trim().min(1).max(96)).max(64).optional(),
  taskIds: z.array(z.string().trim().min(1).max(96)).max(64).optional(),
  clientCommandId: z.string().trim().min(1).max(128),
});
const METHODS = ["OPTIONS", "POST"] as const;

export function OPTIONS(request: Request) { return createDesktopCorsPreflightResponse(request, METHODS); }

export async function POST(request: Request) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const body = schema.parse(await request.json());
    const result = await createGroupConversation({
      actorUserId: actor.userId, projectId: body.projectId, title: body.title,
      ...(body.participantUserIds ? { participantUserIds: body.participantUserIds } : {}),
      ...(body.taskIds ? { taskIds: body.taskIds } : {}),
      commandId: body.clientCommandId,
    });
    return applyDesktopCors(NextResponse.json({ ok: true, result }, { status: 201 }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}
