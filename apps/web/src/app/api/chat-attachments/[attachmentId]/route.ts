import { NextResponse } from "next/server";
import { readChatAttachment } from "@/lib/orchestration/chat-attachments";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

/** 下载或内联展示会话附件（图片直接可预览）。 */
export async function GET(request: Request, context: { params: Promise<{ attachmentId: string }> }) {
  try {
    await resolveWorkbenchApiActor(request);
    const { attachmentId } = await context.params;
    const attachment = await readChatAttachment({ attachmentId });
    if (!attachment) return NextResponse.json({ ok: false, error: "附件不存在" }, { status: 404 });
    const inline = attachment.meta.mimeType.startsWith("image/");
    return new Response(Buffer.from(attachment.content), {
      headers: {
        "content-type": attachment.meta.mimeType,
        "content-length": String(attachment.content.byteLength),
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(attachment.meta.originalName)}`,
        "cache-control": "private, max-age=60",
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Workbench API authentication required") {
      return NextResponse.json({ ok: false, error: "请先登录" }, { status: 401 });
    }
    return NextResponse.json({ ok: false, error: "附件读取失败" }, { status: 500 });
  }
}
