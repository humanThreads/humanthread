import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  advanceChatReadCursor,
  appendChatMessage,
  buildChatRoomIdentity,
  type ChatMessage,
  type ChatRoom,
  type ChatRoomKind,
} from "@humanthread/orchestration-core";
import { prisma } from "./prisma";

export type ChatStoreErrorCode = "chat_room_not_found" | "chat_concurrent_update";

export class ChatStoreError extends Error {
  readonly code: ChatStoreErrorCode;

  constructor(code: ChatStoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ChatStoreError";
    this.code = code;
  }
}

const DOMAIN = "humanthread.chat";

export function chatDigest(kind: string, value: string): string {
  return createHash("md5").update(`${DOMAIN}.${kind}\0${value}`).digest("hex");
}

function text(value: unknown, field: string, max = 8_000): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ChatStoreError("chat_room_not_found", `${field} 无效`);
  }
  return value.trim();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function ensureChatRoomRecord(
  input: { kind: ChatRoomKind; projectId: string; targetId: string; now?: Date },
  db: PrismaClient = prisma,
): Promise<{ roomId: string; created: boolean }> {
  const identity = buildChatRoomIdentity(input);
  const existing = await db.chatRoomRecord.findUnique({ where: { id: identity.roomId } });
  if (existing) return { roomId: identity.roomId, created: false };
  try {
    await db.chatRoomRecord.create({
      data: {
        id: identity.roomId,
        kind: identity.kind,
        projectDigest: chatDigest("project", identity.projectId),
        targetDigest: chatDigest("target", `${identity.kind}:${identity.targetId}`),
        lastSequence: 0,
        status: "active",
      },
    });
    return { roomId: identity.roomId, created: true };
  } catch (error) {
    if (typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code === "P2002") {
      const raced = await db.chatRoomRecord.findUnique({ where: { id: identity.roomId } });
      if (raced) return { roomId: identity.roomId, created: false };
    }
    throw error;
  }
}

function toPureMessage(row: {
  id: string; roomId: string; sequence: number; clientMessageIdDigest: string; authorDigest: string; body: string;
  replyToId: string | null; quotedMessageIds: unknown; mentionedUserDigests: unknown; attachmentIds: unknown;
  linkedRoomIds: unknown; createdAt: Date;
  mentions?: unknown;
  speaker?: unknown;
}): ChatMessage {
  return {
    id: row.id,
    roomId: row.roomId,
    sequence: row.sequence,
    clientMessageId: row.clientMessageIdDigest,
    authorUserId: row.authorDigest,
    body: row.body,
    ...(row.replyToId ? { replyToId: row.replyToId } : {}),
    quotedMessageIds: stringArray(row.quotedMessageIds),
    mentionedUserIds: stringArray(row.mentionedUserDigests),
    ...(row.mentions ? { mentions: row.mentions as NonNullable<ChatMessage["mentions"]> } : {}),
    ...(row.speaker ? { speaker: row.speaker as NonNullable<ChatMessage["speaker"]> } : {}),
    attachmentIds: stringArray(row.attachmentIds),
    linkedRoomIds: stringArray(row.linkedRoomIds),
    createdAt: row.createdAt.toISOString(),
  };
}

export interface AppendChatMessageRecordInput {
  roomId: string;
  actorUserId: string;
  clientMessageId: string;
  body: string;
  /** @ 提及的项目 / 知识库 / 智能员工。 */
  mentions?: ChatMessage["mentions"];
  /** 发言人：智能团队写回结果时必带。 */
  speaker?: ChatMessage["speaker"];
  replyToId?: string;
  quotedMessageIds?: string[];
  mentionedUserIds?: string[];
  attachmentIds?: string[];
  linkedRoomIds?: string[];
  visibleRoomIds?: ReadonlySet<string>;
  now?: string;
  notify?: boolean;
}

export async function appendChatMessageRecord(
  input: AppendChatMessageRecordInput,
  db: PrismaClient = prisma,
): Promise<{ messageId: string; sequence: number; duplicate: boolean }> {
  return db.$transaction(async (tx) => {
    const roomRow = await tx.chatRoomRecord.findUnique({ where: { id: input.roomId } });
    if (!roomRow) throw new ChatStoreError("chat_room_not_found", "聊天室不存在");
    const rows = await tx.chatMessageRecord.findMany({ where: { roomId: input.roomId }, orderBy: { sequence: "asc" } });
    const pureMessages = rows.map(toPureMessage);
    const pureRoom: ChatRoom = {
      identity: { kind: roomRow.kind as ChatRoomKind, projectId: roomRow.projectDigest, targetId: roomRow.targetDigest, roomId: roomRow.id },
      nextSequence: roomRow.lastSequence + 1,
      messages: pureMessages,
      cursors: [],
    };
    const result = appendChatMessage(pureRoom, {
      clientMessageId: chatDigest("client-message", input.clientMessageId),
      authorUserId: chatDigest("actor", input.actorUserId),
      body: input.body,
      ...(input.replyToId ? { replyToId: input.replyToId } : {}),
      ...(input.quotedMessageIds ? { quotedMessageIds: input.quotedMessageIds } : {}),
      ...(input.mentionedUserIds ? { mentionedUserIds: input.mentionedUserIds.map((userId) => chatDigest("actor", userId)) } : {}),
      ...(input.mentions ? { mentions: input.mentions } : {}),
      ...(input.speaker ? { speaker: input.speaker } : {}),
      ...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}),
      ...(input.linkedRoomIds ? { linkedRoomIds: input.linkedRoomIds } : {}),
      ...(input.visibleRoomIds ? { visibleRoomIds: input.visibleRoomIds } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
    if (result.duplicate) return { messageId: result.message.id, sequence: result.message.sequence, duplicate: true };
    const updated = await tx.chatRoomRecord.updateMany({
      where: { id: input.roomId, lastSequence: roomRow.lastSequence },
      data: { lastSequence: result.message.sequence },
    });
    if (updated.count !== 1) throw new ChatStoreError("chat_concurrent_update", "聊天室序号已被其他消息更新");
    await tx.chatMessageRecord.create({
      data: {
        id: result.message.id,
        roomId: result.message.roomId,
        sequence: result.message.sequence,
        clientMessageIdDigest: result.message.clientMessageId,
        authorDigest: result.message.authorUserId,
        body: result.message.body,
        ...(result.message.replyToId ? { replyToId: result.message.replyToId } : {}),
        quotedMessageIds: result.message.quotedMessageIds,
        mentionedUserDigests: result.message.mentionedUserIds,
        mentions: result.message.mentions ? (result.message.mentions as Prisma.InputJsonValue) : Prisma.DbNull,
        speaker: result.message.speaker ? (result.message.speaker as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        attachmentIds: result.message.attachmentIds,
        linkedRoomIds: result.message.linkedRoomIds,
        createdAt: new Date(result.message.createdAt),
      },
    });
    if (input.notify !== false) {
      await tx.outboxMessage.create({
        data: {
          id: `chat:message:${result.message.id}:created`,
          topic: "chat.message.created",
          aggregateType: "chat_message",
          aggregateId: result.message.id,
          payload: {
            roomId: result.message.roomId,
            messageId: result.message.id,
            sequence: result.message.sequence,
            authorDigest: result.message.authorUserId,
            mentionedUserDigests: result.message.mentionedUserIds,
            // outbox payload 是普通 JSON，null 即表示无提及。
            mentions: (result.message.mentions ?? null) as Prisma.InputJsonValue,
          },
          availableAt: new Date(result.message.createdAt),
        },
      });
    }
    return { messageId: result.message.id, sequence: result.message.sequence, duplicate: false };
  });
}

export async function advanceChatReadCursorRecord(
  input: { roomId: string; actorUserId: string; sequence: number; now?: Date },
  db: PrismaClient = prisma,
): Promise<{ lastSequence: number }> {
  const actorDigest = chatDigest("actor", input.actorUserId);
  return db.$transaction(async (tx) => {
    const room = await tx.chatRoomRecord.findUnique({ where: { id: input.roomId } });
    if (!room) throw new ChatStoreError("chat_room_not_found", "聊天室不存在");
    const existing = await tx.chatReadCursorRecord.findUnique({
      where: { roomId_actorDigest: { roomId: input.roomId, actorDigest } },
    });
    const maxSequence = Math.min(Math.max(0, input.sequence), room.lastSequence);
    const next = Math.max(existing?.lastSequence ?? 0, maxSequence);
    if (existing && next === existing.lastSequence) return { lastSequence: existing.lastSequence };
    if (existing) {
      await tx.chatReadCursorRecord.updateMany({
        where: { id: existing.id },
        data: { lastSequence: next, updatedAt: input.now ?? new Date() },
      });
    } else {
      await tx.chatReadCursorRecord.create({
        data: {
          id: chatDigest("cursor", `${input.roomId}\0${actorDigest}`),
          roomId: input.roomId,
          actorDigest,
          lastSequence: next,
          updatedAt: input.now ?? new Date(),
        },
      });
    }
    return { lastSequence: next };
  });
}

export async function projectTaskCommentsToChatRecord(
  input: {
    roomId: string;
    comments: ReadonlyArray<{ id: string; authorUserId: string; body: string; createdAt: string }>;
  },
  db: PrismaClient = prisma,
): Promise<{ created: number; duplicates: number }> {
  let created = 0;
  let duplicates = 0;
  for (const comment of input.comments) {
    const result = await appendChatMessageRecord({
      roomId: input.roomId,
      actorUserId: comment.authorUserId,
      clientMessageId: `task-comment:${comment.id}`,
      body: comment.body,
      now: comment.createdAt,
      notify: false,
    }, db);
    if (result.duplicate) duplicates += 1;
    else created += 1;
  }
  return { created, duplicates };
}

export async function readChatRoomRecord(
  input: { roomId: string },
  db: PrismaClient = prisma,
): Promise<ChatRoom | null> {
  const room = await db.chatRoomRecord.findUnique({ where: { id: input.roomId } });
  if (!room) return null;
  const [messages, cursors] = await Promise.all([
    db.chatMessageRecord.findMany({ where: { roomId: input.roomId }, orderBy: { sequence: "asc" } }),
    db.chatReadCursorRecord.findMany({ where: { roomId: input.roomId } }),
  ]);
  return {
    identity: {
      kind: room.kind as ChatRoomKind,
      projectId: room.projectDigest,
      targetId: room.targetDigest,
      roomId: room.id,
    },
    nextSequence: room.lastSequence + 1,
    messages: messages.map(toPureMessage),
    cursors: cursors.map((cursor) => ({
      userId: cursor.actorDigest,
      lastSequence: cursor.lastSequence,
      updatedAt: cursor.updatedAt.toISOString(),
    })),
  };
}

export interface GroupConversationRecord {
  id: string;
  projectId: string;
  title: string;
  creatorDigest: string;
  participantDigests: string[];
  taskDigests: string[];
  lastSequence: number;
  updatedAt: string;
}

function jsonStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function toGroupConversation(row: {
  id: string; projectDigest: string; title: string | null; createdByDigest: string | null;
  participantDigests: unknown; taskDigests: unknown; lastSequence: number; updatedAt: Date;
}): GroupConversationRecord {
  return {
    id: row.id,
    projectId: row.projectDigest,
    title: row.title?.trim() || "任务群聊",
    creatorDigest: row.createdByDigest ?? "",
    participantDigests: jsonStrings(row.participantDigests),
    taskDigests: jsonStrings(row.taskDigests),
    lastSequence: row.lastSequence,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createGroupConversationRecord(
  input: {
    projectId: string;
    title: string;
    creatorUserId: string;
    participantUserIds?: readonly string[];
    taskIds?: readonly string[];
    commandId: string;
    now?: Date;
  },
  db: PrismaClient = prisma,
): Promise<{ conversationId: string; created: boolean }> {
  const id = chatDigest("conversation", input.commandId);
  const existing = await db.chatRoomRecord.findUnique({ where: { id } });
  if (existing) return { conversationId: id, created: false };
  const now = input.now ?? new Date();
  const participants = [...new Set([input.creatorUserId, ...(input.participantUserIds ?? [])])]
    .filter((value) => value.trim())
    .map((value) => chatDigest("actor", value));
  const taskDigests = [...new Set(input.taskIds ?? [])].filter((value) => value.trim()).map((value) => chatDigest("task", value));
  await db.chatRoomRecord.create({
    data: {
      id,
      kind: "group",
      projectDigest: chatDigest("project", input.projectId),
      targetDigest: chatDigest("target", `group:${id}`),
      title: input.title.trim().slice(0, 191) || "任务群聊",
      createdByDigest: chatDigest("actor", input.creatorUserId),
      participantDigests: participants,
      taskDigests,
      lastSequence: 0,
      status: "active",
      updatedAt: now,
    },
  });
  return { conversationId: id, created: true };
}

export async function listGroupConversationRecords(
  input: { projectIds?: readonly string[] },
  db: PrismaClient = prisma,
): Promise<GroupConversationRecord[]> {
  const projectDigests = input.projectIds?.map((projectId) => chatDigest("project", projectId));
  const rows = await db.chatRoomRecord.findMany({
    where: { kind: "group", status: "active", ...(projectDigests?.length ? { projectDigest: { in: projectDigests } } : {}) },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  return rows.map(toGroupConversation);
}

export async function readGroupConversationRecord(
  input: { conversationId: string },
  db: PrismaClient = prisma,
): Promise<(GroupConversationRecord & { room: Awaited<ReturnType<typeof readChatRoomRecord>> }) | null> {
  const row = await db.chatRoomRecord.findUnique({ where: { id: input.conversationId } });
  if (!row || row.kind !== "group") return null;
  const room = await readChatRoomRecord({ roomId: row.id }, db);
  if (!room) return null;
  return { ...toGroupConversation(row), room };
}

export async function addTaskToGroupConversationRecord(
  input: { conversationId: string; taskId: string; actorUserId: string },
  db: PrismaClient = prisma,
): Promise<{ conversationId: string; added: boolean }> {
  const row = await db.chatRoomRecord.findUnique({ where: { id: input.conversationId } });
  if (!row || row.kind !== "group") throw Object.assign(new Error("会话不存在"), { code: "chat_room_not_found" });
  const actorDigest = chatDigest("actor", input.actorUserId);
  if (row.createdByDigest !== actorDigest && !jsonStrings(row.participantDigests).includes(actorDigest)) {
    throw Object.assign(new Error("没有当前会话的权限"), { code: "chat_forbidden" });
  }
  const taskDigest = chatDigest("task", input.taskId);
  const current = jsonStrings(row.taskDigests);
  if (current.includes(taskDigest)) return { conversationId: row.id, added: false };
  await db.chatRoomRecord.update({
    where: { id: row.id },
    data: { taskDigests: [...current, taskDigest], updatedAt: new Date() },
  });
  return { conversationId: row.id, added: true };
}

export async function findGroupConversationForTask(
  input: { projectId: string; taskId: string },
  db: PrismaClient = prisma,
): Promise<GroupConversationRecord | null> {
  const taskDigest = chatDigest("task", input.taskId);
  const rows = await db.chatRoomRecord.findMany({
    where: { kind: "group", status: "active", projectDigest: chatDigest("project", input.projectId) },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  const row = rows.find((candidate) => jsonStrings(candidate.taskDigests).includes(taskDigest));
  return row ? toGroupConversation(row) : null;
}

export async function ensureTaskGroupConversationRecord(
  input: {
    projectId: string; taskId: string; title: string; creatorUserId: string;
    assigneeUserId?: string | null; commandId: string;
  },
  db: PrismaClient = prisma,
): Promise<{ conversationId: string; created: boolean }> {
  const existing = await findGroupConversationForTask(input, db);
  if (existing) return { conversationId: existing.id, created: false };
  return createGroupConversationRecord({
    projectId: input.projectId,
    title: input.title,
    creatorUserId: input.creatorUserId,
    participantUserIds: input.assigneeUserId ? [input.assigneeUserId] : [],
    taskIds: [input.taskId],
    commandId: input.commandId,
  }, db);
}
