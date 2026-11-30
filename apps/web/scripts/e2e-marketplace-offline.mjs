import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const BASE = process.env.E2E_BASE_URL ?? "https://internal.example.com";
const COOKIE_FILE = process.env.E2E_COOKIE_FILE ?? "/tmp/ht_cookie8.txt";

function parseCookies(text) {
  return text.split("\n").filter((line) => line && (!line.startsWith("#") || line.startsWith("#HttpOnly_"))).map((line) => {
    const clean = line.replace(/^#HttpOnly_/u, "");
    const parts = clean.split("\t");
    if (parts.length < 7) return null;
    return { domain: parts[0], path: parts[2], secure: parts[3] === "TRUE", name: parts[5], value: parts[6] };
  }).filter(Boolean);
}

const checks = [
  { path: "/open-source", texts: ["离线安装", "许可证与安全", "本地优先的工作流"] },
  { path: "/plugins?space=company_20260525154213_2dc7ba4b&tab=market", texts: ["插件市场", "本地已安装", "在线可获取", "治理审计"] },
];

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport });
    await context.addCookies(parseCookies(await readFile(COOKIE_FILE, "utf8")));
    const page = await context.newPage();
    for (const check of checks) {
      const response = await page.goto(`${BASE}${check.path}`, { waitUntil: "networkidle", timeout: 45_000 });
      if (response?.status() !== 200) throw new Error(`${check.path} status ${response?.status()}`);
      const body = await page.locator("body").innerText();
      for (const text of check.texts) if (!body.includes(text)) throw new Error(`${check.path} missing ${text}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      if (overflow) throw new Error(`${check.path} overflow at ${viewport.width}`);
      console.log("ok", viewport.width, check.path);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
