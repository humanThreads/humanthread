import {
  advanceChatReadCursorRecord,
  appendChatMessageRecord,
  assertCanReadProject,
  assertCanWriteProject,
  chatDigest,
  ensureChatRoomRecord,
  findGroupConversationForTask,
  prisma,
  readChatRoomRecord,
} from "@humanthread/db";
import {
  buildChatNotificationPreviews,
  countUnreadChatMessages,
  filterVisibleChatMessages,
  isChatAttachmentVisible,
  type ChatMessage,
  type ChatRoom,
  type ChatMessageMentions,
} from "@humanthread/orchestration-core";

export type TaskChatServiceErrorCode =
  | "chat_forbidden"
  | "chat_invalid_request"
  | "chat_room_not_found"
  | "chat_attachment_forbidden"
  | "chat_task_not_found"
  | "chat_milestone_not_found";

export class TaskChatServiceError extends Error {
  readonly code: TaskChatServiceErrorCode;

  constructor(code: TaskChatServiceErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "TaskChatServiceError";
    this.code = code;
  }
}

export interface TaskChatServiceDependencies {
  authorizeTaskRead(input: { userId: string; projectId: string; taskId: string }): Promise<boolean>;
  authorizeTaskWrite(input: { userId: string; projectId: string; taskId: string }): Promise<boolean>;
  authorizeMilestoneRead(input: { userId: string; projectId: string; milestoneId: string }): Promise<boolean>;
  authorizeMilestoneWrite(input: { userId: string; projectId: string; milestoneId: string }): Promise<boolean>;
  ensureRoom(input: { projectId: string; taskId: string }): Promise<{ roomId: string; created: boolean }>;
  ensureMilestoneRoom(input: { projectId: string; milestoneId: string }): Promise<{ roomId: string; created: boolean }>;
  loadRoom(input: { roomId: string }): Promise<ChatRoom | null>;
  appendMessage(input: {
    roomId: string; actorUserId: string; clientMessageId: string; body: string;
    replyToId?: string; quotedMessageIds?: string[]; mentionedUserIds?: string[];
    attachmentIds?: string[]; linkedRoomIds?: string[]; visibleRoomIds?: ReadonlySet<string>;
    now?: string; notify?: boolean;
  }): Promise<{ messageId: string; sequence: number; duplicate: boolean }>;
  advanceCursor(input: { roomId: string; actorUserId: string; sequence: number }): Promise<{ lastSequence: number }>;
}

const defaults: TaskChatServiceDependencies = {
  authorizeTaskRead: async ({ userId, projectId }) => {
    try {
      await assertCanReadProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  authorizeTaskWrite: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  authorizeMilestoneRead: async ({ userId, projectId }) => {
    try {
      await assertCanReadProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  authorizeMilestoneWrite: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  ensureRoom: ({ projectId, taskId }) => ensureChatRoomRecord({ kind: "task", projectId, targetId: taskId }),
  ensureMilestoneRoom: ({ projectId, milestoneId }) => ensureChatRoomRecord({ kind: "milestone", projectId, targetId: milestoneId }),
  loadRoom: async ({ roomId }) => readChatRoomRecord({ roomId }),
  appendMessage: (input) => appendChatMessageRecord(input),
  advanceCursor: (input) => advanceChatReadCursorRecord(input),
};

function text(value: unknown, field: string, max = 8_000): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new TaskChatServiceError("chat_invalid_request", `${field} 无效`);
  }
  return value.trim();
}

async function requireRead(
  input: { actorUserId: string; projectId: string; taskId: string },
  deps: TaskChatServiceDependencies,
): Promise<void> {
  if (!await deps.authorizeTaskRead({ userId: input.actorUserId, projectId: input.projectId, taskId: input.taskId })) {
    throw new TaskChatServiceError("chat_forbidden", "没有当前任务的读取权限");
  }
}

async function requireWrite(
  input: { actorUserId: string; projectId: string; taskId: string },
  deps: TaskChatServiceDependencies,
): Promise<void> {
  if (!await deps.authorizeTaskWrite({ userId: input.actorUserId, projectId: input.projectId, taskId: input.taskId })) {
    throw new TaskChatServiceError("chat_forbidden", "没有当前任务的写权限");
  }
}

async function roomFor(
  input: { projectId: string; taskId: string },
  deps: TaskChatServiceDependencies,
): Promise<string> {
  return (await deps.ensureRoom(input)).roomId;
}

async function loadRoomOrThrow(roomId: string, deps: TaskChatServiceDependencies): Promise<ChatRoom> {
  const room = await deps.loadRoom({ roomId });
  if (!room) throw new TaskChatServiceError("chat_room_not_found", "聊天室不存在");
  return room;
}

export interface LoadTaskChatViewInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  visibleRoomIds: ReadonlySet<string>;
}

export interface TaskChatView {
  roomId: string;
  conversationId?: string;
  messages: ChatMessage[];
  unreadCount: number;
  mentions?: Array<{ messageId: string; sequence: number; authorUserId: string; body: string }>;
  notifications: Array<{ messageId: string; sequence: number; authorUserId: string; body: string }>;
  cursor: number;
}

export async function loadTaskChatView(
  input: LoadTaskChatViewInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<TaskChatView> {
  await requireRead(input, deps);
  const roomId = await roomFor(input, deps);
  const room = await loadRoomOrThrow(roomId, deps);
  const groupConversationId = await findGroupConversationForTask({ projectId: input.projectId, taskId: input.taskId }).then((group) => group?.id).catch(() => undefined);
  const messages = filterVisibleChatMessages(room, input.visibleRoomIds);
  return {
    roomId,
    ...(groupConversationId ? { conversationId: groupConversationId } : {}),
    messages,
    mentions: filterVisibleChatMessages(room, input.visibleRoomIds)
      .filter((message) => {
        const actor = chatDigest("actor", input.actorUserId);
        return message.authorUserId !== actor && (message.mentionedUserIds.includes(actor) || message.mentionedUserIds.includes(input.actorUserId));
      })
      .map((message) => ({ messageId: message.id, sequence: message.sequence, authorUserId: message.authorUserId, body: message.body.slice(0, 120) })),
    unreadCount: countUnreadChatMessages(room, { userId: input.actorUserId, visibleRoomIds: input.visibleRoomIds }),
    notifications: buildChatNotificationPreviews(room, {
      userId: input.actorUserId, visibleRoomIds: input.visibleRoomIds, limit: 20, maxBodyLength: 120,
    }),
    cursor: room.cursors.find((cursor) => cursor.userId === input.actorUserId)?.lastSequence ?? 0,
  };
}

export interface PostTaskChatMessageInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  clientMessageId: string;
  body: string;
  replyToId?: string;
  quotedMessageIds?: string[];
  mentionedUserIds?: string[];
  /** @ 提及的项目 / 知识库 / 智能员工。 */
  mentions?: ChatMessageMentions | undefined;
  attachmentIds?: string[];
  linkedRoomIds?: string[];
  visibleRoomIds: ReadonlySet<string>;
}

export async function postTaskChatMessage(
  input: PostTaskChatMessageInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<{ messageId: string; sequence: number; duplicate: boolean }> {
  await requireWrite(input, deps);
  const clientMessageId = text(input.clientMessageId, "clientMessageId", 128);
  const body = text(input.body, "body", 8_000);
  const roomId = await roomFor(input, deps);
  return deps.appendMessage({
    roomId, actorUserId: input.actorUserId, clientMessageId, body,
    ...(input.replyToId ? { replyToId: input.replyToId } : {}),
    ...(input.quotedMessageIds ? { quotedMessageIds: input.quotedMessageIds } : {}),
    ...(input.mentionedUserIds ? { mentionedUserIds: input.mentionedUserIds } : {}),
    ...(input.mentions ? { mentions: input.mentions } : {}),
    ...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}),
    ...(input.linkedRoomIds ? { linkedRoomIds: input.linkedRoomIds } : {}),
    visibleRoomIds: input.visibleRoomIds,
  });
}

export interface MarkTaskChatReadInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  sequence: number;
}

export async function markTaskChatRead(
  input: MarkTaskChatReadInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<{ lastSequence: number }> {
  await requireRead(input, deps);
  if (!Number.isInteger(input.sequence) || input.sequence < 0) {
    throw new TaskChatServiceError("chat_invalid_request", "读游标序号无效");
  }
  const roomId = await roomFor(input, deps);
  return deps.advanceCursor({ roomId, actorUserId: input.actorUserId, sequence: input.sequence });
}

export interface AppendLegacyTaskCommentInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  commentId: string;
  body: string;
  createdAt: string;
}

export async function appendLegacyTaskComment(
  input: AppendLegacyTaskCommentInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<{ messageId: string; sequence: number; duplicate: boolean }> {
  await requireWrite(input, deps);
  const commentId = text(input.commentId, "commentId", 128);
  const body = text(input.body, "body", 8_000);
  if (Number.isNaN(Date.parse(input.createdAt))) throw new TaskChatServiceError("chat_invalid_request", "评论时间无效");
  const roomId = await roomFor(input, deps);
  return deps.appendMessage({
    roomId, actorUserId: input.actorUserId, clientMessageId: `task-comment:${commentId}`, body,
    now: input.createdAt, notify: false,
  });
}

export interface ChatAttachmentAccessInput {
  actorUserId: string;
  projectId: string;
  taskId: string;
  attachmentId: string;
  visibleRoomIds: ReadonlySet<string>;
}

export async function assertChatAttachmentAccess(
  input: ChatAttachmentAccessInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<true> {
  await requireRead(input, deps);
  const roomId = await roomFor(input, deps);
  const room = await loadRoomOrThrow(roomId, deps);
  if (!isChatAttachmentVisible(room, { attachmentId: input.attachmentId, visibleRoomIds: input.visibleRoomIds })) {
    throw new TaskChatServiceError("chat_attachment_forbidden", "附件不在当前用户可见的聊天室消息中");
  }
  return true;
}

export interface LoadMilestoneChatViewInput {
  actorUserId: string;
  projectId: string;
  milestoneId: string;
  visibleRoomIds: ReadonlySet<string>;
}

export async function loadMilestoneChatView(
  input: LoadMilestoneChatViewInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<TaskChatView> {
  if (!await deps.authorizeMilestoneRead({ userId: input.actorUserId, projectId: input.projectId, milestoneId: input.milestoneId })) {
    throw new TaskChatServiceError("chat_forbidden", "没有当前里程碑的读取权限");
  }
  const roomId = (await deps.ensureMilestoneRoom({ projectId: input.projectId, milestoneId: input.milestoneId })).roomId;
  const room = await loadRoomOrThrow(roomId, deps);
  return {
    roomId,
    messages: filterVisibleChatMessages(room, input.visibleRoomIds),
    unreadCount: countUnreadChatMessages(room, { userId: input.actorUserId, visibleRoomIds: input.visibleRoomIds }),
    notifications: buildChatNotificationPreviews(room, {
      userId: input.actorUserId, visibleRoomIds: input.visibleRoomIds, limit: 20, maxBodyLength: 120,
    }),
    cursor: room.cursors.find((cursor) => cursor.userId === input.actorUserId)?.lastSequence ?? 0,
  };
}

export interface PostMilestoneChatMessageInput {
  actorUserId: string;
  projectId: string;
  milestoneId: string;
  clientMessageId: string;
  body: string;
  replyToId?: string;
  quotedMessageIds?: string[];
  mentionedUserIds?: string[];
  /** @ 提及的项目 / 知识库 / 智能员工。 */
  mentions?: ChatMessageMentions | undefined;
  attachmentIds?: string[];
  linkedRoomIds?: string[];
  visibleRoomIds: ReadonlySet<string>;
}

export async function postMilestoneChatMessage(
  input: PostMilestoneChatMessageInput,
  deps: TaskChatServiceDependencies = defaults,
): Promise<{ messageId: string; sequence: number; duplicate: boolean }> {
  if (!await deps.authorizeMilestoneWrite({ userId: input.actorUserId, projectId: input.projectId, milestoneId: input.milestoneId })) {
    throw new TaskChatServiceError("chat_forbidden", "没有当前里程碑的写权限");
  }
  const clientMessageId = text(input.clientMessageId, "clientMessageId", 128);
  const body = text(input.body, "body", 8_000);
  const roomId = (await deps.ensureMilestoneRoom({ projectId: input.projectId, milestoneId: input.milestoneId })).roomId;
  return deps.appendMessage({
    roomId, actorUserId: input.actorUserId, clientMessageId, body,
    ...(input.replyToId ? { replyToId: input.replyToId } : {}),
    ...(input.quotedMessageIds ? { quotedMessageIds: input.quotedMessageIds } : {}),
    ...(input.mentionedUserIds ? { mentionedUserIds: input.mentionedUserIds } : {}),
    ...(input.mentions ? { mentions: input.mentions } : {}),
    ...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}),
    ...(input.linkedRoomIds ? { linkedRoomIds: input.linkedRoomIds } : {}),
    visibleRoomIds: input.visibleRoomIds,
  });
}

export async function resolveTaskChatProject(input: { taskId: string }): Promise<string> {
  const task = await prisma.task.findUnique({ where: { id: input.taskId }, select: { projectId: true } });
  if (!task?.projectId) throw new TaskChatServiceError("chat_task_not_found", "任务不存在或不属于项目");
  return task.projectId;
}

export async function resolveMilestoneChatProject(input: { milestoneId: string }): Promise<string> {
  const milestone = await prisma.milestone.findUnique({ where: { id: input.milestoneId }, select: { projectId: true } });
  if (!milestone?.projectId) throw new TaskChatServiceError("chat_milestone_not_found", "里程碑不存在");
  return milestone.projectId;
}
