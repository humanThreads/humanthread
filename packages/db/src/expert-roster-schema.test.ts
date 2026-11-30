import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../prisma/migrations/20261122210000_expert_roster_library/migration.sql", import.meta.url), "utf8");
const grantMigration = readFileSync(new URL("../../../prisma/migrations/20261122220000_expert_roster_project_grant/migration.sql", import.meta.url), "utf8");

function block(name: string): string {
  return schema.match(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`, "u"))?.[0] ?? "";
}

describe("专家团队名册数据库模型", () => {
  it("注册名册与不可变版本表", () => {
    const names = Prisma.dmmf.datamodel.models.map((model) => model.name);
    expect(names).toEqual(expect.arrayContaining(["ExpertTeamRosterRecord", "ExpertTeamRosterVersionRecord", "ExpertTeamProjectGrantRecord"]));
  });

  it("标识 CHAR(32)、版本摘要 CHAR(64)，按空间和版本唯一", () => {
    const roster = block("ExpertTeamRosterRecord");
    expect(roster).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(roster).toMatch(/spaceDigest\s+String\s+@db\.Char\(32\)/u);
    expect(roster).toMatch(/draft\s+Json/u);
    expect(roster).toMatch(/draftRevision\s+Int/u);
    expect(roster).toMatch(/publishedVersion\s+Int/u);
    expect(roster).toMatch(/@@unique\(\[spaceDigest, key\]/u);

    const version = block("ExpertTeamRosterVersionRecord");
    expect(version).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(version).toMatch(/rosterId\s+String\s+@db\.Char\(32\)/u);
    expect(version).toMatch(/checksum\s+String\s+@db\.Char\(64\)/u);
    expect(version).toMatch(/@@unique\(\[rosterId, version\]/u);

    const grant = block("ExpertTeamProjectGrantRecord");
    expect(grant).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/projectDigest\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/rosterId\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/rosterVersionId\s+String\s+@db\.Char\(32\)/u);
    expect(grant).toMatch(/@@unique\(\[projectDigest, rosterId, rosterVersionId\]/u);
    expect(grant).toMatch(/@@index\(\[projectDigest, status\]/u);
  });

  it("迁移只新增名册表与内部外键", () => {
    expect(migration).toMatch(/CREATE TABLE `ExpertTeamRosterRecord`/u);
    expect(migration).toMatch(/CREATE TABLE `ExpertTeamRosterVersionRecord`/u);
    expect(migration).toMatch(/FOREIGN KEY \(`rosterId`\) REFERENCES `ExpertTeamRosterRecord`\(`id`\)/u);
    expect(migration).not.toMatch(/ALTER TABLE `(AgentProfile|SmartTeamDefinitionRecord|LoopRun|AgentRun)`/u);
    expect(migration).not.toMatch(/DROP TABLE/u);
    expect(grantMigration).toMatch(/CREATE TABLE `ExpertTeamProjectGrantRecord`/u);
    expect(grantMigration).toMatch(/FOREIGN KEY \(`rosterVersionId`\) REFERENCES `ExpertTeamRosterVersionRecord`\(`id`\)/u);
    expect(grantMigration).not.toMatch(/ALTER TABLE `(AgentProfile|SmartTeamDefinitionRecord|LoopRun|AgentRun)`/u);
  });
});
