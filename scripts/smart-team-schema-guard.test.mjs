import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  planSmartTeamSchemaMigration,
  SmartTeamSchemaGuardError,
  verifySmartTeamSchemaMigration,
} from "../prisma/smart-team-schema-guard.mjs";

const additive = readFileSync(new URL("../prisma/smart-team-definition-additive.sql", import.meta.url), "utf8");
const emptyDiff = "-- This is an empty migration.\n";

// Prisma 7.8 offline diff: backup/team-batch-20261118 -> 6bc379fc.
// Tests use the exact snapshot, not just table names or counts.
const legacy = [
  "ALTER TABLE `Project` DROP FOREIGN KEY `Project_teamId_fkey`;",
  "ALTER TABLE `ProjectTeam` DROP FOREIGN KEY `ProjectTeam_projectId_fkey`;",
  "ALTER TABLE `ProjectTeam` DROP FOREIGN KEY `ProjectTeam_teamId_fkey`;",
  "ALTER TABLE `TeamRoleBinding` DROP FOREIGN KEY `TeamRoleBinding_teamId_fkey`;",
  "ALTER TABLE `TeamLoopBinding` DROP FOREIGN KEY `TeamLoopBinding_teamId_fkey`;",
  "DROP INDEX `LoopRun_teamId_idx` ON `LoopRun`;",
  "ALTER TABLE `Project` MODIFY `teamId` VARCHAR(64) NOT NULL;",
  "ALTER TABLE `LoopRun` DROP COLUMN `teamId`;",
  ...["TeamMember", "AgentRole", "ProjectRoleBinding", "ProjectTeam", "TeamRoleBinding", "TeamLoopBinding", "TeamQuota", "ReviewRecord", "LoopJoinState"]
    .map((table) => `DROP TABLE \`${table}\`;`),
  "ALTER TABLE `Project` ADD CONSTRAINT `Project_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;",
].join("\n");
const input = (liveToCandidateSql, overrides = {}) => ({
  liveToCandidateSql, baselineToCandidateSql: additive, committedAdditiveSql: additive, ...overrides,
});
const blocked = (operation, code) => assert.throws(operation, (error) => error instanceof SmartTeamSchemaGuardError && error.code === code && !/password|DROP TABLE/i.test(error.message));

const approvedStatements = additive.split("\n").filter((line) => !line.startsWith("--")).join("\n").trim();

test("纯净基线和完整历史漂移都只返回候选提交中的三张新表和两条内部外键", () => {
  for (const [live, drift] of [[additive, "none"], [`${legacy}\n${additive}`, "team-batch-20261118"]]) {
    const plan = planSmartTeamSchemaMigration(input(live));
    assert.equal(plan.decision, "apply");
    assert.equal(plan.legacyDrift, drift);
    assert.equal(plan.executableSql.trim(), approvedStatements);
    assert.equal(plan.statementCount, 7);
    assert.doesNotMatch(plan.executableSql, /\bDROP\b|\bMODIFY\b|`Project`|`LoopRun`/);
    assert.ok(Object.isFrozen(plan));
  }
});

test("live 脚本的排版与顺序不影响匹配，不得成为实际执行来源", () => {
  const reordered = `${additive}\n${legacy}`.split("\n").filter((line) => !line.startsWith("--")).join("\n").split(";")
    .map((statement) => statement.trim()).filter(Boolean).reverse().map((statement) => `${statement};`).join("\r\n\r\n").replaceAll("VARCHAR(64)", "VARCHAR ( 64 )");
  assert.equal(planSmartTeamSchemaMigration(input(reordered)).executableSql.trim(), approvedStatements);
});

test("三张表和外键都已经兼容时无操作；空 stdout 不是 Prisma 证明", () => {
  for (const [live, drift] of [[emptyDiff, "none"], [legacy, "team-batch-20261118"]]) {
    assert.deepEqual(planSmartTeamSchemaMigration(input(live)), { decision: "noop", executableSql: "", statementCount: 0, legacyDrift: drift });
  }
  blocked(() => planSmartTeamSchemaMigration(input("")), "invalid_sql");
  blocked(() => planSmartTeamSchemaMigration(input("-- CreateTable\n")), "invalid_sql");
  blocked(() => planSmartTeamSchemaMigration(input(`${emptyDiff}${additive}`)), "invalid_sql");
});

test("不执行或忽略不明 SQL，即使改动指向熟悉的表", () => {
  for (const extra of ["DROP TABLE `Unrelated`;", "ALTER TABLE `Project` DROP COLUMN `name`;", "ALTER TABLE `LoopRun` DROP COLUMN `projectId`;", "DELETE FROM `TeamMember`;", "ALTER TABLE `SmartTeamRunRecord` ADD COLUMN `extra` INTEGER;"] ) {
    blocked(() => planSmartTeamSchemaMigration(input(`${legacy}\n${additive}\n${extra}`)), "live_unknown_statement");
  }
  blocked(() => planSmartTeamSchemaMigration(input(`${additive}\n${legacy.replace("VARCHAR(64) NOT NULL", "VARCHAR(72) NOT NULL")}`)), "live_unknown_statement");
});

test("部分加法或旧漂移只对了部分都必须停止，不做自动修复", () => {
  const missingFk = additive.replace(/^ALTER TABLE `SmartTeamRunRecord`.*$/m, "");
  blocked(() => planSmartTeamSchemaMigration(input(missingFk)), "live_partial_additive_drift");
  blocked(() => planSmartTeamSchemaMigration(input(`${additive}\n${legacy.replace(/^DROP TABLE `TeamQuota`;$/m, "")}`)), "live_legacy_drift_mismatch");
});

test("审批固定到提交的精确 DDL；输入双方一起替换或换成外部 FK 仍不能放行", () => {
  for (const changed of [additive.replace("`draft` JSON NOT NULL", "`draft` TEXT NULL"), additive.replace("REFERENCES `SmartTeamDefinitionRecord`", "REFERENCES `Project`"), `${additive}\nCREATE TABLE \`Other\` (\`id\` INTEGER);`]) {
    blocked(() => planSmartTeamSchemaMigration(input(changed, { baselineToCandidateSql: changed, committedAdditiveSql: changed })), "candidate_not_approved");
  }
  blocked(() => planSmartTeamSchemaMigration(input(additive, { baselineToCandidateSql: additive.replace("VARCHAR", "TEXT").replace("CHAR(32)", "CHAR(64)") })), "candidate_not_approved");
});

test("拒绝可执行注释、内嵌注释、客户端指令、缺分号及重复语句", () => {
  for (const bad of ["/*!50000 DROP TABLE `Unknown` */;", "/* DROP TABLE `Unknown` */", "#Comment", "DELIMITER $$", "DROP TABLE `Unknown`", "DROP TABLE `TeamMember`;\nDROP TABLE `TeamMember`;", "CREATE -- inline\nTABLE `Unknown` (`id` INTEGER);", "SELECT 'password';", "DROP TABLE `Unknown`;\0"] ) {
    blocked(() => planSmartTeamSchemaMigration(input(bad)), "invalid_sql");
  }
});

test("应用后必须不再有新增差异，且完整旧漂移与应用前相同", () => {
  assert.deepEqual(verifySmartTeamSchemaMigration({ before: input(`${legacy}\n${additive}`), afterLiveToCandidateSql: legacy }), {
    decision: "noop", executableSql: "", statementCount: 0, legacyDrift: "team-batch-20261118",
  });
  for (const bad of [emptyDiff, `${legacy}\n${additive}`]) {
    blocked(() => verifySmartTeamSchemaMigration({ before: input(`${legacy}\n${additive}`), afterLiveToCandidateSql: bad }), "postcheck_mismatch");
  }
  blocked(() => verifySmartTeamSchemaMigration({ before: input(additive), afterLiveToCandidateSql: `${emptyDiff}DROP TABLE \`unknown\`;` }), "postcheck_mismatch");
});
