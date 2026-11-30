import { createHash } from "node:crypto";

// Scope: the three reviewed SmartTeam tables and the two FKs between them, in
// execution order, in smart-team-definition-additive.sql. A future migration
// must be reviewed and pinned separately, not inferred from a table prefix.
const ADDITIVE_SIGNATURE = "e1d6f90d59544c6bb90e75e3a942574f364556b376fbabb8472add19d2929495";
const ADDITIVE_STATEMENTS = 7;
const MAX_SQL_BYTES = 512 * 1024;
const MAX_STATEMENTS = 256;
const EMPTY_PRISMA_SCRIPT = "-- This is an empty migration.";

// Approved legacy fingerprint: offline Prisma 7.8 schema diff from the backed-up
// previous batch to the rollback baseline (6bc379fc). These statements are
// recognized ONLY to establish unchanged drift. None can enter executableSql.
const LEGACY_STATEMENTS = [
  "ALTER TABLE `Project` DROP FOREIGN KEY `Project_teamId_fkey`",
  "ALTER TABLE `ProjectTeam` DROP FOREIGN KEY `ProjectTeam_projectId_fkey`",
  "ALTER TABLE `ProjectTeam` DROP FOREIGN KEY `ProjectTeam_teamId_fkey`",
  "ALTER TABLE `TeamRoleBinding` DROP FOREIGN KEY `TeamRoleBinding_teamId_fkey`",
  "ALTER TABLE `TeamLoopBinding` DROP FOREIGN KEY `TeamLoopBinding_teamId_fkey`",
  "DROP INDEX `LoopRun_teamId_idx` ON `LoopRun`",
  "ALTER TABLE `Project` MODIFY `teamId` VARCHAR(64) NOT NULL",
  "ALTER TABLE `LoopRun` DROP COLUMN `teamId`",
  ...["TeamMember", "AgentRole", "ProjectRoleBinding", "ProjectTeam", "TeamRoleBinding", "TeamLoopBinding", "TeamQuota", "ReviewRecord", "LoopJoinState"]
    .map((table) => `DROP TABLE \`${table}\``),
  "ALTER TABLE `Project` ADD CONSTRAINT `Project_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `Team`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE",
];

const errors = {
  invalid_sql: "需要完整的 Prisma SQL 脚本；检测到空输出、不受支持的语法或重复语句。",
  candidate_not_approved: "候选增量与已审核的 SmartTeam 加法 DDL 不一致。",
  live_unknown_statement: "实时差异包含未审核的变更，已阻止执行。",
  live_partial_additive_drift: "SmartTeam 表或外键仅部分兼容，已阻止自动修复。",
  live_legacy_drift_mismatch: "旧批次漂移与完整的已知指纹不一致，已阻止执行。",
  postcheck_mismatch: "上线前复核失败：新增差异未归零，或旧批次漂移发生变化。",
};

export class SmartTeamSchemaGuardError extends Error {
  constructor(code) {
    super(errors[code]);
    this.name = "SmartTeamSchemaGuardError";
    this.code = code;
  }
}

function fail(code) {
  throw new SmartTeamSchemaGuardError(code);
}

// Deliberately not a general SQL parser. The approved SQL contains only ASCII
// words/integers, quoted simple identifiers and these punctuation marks. Never
// admit client directives, string literals, block/inline/executable comments,
// qualified names, or split quotes. Case is preserved for MySQL identifiers.
function signature(statement) {
  const token = /[ \t\n]+|`[A-Za-z0-9_]+`|[A-Za-z0-9_]+|[(),]/y;
  const tokens = [];
  let offset = 0;
  while (offset < statement.length) {
    token.lastIndex = offset;
    const next = token.exec(statement);
    if (!next) fail("invalid_sql");
    const value = next[0];
    if (!/^[ \t\n]/.test(value)) tokens.push(value);
    offset += value.length;
  }
  if (!tokens.length) fail("invalid_sql");
  return tokens.join(" ");
}

const legacyKeys = new Set(LEGACY_STATEMENTS.map(signature));

function parse(script, { allowEmpty = false } = {}) {
  if (typeof script !== "string" || Buffer.byteLength(script) > MAX_SQL_BYTES) fail("invalid_sql");
  const newline = script.replaceAll("\r\n", "\n");
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/u.test(newline)) fail("invalid_sql");
  const lines = newline.split("\n");
  const isEmptyMarker = lines.some((line) => line.trim() === EMPTY_PRISMA_SCRIPT);
  if (isEmptyMarker) {
    if (allowEmpty && newline.trim() === EMPTY_PRISMA_SCRIPT) return [];
    fail("invalid_sql");
  }
  // Prisma places labels such as `-- CreateTable` on their own lines. Do not
  // retain comments even from the trusted committed file in the executable SQL.
  const body = lines.filter((line) => !/^[ \t]*--(?:[ \t].*)?$/.test(line)).join("\n");
  const parts = body.split(";");
  if (parts.length < 2 || parts.length - 1 > MAX_STATEMENTS || !/^[ \t\n]*$/.test(parts.pop())) fail("invalid_sql");
  const entries = parts.map((part) => {
    const sql = part.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
    return { sql, key: signature(sql) };
  });
  if (entries.length !== new Set(entries.map(({ key }) => key)).size) fail("invalid_sql");
  return entries;
}

function approveAdditive(baselineToCandidateSql, committedAdditiveSql) {
  const committed = parse(committedAdditiveSql);
  const baseline = parse(baselineToCandidateSql, { allowEmpty: true });
  const keys = new Set(committed.map(({ key }) => key));
  const fingerprint = createHash("sha256").update(committed.map(({ key }) => key).join("\n")).digest("hex");
  if (committed.length !== ADDITIVE_STATEMENTS || fingerprint !== ADDITIVE_SIGNATURE ||
      baseline.length !== committed.length || baseline.some(({ key }) => !keys.has(key))) fail("candidate_not_approved");
  return { committed, keys };
}

/**
 * Plan only; no I/O. `committedAdditiveSql` comes from the tested immutable
 * candidate's repository, and `baselineToCandidateSql` comes from an offline
 * Prisma schema diff against the pinned rollback baseline. Supply actual stdout
 * only after confirming Prisma ran successfully (never substitute empty stdout
 * after an error). Unknown/partial drift blocks the entire plan. Even a fully
 * matching live diff is never executed: only the separately pinned DDL is emitted.
 *
 * Job contract: confirm internal-test target, back up and hold a DB/rollout lock
 * spanning fresh introspection, DDL and postcheck; skip old full-schema db push.
 * Apply exactly executableSql if decision === "apply". DDL is not transactional
 * in MySQL: stop on error, re-introspect, don't blindly retry or clear drift.
 * A Prisma diff cannot guarantee unmanaged metadata/data was preserved; compare
 * protected metadata independently before/after when required by the release.
 */
export function planSmartTeamSchemaMigration({ liveToCandidateSql, baselineToCandidateSql, committedAdditiveSql }) {
  const approved = approveAdditive(baselineToCandidateSql, committedAdditiveSql);
  const live = parse(liveToCandidateSql, { allowEmpty: true });
  let candidates = 0;
  let legacy = 0;
  for (const { key } of live) {
    if (approved.keys.has(key)) candidates++;
    else if (legacyKeys.has(key)) legacy++;
    else fail("live_unknown_statement");
  }
  if (legacy && legacy !== legacyKeys.size) fail("live_legacy_drift_mismatch");
  if (candidates && candidates !== approved.keys.size) fail("live_partial_additive_drift");
  return Object.freeze({
    decision: candidates ? "apply" : "noop",
    executableSql: candidates ? `${approved.committed.map(({ sql }) => `${sql};`).join("\n\n")}\n` : "",
    statementCount: candidates,
    legacyDrift: legacy ? "team-batch-20261118" : "none",
  });
}

/** Require a fresh post-execution live diff: no candidate changes and identical approved legacy drift. */
export function verifySmartTeamSchemaMigration({ before, afterLiveToCandidateSql }) {
  const prior = planSmartTeamSchemaMigration(before);
  let after;
  try {
    after = planSmartTeamSchemaMigration({ ...before, liveToCandidateSql: afterLiveToCandidateSql });
  } catch (error) {
    if (!(error instanceof SmartTeamSchemaGuardError)) throw error;
    fail("postcheck_mismatch");
  }
  if (after.decision !== "noop" || after.legacyDrift !== prior.legacyDrift) fail("postcheck_mismatch");
  return after;
}
