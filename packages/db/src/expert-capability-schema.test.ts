import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../prisma/migrations/20261122200000_expert_capability_library/migration.sql", import.meta.url), "utf8");

function modelBlock(name: string): string {
  return schema.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`, "u"))?.[0] ?? "";
}

describe("专家能力库数据库模型", () => {
  it("注册能力、版本与项目授权三张新表", () => {
    const modelNames = Prisma.dmmf.datamodel.models.map((model) => model.name);
    expect(modelNames).toEqual(expect.arrayContaining([
      "ExpertCapabilityRecord",
      "ExpertCapabilityVersionRecord",
      "ProjectCapabilityGrantRecord",
    ]));
  });

  it("标识使用 MD5 CHAR(32)，版本摘要使用 SHA-256 CHAR(64)", () => {
    const capability = modelBlock("ExpertCapabilityRecord");
    expect(capability).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(capability).toMatch(/spaceDigest\s+String\s+@db\.Char\(32\)/u);
    expect(capability).toMatch(/key\s+String\s+@db\.VarChar\(64\)/u);
    expect(capability).toMatch(/definitions\s+Json|definition\s+Json/u);
    expect(capability).toMatch(/draftRevision\s+Int/u);
    expect(capability).toMatch(/publishedVersion\s+Int/u);
    expect(capability).toMatch(/@@unique\(\[spaceDigest, key\]/u);

    const version = modelBlock("ExpertCapabilityVersionRecord");
    expect(version).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(version).toMatch(/capabilityId\s+String\s+@db\.Char\(32\)/u);
    expect(version).toMatch(/checksum\s+String\s+@db\.Char\(64\)/u);
    expect(version).toMatch(/@@unique\(\[capabilityId, version\]/u);

    const grant = modelBlock("ProjectCapabilityGrantRecord");
    expect(grant).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/projectDigest\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/capabilityId\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/capabilityVersionId\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/pluginKeys\s+Json/u);
    expect(grant).toMatch(/@@unique\(\[projectDigest, capabilityId, capabilityVersionId\]/u);
    expect(grant).toMatch(/@@index\(\[projectDigest, status\]/u);
  });

  it("迁移只新增三表与新表内部外键，不改旧 Loop/Agent 表", () => {
    expect(migration).toMatch(/CREATE TABLE `ExpertCapabilityRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `ExpertCapabilityVersionRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `ProjectCapabilityGrantRecord`/u);
    expect(migration).toMatch(/`spaceDigest` CHAR\(32\) NOT NULL/u);
    expect(migration).toMatch(/`checksum` CHAR\(64\) NOT NULL/u);
    expect(migration).toMatch(/FOREIGN KEY \(`capabilityId`\) REFERENCES `ExpertCapabilityRecord`\(`id`\)/u);
    expect(migration).toMatch(/FOREIGN KEY \(`capabilityVersionId`\) REFERENCES `ExpertCapabilityVersionRecord`\(`id`\)/u);
    expect(migration).not.toMatch(/ALTER TABLE `(AgentProfile|SmartTeamDefinitionRecord|LoopRun|AgentRun)`/u);
    expect(migration).not.toMatch(/DROP TABLE/u);
  });
});
