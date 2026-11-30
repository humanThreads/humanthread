#!/usr/bin/env node
/**
 * U5.1 凭证中心三视口验证：服务端渲染的 /management/credentials 页面在
 * 1440 / 1024 / 390 三个视口下无控制台错误、无页面横向溢出，且可见
 * 作用域指纹、影响任务与操作审计，页面文本不含任何秘密材料。
 *
 * 运行：node scripts/local-gateway/verify-credentials-console-visual.mjs
 * 前置：pnpm --filter @humanthread/local-gateway build
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = new URL("../../", import.meta.url).pathname;
const { renderManagementConsole, readGatewayIcon } = await import(pathToFileURL(
  join(repoRoot, "apps/local-gateway/dist/http/management-console.js"),
).href);
const playwright = (await import(pathToFileURL(join(
  repoRoot,
  "apps/desktop-design-preview/node_modules/playwright/index.js",
)).href)).default;

const secretMarkers = ["plaintext-fixture", "hmacv1", "ciphertext-fixture", "decrypt"];
const credentials = {
  projects: [{
    projectId: "project-a",
    name: "交付平台",
    credentialCount: 4,
    missingCredentialCount: 1,
  }],
  selectedProjectId: "project-a",
  credentials: [
    {
      name: "GIT_TOKEN", purpose: "git", version: 3, status: "configured",
      executionTargets: ["worker"], revision: 2, sourceType: "humanthread",
      reference: "GIT_TOKEN", updatedAt: "2026-11-02T09:00:00.000Z",
      scopeRef: "1a2b3c4d5e6f708192a3b4c5d6e7f809", lastUsedAt: "2026-11-04T06:00:00.000Z",
      activeTaskCount: 2,
    },
    {
      name: "DB_PASSWORD", purpose: "database", version: 5, status: "configured",
      executionTargets: ["worker"], revision: 4, sourceType: "humanthread",
      reference: "DB_PASSWORD", updatedAt: "2026-11-03T02:00:00.000Z",
      scopeRef: "9f8e7d6c5b4a39281706f5e4d3c2b1a0", lastUsedAt: "2026-11-04T05:59:00.000Z",
      activeTaskCount: 1,
    },
    {
      name: "MCP_TOKEN", purpose: "mcp", version: null, status: "missing",
      executionTargets: ["worker"], revision: 1, sourceType: "nacos",
      reference: "projects/project-a/mcp", updatedAt: null,
      scopeRef: "00112233445566778899aabbccddeeff", lastUsedAt: null, activeTaskCount: 0,
    },
    {
      name: "LICENSE_KEY", purpose: "license", version: 2, status: "rotation_required",
      executionTargets: ["local_agent"], revision: 1, sourceType: "project_file",
      reference: ".env.license", updatedAt: "2026-11-01T00:00:00.000Z",
      scopeRef: "fedcba98765432100123456789abcdef", lastUsedAt: "2026-10-31T00:00:00.000Z",
      activeTaskCount: 0,
    },
  ],
  audit: [
    {
      name: "GIT_TOKEN", action: "granted", purpose: "git", version: 3, result: "succeeded",
      occurredAt: "2026-11-04T06:00:00.000Z", actorDigest: "c".repeat(32), taskDigest: "d".repeat(32),
    },
    {
      name: "DB_PASSWORD", action: "rotated", purpose: "database", version: 5, result: "succeeded",
      occurredAt: "2026-11-03T02:00:00.000Z", actorDigest: "c".repeat(32), taskDigest: null,
    },
    {
      name: "MCP_TOKEN", action: "denied", purpose: "mcp", version: null, result: "denied",
      occurredAt: "2026-11-02T08:00:00.000Z", actorDigest: "e".repeat(32), taskDigest: "f".repeat(32),
    },
  ],
};

const html = renderManagementConsole({
  authenticated: true,
  page: "credentials",
  companyRef: "company-ref",
  haGroupRef: "ha-group-ref",
  role: "leader",
  publicEndpoint: "https://gateway.example",
  credentials,
});

const icon = readGatewayIcon();
const server = createServer((request, response) => {
  if (request.url === "/gateway-icon.svg") {
    response.writeHead(200, { "content-type": "image/svg+xml" });
    response.end(icon);
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(html);
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const url = `http://127.0.0.1:${server.address().port}/management/credentials`;
const outputDirectory = join(repoRoot, "docs/releases/assets/2026-11-04-u5-1-credential-center");
await mkdir(outputDirectory, { recursive: true });

const { chromium } = playwright;
const browser = await chromium.launch({ channel: "chrome", headless: true });
const results = [];
try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url, { waitUntil: "networkidle" });
    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      text: document.body.innerText,
      deleteButtons: document.querySelectorAll('[data-credential-action="delete"]').length,
      passwordInputs: document.querySelectorAll('input[type="password"][autocomplete="new-password"]').length,
    }));
    assert.deepEqual(errors, [], `console errors at ${viewport.width}px: ${errors.join(" | ")}`);
    assert.ok(metrics.overflow <= 1, `horizontal overflow ${metrics.overflow}px at ${viewport.width}px`);
    assert.ok(metrics.text.includes("作用域指纹"), `missing scope fingerprint at ${viewport.width}px`);
    assert.ok(metrics.text.includes("最近凭证操作审计"), `missing audit at ${viewport.width}px`);
    assert.ok(metrics.text.includes("2 个执行中任务"), `missing impact at ${viewport.width}px`);
    assert.ok(metrics.text.includes("2026-11-04T06:00:00.000Z"), `missing last used at ${viewport.width}px`);
    assert.ok(metrics.deleteButtons >= 4, `delete actions missing at ${viewport.width}px`);
    assert.ok(metrics.passwordInputs >= 1, `one-time password input missing at ${viewport.width}px`);
    for (const marker of secretMarkers) {
      assert.ok(!metrics.text.includes(marker), `secret marker ${marker} at ${viewport.width}px`);
    }
    const screenshot = join(outputDirectory, `credentials-${viewport.width}.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    results.push({
      viewport: `${viewport.width}x${viewport.height}`,
      overflowPx: metrics.overflow,
      deleteButtons: metrics.deleteButtons,
      screenshot: `docs/releases/assets/2026-11-04-u5-1-credential-center/credentials-${viewport.width}.png`,
    });
    await context.close();
  }
  console.log(JSON.stringify({ ok: true, page: url, results }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
