import type { ChatMessageMentions } from "@humanthread/orchestration-core";
import { selectExecutingTeams } from "./smart-team-team-selection";

/**
 * 判断一条会话消息是否应该触发智能团队执行。
 *
 * 规则：@ 了智能员工或任务才触发；只 @ 知识库只是补充上下文，
 * 不应该每次说话都拉起一轮执行。
 */
/**
 * 承接决策：
 * - explicit：用户 @ 了智能员工或任务，明确指派；
 * - lead：没有点名，但团队配了负责人，由主会话默认承接；
 * - none：既没点名也没负责人，只落消息不执行。
 */
export type SmartTeamTriggerDecision = "explicit" | "lead" | "none";

export function resolveTriggerDecision(input: {
  mentions: ChatMessageMentions | undefined | null;
  hasLeadAgent: boolean;
}): SmartTeamTriggerDecision {
  if (shouldTriggerSmartTeam(input.mentions)) return "explicit";
  return input.hasLeadAgent ? "lead" : "none";
}

export function shouldTriggerSmartTeam(mentions: ChatMessageMentions | undefined | null): boolean {
  if (!mentions) return false;
  const agents = mentions.agents?.length ?? 0;
  const tasks = mentions.tasks?.length ?? 0;
  return agents > 0 || tasks > 0;
}

import { chatDigest, prisma, readGroupConversationRecord, smartTeamIdentityDigest } from "@humanthread/db";
import { dispatchTaskToSmartTeam } from "./smart-team-task-attempt";

/**
 * 会话里 @ 了智能员工或任务后，真正拉起一轮智能团队执行。
 *
 * 找不到可用团队时返回 null（例如项目没有授权任何团队），
 * 由调用方决定是否提示用户，而不是静默失败。
 */
export async function triggerSmartTeamFromChat(input: {
  actorUserId: string;
  taskId: string;
  projectId: string;
  messageId: string;
  objective: string;
  mentions: ChatMessageMentions | null | undefined;
}): Promise<{ attemptId: string; requestId: string } | null> {
  // 项目下所有已授权团队：@ 团队时可能多个团队同时参与。
  const grants = await prisma.smartTeamProjectGrant.findMany({
    where: {
      projectDigest: smartTeamIdentityDigest("project", input.projectId),
      status: "active",
    },
    select: { teamId: true },
    orderBy: { updatedAt: "desc" },
  });
  const grantedTeamIds = grants.map((item) => item.teamId);
  if (grantedTeamIds.length === 0) return null;
  // @ 了团队就用 @ 的（可多个），否则回退到授权的第一个团队。
  const mentionedTeamIds = (input.mentions?.teams ?? [])
    .map((team) => team.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const executingTeamIds = selectExecutingTeams({ grantedTeamIds, mentionedTeamIds });
  const primaryTeamId = executingTeamIds[0];
  if (!primaryTeamId) return null;
  const grant = { teamId: primaryTeamId };
  // 会话默认由负责人承接：没有点名时，团队配了负责人就由主会话承接。
  const hasLead = await teamHasLeadAgent(grant.teamId);
  const decision = resolveTriggerDecision({ mentions: input.mentions, hasLeadAgent: hasLead });
  if (decision === "none") return null;
  const route = await resolveLeadRouteForMessage(input);
  // 把 @ 到的对象写进目标描述，团队执行时就知道用户点名了什么。
  const mentioned = [
    ...(input.mentions?.agents ?? []).map((agent) => (agent.name ? `智能员工「${agent.name}」` : null)),
    ...(input.mentions?.tasks ?? []).map((task) => (task.shortId ? `任务「${task.shortId}」` : task.name ? `任务「${task.name}」` : null)),
  ].filter((item): item is string => Boolean(item));
  const objective = (mentioned.length > 0
    ? `${input.objective}\n\n用户点名：${mentioned.join("、")}`
    : input.objective).slice(0, 4_000);
  const result = await dispatchTaskToSmartTeam({
    actorUserId: input.actorUserId,
    taskId: input.taskId,
    // 用消息 ID 作为幂等键的一部分，避免重复消息重复派发。
    commandId: `chat-trigger:${input.messageId}`,
    teamId: grant.teamId,
    objective,
    route,
  });
  return { attemptId: result.attemptId, requestId: result.requestId };
}

/** 指定团队是否配置了负责人（主会话）。 */
async function teamHasLeadAgent(teamId: string): Promise<boolean> {
  const version = await prisma.smartTeamVersionRecord.findFirst({
    where: { definitionId: teamId },
    select: { snapshot: true },
    orderBy: { version: "desc" },
  });
  const snapshot = version?.snapshot as { leadAgentId?: unknown } | null;
  return typeof snapshot?.leadAgentId === "string" && snapshot.leadAgentId.length > 0;
}

/**
 * 解析本轮由谁承接：
 * - 用户 @ 了角色 → 直接交给该角色（绕过负责人判断）；
 * - 否则交给负责人（主会话）自己判断。
 */
async function resolveLeadRouteForMessage(input: {
  projectId: string;
  mentions: ChatMessageMentions | null | undefined;
}): Promise<{ kind: "lead" } | { kind: "roles"; roleKeys: string[] }> {
  const mentionedAgentIds = (input.mentions?.agents ?? []).map((agent) => agent.id);
  if (mentionedAgentIds.length === 0) return { kind: "lead" };
  // 把被 @ 的智能体映射回角色 key，便于按角色承接。
  const grant = await prisma.smartTeamProjectGrant.findFirst({
    where: { projectDigest: smartTeamIdentityDigest("project", input.projectId), status: "active" },
    select: { teamId: true },
    orderBy: { updatedAt: "desc" },
  });
  if (!grant) return { kind: "lead" };
  const version = await prisma.smartTeamVersionRecord.findFirst({
    where: { definitionId: grant.teamId },
    select: { snapshot: true },
    orderBy: { version: "desc" },
  });
  const roles = (version?.snapshot as { roles?: Array<{ key?: unknown; memberIds?: unknown }> } | null)?.roles ?? [];
  const matched: string[] = [];
  for (const role of roles) {
    if (typeof role.key !== "string" || !Array.isArray(role.memberIds)) continue;
    const digests = role.memberIds.filter((id): id is string => typeof id === "string");
    if (digests.some((digest) => mentionedAgentIds.some((id) => id === digest))) matched.push(role.key);
  }
  return matched.length > 0 ? { kind: "roles", roleKeys: matched } : { kind: "lead" };
}

/**
 * 从群会话解析出可用于承接的任务。
 *
 * 群会话的 taskDigests 是 task id 的摘要，需要反查真实任务；
 * 没有关联任务时返回 null（纯聊天会话不触发智能团队）。
 */
export async function resolveConversationTask(input: {
  conversationId: string;
}): Promise<{ taskId: string; projectId: string } | null> {
  const room = await prisma.chatRoomRecord.findUnique({
    where: { id: input.conversationId },
    select: { id: true, kind: true },
  });
  if (!room || room.kind !== "group") return null;
  const conversation = await readGroupConversationRecord({ conversationId: input.conversationId });
  if (!conversation || conversation.taskDigests.length === 0) return null;
  // 注意：conversation.projectId 是项目摘要（digest），不是真实项目 id，
  // 不能直接拿它过滤任务。这里按摘要反查，命中即返回真实任务与项目。
  const tasks = await prisma.task.findMany({
    select: { id: true, projectId: true },
    take: 2_000,
  });
  // 群会话的 taskDigests 由 chatDigest("task", id) 生成，
  // 与智能团队的 smartTeamIdentityDigest 域不同，不能混用。
  const byDigest = new Map(tasks.flatMap((task) => (
    task.projectId ? [[chatDigest("task", task.id), task] as const] : []
  )));
  for (const digest of conversation.taskDigests) {
    const task = byDigest.get(digest);
    if (task?.projectId) return { taskId: task.id, projectId: task.projectId };
  }
  return null;
}
