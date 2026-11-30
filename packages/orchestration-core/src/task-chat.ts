import { createHash } from "node:crypto";

export type ChatRoomKind = "task" | "milestone" | "group";

export interface ChatRoomIdentity {
  kind: ChatRoomKind;
  projectId: string;
  targetId: string;
  roomId: string;
}

/** @ 提及的对象：任务、知识库文档、智能员工。 */
export interface ChatMentionRef {
  id: string;
  name: string;
  /** 任务短号，便于人和模型快速定位（如 HT100101）。 */
  shortId?: string;
}

export interface ChatMessageMentions {
  tasks?: ChatMentionRef[];
  /** @ 到的团队：该团队全部智能成员加入会话。 */
  teams?: ChatMentionRef[];
  knowledge?: ChatMentionRef[];
  agents?: ChatMentionRef[];
}

/** 结构化发言人：智能团队的回复不属于任何人类成员。 */
export interface ChatMessageSpeaker {
  kind: "smart_team" | "smart_team_lead" | "smart_team_role";
  name?: string;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  sequence: number;
  clientMessageId: string;
  authorUserId: string;
  body: string;
  replyToId?: string;
  quotedMessageIds: string[];
  mentionedUserIds: string[];
  /** 发言人：智能团队消息用于正确显示，人类消息没有该字段。 */
  speaker?: ChatMessageSpeaker;
  /** @ 提及的项目 / 知识库 / 智能员工；旧消息没有该字段。 */
  mentions?: ChatMessageMentions;
  attachmentIds: string[];
  linkedRoomIds: string[];
  createdAt: string;
}

export interface ChatReadCursor {
  userId: string;
  lastSequence: number;
  updatedAt: string;
}

export interface ChatRoom {
  identity: ChatRoomIdentity;
  nextSequence: number;
  messages: ChatMessage[];
  cursors: ChatReadCursor[];
}

export type ChatContractErrorCode =
  | "chat_invalid_input"
  | "chat_message_conflict"
  | "chat_reply_not_found"
  | "chat_quote_not_found"
  | "chat_room_forbidden";

export class ChatContractError extends Error {
  readonly code: ChatContractErrorCode;

  constructor(code: ChatContractErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ChatContractError";
    this.code = code;
  }
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;

function digest(parts: readonly string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 归一化 @ 提及：去空、去重、限制条数，避免脏数据进库。 */
function normalizeMentions(input: ChatMessageMentions | undefined): ChatMessageMentions | undefined {
  if (!input) return undefined;
  const one = (list: ChatMentionRef[] | undefined): ChatMentionRef[] | undefined => {
    if (!Array.isArray(list)) return undefined;
    const seen = new Set<string>();
    const result: ChatMentionRef[] = [];
    for (const item of list.slice(0, 32)) {
      if (!item || typeof item.id !== "string" || typeof item.name !== "string") continue;
      const id = item.id.trim();
      const name = item.name.trim();
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      // 任务的 shortId 一并保留，缺失时不写该字段。
      const rawShortId = (item as { shortId?: unknown }).shortId;
      const shortId = typeof rawShortId === "string" && rawShortId.trim() ? rawShortId.trim() : undefined;
      result.push({ id, name, ...(shortId ? { shortId } : {}) });
    }
    return result.length > 0 ? result : undefined;
  };
  const tasks = one(input.tasks);
  const teams = one(input.teams);
  const knowledge = one(input.knowledge);
  const agents = one(input.agents);
  if (!tasks && !teams && !knowledge && !agents) return undefined;
  return {
    ...(tasks ? { tasks } : {}),
    ...(teams ? { teams } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(agents ? { agents } : {}),
  };
}

function uniqueTexts(value: readonly string[] | undefined, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => !isText(item, 128))) {
    throw new ChatContractError("chat_invalid_input", `${field} 无效`);
  }
  return [...new Set(value)];
}

export function buildChatRoomIdentity(input: { kind: ChatRoomKind; projectId: string; targetId: string }): ChatRoomIdentity {
  if (input.kind !== "task" && input.kind !== "milestone") throw new ChatContractError("chat_invalid_input", "房间类型无效");
  if (!isText(input.projectId, 96) || !isText(input.targetId, 128)) throw new ChatContractError("chat_invalid_input", "房间目标无效");
  return {
    kind: input.kind,
    projectId: input.projectId,
    targetId: input.targetId,
    roomId: digest(["humanthread.chat.room", input.kind, input.projectId, input.targetId]),
  };
}

export function createChatRoom(input: { kind: ChatRoomKind; projectId: string; targetId: string }): ChatRoom {
  return { identity: buildChatRoomIdentity(input), nextSequence: 1, messages: [], cursors: [] };
}

export interface AppendChatMessageInput {
  clientMessageId: string;
  authorUserId: string;
  body: string;
  replyToId?: string;
  quotedMessageIds?: string[];
  mentionedUserIds?: string[];
  /** @ 提及的项目 / 知识库 / 智能员工，原样落库供智能团队执行时读取。 */
  mentions?: ChatMessageMentions;
  /** 发言人：智能团队写回结果时必须带上，避免显示成某个人的消息。 */
  speaker?: ChatMessageSpeaker;
  attachmentIds?: string[];
  linkedRoomIds?: string[];
  /** When provided, every linked room must be visible to the sender. */
  visibleRoomIds?: ReadonlySet<string>;
  now?: string;
}

export function appendChatMessage(
  room: ChatRoom,
  input: AppendChatMessageInput,
): { room: ChatRoom; message: ChatMessage; duplicate: boolean } {
  if (!isText(input.clientMessageId, 128)) throw new ChatContractError("chat_invalid_input", "客户端消息 ID 无效");
  if (!isText(input.authorUserId, 96)) throw new ChatContractError("chat_invalid_input", "作者无效");
  if (!isText(input.body, 8_000)) throw new ChatContractError("chat_invalid_input", "消息正文无效");
  const quotedMessageIds = uniqueTexts(input.quotedMessageIds, "引用消息");
  const mentionedUserIds = uniqueTexts(input.mentionedUserIds, "提及用户");
  const attachmentIds = uniqueTexts(input.attachmentIds, "附件");
  const linkedRoomIds = uniqueTexts(input.linkedRoomIds, "关联房间");
  const mentions = normalizeMentions(input.mentions);
  const speaker = input.speaker;
  const payload = {
    authorUserId: input.authorUserId,
    body: input.body.trim(),
    ...(input.replyToId ? { replyToId: input.replyToId } : {}),
    quotedMessageIds,
    mentionedUserIds,
    attachmentIds,
    linkedRoomIds,
    ...(mentions ? { mentions } : {}),
    ...(speaker ? { speaker } : {}),
  };
  const existing = room.messages.find((message) => message.clientMessageId === input.clientMessageId);
  if (existing) {
    const existingPayload = {
      authorUserId: existing.authorUserId,
      body: existing.body,
      ...(existing.replyToId ? { replyToId: existing.replyToId } : {}),
      quotedMessageIds: existing.quotedMessageIds,
      mentionedUserIds: existing.mentionedUserIds,
      attachmentIds: existing.attachmentIds,
      linkedRoomIds: existing.linkedRoomIds,
      ...(existing.mentions ? { mentions: existing.mentions } : {}),
      ...(existing.speaker ? { speaker: existing.speaker } : {}),
    };
    if (canonicalJson(existingPayload) !== canonicalJson(payload)) {
      throw new ChatContractError("chat_message_conflict", "同一客户端消息 ID 携带了不同内容");
    }
    return { room, message: existing, duplicate: true };
  }
  if (input.replyToId !== undefined) {
    const reply = room.messages.find((message) => message.id === input.replyToId);
    if (!reply) throw new ChatContractError("chat_reply_not_found", "回复目标不存在");
  }
  for (const quoted of quotedMessageIds) {
    if (!room.messages.some((message) => message.id === quoted)) throw new ChatContractError("chat_quote_not_found", "引用消息不存在");
  }
  if (input.visibleRoomIds && linkedRoomIds.some((roomId) => !input.visibleRoomIds!.has(roomId))) {
    throw new ChatContractError("chat_room_forbidden", "引用了不可见的房间");
  }
  const message: ChatMessage = {
    id: digest(["humanthread.chat.message", room.identity.roomId, input.clientMessageId]),
    roomId: room.identity.roomId,
    sequence: room.nextSequence,
    clientMessageId: input.clientMessageId,
    authorUserId: input.authorUserId,
    body: input.body.trim(),
    ...(input.replyToId ? { replyToId: input.replyToId } : {}),
    quotedMessageIds,
    mentionedUserIds,
    attachmentIds,
    linkedRoomIds,
    ...(mentions ? { mentions } : {}),
    ...(speaker ? { speaker } : {}),
    createdAt: input.now ?? new Date().toISOString(),
  };
  return {
    room: { ...room, nextSequence: room.nextSequence + 1, messages: [...room.messages, message] },
    message,
    duplicate: false,
  };
}

export function advanceChatReadCursor(
  room: ChatRoom,
  input: { userId: string; sequence: number; now?: string },
): ChatRoom {
  if (!isText(input.userId, 96)) throw new ChatContractError("chat_invalid_input", "读游标用户无效");
  if (!Number.isInteger(input.sequence) || input.sequence < 0) throw new ChatContractError("chat_invalid_input", "读游标序号无效");
  const maxSequence = Math.max(0, room.nextSequence - 1);
  const sequence = Math.min(input.sequence, maxSequence);
  const existing = room.cursors.find((cursor) => cursor.userId === input.userId);
  const next = Math.max(existing?.lastSequence ?? 0, sequence);
  if (existing && next === existing.lastSequence) return room;
  const cursor: ChatReadCursor = {
    userId: input.userId,
    lastSequence: next,
    updatedAt: input.now ?? new Date().toISOString(),
  };
  return {
    ...room,
    cursors: existing
      ? room.cursors.map((item) => item.userId === input.userId ? cursor : item)
      : [...room.cursors, cursor],
  };
}

export function projectTaskCommentsToChat(
  room: ChatRoom,
  comments: ReadonlyArray<{ id: string; authorUserId: string; body: string; createdAt: string }>,
): { room: ChatRoom; messages: ChatMessage[]; created: number } {
  let current = room;
  const messages: ChatMessage[] = [];
  let created = 0;
  for (const comment of comments) {
    const result = appendChatMessage(current, {
      clientMessageId: `task-comment:${comment.id}`,
      authorUserId: comment.authorUserId,
      body: comment.body,
      now: comment.createdAt,
    });
    current = result.room;
    if (!result.duplicate) {
      messages.push(result.message);
      created += 1;
    }
  }
  return { room: current, messages, created };
}

export function filterVisibleChatMessages(room: ChatRoom, visibleRoomIds: ReadonlySet<string>): ChatMessage[] {
  return room.messages.filter((message) =>
    visibleRoomIds.has(message.roomId) && message.linkedRoomIds.every((roomId) => visibleRoomIds.has(roomId)),
  );
}

export function countUnreadChatMessages(
  room: ChatRoom,
  input: { userId: string; visibleRoomIds: ReadonlySet<string> },
): number {
  const cursor = room.cursors.find((item) => item.userId === input.userId)?.lastSequence ?? 0;
  return filterVisibleChatMessages(room, input.visibleRoomIds)
    .filter((message) => message.sequence > cursor).length;
}

export function buildChatNotificationPreviews(
  room: ChatRoom,
  input: {
    userId: string;
    visibleRoomIds: ReadonlySet<string>;
    limit?: number;
    maxBodyLength?: number;
  },
): Array<{ messageId: string; sequence: number; authorUserId: string; body: string }> {
  const limit = input.limit ?? 20;
  const maxBodyLength = input.maxBodyLength ?? 120;
  const cursor = room.cursors.find((item) => item.userId === input.userId)?.lastSequence ?? 0;
  return filterVisibleChatMessages(room, input.visibleRoomIds)
    .filter((message) => message.sequence > cursor)
    .slice(0, Math.max(0, limit))
    .map((message) => ({
      messageId: message.id,
      sequence: message.sequence,
      authorUserId: message.authorUserId,
      body: message.body.length > maxBodyLength ? message.body.slice(0, maxBodyLength) : message.body,
    }));
}

export function isChatAttachmentVisible(
  room: ChatRoom,
  input: { attachmentId: string; visibleRoomIds: ReadonlySet<string> },
): boolean {
  return filterVisibleChatMessages(room, input.visibleRoomIds)
    .some((message) => message.attachmentIds.includes(input.attachmentId));
}
