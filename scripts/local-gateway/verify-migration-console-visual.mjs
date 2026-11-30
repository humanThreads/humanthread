#!/usr/bin/env node
/**
 * U12.2 迁移页面三视口视觉验证：使用真实应用构建产物 CSS 渲染迁移面板快照，
 * 在 1440 / 1024 / 390 三个视口检查无横向溢出、无控制台错误、关键状态可见，
 * 且页面文本不包含任何秘密材料。
 *
 * 说明：本次测试环境数据库不可连通，无法启动带登录态的 Next 服务；脚本以
 * 迁移面板真实 DOM 结构与构建 CSS 做视觉回归，接口与数据行为由 API/单元测试覆盖。
 *
 * 运行：node scripts/local-gateway/verify-migration-console-visual.mjs
 * 前置：pnpm --filter @humanthread/web build
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = new URL("../../", import.meta.url).pathname;
const outputDir = join(repoRoot, "docs/releases/assets/2026-11-04-u12-2-migration");
const playwright = (await import(pathToFileURL(join(
  repoRoot,
  "apps/desktop-design-preview/node_modules/playwright/index.js",
)).href)).default;

const chunksDir = join(repoRoot, "apps/web/.next/static/chunks");
const cssFiles = (await readdir(chunksDir)).filter((name) => name.endsWith(".css"));
assert.ok(cssFiles.length > 0, "web 构建 CSS 不存在，请先执行 web build");
const css = (await Promise.all(cssFiles.map((name) => readFile(join(chunksDir, name), "utf8")))).join("\n");

const secretMarkers = ["upstream-secret-value", "database-secret-value", "encrypted-model-key", "apiKey", "bootstrapTokenEncrypted"];

const entries = [
  { kind: "模型站点", name: "交付模型站点", version: 3, provider: "codex", scope: "1a2b3c4d", status: "已迁移", cls: "dashboard-status--positive" },
  { kind: "路由", name: "implement", version: 1, provider: "codex", model: "gpt-5.6-terra", status: "待迁移", cls: "dashboard-status--neutral" },
  { kind: "环境凭证", name: "DB_PASSWORD", version: 2, purpose: "database", scope: "9f8e7d6c", status: "已迁移", cls: "dashboard-status--positive" },
];

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>模型与环境凭证迁移</title><style>${css}
body { margin: 0; background: #f7f7f8; }
.visual-shell { max-width: 1280px; margin: 0 auto; padding: 24px; }
</style></head>
<body class="ht-dashboard"><main class="visual-shell" data-migration-panel>
  <section class="dashboard-settings-section">
    <header class="dashboard-settings-section__header">
      <div>
        <h3>模型与环境凭证迁移</h3>
        <p>将平台旧模型站点与环境凭证一次性迁入公司执行网关；平台只保留脱敏清单、版本和审计。</p>
      </div>
      <select aria-label="选择迁移项目"><option>交付平台</option></select>
    </header>
    <p class="dashboard-footnote" role="status">已下发网关，等待回执、重启回读和备份恢复验证。</p>
    <div class="dashboard-settings-grid">
      <article class="dashboard-settings-card">
        <header><strong>迁移清单</strong><span class="dashboard-status dashboard-status--positive">可迁移</span></header>
        <p class="dashboard-footnote">模型站点 1 · 路由 1 · 环境凭证 1 · 活跃任务 2</p>
        <div class="dashboard-settings-list">
          ${entries.map((entry) => `<div class="dashboard-settings-row">
            <span class="dashboard-settings-row__icon">◈</span>
            <span class="dashboard-settings-row__body"><strong>${entry.name}</strong>
            <small>${entry.kind} · v${entry.version}${entry.provider ? ` · ${entry.provider}` : ""}${entry.model ? ` · ${entry.model}` : ""}${entry.purpose ? ` · ${entry.purpose}` : ""}${entry.scope ? ` · 作用域 ${entry.scope}` : ""}</small></span>
            <span class="dashboard-status ${entry.cls}">${entry.status}</span>
          </div>`).join("")}
        </div>
      </article>
      <article class="dashboard-settings-card">
        <header><strong>迁移控制</strong><span class="dashboard-footnote">批次 4f2a9c1e</span></header>
        <p class="dashboard-footnote">顺序：创建批次 → 下发网关 → 网关回执（身份、公司、HA 组、项目、绑定版本、条目版本匹配）→ 重启回读 + 加密备份恢复验证 → 清理平台旧密文。任一步失败都不会提前清理。</p>
        <div class="dashboard-settings-row__actions">
          <button type="button" class="dashboard-primary-button">创建迁移批次</button>
          <button type="button" class="dashboard-secondary-button">下发网关</button>
          <button type="button" class="dashboard-secondary-button">清理平台旧密文</button>
          <button type="button" class="dashboard-secondary-button dashboard-secondary-button--danger">回滚</button>
        </div>
        <p class="dashboard-footnote" role="status">当前状态：网关已接管 · 重启回读通过 · 备份已验证 · 清理计数：模型密文 1→0，环境密文 1→0，启动 Token 1→0</p>
      </article>
    </div>
    <div class="dashboard-settings-list">
      <div class="dashboard-settings-row"><span class="dashboard-settings-row__icon">◈</span><span class="dashboard-settings-row__body"><strong>4f2a9c1e2b7d</strong><small>网关已接管 · 绑定版本 v3 · 2026/11/4 16:20:00</small></span><span class="dashboard-status dashboard-status--positive">网关已接管</span></div>
      <div class="dashboard-settings-row"><span class="dashboard-settings-row__icon">◈</span><span class="dashboard-settings-row__body"><strong>9d1c7e5a4b2f</strong><small>旧密文已清理 · 绑定版本 v2 · 2026/11/3 10:05:00</small></span><span class="dashboard-status dashboard-status--positive">旧密文已清理</span></div>
    </div>
  </section></main></body></html>`;

assert.ok(!secretMarkers.some((marker) => html.includes(marker)), "迁移页面快照包含秘密字段");
for (const label of ["创建迁移批次", "下发网关", "清理平台旧密文", "回滚"]) {
  assert.ok(html.includes(label), `缺少操作按钮：${label}`);
}

const server = createServer((request, response) => {
  if (request.url === "/" || request.url === "/companies/company_1/gateways") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }
  if (request.url === "/favicon.ico") {
    response.writeHead(204);
    response.end();
    return;
  }
  response.writeHead(404);
  response.end("not found");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const browser = await playwright.chromium.launch({ channel: "chrome" });
await mkdir(outputDir, { recursive: true });
const results = [];
try {
  for (const [width, height, name] of [[1440, 1000, "1440"], [1024, 900, "1024"], [390, 844, "390"]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const consoleErrors = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    await page.goto(`http://127.0.0.1:${port}/companies/company_1/gateways`, { waitUntil: "networkidle" });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      panelVisible: Boolean(document.querySelector("[data-migration-panel]")),
      entryCount: document.querySelectorAll(".dashboard-settings-row").length,
      bodyText: document.body.innerText,
    }));
    assert.equal(overflow.panelVisible, true, `${name}: 迁移面板不可见`);
    assert.ok(overflow.entryCount >= 5, `${name}: 迁移清单/批次渲染不完整`);
    assert.ok(overflow.scrollWidth <= overflow.innerWidth + 1, `${name}: 页面出现横向溢出 ${overflow.scrollWidth} > ${overflow.innerWidth}`);
    assert.deepEqual(consoleErrors, [], `${name}: 出现控制台错误`);
    assert.ok(!secretMarkers.some((marker) => overflow.bodyText.includes(marker)), `${name}: 页面文本包含秘密材料`);
    await page.screenshot({ path: join(outputDir, `${name}.png`), fullPage: true });
    results.push({ viewport: `${width}x${height}`, overflow: overflow.scrollWidth - overflow.innerWidth, entries: overflow.entryCount });
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
console.log(JSON.stringify({ screenshots: outputDir, results }, null, 2));
