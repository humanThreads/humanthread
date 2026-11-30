import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import mysql from 'mysql2/promise';
import { planSmartTeamSchemaMigration, verifySmartTeamSchemaMigration } from './smart-team-schema-guard.mjs';

const exec = promisify(execFile);
const lockName = 'humanthread:internal:smart-team-schema';

export function deriveSmartTeamRollbackSchema(input) {
  // Project away only the three exact new models, then verify all legacy schema bytes.
  let baseline = input.replace(/^\/\/\/ (?:Project-scoped draft\.|Immutable published workflow data\.|Dedicated workflow data\.)[^\n]*\nmodel SmartTeam(?:Definition|Version|Run)Record \{[^}]*\}\n\n/gm, '');
  baseline = baseline.replace(/^\/\/\/ 空间级智能团队到项目的后续授权；创建团队时不写项目。\nmodel SmartTeamProjectGrant \{[^}]*\}\n\n/gm, '');
  // Pinned baseline moved by the reviewed space-team schema batches, the
  // expert-collaboration additive batch, and the plugin-marketplace batch
  // (HT100204/HT100207: nullable columns on MarketplacePlugin and
  // CompanyPluginInstallation/Version only; no SmartTeam model changed).
  // Recompute and re-review this pin with any later batch.
  if (createHash('sha256').update(baseline).digest('hex') !== '160c0755615a422d3a59ef833508e4f708ccfdbf3d695c086fe1b1dc02427c61') {
    throw new Error('候选结构的回滚基线不符');
  }
  return baseline;
}

export async function runInternalSchemaRollout({ policy, committedAdditiveSql }, deps) {
  if (!['verify-only', 'smart-team-additive'].includes(policy)) throw new Error('无效的内网结构发布模式');
  await deps.lock();
  try {
    const liveToCandidateSql = await deps.diff();
    const before = { liveToCandidateSql, baselineToCandidateSql: await deps.baselineDiff(), committedAdditiveSql };
    const result = deps.plan(before);
    if (result.decision === 'apply' && policy !== 'smart-team-additive') throw new Error('待执行结构变更需要显式的内网智能团队增量模式');
    if (result.decision === 'noop') return result;
    if (result.decision !== 'apply') throw new Error('内网结构发布计划无效');
    // The planner only emits a pinned, committed statement list; observed DB diff SQL is never executed.
    const statements = result.executableSql.split(';').map((statement) => statement.trim()).filter(Boolean);
    if (statements.length !== result.statementCount) throw new Error('候选 SQL 语句数与安全计划不一致');
    for (const statement of statements) await deps.execute(statement);
    deps.verify({ before, afterLiveToCandidateSql: await deps.diff() });
    return result;
  } finally {
    await deps.unlock();
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('未配置内网数据库环境变量');
  if (!['verify-only', 'smart-team-additive'].includes(process.env.HUMANTHREAD_INTERNAL_SCHEMA_POLICY)) throw new Error('无效的内网结构发布模式');
  const candidateSchema = fileURLToPath(new URL('./schema.prisma', import.meta.url));
  const baseline = deriveSmartTeamRollbackSchema(await readFile(candidateSchema, 'utf8'));
  const prisma = fileURLToPath(new URL('../node_modules/.bin/prisma', import.meta.url));
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  async function diff(args) {
    const { stdout } = await exec(prisma, ['migrate', 'diff', ...args, '--to-schema', candidateSchema, '--script'],
      { cwd, maxBuffer: 2 * 1024 * 1024, timeout: 120000 });
    if (!stdout.trim()) throw new Error('Prisma 未返回可验证差异');
    return stdout;
  }
  const directory = await mkdtemp(join(tmpdir(), 'ht-smart-team-schema-'));
  const baselinePath = join(directory, 'baseline.prisma');
  try {
    await writeFile(baselinePath, baseline, { mode: 0o600 });
    const baselineToCandidateSql = await diff(['--from-schema', baselinePath]);
    const connection = await mysql.createConnection(databaseUrl);
    try {
      const current = await runInternalSchemaRollout({ policy: process.env.HUMANTHREAD_INTERNAL_SCHEMA_POLICY,
        committedAdditiveSql: await readFile(new URL('./smart-team-definition-additive.sql', import.meta.url), 'utf8'),
      }, {
        async lock() {
          const [[row]] = await connection.query('SELECT GET_LOCK(?, 15) AS acquired', [lockName]);
          if (row.acquired !== 1) throw new Error('内网结构发布锁不可用');
        },
        async unlock() { await connection.query('SELECT RELEASE_LOCK(?)', [lockName]); },
        diff: () => diff(['--from-config-datasource']),
        baselineDiff: () => baselineToCandidateSql,
        plan: planSmartTeamSchemaMigration,
        verify: verifySmartTeamSchemaMigration,
        execute: (statement) => connection.query(statement),
      });
      console.log(`内网结构核验：${current.decision}；候选语句 ${current.statementCount}；历史漂移 ${current.legacyDrift}`);
    } finally {
      await connection.end();
    }
  } finally {
    // Only remove the file written into this invocation's dedicated temporary directory.
    if (resolve(baselinePath) === join(directory, 'baseline.prisma')) await rm(baselinePath, { force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    // DB/Prisma error details may contain credentials or routes; only print the safe type/code.
    const code = typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(error.code) ? ` (${error.code})` : '';
    console.error(`内网数据库结构未通过安全门禁${code}；未回退为全库对账。`);
    process.exitCode = 1;
  });
}
