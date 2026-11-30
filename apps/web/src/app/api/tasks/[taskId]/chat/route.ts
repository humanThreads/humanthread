import { NextResponse } from "next/server";
import { z } from "zod";
import { buildChatRoomIdentity } from "@humanthread/orchestration-core";
import { loadTaskChatView, postTaskChatMessage, resolveTaskChatProject } from "@/lib/orchestration/task-chat-service";
import { triggerSmartTeamFromChat } from "@/lib/tasks/smart-team-chat-trigger";
import { decorateMessagesWithAttachments } from "@/lib/orchestration/chat-attachments";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../lib/desktop/desktop-cors";

const messageSchema = z.object({
  clientMessageId: z.string().trim().min(1).max(128),
  body: z.string().trim().min(1).max(8_000),
  replyToId: z.string().trim().min(1).max(32).optional(),
  quotedMessageIds: z.array(z.string().trim().min(1).max(32)).max(32).optional(),
  mentionedUserIds: z.array(z.string().trim().min(1).max(96)).max(64).optional(),
  attachmentIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  // @ 提及：项目 / 知识库 / 智能员工。
  mentions: z.object({
    tasks: z.array(z.object({
      id: z.string().trim().min(1).max(96),
      name: z.string().trim().min(1).max(191),
      shortId: z.string().trim().min(1).max(32).optional(),
    })).max(32).optional(),
    knowledge: z.array(z.object({ id: z.string().trim().min(1).max(96), name: z.string().trim().min(1).max(191) })).max(32).optional(),
    agents: z.array(z.object({ id: z.string().trim().min(1).max(96), name: z.string().trim().min(1).max(191) })).max(32).optional(),
  }).strict().optional(),
  linkedRoomIds: z.array(z.string().trim().min(1).max(32)).max(32).optional(),
});
const METHODS = ["OPTIONS", "GET", "POST"] as const;

function visibleRooms(projectId: string, taskId: string): ReadonlySet<string> {
  return new Set([buildChatRoomIdentity({ kind: "task", projectId, targetId: taskId }).roomId]);
}

export function OPTIONS(request: Request) {
  return createDesktopCorsPreflightResponse(request, METHODS);
}

export async function GET(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const projectId = await resolveTaskChatProject({ taskId });
    const rawView = await loadTaskChatView({
      actorUserId: actor.userId, projectId, taskId, visibleRoomIds: visibleRooms(projectId, taskId),
    });
    // 消息上的附件换成可渲染的元数据：图片预览、文件下载。
    const view = { ...rawView, messages: await decorateMessagesWithAttachments(rawView.messages) };
    return applyDesktopCors(NextResponse.json({ ok: true, view }), request, METHODS);
  } catch (error) {
    return applyDesktopCors(taskApiErrorResponse(error), request, METHODS);
  }
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const body = messageSchema.parse(await request.json());
    const projectId = await resolveTaskChatProject({ taskId });
    const result = await postTaskChatMessage({
      actorUserId: actor.userId, projectId, taskId,
      clientMessageId: body.clientMessageId, body: body.body,
      ...(body.replyToId ? { replyToId: body.replyToId } : {}),
      ...(body.quotedMessageIds ? { quotedMessageIds: body.quotedMessageIds } : {}),
      ...(body.mentionedUserIds ? { mentionedUserIds: body.mentionedUserIds } : {}),
      // zod 推断的可选字段与 exactOptionalPropertyTypes 冲突，这里收敛成落库需要的形状。
      ...(body.mentions ? {
        mentions: {
          ...(body.mentions.tasks ? {
            tasks: body.mentions.tasks.map((item) => ({
              id: item.id, name: item.name,
              ...(item.shortId === undefined ? {} : { shortId: item.shortId }),
            })),
          } : {}),
          ...(body.mentions.knowledge ? {
            knowledge: body.mentions.knowledge.map((item) => ({ id: item.id, name: item.name })),
          } : {}),
          ...(body.mentions.agents ? {
            agents: body.mentions.agents.map((item) => ({ id: item.id, name: item.name })),
          } : {}),
        },
      } : {}),
      ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
      ...(body.linkedRoomIds ? { linkedRoomIds: body.linkedRoomIds } : {}),
      visibleRoomIds: visibleRooms(projectId, taskId),
    });
    // 会话承接：@ 了对象，或团队配了负责人（主会话）都会拉起一轮执行。
    // 不再要求必须 @ —— 这是「主会话默认承接」的关键。
    const shapedMentions = body.mentions
      ? {
          ...(body.mentions.tasks ? { tasks: body.mentions.tasks.map((item) => ({
            id: item.id, name: item.name, ...(item.shortId === undefined ? {} : { shortId: item.shortId }),
          })) } : {}),
          ...(body.mentions.knowledge ? { knowledge: body.mentions.knowledge.map((item) => ({ id: item.id, name: item.name })) } : {}),
          ...(body.mentions.agents ? { agents: body.mentions.agents.map((item) => ({ id: item.id, name: item.name })) } : {}),
        }
      : undefined;
    let triggered: { attemptId: string; requestId: string } | null = null;
    try {
      triggered = await triggerSmartTeamFromChat({
        actorUserId: actor.userId,
        taskId,
        projectId,
        messageId: result.messageId,
        objective: body.body,
        mentions: shapedMentions,
      });
    } catch {
      // 承接失败不能吞掉：消息已落库，但要让调用方知道这轮没跑起来。
      triggered = null;
    }
    return applyDesktopCors(NextResponse.json({
      ok: true,
      result: triggered ? { ...result, smartTeam: triggered } : result,
    }, { status: 201 }), request, METHODS);
  } catch (error) {
    return applyDesktopCors(taskApiErrorResponse(error), request, METHODS);
  }
}
