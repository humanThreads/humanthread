import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const schema = readFileSync(new URL("./schema.prisma", import.meta.url), "utf8");
test("Worker领取游标仅使用CHAR32摘要标识并持久保存JSON排序键和CAS版本", () => {
  const block = schema.match(/model WorkerClaimScanCursor \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(block, /id\s+String\s+@id\s+@db\.Char\(32\)/);
  for (const field of ["sessionDigest", "filterDigest"]) {
    assert.match(block, new RegExp(`${field}\\s+String\\s+@db\\.Char\\(32\\)`));
  }
  for (const field of ["cursor", "highWater"]) assert.match(block, new RegExp(`${field}\\s+Json\\?`));
  assert.match(block, /version\s+Int\s+@default\(0\)/);
  assert.match(block, /updatedAt\s+DateTime\s+@updatedAt/);
  assert.ok(block.includes("@@index([updatedAt])"));
  assert.ok(block.includes("@@index([sessionDigest])"));
  assert.doesNotMatch(block, /cursorRunId|sessionId|leaseOwner/);
});
test("LoopRun 修复标记是可空固定32位标识，不迁移既有ID", () => {
  const block = schema.match(/model LoopRun \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(block, /repairTaskId\s+String\?\s+@db\.Char\(32\)/);
  assert.match(block, /id\s+String\s+@id @db\.VarChar\(96\)/);
});
for (const [model, fields] of [
  ["LoopNodeRun", "status, readyAt, createdAt, id"],
  ["LoopNodeRun", "status, updatedAt, id"],
  ["ApprovalRequest", "type, status, expiresAt, id"],
  ["AgentRun", "status, leaseExpiresAt, id"],
  ["LoopRun", "engineKind, repairTaskId, status, finishedAt, id"],
]) {
  test(`${model} 为全局调度提供 ${fields} 前导索引`, () => {
    const block = schema.match(new RegExp(`model ${model} \\{[\\s\\S]*?\\n\\}`))?.[0] ?? "";
    assert.ok(block.includes(`@@index([${fields}]`), `${model} 缺少调度复合索引`);
  });
}
