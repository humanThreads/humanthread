import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const BASE = process.env.E2E_BASE_URL ?? "https://internal.example.com";
const COOKIE_FILE = process.env.E2E_COOKIE_FILE ?? "/tmp/ht_cookie8.txt";

function parseCookies(text) {
  return text.split("\n").filter((line) => line && !line.startsWith("#") || line.startsWith("#HttpOnly_")).map((line) => {
    const clean = line.replace(/^#HttpOnly_/u, "");
    const parts = clean.split("\t");
    if (parts.length < 7) return null;
    return { domain: parts[0], path: parts[2], secure: parts[3] === "TRUE", name: parts[5], value: parts[6] };
  }).filter(Boolean);
}

const pages = [
  { path: "/plugins?space=company_20260525154213_2dc7ba4b", text: "扩展中心" },
  { path: "/plugins?space=company_20260525154213_2dc7ba4b&tab=automation", text: "Automation" },
  { path: "/plugins?space=company_20260525154213_2dc7ba4b&tab=market", text: "插件市场" },
  { path: "/projects/project_ae7405d1-142a-448d-8437-82c2b431cdee/assets", text: "资产库" },
  { path: "/projects/project_ae7405d1-142a-448d-8437-82c2b431cdee/recovery", text: "Loop 恢复" },
  { path: "/open-source", text: "本地优先的工作流" },
];

const cookies = parseCookies(await readFile(COOKIE_FILE, "utf8"));
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    await context.addCookies(cookies);
    const page = await context.newPage();
    for (const item of pages) {
      const response = await page.goto(`${BASE}${item.path}`, { waitUntil: "networkidle", timeout: 45_000 });
      const body = await page.locator("body").innerText();
      if (response?.status() !== 200) throw new Error(`${item.path} status ${response?.status()}`);
      if (!body.includes(item.text)) throw new Error(`${item.path} missing ${item.text}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      if (overflow) throw new Error(`${item.path} horizontal overflow at ${viewport.width}px`);
      await page.screenshot({ path: `/tmp/e2e-${viewport.width}-${item.path.replace(/[^a-z0-9]+/giu, "_")}.png`, fullPage: true });
      console.log("ok", viewport.width, item.path);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
