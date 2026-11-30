import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  advanceChatReadCursorRecord,
  appendChatMessageRecord,
  ensureChatRoomRecord,
  projectTaskCommentsToChatRecord,
} from "./task-chat-store";

const PROJECT = "project_1";
const TASK = "task_1";

function fixture() {
  const rooms = new Map<string, any>();
  const messages = new Map<string, any>();
  const cursors = new Map<string, any>();
  const outbox: any[] = [];
  const tx: any = {
    chatRoomRecord: {
      findUnique: vi.fn(async ({ where }: any) => rooms.get(where.id) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        rooms.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = rooms.get(where.id);
        if (!row || (where.lastSequence !== undefined && row.lastSequence !== where.lastSequence)) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
    chatMessageRecord: {
      findMany: vi.fn(async ({ where }: any) => [...messages.values()].filter((row) => row.roomId === where.roomId).sort((a, b) => a.sequence - b.sequence)),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: data.createdAt ?? new Date() };
        messages.set(data.id, row);
        return row;
      }),
    },
    chatReadCursorRecord: {
      findUnique: vi.fn(async ({ where }: any) => {
        const key = where.roomId_actorDigest;
        return [...cursors.values()].find((row) => row.roomId === key.roomId && row.actorDigest === key.actorDigest) ?? null;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { ...data, updatedAt: new Date() };
        cursors.set(data.id, row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = cursors.get(where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date() });
        return { count: 1 };
      }),
    },
    outboxMessage: {
      create: vi.fn(async ({ data }: any) => {
        outbox.push(data);
        return data;
      }),
    },
  };
  const db = { ...tx, $transaction: vi.fn(async (fn: any) => fn(tx)) } as unknown as PrismaClient;
  return { db, tx, rooms, messages, cursors, outbox };
}

async function room(fx = fixture()) {
  const created = await ensureChatRoomRecord({ kind: "task", projectId: PROJECT, targetId: TASK }, fx.db);
  return { fx, roomId: created.roomId };
}

describe("任务聊天室仓库", () => {
  it("房间按任务/项目/类型确定性创建，重复确保幂等", async () => {
    const fx = fixture();
    const first = await ensureChatRoomRecord({ kind: "task", projectId: PROJECT, targetId: TASK }, fx.db);
    expect(first.roomId).toMatch(/^[0-9a-f]{32}$/);
    expect(first.created).toBe(true);
    const again = await ensureChatRoomRecord({ kind: "task", projectId: PROJECT, targetId: TASK }, fx.db);
    expect(again).toMatchObject({ roomId: first.roomId, created: false });
    expect(fx.rooms.size).toBe(1);
    const milestone = await ensureChatRoomRecord({ kind: "milestone", projectId: PROJECT, targetId: TASK }, fx.db);
    expect(milestone.roomId).not.toBe(first.roomId);
  });

  it("消息按 clientMessageId 幂等、序号单调并写通知 outbox", async () => {
    const { fx, roomId } = await room();
    const first = await appendChatMessageRecord({
      roomId, actorUserId: "user_1", clientMessageId: "client-1", body: "第一条",
    }, fx.db);
    expect(first).toMatchObject({ sequence: 1, duplicate: false });
    expect(fx.outbox.filter((message) => message.topic === "chat.message.created")).toHaveLength(1);
    const replay = await appendChatMessageRecord({
      roomId, actorUserId: "user_1", clientMessageId: "client-1", body: "第一条",
    }, fx.db);
    expect(replay).toMatchObject({ messageId: first.messageId, sequence: 1, duplicate: true });
    expect(fx.outbox.filter((message) => message.topic === "chat.message.created")).toHaveLength(1);
    await expect(appendChatMessageRecord({
      roomId, actorUserId: "user_1", clientMessageId: "client-1", body: "改内容",
    }, fx.db)).rejects.toMatchObject({ code: "chat_message_conflict" });
    const second = await appendChatMessageRecord({ roomId, actorUserId: "user_2", clientMessageId: "client-2", body: "第二条" }, fx.db);
    expect(second.sequence).toBe(2);
  });

  it("读游标只前进并夹到最新序号", async () => {
    const { fx, roomId } = await room();
    await appendChatMessageRecord({ roomId, actorUserId: "user_1", clientMessageId: "client-1", body: "第一条" }, fx.db);
    const first = await advanceChatReadCursorRecord({ roomId, actorUserId: "user_1", sequence: 1 }, fx.db);
    expect(first.lastSequence).toBe(1);
    const backward = await advanceChatReadCursorRecord({ roomId, actorUserId: "user_1", sequence: 0 }, fx.db);
    expect(backward.lastSequence).toBe(1);
    const clamped = await advanceChatReadCursorRecord({ roomId, actorUserId: "user_1", sequence: 99 }, fx.db);
    expect(clamped.lastSequence).toBe(1);
    await expect(advanceChatReadCursorRecord({ roomId: "missing", actorUserId: "user_1", sequence: 1 }, fx.db)).rejects.toMatchObject({ code: "chat_room_not_found" });
  });

  it("TaskComment 投影幂等且不为历史消息写通知 outbox", async () => {
    const { fx, roomId } = await room();
    const comments = [
      { id: "comment-1", authorUserId: "user_1", body: "旧评论一", createdAt: "2026-11-20T10:00:00.000Z" },
      { id: "comment-2", authorUserId: "user_2", body: "旧评论二", createdAt: "2026-11-20T11:00:00.000Z" },
    ];
    const first = await projectTaskCommentsToChatRecord({ roomId, comments }, fx.db);
    expect(first).toMatchObject({ created: 2, duplicates: 0 });
    expect(fx.outbox).toHaveLength(0);
    const replay = await projectTaskCommentsToChatRecord({ roomId, comments }, fx.db);
    expect(replay).toMatchObject({ created: 0, duplicates: 2 });
    expect(fx.messages.size).toBe(2);
  });
});
