import { createHash } from "node:crypto";
import {
  appendChatMessageRecord,
  collaborationDigest,
  createCollaborationRequestRecord,
  ensureChatRoomRecord,
  prisma,
  smartTeamIdentityDigest,
  startCollaborationAttemptRecord,
} from "@humanthread/db";
import { ensureTaskConversationForStart } from "@/lib/orchestration/group-conversation-service";
import { buildMultiTurnResultMessages, buildSmartTeamResultMessages } from "./smart-team-result-message";

const TASK_STATUSES = new Set(["todo", "in_progress", "in_review"]);

export type SmartTeamTaskAttemptErrorCode =
  | "smart_team_task_invalid"
  | "smart_team_team_invalid"
  | "smart_team_team_not_granted"
  | "smart_team_attempt_missing";

export class SmartTeamTaskAttemptError extends Error {
  readonly code: SmartTeamTaskAttemptErrorCode;
  constructor(code: SmartTeamTaskAttemptErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "SmartTeamTaskAttemptError";
    this.code = code;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function loadTask(taskId: string) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true, projectId: true, spaceId: true, title: true, contentMarkdown: true,
      shortId: true, statusCategory: true, version: true, createdById: true, assigneeUserId: true,
    },
  });
  if (!task || !task.projectId || !task.spaceId) {
    throw new SmartTeamTaskAttemptError("smart_team_task_invalid", "任务不存在或缺少项目/空间");
  }
  return task;
}

async function loadGrantedTeam(input: { task: Awaited<ReturnType<typeof loadTask>>; teamId: string }) {
  const team = await prisma.smartTeamDefinitionRecord.findUnique({
    where: { id: input.teamId },
    select: {
      id: true, spaceId: true, publishedVersion: true,
      versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, version: true, snapshot: true } },
    },
  });
  if (!team || !team.spaceId || team.spaceId !== input.task.spaceId) {
    throw new SmartTeamTaskAttemptError("smart_team_team_invalid", "智能团队不存在或不属于当前任务空间");
  }
  const grant = await prisma.smartTeamProjectGrant.findFirst({
    where: {
      teamId: team.id,
      projectDigest: smartTeamIdentityDigest("project", input.task.projectId!),
      status: "active",
    },
    select: { id: true },
  });
  if (!grant) throw new SmartTeamTaskAttemptError("smart_team_team_not_granted", "智能团队尚未授权到该项目");
  const version = team.versions[0];
  if (!version) throw new SmartTeamTaskAttemptError("smart_team_team_invalid", "智能团队没有已发布版本");
  return { team, version };
}

/**
 * 提取每个角色的模型优先级：数组顺序即优先级，网关执行时取首个可用项。
 * 只保留 agent 角色，人类角色不消费模型。
 */
function roleModelPriorities(snapshot: unknown): Array<{ roleKey: string; modelRefs: string[] }> {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
  const roles = (snapshot as { roles?: unknown }).roles;
  if (!Array.isArray(roles)) return [];
  const result: Array<{ roleKey: string; modelRefs: string[] }> = [];
  for (const role of roles) {
    if (!role || typeof role !== "object") continue;
    const value = role as { key?: unknown; kind?: unknown; modelRefs?: unknown };
    if (typeof value.key !== "string" || value.kind !== "agent") continue;
    if (!Array.isArray(value.modelRefs)) continue;
    const modelRefs = value.modelRefs.filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0);
    if (modelRefs.length > 0) result.push({ roleKey: value.key, modelRefs });
  }
  return result;
}

/** 结构化角色清单：负责人路由需要 key/name/kind，字符串摘要不够。 */
function roleCatalog(snapshot: unknown): Array<{ key: string; name: string; kind: string }> {
  const roles = (snapshot as { roles?: unknown }).roles;
  if (!Array.isArray(roles)) return [];
  return roles.flatMap((role) => {
    if (!role || typeof role !== "object") return [];
    const value = role as { key?: unknown; name?: unknown; kind?: unknown };
    if (typeof value.key !== "string") return [];
    return [{
      key: value.key,
      name: typeof value.name === "string" ? value.name : value.key,
      kind: typeof value.kind === "string" ? value.kind : "agent",
    }];
  });
}

function roleSummary(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return "";
  const roles = (snapshot as { roles?: unknown }).roles;
  if (!Array.isArray(roles)) return "";
  return roles.map((role) => {
    if (!role || typeof role !== "object") return "";
    const value = role as { name?: unknown; key?: unknown; kind?: unknown };
    return [typeof value.name === "string" ? value.name : typeof value.key === "string" ? value.key : "", typeof value.kind === "string" ? `(${value.kind})` : ""].join("");
  }).filter(Boolean).join("、");
}

export async function dispatchTaskToSmartTeam(input: {
  actorUserId: string;
  taskId: string;
  commandId: string;
  teamId: string;
  objective?: string;
  expectedArtifact?: unknown;
  /** 负责人路由结果：未指定时按团队定义兜底。 */
  route?: { kind: "lead" } | { kind: "roles"; roleKeys: string[] };
}) {
  const task = await loadTask(input.taskId);
  if (!TASK_STATUSES.has(task.statusCategory)) {
    throw new SmartTeamTaskAttemptError("smart_team_task_invalid", "当前任务状态不能派发智能团队");
  }
  const { team, version } = await loadGrantedTeam({ task, teamId: input.teamId });
  // 负责人与路由：团队定义了负责人时，未指定路由默认由负责人承接。
  const leadAgentId = typeof (version.snapshot as { leadAgentId?: unknown }).leadAgentId === "string"
    ? (version.snapshot as { leadAgentId: string }).leadAgentId
    : null;
  const leadRoute = input.route
    ?? (leadAgentId ? { kind: "lead" as const } : undefined);
  const objective = (input.objective?.trim() || task.contentMarkdown?.trim() || task.title).slice(0, 4_000);
  const roles = roleSummary(version.snapshot);
  // 先取任务会话房间：附件挂在会话上，智能员工需要能读到它们。
  const room = await ensureChatRoomRecord({ kind: "task", projectId: task.projectId!, targetId: task.id });
  const questionSnapshot = {
    schemaVersion: 1,
    source: "smart_team",
    title: task.title,
    objective,
    taskId: task.id,
    taskShortId: task.shortId,
    projectId: task.projectId,
    spaceId: task.spaceId,
    teamId: team.id,
    teamVersion: version.version,
    roles,
    // 结构化角色清单：负责人据此判断该由哪个角色承接。
    roleCatalog: roleCatalog(version.snapshot),
    // 角色级模型优先级：网关按数组顺序取首个可用模型，不可用时自动回退。
    roleModelPriorities: roleModelPriorities(version.snapshot),
    // 任务会话房间：网关据此下发会话附件给智能员工。
    roomId: room.roomId,
    // 负责人（主会话）：承接通用问题、拆解分发。
    ...(leadAgentId ? { leadAgentId } : {}),
    // 本轮由谁承接：lead 表示负责人自己答，roles 表示交给指定角色。
    ...(leadRoute ? { leadRoute } : {}),
    instruction: leadRoute?.kind === "lead"
      ? "本轮由团队负责人（主会话）承接并直接回答；不要假装是某个角色。"
      : "以品牌公关团队的角色分工完成该任务；每个角色先给出职责内判断，再由团队负责人汇总可交付结果。",
  };
  const request = await createCollaborationRequestRecord({
    projectId: task.projectId!,
    taskId: task.id,
    createdByUserId: input.actorUserId,
    commandId: `${input.commandId}:request`,
    questionSnapshot,
    ...(input.expectedArtifact === undefined ? {} : { expectedArtifact: input.expectedArtifact as never }),
  });
  const attempt = await startCollaborationAttemptRecord({
    requestId: request.requestId,
    commandId: `${input.commandId}:attempt`,
    actorUserId: input.actorUserId,
    capabilityVersionId: version.id,
    authorizedCapabilityVersionId: version.id,
    executionTarget: "local_gateway",
    inputSnapshot: { modelPolicy: null, teamId: team.id, teamVersion: version.version },
  });
  const conversation = await ensureTaskConversationForStart({ taskId: task.id, actorUserId: input.actorUserId });
  const body = [
    `任务已派发给「智能团队」。`,
    "",
    `**团队版本**：v${version.version}`,
    roles ? `**角色**：${roles}` : "",
    "",
    "团队将按角色分工执行，并在任务会话中持续汇报。",
  ].filter((line) => line !== "").join("\n");
  await appendChatMessageRecord({
    roomId: room.roomId,
    actorUserId: input.actorUserId,
    clientMessageId: `smart-team-dispatch:${request.requestId}`,
    body,
  });
  if (conversation && conversation.conversationId !== room.roomId) {
    await appendChatMessageRecord({
      roomId: conversation.conversationId,
      actorUserId: input.actorUserId,
      clientMessageId: `smart-team-dispatch:${request.requestId}:group`,
      body,
    });
  }
  return {
    requestId: request.requestId,
    attemptId: attempt.attemptId,
    attemptNo: attempt.attemptNo,
    roomId: room.roomId,
    created: request.created && attempt.created,
    teamVersion: version.version,
  };
}

export async function reconcileSmartTeamAttemptReport(input: {
  requestId: string;
  attemptId: string;
  /** 模型真实输出文本：写进会话，替代此前的角色模板空话。 */
  outputText?: string;
  /** 多轮执行的分轮产出：分条写回，发言人各不相同。 */
  turns?: unknown;
}) {
  const request = await prisma.collaborationRequestRecord.findUnique({
    where: { id: input.requestId },
    include: { attempts: { where: { id: input.attemptId } } },
  });
  const attempt = request?.attempts[0];
  if (!request || !attempt || !request.projectRef) return { applied: false, reason: "not_found" } as const;
  if (!["succeeded", "failed"].includes(attempt.status)) return { applied: false, reason: "not_terminal" } as const;
  const tasks = await prisma.task.findMany({ where: { projectId: request.projectRef }, select: { id: true, version: true, statusCategory: true, createdById: true, assigneeUserId: true } });
  const task = tasks.find((candidate) => collaborationDigest("task", candidate.id) === request.taskDigest);
  if (!task) return { applied: false, reason: "task_not_found" } as const;
  const room = await ensureChatRoomRecord({ kind: "task", projectId: request.projectRef, targetId: task.id });
  const conversation = await ensureTaskConversationForStart({ taskId: task.id, actorUserId: task.assigneeUserId ?? task.createdById });
  const succeeded = attempt.status === "succeeded";
  // 发言人用结构化身份：智能团队回复不属于任何人类成员，
  // actor 仍记任务负责人用于审计，但界面必须显示为智能团队。
  const append = async (roomId: string, suffix: string, message: string) => appendChatMessageRecord({
    roomId,
    actorUserId: task.assigneeUserId ?? task.createdById,
    clientMessageId: `smart-team-result:${attempt.id}:${suffix}`,
    body: message,
    speaker: { kind: "smart_team" },
  });
  // 多轮执行：每轮一条消息，发言人分别是负责人或具体员工。
  const multiTurn = Array.isArray(input.turns) && input.turns.length > 0;
  if (multiTurn) {
    const items = input.turns as Array<{
      id: string; kind: "lead_plan" | "role" | "lead_summary"; success: boolean; output: string;
      roleKey?: string; roleName?: string;
      speaker: { kind: "smart_team" | "smart_team_lead" | "smart_team_role"; name?: string };
      failureReason?: string;
    }>;
    const messages = buildMultiTurnResultMessages({ succeeded, turns: items });
    for (const [index, message] of messages.entries()) {
      const appendWithSpeaker = async (roomId: string, suffix: string) => appendChatMessageRecord({
        roomId,
        actorUserId: task.assigneeUserId ?? task.createdById,
        clientMessageId: `smart-team-result:${attempt.id}:${suffix}`,
        body: message.body,
        speaker: message.speaker,
      });
      await appendWithSpeaker(room.roomId, `task:turn:${index}`);
      if (conversation && conversation.conversationId !== room.roomId) {
        await appendWithSpeaker(conversation.conversationId, `group:turn:${index}`);
      }
    }
    if (succeeded) {
      const summary = "智能团队已完成本轮多轮执行，任务进入待验收。请查看各轮产出并在任务中提交验收意见。";
      await append(room.roomId, "task:summary", summary);
      if (conversation && conversation.conversationId !== room.roomId) {
        await append(conversation.conversationId, "group:summary", summary);
      }
    }
  } else {
  // 只写模型真实输出。绝不按固定角色名生成模板空话。
  const resultMessages = buildSmartTeamResultMessages({ succeeded, output: input.outputText ?? "" });
  for (const [index, message] of resultMessages.entries()) {
    await append(room.roomId, `task:${index}`, message);
    if (conversation && conversation.conversationId !== room.roomId) {
      await append(conversation.conversationId, `group:${index}`, message);
    }
  }
  }
  if (succeeded) {
    // 执行结论单独一条，便于验收时快速定位。
    const summary = "智能团队已完成本轮执行并回传结果，任务进入待验收。请查看产物并在任务中提交验收意见。";
    await append(room.roomId, "task:summary", summary);
    if (conversation && conversation.conversationId !== room.roomId) {
      await append(conversation.conversationId, "group:summary", summary);
    }
  }
  const nextStatus = succeeded ? "in_review" : "in_progress";
  if (task.statusCategory !== nextStatus) {
    await prisma.task.updateMany({
      where: { id: task.id, version: task.version, statusCategory: task.statusCategory },
      data: { version: { increment: 1 }, statusCategory: nextStatus, status: nextStatus === "in_review" ? "verifying" : "active" },
    });
    await prisma.taskActivity.create({
      data: {
        id: digest(`smart-team-activity:${attempt.id}`).slice(0, 32),
        taskId: task.id,
        type: succeeded ? "smart_team_completed" : "smart_team_failed",
        actorType: "system",
        message: succeeded ? "智能团队执行完成，任务进入待验收" : "智能团队执行失败，任务保持进行中",
        correlationId: `smart-team:${input.requestId}`,
      },
    });
  }
  return { applied: true, taskId: task.id, status: nextStatus } as const;
}
