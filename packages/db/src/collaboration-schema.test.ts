import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../prisma/migrations/20261122170000_expert_collaboration_contract/migration.sql", import.meta.url), "utf8");
const leaseMigration = readFileSync(new URL("../../../prisma/migrations/20261122183000_expert_collaboration_lease/migration.sql", import.meta.url), "utf8");
const snapshotMigration = readFileSync(new URL("../../../prisma/migrations/20261122190000_expert_collaboration_attempt_snapshots/migration.sql", import.meta.url), "utf8");

function modelBlock(name: string): string {
  return schema.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`, "u"))?.[0] ?? "";
}

describe("专家协作执行合同数据库模型", () => {
  it("注册请求、尝试和命令回执三张新表", () => {
    const modelNames = Prisma.dmmf.datamodel.models.map((model) => model.name);
    expect(modelNames).toEqual(expect.arrayContaining([
      "CollaborationRequestRecord",
      "CollaborationAttemptRecord",
      "CollaborationCommandReceiptRecord",
    ]));
  });

  it("所有新标识列使用小写 MD5 CHAR(32)，结果指纹使用 CHAR(64)", () => {
    const request = modelBlock("CollaborationRequestRecord");
    expect(request).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(request).toMatch(/projectDigest\s+String\s+@db\.Char\(32\)/u);
    expect(request).toMatch(/taskDigest\s+String\s+@db\.Char\(32\)/u);
    expect(request).toMatch(/createdByDigest\s+String\s+@db\.Char\(32\)/u);
    expect(request).not.toMatch(/\bprojectId\s+String/u);
    expect(request).not.toMatch(/\btaskId\s+String/u);

    const attempt = modelBlock("CollaborationAttemptRecord");
    expect(attempt).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(attempt).toMatch(/requestId\s+String\s+@db\.Char\(32\)/u);
    expect(attempt).toMatch(/actorDigest\s+String\s+@db\.Char\(32\)/u);
    expect(attempt).toMatch(/capabilityVersionDigest\s+String\s+@db\.Char\(32\)/u);
    expect(attempt).toMatch(/resultFingerprint\s+String\?\s+@db\.Char\(64\)/u);
    expect(attempt).toMatch(/leaseOwnerDigest\s+String\?\s+@db\.Char\(32\)/u);
    expect(attempt).toMatch(/leaseExpiresAt\s+DateTime\?/u);
    expect(attempt).toMatch(/claimedAt\s+DateTime\?/u);
    expect(attempt).toMatch(/lastHeartbeatAt\s+DateTime\?/u);
    expect(attempt).toMatch(/inputSnapshot\s+Json\?/u);
    expect(attempt).toMatch(/modelPolicySnapshot\s+Json\?/u);
    expect(attempt).toMatch(/resourceRequirements\s+Json\?/u);
    expect(attempt).toMatch(/inputArtifactVersions\s+Json\?/u);
    expect(attempt).toMatch(/@@unique\(\[requestId, attemptNo\]/u);
    expect(attempt).toMatch(/@@index\(\[status, leaseGeneration\]/u);
    expect(attempt).toMatch(/@@index\(\[status, leaseExpiresAt\]/u);

    const receipt = modelBlock("CollaborationCommandReceiptRecord");
    expect(receipt).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(receipt).toMatch(/requestId\s+String\s+@db\.Char\(32\)/u);
    expect(receipt).toMatch(/commandIdDigest\s+String\s+@db\.Char\(32\)/u);
    expect(receipt).toMatch(/fingerprint\s+String\s+@db\.Char\(64\)/u);
    expect(receipt).toMatch(/@@unique\(\[requestId, commandIdDigest\]/u);
  });

  it("迁移 SQL 为增量建表，并只在新表之间加内部外键", () => {
    expect(migration).toMatch(/CREATE TABLE `CollaborationRequestRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `CollaborationAttemptRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `CollaborationCommandReceiptRecord`/u);
    expect(migration).toMatch(/`projectDigest` CHAR\(32\) NOT NULL/u);
    expect(migration).toMatch(/`resultFingerprint` CHAR\(64\) NULL/u);
    expect(migration).toMatch(/FOREIGN KEY \(`requestId`\) REFERENCES `CollaborationRequestRecord`\(`id`\)/u);
    expect(migration).not.toMatch(/ALTER TABLE `(AgentRun|LoopRun|LoopNodeRun|GatewayTaskIntent)`/u);
    expect(migration).not.toMatch(/DROP TABLE/u);
    expect(leaseMigration).toMatch(/ADD COLUMN `leaseOwnerDigest` CHAR\(32\) NULL/u);
    expect(leaseMigration).toMatch(/ADD COLUMN `leaseExpiresAt` DATETIME\(3\) NULL/u);
    expect(leaseMigration).toMatch(/CREATE INDEX `CollabAttempt_status_expires_idx`/u);
    expect(snapshotMigration).toMatch(/ADD COLUMN `inputSnapshot` JSON NULL/u);
    expect(snapshotMigration).toMatch(/ADD COLUMN `modelPolicySnapshot` JSON NULL/u);
    expect(snapshotMigration).toMatch(/ADD COLUMN `resourceRequirements` JSON NULL/u);
    expect(snapshotMigration).toMatch(/ADD COLUMN `inputArtifactVersions` JSON NULL/u);
  });
});
