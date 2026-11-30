import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../prisma/migrations/20261122230000_task_chat_room/migration.sql", import.meta.url), "utf8");

function block(name: string): string {
  return schema.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`, "u"))?.[0] ?? "";
}

describe("任务聊天室数据库模型", () => {
  it("注册房间、消息与读游标三张表", () => {
    const names = Prisma.dmmf.datamodel.models.map((model) => model.name);
    expect(names).toEqual(expect.arrayContaining(["ChatRoomRecord", "ChatMessageRecord", "ChatReadCursorRecord"]));
  });

  it("标识 CHAR(32)、消息序号与客户端消息去重、游标唯一", () => {
    const room = block("ChatRoomRecord");
    expect(room).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(room).toMatch(/projectDigest\s+String\s+@db\.Char\(32\)/u);
    expect(room).toMatch(/targetDigest\s+String\s+@db\.Char\(32\)/u);
    expect(room).toMatch(/lastSequence\s+Int/u);
    expect(room).toMatch(/@@unique\(\[kind, projectDigest, targetDigest\]/u);

    const message = block("ChatMessageRecord");
    expect(message).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(message).toMatch(/roomId\s+String\s+@db\.Char\(32\)/u);
    expect(message).toMatch(/clientMessageIdDigest\s+String\s+@db\.Char\(32\)/u);
    expect(message).toMatch(/authorDigest\s+String\s+@db\.Char\(32\)/u);
    expect(message).toMatch(/@@unique\(\[roomId, sequence\]/u);
    expect(message).toMatch(/@@unique\(\[roomId, clientMessageIdDigest\]/u);

    const cursor = block("ChatReadCursorRecord");
    expect(cursor).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(cursor).toMatch(/roomId\s+String\s+@db\.Char\(32\)/u);
    expect(cursor).toMatch(/actorDigest\s+String\s+@db\.Char\(32\)/u);
    expect(cursor).toMatch(/@@unique\(\[roomId, actorDigest\]/u);
  });

  it("迁移只新增三表及内部外键", () => {
    expect(migration).toMatch(/CREATE TABLE `ChatRoomRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `ChatMessageRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `ChatReadCursorRecord`/u);
    expect(migration).toMatch(/FOREIGN KEY \(`roomId`\) REFERENCES `ChatRoomRecord`\(`id`\)/u);
    expect(migration).not.toMatch(/ALTER TABLE `(TaskComment|Task|Milestone|LoopRun|AgentRun)`/u);
    expect(migration).not.toMatch(/DROP TABLE/u);
  });
});
