import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import playwright from "../../apps/desktop-design-preview/node_modules/playwright/index.js";

const { chromium } = playwright;

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const outputDirectory = resolve(repoRoot, "docs/releases/assets/2026-10-29-gateway-frontend-binding");
const port = 4176;
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(
  "pnpm",
  ["--dir", "apps/desktop-design-preview", "exec", "vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  { cwd: repoRoot, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] },
);

let serverOutput = "";
server.stdout.on("data", (chunk) => { serverOutput += String(chunk); });
server.stderr.on("data", (chunk) => { serverOutput += String(chunk); });

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Vite exited before becoming ready.\n${serverOutput}`);
    try {
      const response = await fetch(`${baseUrl}/gateway-visual-fixture.html`, { signal: AbortSignal.timeout(1_500) });
      if (response.ok) return;
    } catch {
      // The dev server is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Timed out waiting for the visual fixture.\n${serverOutput}`);
}

async function capture(browser, width) {
  const context = await browser.newContext({
    viewport: { width, height: width === 390 ? 844 : 960 },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.goto(`${baseUrl}/gateway-visual-fixture.html`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "创建执行网关" }).waitFor();
  await page.getByText("上海办公室主网关").waitFor();
  if (width === 1440) {
    await page.getByRole("button", { name: "删除网关组上海办公室主网关" }).click();
    const confirmation = page.getByLabel("输入网关组名称确认");
    await confirmation.fill("上海办公室主网关");
    await page.getByRole("button", { name: "确认删除网关组" }).click();
    await page.getByText("还没有执行网关。创建安装命令后，已注册的节点会显示在这里。").waitFor();
    await page.evaluate(async () => {
      const response = await fetch("/api/companies/company_visual/gateway-groups", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "restore",
          id: "b".repeat(32),
        }),
      });
      if (!response.ok) throw new Error(`fixture_restore_failed:${response.status}`);
      window.location.reload();
    });
    await page.getByText("上海办公室主网关").waitFor();
  }
  const metrics = await page.evaluate(() => {
    const root = document.documentElement;
    const body = document.body;
    const visible = [...document.querySelectorAll("button, input, select, textarea, a, strong, small")].filter((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    });
    const collisions = [];
    for (let index = 0; index < visible.length; index += 1) {
      const first = visible[index];
      if (first.closest("svg")) continue;
      const firstRect = first.getBoundingClientRect();
      for (let otherIndex = index + 1; otherIndex < visible.length; otherIndex += 1) {
        const second = visible[otherIndex];
        if (first.contains(second) || second.contains(first)) continue;
        const secondRect = second.getBoundingClientRect();
        const overlapX = Math.min(firstRect.right, secondRect.right) - Math.max(firstRect.left, secondRect.left);
        const overlapY = Math.min(firstRect.bottom, secondRect.bottom) - Math.max(firstRect.top, secondRect.top);
        if (overlapX > 2 && overlapY > 2) {
          const describe = (element) => {
            const elementRect = element.getBoundingClientRect();
            return {
              tag: element.tagName,
              text: element.textContent?.trim().slice(0, 80) ?? "",
              className: element.className,
              parentClassName: element.parentElement?.className ?? "",
              rect: {
                x: Math.round(elementRect.x),
                y: Math.round(elementRect.y),
                width: Math.round(elementRect.width),
                height: Math.round(elementRect.height),
              },
            };
          };
          collisions.push({ first: describe(first), second: describe(second) });
        }
      }
    }
    return {
      bodyWidth: body.scrollWidth,
      viewportWidth: window.innerWidth,
      unnamedButtons: [...document.querySelectorAll("button")].filter((button) => !button.textContent?.trim() && !button.getAttribute("aria-label")).length,
      collisions,
      gatewayState: document.querySelector("[data-gateway-release-state]")?.getAttribute("data-state"),
      headingOverflow: [...document.querySelectorAll("h1, h3, strong, small")].filter((element) => element.scrollWidth > element.clientWidth + 1).length,
      rootWidth: root.scrollWidth,
    };
  });
  assert.ok(metrics.bodyWidth <= metrics.viewportWidth + 1, `${width}px body overflows: ${metrics.bodyWidth}`);
  assert.ok(metrics.rootWidth <= metrics.viewportWidth + 1, `${width}px root overflows: ${metrics.rootWidth}`);
  assert.equal(metrics.unnamedButtons, 0, `${width}px has unnamed buttons`);
  assert.deepEqual(metrics.collisions, [], `${width}px has overlapping controls or labels`);
  assert.equal(metrics.headingOverflow, 0, `${width}px has clipped text`);
  assert.equal(metrics.gatewayState, "published");
  assert.deepEqual(consoleErrors, []);
  const screenshot = await page.screenshot({ path: resolve(outputDirectory, `gateway-settings-${width}.png`), fullPage: true });
  await context.close();
  return { width, sha256: createHash("sha256").update(screenshot).digest("hex"), metrics };
}

await mkdir(outputDirectory, { recursive: true });
try {
  await waitForServer();
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-dev-shm-usage"] });
  try {
    const results = [];
    for (const width of [1440, 1024, 390]) results.push(await capture(browser, width));
    assert.equal(new Set(results.map((result) => result.sha256)).size, results.length, "Screenshots must differ by viewport");
    await writeFile(resolve(outputDirectory, "visual-verification.json"), `${JSON.stringify({ verifiedAt: new Date().toISOString(), scope: "production component fixture; not authenticated environment", results }, null, 2)}\n`);
  } finally {
    await browser.close();
  }
  console.log(`gateway_visual_verification_ok ${outputDirectory}`);
} finally {
  if (server.exitCode === null) {
    if (process.platform === "win32" || !server.pid) server.kill("SIGTERM");
    else process.kill(-server.pid, "SIGTERM");
  }
}
