import {
  addTaskToGroupConversationRecord,
  appendChatMessageRecord,
  assertCanReadProject,
  chatDigest,
  createGroupConversationRecord,
  findGroupConversationForTask,
  listGroupConversationRecords,
  prisma,
  readGroupConversationRecord,
} from "@humanthread/db";
import { filterVisibleChatMessages, type ChatMessageMentions } from "@humanthread/orchestration-core";
import { listChatAttachments } from "./chat-attachments";

export type GroupConversationErrorCode =
  | "conversation_invalid_request"
  | "conversation_forbidden"
  | "conversation_not_found"
  | "conversation_task_mismatch"
  | "conversation_attachment_invalid";

export class GroupConversationError extends Error {
  readonly code: GroupConversationErrorCode;
  constructor(code: GroupConversationErrorCode, message: string) { super(`${code}: ${message}`); this.name = "GroupConversationError"; this.code = code; }
}

function text(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new GroupConversationError("conversation_invalid_request", `${field} 无效`);
  return value.trim();
}

export interface GroupConversationView {
  id: string;
  projectId: string;
  title: string;
  participantDigests: string[];
  taskDigests: string[];
  messageCount: number;
  updatedAt: string;
  unreadCount: number;
  lastMessage?: { body: string; createdAt: string };
}

async function validateTasks(projectId: string, taskIds: readonly string[]): Promise<void> {
  if (!taskIds.length) return;
  const rows = await prisma.task.findMany({ where: { id: { in: [...new Set(taskIds)] } }, select: { id: true, projectId: true } });
  if (rows.length !== new Set(taskIds).size || rows.some((task) => task.projectId !== projectId)) {
    throw new GroupConversationError("conversation_task_mismatch", "任务不存在或不属于当前项目");
  }
}

export async function createGroupConversation(input: {
  actorUserId: string; projectId: string; title: string; participantUserIds?: readonly string[];
  taskIds?: readonly string[]; commandId: string;
}): Promise<{ conversationId: string; created: boolean }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 96);
  const projectId = text(input.projectId, "projectId", 64);
  const title = text(input.title, "title", 191);
  const commandId = text(input.commandId, "commandId", 128);
  await assertCanReadProject({ userId: actorUserId, projectId });
  await validateTasks(projectId, input.taskIds ?? []);
  return createGroupConversationRecord({
    projectId, title, creatorUserId: actorUserId, commandId,
    participantUserIds: input.participantUserIds ?? [], taskIds: input.taskIds ?? [],
  });
}

export async function listVisibleGroupConversations(input: { actorUserId: string; projectIds: readonly string[] }): Promise<GroupConversationView[]> {
  const actorDigest = chatDigest("actor", input.actorUserId);
  const rows = (await listGroupConversationRecords({ projectIds: input.projectIds }))
    .filter((row) => row.creatorDigest === actorDigest || row.participantDigests.includes(actorDigest));
  const recent = rows.length ? await prisma.chatMessageRecord.findMany({
    where: { roomId: { in: rows.map((row) => row.id) } },
    orderBy: { createdAt: "desc" }, take: 500,
    select: { roomId: true, body: true, createdAt: true },
  }) : [];
  const lastByRoom = new Map<string, { body: string; createdAt: string }>();
  for (const message of recent) if (!lastByRoom.has(message.roomId)) lastByRoom.set(message.roomId, { body: message.body, createdAt: message.createdAt.toISOString() });
  return rows.map((row) => ({
      id: row.id, projectId: row.projectId, title: row.title,
      participantDigests: row.participantDigests, taskDigests: row.taskDigests,
      messageCount: row.lastSequence, updatedAt: row.updatedAt,
      unreadCount: 0,
      ...(lastByRoom.has(row.id) ? { lastMessage: lastByRoom.get(row.id)! } : {}),
    }));
}

export async function addTaskToGroupConversation(input: {
  actorUserId: string; conversationId: string; taskId: string;
}): Promise<{ conversationId: string; added: boolean }> {
  const record = await readGroupConversationRecord({ conversationId: input.conversationId });
  if (!record) throw new GroupConversationError("conversation_not_found", "会话不存在");
  const actorDigest = chatDigest("actor", input.actorUserId);
  if (record.creatorDigest !== actorDigest && !record.participantDigests.includes(actorDigest)) {
    throw new GroupConversationError("conversation_forbidden", "没有当前会话权限");
  }
  const task = await prisma.task.findUnique({ where: { id: input.taskId }, select: { projectId: true } });
  if (!task?.projectId || chatDigest("project", task.projectId) !== record.projectId) {
    throw new GroupConversationError("conversation_task_mismatch", "任务不属于当前会话项目");
  }
  return addTaskToGroupConversationRecord(input);
}

export async function loadGroupConversationView(input: {
  actorUserId: string;
  conversationId: string;
  /** 只返回序号大于该值的消息，供客户端增量拉取；不传则返回全部。 */
  afterSequence?: number;
}): Promise<{ roomId: string; title: string; messages: ReturnType<typeof filterVisibleChatMessages>; participantDigests: string[]; taskDigests: string[]; unreadCount: number }> {
  const record = await readGroupConversationRecord({ conversationId: input.conversationId });
  if (!record || !record.room) throw new GroupConversationError("conversation_not_found", "会话不存在");
  const actorDigest = chatDigest("actor", input.actorUserId);
  if (record.creatorDigest !== actorDigest && !record.participantDigests.includes(actorDigest)) {
    throw new GroupConversationError("conversation_forbidden", "没有当前会话权限");
  }
  const visible = new Set([record.id]);
  const all = filterVisibleChatMessages(record.room, visible);
  const selected = input.afterSequence === undefined
    ? all
    : all.filter((message) => message.sequence > input.afterSequence!);
  // 把消息上的附件 id 换成可渲染的元数据。
  const attachmentIds = [...new Set(selected.flatMap((message) => message.attachmentIds ?? []))];
  const attachmentIndex = attachmentIds.length > 0
    ? await listChatAttachments({ attachmentIds })
    : new Map();
  const messages = selected.map((message) => ({
    ...message,
    ...(message.attachmentIds && message.attachmentIds.length > 0
      ? { attachments: message.attachmentIds.map((id) => attachmentIndex.get(id)).filter(Boolean) }
      : {}),
  }));
  return {
    roomId: record.id,
    title: record.title,
    messages,
    participantDigests: record.participantDigests,
    taskDigests: record.taskDigests,
    unreadCount: 0,
  };
}

/**
 * 执行消息里 @ 带来的会话增量操作：
 * - @任务 → 会话关联该任务
 * - @团队 → 该团队全部智能成员加入会话
 *
 * 设计为幂等：重复 @ 同一对象不会重复添加。
 */
export async function applyMentionsToConversation(input: {
  conversationId: string;
  actorUserId: string;
  mentions: ChatMessageMentions | null | undefined;
}): Promise<{ linkedTaskIds: string[]; joinedTeamIds: string[] }> {
  const { resolveAtActions } = await import("./conversation-at-actions");
  const actions = resolveAtActions(input.mentions);
  const linkedTaskIds: string[] = [];
  for (const taskId of actions.linkTaskIds) {
    const result = await addTaskToGroupConversationRecord({
      conversationId: input.conversationId,
      taskId,
      actorUserId: input.actorUserId,
    }).catch(() => null);
    if (result?.added) linkedTaskIds.push(taskId);
  }
  const joinedTeamIds: string[] = [];
  for (const teamId of actions.joinTeamIds) {
    const added = await addTeamMembersToConversation({
      conversationId: input.conversationId,
      teamId,
      actorUserId: input.actorUserId,
    }).catch(() => null);
    if (added && added.length > 0) joinedTeamIds.push(teamId);
  }
  return { linkedTaskIds, joinedTeamIds };
}

export async function postGroupConversationMessage(input: {
  actorUserId: string;
  conversationId: string;
  clientMessageId: string;
  body: string;
  /** 已上传的会话附件 id，随消息一起落库。 */
  attachmentIds?: string[] | undefined;
  /** @ 提及的项目 / 知识库 / 智能员工。 */
  mentions?: ChatMessageMentions | undefined;
}): Promise<{ messageId: string; sequence: number; duplicate: boolean }> {
  const record = await readGroupConversationRecord({ conversationId: input.conversationId });
  if (!record) throw new GroupConversationError("conversation_not_found", "会话不存在");
  const actorDigest = chatDigest("actor", input.actorUserId);
  if (record.creatorDigest !== actorDigest && !record.participantDigests.includes(actorDigest)) {
    throw new GroupConversationError("conversation_forbidden", "没有当前会话权限");
  }
  const clientMessageId = text(input.clientMessageId, "clientMessageId", 128);
  const body = text(input.body, "body", 8_000);
  // 附件必须属于本会话，避免把别的会话附件挂到这条消息上。
  if (input.attachmentIds && input.attachmentIds.length > 0) {
    const owned = await prisma.chatAttachment.findMany({
      where: { id: { in: input.attachmentIds }, roomId: record.id, deletedAt: null },
      select: { id: true },
    });
    if (owned.length !== input.attachmentIds.length) {
      throw new GroupConversationError("conversation_attachment_invalid", "附件不属于当前会话");
    }
  }
  return appendChatMessageRecord({
    roomId: record.id, actorUserId: input.actorUserId, clientMessageId, body,
    ...(input.attachmentIds && input.attachmentIds.length > 0 ? { attachmentIds: input.attachmentIds } : {}),
    ...(input.mentions ? { mentions: input.mentions } : {}),
    visibleRoomIds: new Set([record.id]),
  });
}

export async function ensureTaskConversationForStart(input: { taskId: string; actorUserId: string }): Promise<{ conversationId: string; created: boolean } | null> {
  const task = await prisma.task.findUnique({ where: { id: input.taskId }, select: { id: true, title: true, projectId: true, createdById: true, assigneeUserId: true } });
  if (!task?.projectId) return null;
  const existing = await findGroupConversationForTask({ projectId: task.projectId, taskId: task.id });
  if (existing) return { conversationId: existing.id, created: false };
  return createGroupConversationRecord({
    projectId: task.projectId, title: task.title, creatorUserId: input.actorUserId || task.createdById || task.assigneeUserId || "",
    participantUserIds: [task.createdById, task.assigneeUserId].filter((value): value is string => Boolean(value)),
    taskIds: [task.id], commandId: `task-start-conversation:${task.id}:${Date.now()}`,
  });
}

/**
 * 把团队的全部智能成员加入会话。
 *
 * 成员可能同时属于多个团队，所以按智能体成员去重后追加；
 * 团队没有可用成员时返回空数组。
 */
export async function addTeamMembersToConversation(input: {
  conversationId: string;
  teamId: string;
  actorUserId: string;
}): Promise<string[]> {
  const version = await prisma.smartTeamVersionRecord.findFirst({
    where: { definitionId: input.teamId },
    select: { snapshot: true },
    orderBy: { version: "desc" },
  });
  const roles = (version?.snapshot as { roles?: Array<{ kind?: unknown; memberIds?: unknown }> } | null)?.roles ?? [];
  const agentIds = roles
    .filter((role) => role.kind === "agent")
    .flatMap((role) => (Array.isArray(role.memberIds) ? role.memberIds : []))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (agentIds.length === 0) return [];
  const room = await prisma.chatRoomRecord.findUnique({
    where: { id: input.conversationId },
    select: { id: true, kind: true, participantDigests: true },
  });
  if (!room || room.kind !== "group") return [];
  const actorDigest = chatDigest("actor", input.actorUserId);
  const current = Array.isArray(room.participantDigests)
    ? (room.participantDigests as unknown[]).filter((item): item is string => typeof item === "string")
    : [];
  // 智能体成员也按 actor 摘要参与，与人类成员同一套身份口径。
  const incoming = agentIds.map((id) => chatDigest("actor", id)).filter((digest) => !current.includes(digest));
  if (incoming.length === 0) return [];
  await prisma.chatRoomRecord.update({
    where: { id: room.id },
    data: { participantDigests: [...current, ...incoming], updatedAt: new Date() },
  });
  return incoming;
}
