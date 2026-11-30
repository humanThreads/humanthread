// 把历史任务聊天室并入任务群会话，保证已有任务会话在「会话工作台」可见。
//
// 约束：
// - 幂等：以 group:<taskDigest> 的确定会话 ID + 稳定 clientMessageId 去重，可重复执行
// - 只做 INSERT/UPDATE，不删除任何既有行
// - 默认 dry-run，只输出计划；--apply 才写库
//
// 用法：DATABASE_URL=... node scripts/migrate-task-chat-to-group-conversations.mjs [--apply]
import { createHash } from "node:crypto";
import mysql from "mysql2/promise";

const digest = (domain, value) => createHash("md5").update(`${domain}\0${value}`).digest("hex");

export const taskDigest = (taskId) => digest("humanthread.chat.task", taskId);
export const taskRoomTargetDigest = (taskId) => digest("humanthread.chat.target", `task:${taskId}`);
export const groupTargetDigest = (roomId) => digest("humanthread.chat.target", `group:${roomId}`);
export const projectDigest = (projectId) => digest("humanthread.chat.project", projectId);
export const actorDigest = (userId) => digest("humanthread.chat.actor", userId);
export const clientMessageDigest = (clientMessageId) => digest("humanthread.chat.client-message", clientMessageId);
export const conversationId = (taskId) => digest("humanthread.chat.conversation", `task-group:${taskId}`);

/** 计划完全由输入数据推导，便于不连库测试。 */
export function planMigration(input) {
  const operations = [];
  for (const task of input.tasks) {
    if (!task.projectId) continue;
    // 只迁移已经有历史任务聊天消息的任务。没有消息的任务等首次发消息或任务启动时
    // 再按需建群，避免会话工作台被大量空会话淹没。
    const sourceMessages = input.taskMessages.filter((message) => message.taskId === task.id);
    if (sourceMessages.length === 0) {
      operations.push({ type: "skip", taskId: task.id, reason: "no_history_messages" });
      continue;
    }
    const roomId = conversationId(task.id);
    // groups[].projectId 存的是 projectDigest，必须与任务项目摘要比较，
    // 否则同一项目的历史群会话永远匹配不上、会重复建群。
    const alreadyHasGroup = input.groups.some((group) =>
      group.projectId === projectDigest(task.projectId) && Array.isArray(group.taskDigests) && group.taskDigests.includes(taskDigest(task.id)));
    if (alreadyHasGroup) {
      const targetGroup = input.groups.find((group) =>
        group.projectId === projectDigest(task.projectId) && Array.isArray(group.taskDigests) && group.taskDigests.includes(taskDigest(task.id)));
      const groupMessages = input.groupMessages ?? [];
      const groupMessageCount = groupMessages.filter((message) => message.roomId === targetGroup?.id).length;
      const roomId = targetGroup?.id ?? conversationId(task.id);
      const sourceMessages = input.taskMessages.filter((message) => message.taskId === task.id);
      operations.push({
        type: "backfill", taskId: task.id, roomId, reason: "already_migrated",
        copyMessages: sourceMessages.filter((message) => message.sequence > groupMessageCount).map((message) => ({
          sourceMessageId: message.id, sequence: message.sequence, body: message.body,
          authorUserId: message.authorUserId, createdAt: message.createdAt,
          clientMessageId: `migrated-task-chat:${message.id}`,
        })),
      });
      continue;
    }
    const participants = [...new Set([task.createdById, task.assigneeUserId].filter((value) => typeof value === "string" && value.length > 0))];
    operations.push({
      type: "create_group", taskId: task.id, roomId, projectId: task.projectId,
      title: (task.title ?? "").trim().slice(0, 191) || "任务群聊",
      creatorUserId: participants[0] ?? task.createdById,
      participantDigests: participants.map(actorDigest),
      taskDigest: taskDigest(task.id),
      copyMessages: sourceMessages.map((message) => ({
        sourceMessageId: message.id, sequence: message.sequence, body: message.body,
        authorUserId: message.authorUserId, createdAt: message.createdAt,
        clientMessageId: `migrated-task-chat:${message.id}`,
      })),
    });
  }
  return {
    groups: operations.filter((op) => op.type === "create_group").length,
    backfilled: operations.filter((op) => op.type === "backfill" && op.copyMessages.length > 0).length,
    skipped: operations.filter((op) => op.type === "skip").length,
    messages: operations.reduce((total, op) => total + (op.copyMessages?.length ?? 0), 0),
    operations,
  };
}

async function loadInput(connection) {
  const [tasks] = await connection.query(
    "SELECT id, projectId, title, createdById, assigneeUserId, statusCategory FROM Task WHERE projectId IS NOT NULL AND statusCategory <> 'cancelled'",
  );
  const [groups] = await connection.query(
    "SELECT id, projectDigest, taskDigests FROM ChatRoomRecord WHERE kind = 'group' AND status = 'active'",
  );
  const [groupMessages] = await connection.query("SELECT roomId FROM ChatMessageRecord WHERE roomId IN (SELECT id FROM ChatRoomRecord WHERE kind = 'group')");
  const [taskMessages] = await connection.query(`
    SELECT m.id, m.sequence, m.body, m.authorDigest AS authorUserId, m.createdAt, t.id AS taskId
    FROM ChatMessageRecord m
    JOIN ChatRoomRecord r ON r.id = m.roomId AND r.kind = 'task'
    JOIN Task t ON MD5(CONCAT('humanthread.chat.target', CHAR(0), 'task:', t.id)) = r.targetDigest
  `);
  return {
    tasks,
    groups: groups.map((row) => ({
      id: row.id, projectId: row.projectDigest,
      taskDigests: Array.isArray(row.taskDigests) ? row.taskDigests : JSON.parse(row.taskDigests ?? "[]"),
    })),
    taskMessages,
    groupMessages,
  };
}

export async function runMigration({ connection, apply }) {
  const input = await loadInput(connection);
  const plan = planMigration(input);
  if (!apply) {
    return { applied: false, plan: { groups: plan.groups, skipped: plan.skipped, messages: plan.messages } };
  }
  for (const op of plan.operations) {
    if (op.type === "skip") continue;
    if (op.type === "backfill" && op.copyMessages.length === 0) continue;
    if (op.type === "create_group") {
    await connection.query(
      "INSERT INTO ChatRoomRecord (id, kind, projectDigest, targetDigest, title, createdByDigest, participantDigests, taskDigests, lastSequence, status, createdAt, updatedAt) VALUES (?, 'group', ?, ?, ?, ?, ?, ?, 0, 'active', NOW(3), NOW(3)) ON DUPLICATE KEY UPDATE updatedAt = VALUES(updatedAt)",
      [op.roomId, projectDigest(op.projectId), groupTargetDigest(op.roomId), op.title,
        actorDigest(op.creatorUserId), JSON.stringify(op.participantDigests), JSON.stringify([op.taskDigest])],
    );
    }
    let copied = 0;
    for (const message of op.copyMessages) {
      const [existing] = await connection.query(
        "SELECT id FROM ChatMessageRecord WHERE roomId = ? AND clientMessageIdDigest = ? LIMIT 1",
        [op.roomId, clientMessageDigest(message.clientMessageId)],
      );
      if (existing.length > 0) continue;
      const messageId = digest("humanthread.chat.message", `${op.roomId}:${message.clientMessageId}`);
      await connection.query(
        "INSERT INTO ChatMessageRecord (id, roomId, sequence, clientMessageIdDigest, authorDigest, body, quotedMessageIds, mentionedUserDigests, attachmentIds, linkedRoomIds, createdAt) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '[]', ?)",
        [messageId, op.roomId, message.sequence, clientMessageDigest(message.clientMessageId), message.authorUserId, message.body, message.createdAt],
      );
      copied += 1;
    }
    if (copied > 0) {
      await connection.query(
        "UPDATE ChatRoomRecord SET lastSequence = (SELECT COALESCE(MAX(sequence), 0) FROM ChatMessageRecord WHERE roomId = ?), updatedAt = NOW(3) WHERE id = ?",
        [op.roomId, op.roomId],
      );
    }
    op.copiedMessages = copied;
  }
  return { applied: true, plan: { groups: plan.groups, skipped: plan.skipped, messages: plan.messages } };
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  const apply = process.argv.includes("--apply");
  const connection = await mysql.createConnection(process.env.DATABASE_URL);
  try {
    const result = await runMigration({ connection, apply });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await connection.end();
  }
}
