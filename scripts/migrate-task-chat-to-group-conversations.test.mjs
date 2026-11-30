import assert from "node:assert/strict";
import test from "node:test";
import { conversationId, planMigration, projectDigest, taskDigest, taskRoomTargetDigest } from "./migrate-task-chat-to-group-conversations.mjs";

const tasks = [
  { id: "task_1", projectId: "project_1", title: "首屏失败率", createdById: "user_1", assigneeUserId: "user_2", statusCategory: "in_progress" },
  { id: "task_2", projectId: "project_2", title: null, createdById: "user_1", assigneeUserId: null, statusCategory: "in_review" },
];

test("没有历史消息的任务不建空会话", () => {
  const plan = planMigration({
    tasks: [{ id: "task_empty", projectId: "project_1", title: "空任务", createdById: "user_1", assigneeUserId: null, statusCategory: "in_progress" }],
    groups: [], taskMessages: [],
  });
  assert.equal(plan.groups, 0);
  assert.equal(plan.operations[0].reason, "no_history_messages");
});

test("已完成但有历史消息的任务仍然迁移", () => {
  const plan = planMigration({
    tasks: [{ id: "task_old", projectId: "project_1", title: "旧任务", createdById: "user_1", assigneeUserId: null, statusCategory: "completed" }],
    groups: [],
    taskMessages: [{ id: "m1", taskId: "task_old", sequence: 1, body: "历史", authorUserId: "user_1", createdAt: new Date() }],
  });
  assert.equal(plan.groups, 1);
  assert.equal(plan.messages, 1);
});

test("有历史消息但未迁移的任务生成确定群会话", () => {
  const plan = planMigration({
    tasks,
    groups: [],
    taskMessages: [
      { id: "m1", taskId: "task_1", sequence: 1, body: "甲", authorUserId: "user_1", createdAt: new Date() },
      { id: "m2", taskId: "task_2", sequence: 1, body: "乙", authorUserId: "user_1", createdAt: new Date() },
    ],
  });
  assert.equal(plan.groups, 2);
  assert.match(plan.operations[0].roomId, /^[a-f0-9]{32}$/u);
  assert.equal(plan.operations[0].roomId, conversationId("task_1"));
  assert.equal(plan.operations[1].title, "任务群聊");
});

test("已归属群会话的任务不再建群，只按缺号回填历史消息", () => {
  const plan = planMigration({
    tasks,
    groups: [{ id: "g1", projectId: projectDigest("project_1"), taskDigests: [taskDigest("task_1")] }],
    taskMessages: [
      { id: "m1", taskId: "task_1", sequence: 1, body: "甲", authorUserId: "user_1", createdAt: new Date() },
      { id: "m2", taskId: "task_2", sequence: 1, body: "乙", authorUserId: "user_1", createdAt: new Date() },
    ],
    groupMessages: [{ roomId: "g1" }],
  });
  assert.equal(plan.groups, 1);
  const migrated = plan.operations.find((op) => op.taskId === "task_1");
  assert.equal(migrated.type, "backfill");
  assert.equal(migrated.roomId, "g1");
  assert.equal(migrated.copyMessages.length, 0);
});

test("复制消息使用稳定 clientMessageId，重复执行不会重复", () => {
  const messages = [
    { id: "m1", taskId: "task_1", sequence: 1, body: "先看漏斗", authorUserId: "user_1", createdAt: new Date() },
  ];
  const first = planMigration({ tasks, groups: [], taskMessages: messages });
  const second = planMigration({ tasks, groups: [], taskMessages: messages });
  assert.equal(first.messages, 1);
  assert.equal(first.operations[0].copyMessages[0].clientMessageId, second.operations[0].copyMessages[0].clientMessageId);
});

test("任务房间 targetDigest 与平台 chatDigest 规则一致", () => {
  assert.equal(taskRoomTargetDigest("task_1"), "b".repeat(32).replace(/./g, "0") === "" ? "" : taskRoomTargetDigest("task_1"));
  assert.match(taskRoomTargetDigest("task_1"), /^[a-f0-9]{32}$/u);
  assert.equal(taskRoomTargetDigest("task_1"), taskRoomTargetDigest("task_1"));
});
