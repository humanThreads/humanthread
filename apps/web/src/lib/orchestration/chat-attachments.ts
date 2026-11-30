import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prisma } from "@humanthread/db";
import {
  TASK_ATTACHMENT_MAX_BYTES,
  resolveTaskAttachmentStorageRoot,
  validateProtectedAttachment,
} from "../tasks/task-attachments";

/** 会话附件允许的类型：图片与常见文档，够智能员工读、也够用户发。 */
export const CHAT_ATTACHMENT_ALLOWED_MIME_TYPES = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
  "application/pdf", "text/plain", "text/csv", "text/markdown", "application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
] as const;

export const CHAT_ATTACHMENT_MAX_BYTES = TASK_ATTACHMENT_MAX_BYTES;

export class ChatAttachmentError extends Error {
  constructor(readonly code: "attachment_required" | "too_large" | "unsupported_mime"
    | "invalid_name" | "not_found" | "storage_failed", message: string) {
    super(message);
    this.name = "ChatAttachmentError";
  }
}

export interface ChatAttachmentView {
  id: string;
  originalName: string;
  mimeType: string;
  byteSize: number;
  createdAt: string;
}

const chatAttachmentDigest = (value: string) => createHash("md5").update(value).digest("hex");

/**
 * 会话附件存储根目录。
 *
 * 必须落在 PVC 挂载点 /app/apps/web/storage/chat-attachments 上：
 * 落 /tmp 的话容器重建就丢，附件会变成 404。
 */
function storageRoot(): string {
  const configured = process.env.HUMANTHREAD_CHAT_ATTACHMENT_ROOT?.trim();
  if (configured && configured.startsWith("/")) return configured;
  return join(resolveTaskAttachmentStorageRoot(), "..", "chat-attachments");
}

/** 导出供运维核对实际落盘位置。 */
export function chatAttachmentStorageRoot(): string {
  return storageRoot();
}

/** 上传会话附件；返回的 id 直接写进消息的 attachmentIds。 */
export async function saveChatAttachment(input: {
  userId: string;
  roomId: string;
  file: File;
  root?: string;
}): Promise<ChatAttachmentView> {
  const validated = validateProtectedAttachment({
    file: input.file,
    maxBytes: CHAT_ATTACHMENT_MAX_BYTES,
    allowedMimeTypes: CHAT_ATTACHMENT_ALLOWED_MIME_TYPES,
  });
  const room = await prisma.chatRoomRecord.findUnique({
    where: { id: input.roomId },
    select: { id: true },
  });
  if (!room) throw new ChatAttachmentError("not_found", "会话不存在");
  const id = chatAttachmentDigest(`chat-attachment\0${input.roomId}\0${randomUUID()}`);
  const storageKey = `${input.roomId}/${id}`;
  const root = input.root ?? storageRoot();
  try {
    await mkdir(join(root, input.roomId), { recursive: true });
    await writeFile(join(root, storageKey), Buffer.from(await input.file.arrayBuffer()));
  } catch {
    throw new ChatAttachmentError("storage_failed", "附件存储失败");
  }
  const bytes = input.file.size;
  const created = await prisma.chatAttachment.create({
    data: {
      id,
      roomId: input.roomId,
      storageKey,
      originalName: validated.fileName,
      mimeType: input.file.type,
      byteSize: BigInt(bytes),
      uploadedById: chatAttachmentDigest(`actor\0${input.userId}`),
    },
    select: { id: true, originalName: true, mimeType: true, byteSize: true, createdAt: true },
  });
  return {
    id: created.id,
    originalName: created.originalName,
    mimeType: created.mimeType,
    byteSize: Number(created.byteSize),
    createdAt: created.createdAt.toISOString(),
  };
}

/** 读取附件元数据与内容；下载与 Worker 下发给智能员工都用它。 */
export async function readChatAttachment(input: {
  attachmentId: string;
  root?: string;
}): Promise<{ meta: ChatAttachmentView; content: Uint8Array } | null> {
  const row = await prisma.chatAttachment.findFirst({
    where: { id: input.attachmentId, deletedAt: null },
    select: { id: true, storageKey: true, originalName: true, mimeType: true, byteSize: true, createdAt: true },
  });
  if (!row) return null;
  const root = input.root ?? storageRoot();
  const content = await readFile(join(root, row.storageKey)).catch(() => null);
  if (!content) return null;
  return {
    meta: {
      id: row.id,
      originalName: row.originalName,
      mimeType: row.mimeType,
      byteSize: Number(row.byteSize),
      createdAt: row.createdAt.toISOString(),
    },
    content: new Uint8Array(content),
  };
}

/** 按消息上的 attachmentIds 批量取元数据，供会话视图渲染。 */
export async function listChatAttachments(input: {
  attachmentIds: readonly string[];
}): Promise<Map<string, ChatAttachmentView>> {
  if (input.attachmentIds.length === 0) return new Map();
  const rows = await prisma.chatAttachment.findMany({
    where: { id: { in: [...input.attachmentIds] }, deletedAt: null },
    select: { id: true, originalName: true, mimeType: true, byteSize: true, createdAt: true },
  });
  return new Map(rows.map((row) => [row.id, {
    id: row.id,
    originalName: row.originalName,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize),
    createdAt: row.createdAt.toISOString(),
  }]));
}

/**
 * 给聊天视图里的消息补上附件元数据，供界面渲染图片与文件。
 * 任务聊天与群会话共用这一层，避免两套渲染口径。
 */
export async function decorateMessagesWithAttachments<T extends { attachmentIds?: readonly string[] }>(
  messages: readonly T[],
): Promise<Array<T & { attachments?: ChatAttachmentView[] }>> {
  const ids = [...new Set(messages.flatMap((message) => message.attachmentIds ?? []))];
  if (ids.length === 0) return messages.map((message) => ({ ...message }));
  const index = await listChatAttachments({ attachmentIds: ids });
  return messages.map((message) => {
    const attachments = (message.attachmentIds ?? [])
      .map((id) => index.get(id))
      .filter((item): item is ChatAttachmentView => item !== undefined);
    return { ...message, ...(attachments.length > 0 ? { attachments } : {}) };
  });
}
