import { describe, expect, it } from "vitest";
import {
  advanceChatReadCursor,
  appendChatMessage,
  buildChatNotificationPreviews,
  buildChatRoomIdentity,
  ChatContractError,
  countUnreadChatMessages,
  createChatRoom,
  filterVisibleChatMessages,
  isChatAttachmentVisible,
  projectTaskCommentsToChat,
} from "./task-chat";

const room = () => createChatRoom({ kind: "task", projectId: "project_1", targetId: "task_1" });
const otherRoom = () => createChatRoom({ kind: "task", projectId: "project_1", targetId: "task_2" });

describe("任务与里程碑聊天室合同", () => {
  it("房间身份确定且按项目/目标/类型隔离", () => {
    const first = buildChatRoomIdentity({ kind: "task", projectId: "project_1", targetId: "task_1" });
    const second = buildChatRoomIdentity({ kind: "task", projectId: "project_1", targetId: "task_1" });
    expect(first.roomId).toMatch(/^[0-9a-f]{32}$/);
    expect(second.roomId).toBe(first.roomId);
    expect(buildChatRoomIdentity({ kind: "milestone", projectId: "project_1", targetId: "task_1" }).roomId).not.toBe(first.roomId);
    expect(buildChatRoomIdentity({ kind: "task", projectId: "project_2", targetId: "task_1" }).roomId).not.toBe(first.roomId);
    expect(buildChatRoomIdentity({ kind: "task", projectId: "project_1", targetId: "task_2" }).roomId).not.toBe(first.roomId);
  });

  it("消息按 clientMessageId 幂等，序号单调，不同载荷冲突", () => {
    const created = room();
    const first = appendChatMessage(created, { clientMessageId: "client-1", authorUserId: "user_1", body: "第一条", now: "2026-11-22T08:00:00.000Z" });
    expect(first.message.sequence).toBe(1);
    expect(first.message.id).toMatch(/^[0-9a-f]{32}$/);
    const replay = appendChatMessage(first.room, { clientMessageId: "client-1", authorUserId: "user_1", body: "第一条", now: "2026-11-22T08:01:00.000Z" });
    expect(replay.duplicate).toBe(true);
    expect(replay.room.messages).toHaveLength(1);
    expect(replay.message.sequence).toBe(1);
    expect(() => appendChatMessage(first.room, { clientMessageId: "client-1", authorUserId: "user_1", body: "改内容" })).toThrow(ChatContractError);
    const second = appendChatMessage(first.room, { clientMessageId: "client-2", authorUserId: "user_2", body: "第二条" });
    expect(second.message.sequence).toBe(2);
  });

  it("回复与引用必须落在同一房间，提提及与附件去重，跨房间引用按权限拒绝", () => {
    const created = room();
    const first = appendChatMessage(created, { clientMessageId: "client-1", authorUserId: "user_1", body: "第一条" });
    expect(() => appendChatMessage(first.room, { clientMessageId: "client-2", authorUserId: "user_2", body: "回复", replyToId: "missing" })).toThrow(ChatContractError);
    const reply = appendChatMessage(first.room, {
      clientMessageId: "client-2", authorUserId: "user_2", body: "回复", replyToId: first.message.id,
      quotedMessageIds: [first.message.id], mentionedUserIds: ["user_1", "user_1"], attachmentIds: ["att-1", "att-1"],
      visibleRoomIds: new Set([first.room.identity.roomId]),
    });
    expect(reply.message.quotedMessageIds).toEqual([first.message.id]);
    expect(reply.message.mentionedUserIds).toEqual(["user_1"]);
    expect(reply.message.attachmentIds).toEqual(["att-1"]);
    expect(() => appendChatMessage(reply.room, {
      clientMessageId: "client-3", authorUserId: "user_2", body: "跨房", linkedRoomIds: ["room-other"],
      visibleRoomIds: new Set([reply.room.identity.roomId]),
    })).toThrow(ChatContractError);
  });

  it("读游标只前进、不超过最新序号", () => {
    const created = room();
    const first = appendChatMessage(created, { clientMessageId: "client-1", authorUserId: "user_1", body: "第一条" });
    const second = appendChatMessage(first.room, { clientMessageId: "client-2", authorUserId: "user_1", body: "第二条" });
    const advanced = advanceChatReadCursor(second.room, { userId: "user_1", sequence: 2, now: "2026-11-22T08:02:00.000Z" });
    expect(advanced.cursors[0]).toMatchObject({ userId: "user_1", lastSequence: 2 });
    const backward = advanceChatReadCursor(advanced, { userId: "user_1", sequence: 1 });
    expect(backward.cursors[0]!.lastSequence).toBe(2);
    const clamped = advanceChatReadCursor(backward, { userId: "user_1", sequence: 99 });
    expect(clamped.cursors[0]!.lastSequence).toBe(2);
  });

  it("TaskComment 历史投影确定且重复执行不产生副本", () => {
    const created = room();
    const comments = [
      { id: "comment-1", authorUserId: "user_1", body: "旧评论一", createdAt: "2026-11-20T10:00:00.000Z" },
      { id: "comment-2", authorUserId: "user_2", body: "旧评论二", createdAt: "2026-11-20T11:00:00.000Z" },
    ];
    const first = projectTaskCommentsToChat(created, comments);
    expect(first.created).toBe(2);
    expect(first.messages.map((message) => message.body)).toEqual(["旧评论一", "旧评论二"]);
    expect(first.messages[0]!.id).toMatch(/^[0-9a-f]{32}$/);
    const replay = projectTaskCommentsToChat(first.room, comments);
    expect(replay.created).toBe(0);
    expect(replay.room.messages).toHaveLength(2);
  });

  it("按可见房间过滤消息及其跨房间引用", () => {
    const created = room();
    const first = appendChatMessage(created, { clientMessageId: "client-1", authorUserId: "user_1", body: "公开" });
    const hidden = appendChatMessage(first.room, {
      clientMessageId: "client-2", authorUserId: "user_1", body: "引用私密", linkedRoomIds: [otherRoom().identity.roomId],
    });
    const visible = filterVisibleChatMessages(hidden.room, new Set([created.identity.roomId]));
    expect(visible.map((message) => message.body)).toEqual(["公开"]);
    const all = filterVisibleChatMessages(hidden.room, new Set([created.identity.roomId, otherRoom().identity.roomId]));
    expect(all.map((message) => message.body)).toEqual(["公开", "引用私密"]);
  });
  it("未读计数只统计可见消息，通知预览按游标截断且过滤隐藏引用", () => {
    const created = room();
    const first = appendChatMessage(created, { clientMessageId: "client-1", authorUserId: "user_1", body: "一" });
    const second = appendChatMessage(first.room, { clientMessageId: "client-2", authorUserId: "user_1", body: "二".repeat(200), attachmentIds: ["att-1"] });
    const third = appendChatMessage(second.room, {
      clientMessageId: "client-3", authorUserId: "user_2", body: "隐藏引用", linkedRoomIds: [otherRoom().identity.roomId],
    });
    const read = advanceChatReadCursor(third.room, { userId: "user_1", sequence: 1 });
    expect(countUnreadChatMessages(read, { userId: "user_1", visibleRoomIds: new Set([created.identity.roomId]) })).toBe(1);
    const previews = buildChatNotificationPreviews(read, {
      userId: "user_1", visibleRoomIds: new Set([created.identity.roomId]), limit: 5, maxBodyLength: 20,
    });
    expect(previews).toHaveLength(1);
    expect(previews[0]).toMatchObject({ messageId: second.message.id, sequence: 2 });
    expect(previews[0]!.body.length).toBe(20);
    expect(isChatAttachmentVisible(read, { attachmentId: "att-1", visibleRoomIds: new Set([created.identity.roomId]) })).toBe(true);
    expect(isChatAttachmentVisible(read, { attachmentId: "att-1", visibleRoomIds: new Set() })).toBe(false);
  });

});

describe("消息提及：项目 / 知识库 / 智能员工", () => {
  it("追加消息时保留三类提及", () => {
    const result = appendChatMessage(room(), {
      clientMessageId: "c-mention-1",
      authorUserId: "u1",
      body: "@品牌规范 请按这个来",
      mentions: {
        tasks: [{ id: "t1", shortId: "HT100101", name: "网关冒烟" }],
        knowledge: [{ id: "doc1", name: "品牌规范" }],
        agents: [{ id: "agent1", name: "文案智能体" }],
      },
    });
    expect(result.message.mentions?.knowledge?.[0]?.name).toBe("品牌规范");
    expect(result.message.mentions?.agents?.[0]?.name).toBe("文案智能体");
    expect(result.message.mentions?.tasks?.[0]).toEqual({ id: "t1", shortId: "HT100101", name: "网关冒烟" });
  });

  it("没有提及时不写入 mentions，旧消息保持兼容", () => {
    const result = appendChatMessage(room(), { clientMessageId: "c-plain-1", authorUserId: "u1", body: "普通消息" });
    expect(result.message.mentions).toBeUndefined();
  });

  it("提及去重、丢弃空项、超量截断", () => {
    const result = appendChatMessage(room(), {
      clientMessageId: "c-mention-2", authorUserId: "u1", body: "@x",
      mentions: {
        agents: [
          { id: "a1", name: "文案" },
          { id: "a1", name: "文案重复" },
          { id: "", name: "空 ID" },
          { id: "a2", name: "  " },
        ],
      },
    });
    expect(result.message.mentions?.agents).toEqual([{ id: "a1", name: "文案" }]);
    expect(result.message.mentions?.knowledge).toBeUndefined();
  });
});
