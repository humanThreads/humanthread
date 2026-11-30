import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveSmartTeamRollbackSchema, runInternalSchemaRollout } from '../prisma/smart-team-schema-runner.mjs';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('rollback schema projection reproduces the pinned baseline and rejects alterations to prior models', () => {
  const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
  const previous = deriveSmartTeamRollbackSchema(schema);
  // Baseline pin advanced by the plugin-marketplace batch (HT100204/HT100207),
  // which added nullable columns to MarketplacePlugin/CompanyPluginInstallation*
  // only; no SmartTeam model changed, so the projection semantics are unchanged.
  assert.equal(createHash('sha256').update(previous).digest('hex'), '160c0755615a422d3a59ef833508e4f708ccfdbf3d695c086fe1b1dc02427c61');
  assert.throws(() => deriveSmartTeamRollbackSchema(schema.replace('model Team {', 'model TeamOld {')), /回滚基线不符/);
});

const sql = 'CREATE TABLE `SmartTeamDefinitionRecord` (`id` CHAR(32));\nCREATE TABLE `SmartTeamVersionRecord` (`id` CHAR(32));';
const plan = { decision: 'apply', executableSql: sql, statementCount: 2, legacyDrift: 'team-batch-20261118' };

function harness() {
  const events = [];
  const deps = {
    lock: async () => events.push('lock'), unlock: async () => events.push('unlock'),
    diff: async () => (events.push('diff'), 'live-diff'),
    baselineDiff: async () => 'independent-baseline-diff',
    plan: (before) => (events.push(['plan', before]), plan),
    execute: async (statement) => events.push(['execute', statement]),
    verify: (value) => (events.push(['verify', value]), { legacyDrift: 'team-batch-20261118' }),
  };
  return { events, deps };
}

test('safe rollout locks, plans, applies only authorized statements, rechecks and unlocks', async () => {
  const { events, deps } = harness();
  const result = await runInternalSchemaRollout({ policy: 'smart-team-additive', committedAdditiveSql: sql }, deps);
  assert.equal(result.decision, 'apply');
  assert.deepEqual(events.map((event) => Array.isArray(event) ? event[0] : event), ['lock', 'diff', 'plan', 'execute', 'execute', 'diff', 'verify', 'unlock']);
  assert.deepEqual(events.filter((event) => event[0] === 'execute').map(([, statement]) => statement), sql.split(';').map((s) => s.trim()).filter(Boolean));
});

test('default rollout is verification-only and rejects schema writes', async () => {
  const { events, deps } = harness();
  await assert.rejects(runInternalSchemaRollout({ policy: 'verify-only', committedAdditiveSql: sql }, deps), /需要显式的内网智能团队增量模式/);
  assert.ok(!events.some((event) => event[0] === 'execute'));
  assert.equal(events.at(-1), 'unlock');
});

test('unexpected drift reaches no statement and releases lock; execution failures never fall back to a full sync', async () => {
  const { events, deps } = harness();
  await assert.rejects(runInternalSchemaRollout({ policy: 'smart-team-additive', committedAdditiveSql: sql }, {
    ...deps, plan: () => { throw new Error('unknown drift'); },
  }), /unknown drift/);
  assert.deepEqual(events, ['lock', 'diff', 'unlock']);
  events.length = 0;
  await assert.rejects(runInternalSchemaRollout({ policy: 'smart-team-additive', committedAdditiveSql: sql }, {
    ...deps, execute: async () => { throw new Error('DDL failed'); },
  }), /DDL failed/);
  assert.equal(events.at(-1), 'unlock');
  assert.equal(events.filter((entry) => entry === 'diff').length, 1);
});

test('a rejected lock or invalid policy never reaches the database diff', async () => {
  const { events, deps } = harness();
  await assert.rejects(runInternalSchemaRollout({ policy: 'force', committedAdditiveSql: sql }, deps), /无效的内网结构发布模式/);
  await assert.rejects(runInternalSchemaRollout({ policy: 'smart-team-additive', committedAdditiveSql: sql }, {
    ...deps, lock: async () => { throw new Error('another migration'); },
  }), /another migration/);
  assert.deepEqual(events, []);
});
