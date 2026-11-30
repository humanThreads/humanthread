import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@humanthread/db";
import { createUserTask } from "@/lib/tasks/task-commands";
import {
  detachChildTask,
  linkTaskRelation,
  listTaskRelationCandidates,
  unlinkTaskRelation,
} from "@/lib/tasks/task-relations";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create_child"),
    commandId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(191),
    contentMarkdown: z.string().max(100_000).optional(),
    assigneeUserId: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    action: z.literal("link"),
    relatedTaskId: z.string().trim().min(1).max(96),
    relationType: z.enum(["blocks", "relates"]),
  }),
]);

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : "任务关系操作失败";
  const status = message.includes("authentication") ? 401 : /access|permission|范围|权限/iu.test(message) ? 403 : /not found|不存在/iu.test(message) ? 404 : 400;
  return NextResponse.json({ ok: false, error: message }, { status });
}

export async function GET(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const query = new URL(request.url).searchParams.get("q") ?? "";
    return NextResponse.json({ ok: true, candidates: await listTaskRelationCandidates({ userId: actor.userId, taskId, query }) });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const body = bodySchema.parse(await request.json());
    if (body.action === "link") {
      return NextResponse.json({
        ok: true,
        result: await linkTaskRelation({ userId: actor.userId, taskId, relatedTaskId: body.relatedTaskId, relationType: body.relationType }),
      }, { status: 201 });
    }
    const parent = await prisma.task.findUnique({ where: { id: taskId }, select: { spaceId: true, projectId: true } });
    if (!parent) return NextResponse.json({ ok: false, error: "父任务不存在" }, { status: 404 });
    const result = await createUserTask({
      actor: { type: "user", id: actor.userId },
      commandId: body.commandId,
      correlationId: `task:${taskId}:child`,
      payload: {
        spaceId: parent.spaceId,
        parentTaskId: taskId,
        title: body.title,
        ...(parent.projectId ? { projectId: parent.projectId } : {}),
        ...(body.contentMarkdown ? { contentMarkdown: body.contentMarkdown } : {}),
        ...(body.assigneeUserId ? { assigneeUserId: body.assigneeUserId } : {}),
      },
    });
    return NextResponse.json({ ok: true, result }, { status: 201 });
  } catch (error) { return failure(error); }
}

export async function DELETE(request: Request, context: { params: Promise<{ taskId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { taskId } = await context.params;
    const searchParams = new URL(request.url).searchParams;
    const dependencyId = searchParams.get("dependencyId");
    const childTaskId = searchParams.get("childTaskId");
    if (dependencyId) {
      return NextResponse.json({ ok: true, result: await unlinkTaskRelation({ userId: actor.userId, taskId, dependencyId }) });
    }
    if (childTaskId) {
      return NextResponse.json({ ok: true, result: await detachChildTask({ userId: actor.userId, taskId, childTaskId }) });
    }
    return NextResponse.json({ ok: false, error: "dependencyId 或 childTaskId 不能为空" }, { status: 400 });
  } catch (error) { return failure(error); }
}
