import { NextResponse } from "next/server";
import { z } from "zod";
import { buildChatRoomIdentity } from "@humanthread/orchestration-core";
import { loadMilestoneChatView, postMilestoneChatMessage, resolveMilestoneChatProject } from "@/lib/orchestration/task-chat-service";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../lib/desktop/desktop-cors";

const schema = z.object({
  clientMessageId: z.string().trim().min(1).max(128),
  body: z.string().trim().min(1).max(8_000),
  replyToId: z.string().trim().min(1).max(32).optional(),
  quotedMessageIds: z.array(z.string().trim().min(1).max(32)).max(32).optional(),
  mentionedUserIds: z.array(z.string().trim().min(1).max(96)).max(64).optional(),
  attachmentIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
});
const METHODS = ["OPTIONS", "GET", "POST"] as const;

function visibleRooms(projectId: string, milestoneId: string): ReadonlySet<string> {
  return new Set([buildChatRoomIdentity({ kind: "milestone", projectId, targetId: milestoneId }).roomId]);
}

export function OPTIONS(request: Request) {
  return createDesktopCorsPreflightResponse(request, METHODS);
}

export async function GET(request: Request, context: { params: Promise<{ milestoneId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { milestoneId } = await context.params;
    const projectId = await resolveMilestoneChatProject({ milestoneId });
    const view = await loadMilestoneChatView({ actorUserId: actor.userId, projectId, milestoneId, visibleRoomIds: visibleRooms(projectId, milestoneId) });
    return applyDesktopCors(NextResponse.json({ ok: true, view }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}

export async function POST(request: Request, context: { params: Promise<{ milestoneId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { milestoneId } = await context.params;
    const body = schema.parse(await request.json());
    const projectId = await resolveMilestoneChatProject({ milestoneId });
    const result = await postMilestoneChatMessage({
      actorUserId: actor.userId, projectId, milestoneId,
      clientMessageId: body.clientMessageId, body: body.body,
      ...(body.replyToId ? { replyToId: body.replyToId } : {}),
      ...(body.quotedMessageIds ? { quotedMessageIds: body.quotedMessageIds } : {}),
      ...(body.mentionedUserIds ? { mentionedUserIds: body.mentionedUserIds } : {}),
      ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
      visibleRoomIds: visibleRooms(projectId, milestoneId),
    });
    return applyDesktopCors(NextResponse.json({ ok: true, result }, { status: 201 }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}
