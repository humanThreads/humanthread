import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const BASE = process.env.E2E_BASE_URL ?? "https://internal.example.com";
const COOKIE_FILE = process.env.E2E_COOKIE_FILE ?? "/tmp/ht_cookie8.txt";
const PATH = "/projects/project_ae7405d1-142a-448d-8437-82c2b431cdee/recovery";

function parseCookies(text) {
  return text.split("\n").filter((line) => line && (!line.startsWith("#") || line.startsWith("#HttpOnly_"))).map((line) => {
    const clean = line.replace(/^#HttpOnly_/u, "");
    const parts = clean.split("\t");
    if (parts.length < 7) return null;
    return { domain: parts[0], path: parts[2], secure: parts[3] === "TRUE", name: parts[5], value: parts[6] };
  }).filter(Boolean);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies(parseCookies(await readFile(COOKIE_FILE, "utf8")));
  const page = await context.newPage();
  await page.goto(`${BASE}${PATH}`, { waitUntil: "networkidle", timeout: 45_000 });
  await page.getByRole("heading", { name: "恢复策略", exact: true }).waitFor();
  await page.getByLabel("最大尝试").waitFor();
  await page.getByLabel("费用预算").waitFor();
  await page.getByRole("button", { name: "冻结策略" }).focus();
  const focused = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  if (!focused.includes("冻结策略")) throw new Error("焦点未落在冻结策略按钮");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  if (overflow) throw new Error("recovery page horizontal overflow");
  console.log("ok recovery accessibility");
  await context.close();
} finally {
  await browser.close();
}
