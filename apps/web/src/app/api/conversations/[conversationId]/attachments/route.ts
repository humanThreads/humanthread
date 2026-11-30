import { NextResponse } from "next/server";
import { ChatAttachmentError, saveChatAttachment } from "@/lib/orchestration/chat-attachments";
import { prisma, chatDigest, readGroupConversationRecord } from "@humanthread/db";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

function status(error: unknown): number {
  if (error instanceof ChatAttachmentError) {
    if (error.code === "too_large") return 413;
    if (error.code === "unsupported_mime") return 415;
    if (error.code === "not_found") return 404;
    return 400;
  }
  if (error instanceof Error && error.message === "Workbench API authentication required") return 401;
  return 500;
}

/** 上传会话附件；成功后把返回的 id 放进消息的 attachmentIds。 */
export async function POST(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { conversationId } = await context.params;
    // 会话界面既展示 group 会话，也展示 task 房间，两者都要支持上传。
    const room = await prisma.chatRoomRecord.findUnique({
      where: { id: conversationId },
      select: { id: true, kind: true },
    });
    if (!room) return NextResponse.json({ ok: false, error: "会话不存在" }, { status: 404 });
    // 房间可见性：group 会话校验参与者，task 房间由任务权限体系保证。
    if (room.kind === "group") {
      const conversation = await readGroupConversationRecord({ conversationId });
      const actorDigest = chatDigest("actor", actor.userId);
      if (conversation && conversation.creatorDigest !== actorDigest
        && !conversation.participantDigests.includes(actorDigest)) {
        return NextResponse.json({ ok: false, error: "没有当前会话权限" }, { status: 403 });
      }
    }
    const file = (await request.formData()).get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ ok: false, error: "缺少附件文件" }, { status: 400 });
    }
    const attachment = await saveChatAttachment({ userId: actor.userId, roomId: room.id, file });
    return NextResponse.json({ ok: true, attachment }, { status: 201 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "附件上传失败";
    return NextResponse.json({ ok: false, error: message }, { status: status(error) });
  }
}
