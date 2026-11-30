import { NextResponse } from "next/server";
import { z } from "zod";
import { applyMentionsToConversation, loadGroupConversationView, postGroupConversationMessage } from "@/lib/orchestration/group-conversation-service";
import { resolveConversationTask, triggerSmartTeamFromChat } from "@/lib/tasks/smart-team-chat-trigger";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { taskApiErrorResponse } from "../../../../../lib/tasks/task-api";
import { applyDesktopCors, createDesktopCorsPreflightResponse } from "../../../../../lib/desktop/desktop-cors";

const schema = z.object({
  clientMessageId: z.string().trim().min(1).max(128),
  body: z.string().trim().min(1).max(8_000),
  // 已上传的会话附件 id；与消息一起落库。
  attachmentIds: z.array(z.string().trim().regex(/^[a-f0-9]{32}$/)).max(10).optional(),
  // @ 提及：项目 / 知识库 / 智能员工。
  mentions: z.object({
    tasks: z.array(z.object({
      id: z.string().trim().min(1).max(96),
      name: z.string().trim().min(1).max(191),
      shortId: z.string().trim().min(1).max(32).optional(),
    })).max(32).optional(),
    // @ 团队：该团队全部智能成员加入会话。
    teams: z.array(z.object({
      id: z.string().trim().min(1).max(96),
      name: z.string().trim().min(1).max(191),
    })).max(16).optional(),
    knowledge: z.array(z.object({ id: z.string().trim().min(1).max(96), name: z.string().trim().min(1).max(191) })).max(32).optional(),
    agents: z.array(z.object({ id: z.string().trim().min(1).max(96), name: z.string().trim().min(1).max(191) })).max(32).optional(),
  }).strict().optional(),
});
const METHODS = ["OPTIONS", "GET", "POST"] as const;

export function OPTIONS(request: Request) { return createDesktopCorsPreflightResponse(request, METHODS); }

export async function GET(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { conversationId } = await context.params;
    // 增量拉取：客户端带 afterSequence 时只取更新的消息，避免整页刷新。
    const rawAfter = new URL(request.url).searchParams.get("afterSequence");
    const afterSequence = rawAfter === null ? undefined : Number(rawAfter);
    if (afterSequence !== undefined && (!Number.isInteger(afterSequence) || afterSequence < 0)) {
      return applyDesktopCors(NextResponse.json({ ok: false, error: "afterSequence 无效" }, { status: 400 }), request, METHODS);
    }
    const view = await loadGroupConversationView({
      actorUserId: actor.userId,
      conversationId,
      ...(afterSequence === undefined ? {} : { afterSequence }),
    });
    return applyDesktopCors(NextResponse.json({ ok: true, view }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}

export async function POST(request: Request, context: { params: Promise<{ conversationId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { conversationId } = await context.params;
    const body = schema.parse(await request.json());
    // zod 推断的可选字段与 exactOptionalPropertyTypes 冲突，这里收敛成落库形状。
    const result = await postGroupConversationMessage({
      actorUserId: actor.userId,
      conversationId,
      clientMessageId: body.clientMessageId,
      body: body.body,
      ...(body.attachmentIds ? { attachmentIds: body.attachmentIds } : {}),
      // 逐项映射，避免 zod 推断的 shortId?: string|undefined 与合同类型冲突。
      ...(body.mentions ? {
        mentions: {
          ...(body.mentions.tasks ? {
            tasks: body.mentions.tasks.map((item) => ({
              id: item.id,
              name: item.name,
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
    });
    // @ 统一入口：@任务建立会话关联，@团队把成员拉进会话。
    try {
      await applyMentionsToConversation({
        conversationId,
        actorUserId: actor.userId,
        mentions: body.mentions as never,
      });
    } catch {
      // 关联失败不影响消息落库。
    }
    // 会话承接：前端会话工作台走的是这个路由，必须在这里触发智能团队。
    // 群会话没有关联任务时保持纯聊天，不拉起执行。
    let triggered: { attemptId: string; requestId: string } | null = null;
    try {
      const bound = await resolveConversationTask({ conversationId });
      if (bound) {
        triggered = await triggerSmartTeamFromChat({
          actorUserId: actor.userId,
          taskId: bound.taskId,
          projectId: bound.projectId,
          messageId: result.messageId,
          objective: body.body,
          mentions: body.mentions ? {
            ...(body.mentions.tasks ? { tasks: body.mentions.tasks.map((item) => ({
              id: item.id, name: item.name, ...(item.shortId === undefined ? {} : { shortId: item.shortId }),
            })) } : {}),
            ...(body.mentions.knowledge ? { knowledge: body.mentions.knowledge.map((item) => ({ id: item.id, name: item.name })) } : {}),
            ...(body.mentions.agents ? { agents: body.mentions.agents.map((item) => ({ id: item.id, name: item.name })) } : {}),
          } : undefined,
        });
      }
    } catch {
      // 承接失败不影响消息落库，但不能假装跑过了。
      triggered = null;
    }
    return applyDesktopCors(NextResponse.json({
      ok: true,
      result: triggered ? { ...result, smartTeam: triggered } : result,
    }, { status: 201 }), request, METHODS);
  } catch (error) { return applyDesktopCors(taskApiErrorResponse(error), request, METHODS); }
}
