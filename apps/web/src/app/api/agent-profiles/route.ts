import { NextResponse } from "next/server";
import { z } from "zod";
import { createSpaceAgentProfile, setSpaceAgentProfileModel } from "@/lib/orchestration/agent-profile-commands";
import { agentProfileApiError } from "@/lib/orchestration/agent-profile-http";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const updateModelSchema = z.object({
  action: z.literal("update-model"),
  commandId: z.string().trim().min(1).max(128),
  profileId: z.string().trim().min(1).max(96),
  model: z.string().trim().max(191).nullable(),
}).strict();

const createAgentProfileSchema = z.object({
  commandId: z.string().trim().min(1).max(128),
  spaceId: z.string().trim().min(1).max(96),
  name: z.string().trim().min(1).max(191),
  provider: z.enum(["codex", "claude"]),
  model: z.string().trim().max(191).nullable().optional(),
}).strict();

export async function POST(request: Request) {
  try {
    const [actor, body] = await Promise.all([
      resolveWorkbenchApiActor(request),
      request.json(),
    ]);
    // 组织架构里编辑智能员工默认模型走这个分支；创建仍走原有结构。
    const updateModel = updateModelSchema.safeParse(body);
    if (updateModel.success) {
      const result = await setSpaceAgentProfileModel({
        actorUserId: actor.userId,
        commandId: updateModel.data.commandId,
        agentProfileId: updateModel.data.profileId,
        model: updateModel.data.model,
      });
      return NextResponse.json({ ok: true, result });
    }
    const input = createAgentProfileSchema.parse(body);
    const { model, ...profileInput } = input;
    const result = await createSpaceAgentProfile({
      actorUserId: actor.userId,
      ...profileInput,
      ...(model === undefined ? {} : { model }),
    });
    return NextResponse.json({ ok: true, result }, { status: 201 });
  } catch (error) {
    return agentProfileApiError(error);
  }
}
