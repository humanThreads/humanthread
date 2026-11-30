// 本地端到端证据：新建、绑定、派发、上传、两人授权和验收。不复用任何 DB 或会话。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const app = join(root, 'apps/web');
const require = createRequire(join(root, 'package.json'));
const mysql = require('mysql2/promise');
const output = mkdtempSync(join(tmpdir(), 'ht-smart-team-browser-'));
console.log(`隔离证据目录：${output}`);
const run = (file, args, extra = {}) => execFileSync(file, args, { cwd: root, encoding: 'utf8', timeout: 120_000, ...extra });
assert.equal(run('docker', ['context', 'show']).trim(), 'desktop-linux');
const image = 'docker.1ms.run/library/mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b';
const name = `ht-browser-${randomUUID().slice(0, 12)}`;
const password = randomBytes(16).toString('hex');
const pid = 'isolation-proof-project';
const tid = 'e2e-mini-team';
const cid = 'e2e-mini-company';
const sid = `space:company:${cid}`;
const stage = 'e2e-stage-2026';
const milestone = 'e2e-month-11';
const identities = [{ id: 'e2e-delivery', name: '林交付', companyRole: 'owner', projectRole: 'owner' },
  { id: 'e2e-review', name: '陈验收', companyRole: 'member', projectRole: 'contributor' }];
const tokens = identities.map(() => randomBytes(32).toString('base64url'));
const screenshots = [];
const report = { revision: run('git', ['rev-parse', 'HEAD']).trim(), stage: 'setup', checks: [], screenshots };
let server, browser, db, created = false, activePage;
const logs = openSync(join(output, 'next.log'), 'w', 0o600);
const step = (name) => { report.stage = name; console.log(name); };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const rootHash = (value) => createHash('md5').update(value).digest('hex');
const localUrl = (port) => `mysql://root:${password}@127.0.0.1:${port}/humanthread`;
async function waitFor(action, label, ms = 75_000) {
  const end = Date.now() + ms;
  do { try { return await action(); } catch { await delay(350); } } while (Date.now() < end);
  throw new Error(`等待失败：${label}`);
}
async function inBrowser(page, url, payload) {
  return page.evaluate(async ({ url, payload }) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return { code: res.status, body: await res.json() };
  }, { url, payload });
}
async function snap(page, file) {
  await page.screenshot({ path: join(output, file), animations: 'disabled', caret: 'hide', scale: 'device' });
  screenshots.push(file);
}
async function confirmation(page, button, endpoint) {
  const [response] = await Promise.all([page.waitForResponse((response) => response.url().includes(endpoint) && response.request().method() === 'POST'), button.click()]);
  const body = await response.json();
  assert.equal(body.ok, true, `HTTP ${response.status()} ${body.code ?? ''} ${body.error ?? ''}`);
  return body.result;
}
try {
  run('docker', ['run', '--rm', '-d', '--name', name, '--label', `ht-browser-e2e=${name}`, '-p', '127.0.0.1::3306', '-e', `MYSQL_ROOT_PASSWORD=${password}`, '-e', 'MYSQL_DATABASE=humanthread', image]);
  created = true;
  const map = run('docker', ['port', name, '3306']).trim();
  const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(map)?.[1]);
  assert(port > 0, 'MySQL 必须监听 loopback');
  const databaseUrl = localUrl(port);
  const env = { PATH: process.env.PATH, HOME: output, TMPDIR: output, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1', DATABASE_URL: databaseUrl,
    HUMANTHREAD_USER_TASKS_READS: 'true', HUMANTHREAD_USER_TASKS_WRITES: 'true', HUMANTHREAD_SMART_TEAM_MANUAL_TRIAL_PROJECT_IDS: pid };
  await waitFor(async () => {
    const conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', password, database: 'humanthread', connectTimeout: 1000, multipleStatements: true });
    db = conn;
  }, '仅本机的 MySQL');
  const schema = join(output, 'baseline.prisma');
  writeFileSync(schema, run('git', ['show', '6bc379fc:prisma/schema.prisma']));
  const ddl = run(join(root, 'node_modules/.bin/prisma'), ['migrate', 'diff', '--from-empty', '--to-schema', schema, '--script'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await db.query(ddl);
  run(process.execPath, ['prisma/smart-team-schema-runner.mjs'], { env: { ...env, HUMANTHREAD_INTERNAL_SCHEMA_POLICY: 'smart-team-additive' } });
  step('生成回滚基线、新表、公司项目及两个临时会话');
  await db.execute('INSERT INTO Team(id,name,updatedAt) VALUES(?,?,NOW(3))', [tid, '隔离测试组织']);
  await db.execute('INSERT INTO Company(id,name,slug,status,updatedAt) VALUES(?,?,?,?,NOW(3))', [cid, '隔离测试组织', cid, 'active']);
  await db.execute('INSERT INTO Space(id,type,companyId,name,status,updatedAt) VALUES(?,?,?,?,?,NOW(3))', [sid, 'company', cid, '隔离测试空间', 'active']);
  await db.execute('INSERT INTO Project(id,teamId,spaceId,ownerType,companyId,visibility,name,managerUserId,shortCode,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,NOW(3))',
    [pid, tid, sid, 'company', cid, 'project', '隔离支付项目', identities[0].id, 'ISO']);
  await db.execute('INSERT INTO MatterType(id,teamId,name,updatedAt) VALUES(?,?,?,NOW(3))', ['e2e-matter', tid, '隔离事项']);
  await db.execute('INSERT INTO ProjectStage(id,projectId,`key`,name,status,sortOrder,entryCriteria,exitCriteria) VALUES(?,?,?,?,?,?,JSON_ARRAY(),JSON_ARRAY())', [stage, pid, '2026', '2026', 'active', 0]);
  await db.execute('INSERT INTO Milestone(id,projectId,stageId,name,status,requiredCheckPolicy) VALUES(?,?,?,?,?,JSON_OBJECT())', [milestone, pid, stage, '11月', 'active']);
  for (const [i, u] of identities.entries()) {
    await db.execute('INSERT INTO User(id,teamId,name,email,status,updatedAt) VALUES(?,?,?,?,?,NOW(3))', [u.id, tid, u.name, `${u.id}@fixture.invalid`, 'active']);
    await db.execute('INSERT INTO CompanyMember(id,companyId,userId,role,status,updatedAt) VALUES(?,?,?,?,?,NOW(3))', [`cm-${i}`, cid, u.id, u.companyRole, 'active']);
    await db.execute('INSERT INTO ProjectMember(id,projectId,userId,role,status,updatedAt) VALUES(?,?,?,?,?,NOW(3))', [`pm-${i}`, pid, u.id, u.projectRole, 'active']);
    await db.execute('INSERT INTO WebSession(id,userId,tokenHash,deviceName,browserName,operatingSystem,userAgent,status,lastSeenAt,expiresAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,NOW(3),DATE_ADD(NOW(), INTERVAL 1 DAY),NOW(3))',
      [rootHash(u.id), u.id, sha(tokens[i]), '隔离浏览器', 'Chrome', 'macOS', 'Playwright', 'active']);
  }
  await db.execute('INSERT INTO SiteSetting(`key`,value,updatedAt) VALUES(?,?,NOW(3))', ['storageConfig', JSON.stringify({ provider: 'local', rootPath: join(output, 'fixture-upload'), scan: 'unconfigured' })]);
  const webPort = await new Promise((resolve) => { const socket = net.createServer().listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => resolve(port)); }); });
  const base = `http://127.0.0.1:${webPort}`;
  server = spawn(process.execPath, [join(app, 'node_modules/next/dist/bin/next'), 'dev', '--hostname', '127.0.0.1', '--port', String(webPort)],
    { cwd: app, env, detached: true, stdio: ['ignore', logs, logs] });
  await waitFor(async () => { const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(10_000) }); assert.equal(res.status, 200); }, '独立 Next.js 健康探针');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  const [worker, reviewer] = await Promise.all(tokens.map(async (value) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
    await context.route('**/*', (route) => route.request().url().startsWith(`${base}/`) ? route.continue() : route.abort());
    await context.addCookies([{ name: 'ht_web_session', value, url: base, httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage(); page.setDefaultTimeout(12_000); return page;
  }));
  const pageUrl = `${base}/projects/${pid}/smart-teams`;
  const api = `/api/projects/${pid}/smart-teams`;
  activePage = worker;
  step('03 真实项目壳、试点模板与只读团队管理权限');
  await worker.goto(`${base}/team`, { timeout: 120_000 });
  await worker.getByRole('navigation', { name: '团队导航' }).getByRole('link', { name: '智能团队', exact: true }).waitFor();
  const projectEntry = worker.getByRole('navigation', { name: '智能团队项目入口' }).getByRole('link', { name: /隔离支付项目/ });
  await snap(worker, 'team-navigation-shell.png');
  await projectEntry.click();
  await worker.locator('[data-smart-team-page="07"]').waitFor();
  const teamNav = () => worker.getByRole('navigation', { name: '智能团队页面' });
  await teamNav().getByRole('link', { name: '返回项目' }).click();
  await worker.getByRole('link', { name: '智能团队', exact: true }).click();
  await teamNav().getByRole('link', { name: '行业模板', exact: true }).click();
  report.checks.push('左侧团队与项目详情入口都能进入智能团队，子页导航可用');
  await worker.locator('.dashboard-rail').waitFor();
  await worker.locator('[data-smart-team-page="03"]').waitFor();
  await snap(worker, '03-project-shell.png');
  await reviewer.goto(`${pageUrl}?view=templates`, { timeout: 90_000 });
  await reviewer.locator('[data-smart-team-page="03"]').waitFor();
  assert(await reviewer.getByRole('button', { name: '人工证据验收（试点）', exact: true }).isDisabled());
  assert.equal((await inBrowser(reviewer, api, { action: 'create', templateId: 'manual-proof-trial' })).code, 403);
  report.checks.push('贡献者不能创建或管理团队');
  const createdTeam = await confirmation(worker, worker.getByRole('button', { name: '人工证据验收（试点）', exact: true }), api);
  const teamId = createdTeam.id;
  await worker.waitForURL(/view=designer/);
  await worker.getByRole('heading', { name: /人工证据验收（试点）/ }).waitFor();
  step('04 / 09 绑定真实两个项目成员并发布');
  for (const [role, person] of [['证据提交人', identities[0]], ['验收人', identities[1]]]) {
    await worker.getByRole('button', { name: '＋ 添加成员 / 角色', exact: true }).click();
    await worker.getByRole('button', { name: '绑定项目成员', exact: true }).waitFor();
    const membersPage = worker.getByRole('region', { name: '添加智能团队成员' });
    const humanTab = membersPage.getByRole('button', { name: '绑定项目成员', exact: true });
    if (await humanTab.getAttribute('aria-pressed') !== 'true') await humanTab.click();
    await membersPage.getByRole('button', { name: new RegExp(role) }).click();
    await membersPage.locator('select').selectOption({ label: person.name });
    if (role === '验收人') await snap(worker, '09-members-shell.png');
    await confirmation(worker, worker.getByRole('button', { name: '绑定成员', exact: true }), api);
    await worker.getByText('成员绑定已保存', { exact: true }).waitFor();
  }
  await snap(worker, '04-designer-shell.png');
  await confirmation(worker, worker.getByRole('button', { name: '发布团队版本', exact: true }), api);
  await worker.getByText('团队版本 v1 已发布', { exact: true }).waitFor();
  report.checks.push('模板、成员绑定、发布定义版本');
  step('05 派发人类试点至活动月份');
  await worker.goto(`${pageUrl}?view=dispatch&team=${teamId}`);
  await worker.getByRole('textbox', { name: '任务标题' }).fill('验收浏览器隔离证据');
  await worker.getByRole('textbox', { name: '任务目标' }).fill('使用两个独立 Web 会话完成真实试点。');
  await worker.getByLabel('里程碑').selectOption(milestone);
  await worker.getByLabel(/任务范围/).fill('上传一项本任务证据');
  await worker.getByRole('textbox', { name: /验收标准/ }).fill('证据与执行轮次一致，不执行发布');
  const cta = worker.getByRole('button', { name: /派发给 .*试点/ });
  const ctaBox = await cta.boundingBox();
  assert(ctaBox && ctaBox.y >= 0 && ctaBox.y + ctaBox.height <= 900, '派发按钮必须完整落在首屏');
  assert.equal(await worker.getByRole('heading', { level: 1 }).count(), 1, '派发页不能重复主标题');
  await snap(worker, '05-dispatch-shell.png');
  const receipt = await confirmation(worker, worker.getByRole('button', { name: /派发给 .*试点/ }), '/smart-team-runs');
  const runApi = `/api/projects/${pid}/smart-team-runs/${receipt.id}`;
  const detail = `${pageUrl}?view=detail&run=${receipt.id}`;
  await worker.waitForURL(/view=flow/);
  await worker.locator('[data-smart-team-page="06"]').waitFor();
  await snap(worker, '06-flow-shell.png');
  report.checks.push('派发、持久化、流转页');
  step('执行者领取并通过真实任务页面上传附件');
  await worker.goto(detail);
  await reviewer.goto(detail);
  assert.equal(await reviewer.getByRole('button', { name: '开始工序', exact: true }).count(), 0);
  const [r] = await db.execute('SELECT state FROM SmartTeamRunRecord WHERE id=?', [receipt.id]);
  const state = r[0].state;
  assert.equal((await inBrowser(reviewer, runApi, { type: 'start_step', commandId: randomUUID(), expectedRevision: state.revision, stepKey: 'deliver-evidence', round: 1, attempt: 1 })).code, 403);
  await confirmation(worker, worker.getByRole('button', { name: '开始工序', exact: true }), runApi);
  await worker.getByRole('link', { name: '前往任务页上传附件' }).click();
  const bytes = Buffer.from('本地隔离测试附件，不包含任何真实数据。\n');
  const fileName = '隔离验收证据.txt';
  await worker.getByRole('tab', { name: '关联', exact: true }).click();
  const [upload] = await Promise.all([worker.waitForResponse((r) => r.url().includes('/attachments') && r.request().method() === 'POST'),
    worker.getByLabel('上传任务附件').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: bytes })]);
  assert.equal(upload.status(), 201, `附件 HTTP ${upload.status()}`);
  await worker.goto(detail);
  await worker.getByLabel('manual-proof').selectOption({ label: fileName });
  await confirmation(worker, worker.getByRole('button', { name: '提交完成', exact: true }), runApi);
  await worker.getByText('当前账号没有此门禁的审批权限。', { exact: true }).waitFor();
  report.checks.push('真实附件上传、执行者生成快照、验收人不能领取另一角色');
  step('08 双用户门禁隔离、证据字节与主任务验收');
  const [records] = await db.execute('SELECT state FROM SmartTeamRunRecord WHERE id=?', [receipt.id]);
  const next = records[0].state;
  const gate = next.steps.find(({ key }) => key === 'accept-evidence');
  const attempt = gate.attempts.at(-1);
  const deny = await inBrowser(worker, runApi, { type: 'decide_gate', commandId: randomUUID(), expectedRevision: next.revision, stepKey: gate.key,
    round: gate.round, attempt: gate.attempt, decision: 'approve', reviewedEvidence: attempt.inputs });
  assert.equal(deny.code, 403);
  activePage = reviewer;
  await reviewer.goto(`${pageUrl}?view=workbench&team=${teamId}`);
  await reviewer.locator('[data-smart-team-page="07"]').waitFor();
  await snap(reviewer, '07-reviewer-workbench.png');
  await reviewer.getByRole('link', { name: '去验收', exact: true }).click();
  await reviewer.getByRole('button', { name: '通过验收', exact: true }).waitFor();
  await snap(reviewer, '08-reviewer-shell.png');
  const evidence = attempt.inputs[0];
  const download = await reviewer.request.get(`${base}/api/task-attachments/${evidence.artifactId}`);
  assert.equal(download.status(), 200);
  assert.equal(download.headers()['cache-control'], 'private, no-store');
  assert.deepEqual(await download.body(), bytes);
  assert.equal((await fetch(`${base}/api/task-attachments/${evidence.artifactId}`)).status, 401);
  await confirmation(reviewer, reviewer.getByRole('button', { name: '通过验收', exact: true }), runApi);
  await reviewer.getByText('最终验收已完成，独立发布状态不随验收改变。', { exact: true }).waitFor();
  await snap(reviewer, '08-accepted-shell.png');
  const [tasks] = await db.execute('SELECT statusCategory, publicationStatus FROM Task WHERE id=?', [receipt.taskId]);
  assert.equal(tasks[0].statusCategory, 'completed');
  assert.equal(tasks[0].publicationStatus, 'unreleased');
  report.checks.push('执行人不能代审批；验收人真实 Workbench 待办、可读证据字节、验收后不发布');
  report.stage = 'passed';
} catch (error) {
  report.failure = error instanceof Error ? error.message.replaceAll(password, '[REDACTED]') : 'unknown error';
  console.error(`失败于 ${report.stage}：${report.failure}`);
  await activePage?.screenshot({ path: join(output, 'failure.png'), animations: 'disabled' }).catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
  await browser?.close();
  if (server?.pid) { try { process.kill(-server.pid, 'SIGTERM'); } catch {} }
  closeSync(logs);
  await db?.end();
  if (created && run('docker', ['inspect', '-f', '{{index .Config.Labels "ht-browser-e2e"}}', name]).trim() === name) run('docker', ['stop', name]);
}
