import { describe, expect, it, vi } from "vitest";
import {
  advanceChatReadCursor,
  appendChatMessage,
  createChatRoom,
  type ChatRoom,
} from "@humanthread/orchestration-core";
import {
  assertChatAttachmentAccess,
  appendLegacyTaskComment,
  loadTaskChatView,
  loadMilestoneChatView,
  markTaskChatRead,
  postMilestoneChatMessage,
  postTaskChatMessage,
  type TaskChatServiceDependencies,
} from "./task-chat-service";

const PROJECT = "project_1";
const TASK = "task_1";

function fixtureRoom(): ChatRoom {
  const created = createChatRoom({ kind: "task", projectId: PROJECT, targetId: TASK });
  const first = appendChatMessage(created, { clientMessageId: "c1", authorUserId: "user_1", body: "第一条" });
  const second = appendChatMessage(first.room, { clientMessageId: "c2", authorUserId: "user_1", body: "第二条", attachmentIds: ["att-1"] });
  const hidden = appendChatMessage(second.room, {
    clientMessageId: "c3", authorUserId: "user_2", body: "隐藏引用", linkedRoomIds: ["other-room"],
  });
  return advanceChatReadCursor(hidden.room, { userId: "user_1", sequence: 1 });
}

function dependencies(room: ChatRoom): TaskChatServiceDependencies {
  return {
    authorizeTaskRead: vi.fn(async () => true),
    authorizeTaskWrite: vi.fn(async () => true),
    authorizeMilestoneRead: vi.fn(async () => true),
    authorizeMilestoneWrite: vi.fn(async () => true),
    ensureRoom: vi.fn(async () => ({ roomId: room.identity.roomId, created: false })),
    ensureMilestoneRoom: vi.fn(async () => ({ roomId: room.identity.roomId, created: false })),
    loadRoom: vi.fn(async () => room),
    appendMessage: vi.fn(async () => ({ messageId: "m".repeat(32), sequence: 3, duplicate: false })),
    advanceCursor: vi.fn(async () => ({ lastSequence: 2 })),
  };
}

describe("任务聊天室服务", () => {
  it("读取视图过滤不可见引用，并返回未读与通知预览", async () => {
    const room = fixtureRoom();
    const deps = dependencies(room);
    const view = await loadTaskChatView({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK,
      visibleRoomIds: new Set([room.identity.roomId]),
    }, deps);
    expect(view.roomId).toBe(room.identity.roomId);
    expect(view.messages.map((message) => message.body)).toEqual(["第一条", "第二条"]);
    expect(view.unreadCount).toBe(1);
    expect(view.notifications).toHaveLength(1);
    expect(view.notifications[0]).toMatchObject({ messageId: room.messages[1]!.id, sequence: 2 });
    expect(deps.authorizeTaskRead).toHaveBeenCalledWith({ userId: "user_1", projectId: PROJECT, taskId: TASK });
  });

  it("返回当前用户被提及的消息", async () => {
    const created = createChatRoom({ kind: "task", projectId: PROJECT, targetId: TASK });
    const withMention = appendChatMessage(created, { clientMessageId: "mention", authorUserId: "user_2", body: "@user_1 请确认", mentionedUserIds: ["user_1"] });
    const deps = dependencies(withMention.room);
    const view = await loadTaskChatView({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK,
      visibleRoomIds: new Set([withMention.room.identity.roomId]),
    }, deps);
    expect(view.mentions).toEqual([expect.objectContaining({ body: "@user_1 请确认" })]);
  });

  it("发送消息校验写权限与可见房间后调用仓库", async () => {
    const room = fixtureRoom();
    const denied = dependencies(room);
    denied.authorizeTaskWrite = vi.fn(async () => false);
    await expect(postTaskChatMessage({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, clientMessageId: "new", body: "新消息",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, denied)).rejects.toMatchObject({ code: "chat_forbidden" });
    expect(denied.appendMessage).not.toHaveBeenCalled();

    const ok = dependencies(room);
    await expect(postTaskChatMessage({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, clientMessageId: "new", body: "新消息",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, ok)).resolves.toMatchObject({ messageId: "m".repeat(32), sequence: 3 });
    expect(ok.appendMessage).toHaveBeenCalledWith(expect.objectContaining({
      roomId: room.identity.roomId, actorUserId: "user_1", clientMessageId: "new", body: "新消息",
    }));
  });

  it("旧 TaskComment 写入映射到稳定客户端消息 ID 并关闭通知", async () => {
    const room = fixtureRoom();
    const deps = dependencies(room);
    await expect(appendLegacyTaskComment({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, commentId: "comment-1", body: "旧评论", createdAt: "2026-11-20T10:00:00.000Z",
    }, deps)).resolves.toMatchObject({ messageId: "m".repeat(32) });
    expect(deps.appendMessage).toHaveBeenCalledWith(expect.objectContaining({
      clientMessageId: "task-comment:comment-1", notify: false, now: "2026-11-20T10:00:00.000Z",
    }));
  });

  it("附件仅在被可见消息引用时允许访问", async () => {
    const room = fixtureRoom();
    const deps = dependencies(room);
    await expect(assertChatAttachmentAccess({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, attachmentId: "att-1",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, deps)).resolves.toBe(true);
    await expect(assertChatAttachmentAccess({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, attachmentId: "att-hidden",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, deps)).rejects.toMatchObject({ code: "chat_attachment_forbidden" });
  });

  it("标记已读校验读权限并夹到可见最新序号", async () => {
    const room = fixtureRoom();
    const deps = dependencies(room);
    await expect(markTaskChatRead({
      actorUserId: "user_1", projectId: PROJECT, taskId: TASK, sequence: 99,
    }, deps)).resolves.toMatchObject({ lastSequence: 2 });
    expect(deps.advanceCursor).toHaveBeenCalledWith(expect.objectContaining({ roomId: room.identity.roomId, sequence: 99 }));
  });
  it("里程碑房间复用同一消息合同并按里程碑权限控制", async () => {
    const room = fixtureRoom();
    const deps = dependencies(room);
    await expect(loadMilestoneChatView({
      actorUserId: "user_1", projectId: PROJECT, milestoneId: "milestone_1",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, deps)).resolves.toMatchObject({ roomId: room.identity.roomId, unreadCount: 1 });
    expect(deps.authorizeMilestoneRead).toHaveBeenCalledWith({ userId: "user_1", projectId: PROJECT, milestoneId: "milestone_1" });

    const denied = dependencies(room);
    denied.authorizeMilestoneWrite = vi.fn(async () => false);
    await expect(postMilestoneChatMessage({
      actorUserId: "user_1", projectId: PROJECT, milestoneId: "milestone_1", clientMessageId: "new", body: "里程碑消息",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, denied)).rejects.toMatchObject({ code: "chat_forbidden" });

    const ok = dependencies(room);
    await expect(postMilestoneChatMessage({
      actorUserId: "user_1", projectId: PROJECT, milestoneId: "milestone_1", clientMessageId: "new", body: "里程碑消息",
      visibleRoomIds: new Set([room.identity.roomId]),
    }, ok)).resolves.toMatchObject({ sequence: 3 });
    expect(ok.ensureMilestoneRoom).toHaveBeenCalledWith({ projectId: PROJECT, milestoneId: "milestone_1" });
  });

});
