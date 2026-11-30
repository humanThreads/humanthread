import { createHmac, createPrivateKey, randomBytes, sign } from "node:crypto";
import { chromium } from "playwright-core";

const baseUrl = (process.env.GATEWAY_URL ?? "https://internal.example.com").replace(/\/$/u, "");
const secret = process.env.HUMANTHREAD_E2E_SESSION_SECRET?.trim();
if (!secret) throw new Error("HUMANTHREAD_E2E_SESSION_SECRET is required");

const companyId = "company_20260525154213_2dc7ba4b";
const haGroupId = "b4d6d204d01ddfc526228f0f66626d5a";
const nodeId = "ea8396d0c430f1672a68d0ec551538d1";
const userId = "user_20260524145119_caotingyi_ddb66867";

function ticket() {
  const seed = createHmac("sha256", secret).update("humanthread-gateway-launch-signing-v1").digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  const claims = {
    version: 1,
    jti: randomBytes(24).toString("base64url"),
    audience: "gateway",
    userId,
    companyId,
    haGroupId,
    nodeId,
    purpose: "admin",
    path: "/",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const message = JSON.stringify({ domain: "humanthread-gateway-launch-ticket-v1", ...claims });
  return `htlt.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${sign(null, Buffer.from(message), privateKey).toString("base64url")}`;
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/#grant=${encodeURIComponent(ticket())}`, { waitUntil: "networkidle", timeout: 45_000 });
  await page.getByText("执行网关", { exact: false }).first().waitFor({ timeout: 20_000 });
  const overview = await page.locator("body").innerText();
  if (!overview.includes("总览") && !overview.includes("执行网关")) throw new Error("gateway overview did not render");
  await page.screenshot({ path: "/tmp/e2e-local-gateway-overview.png", fullPage: true });
  console.log("ok overview");

  await page.goto(`${baseUrl}/management/versions`, { waitUntil: "networkidle", timeout: 45_000 });
  const versions = await page.locator("body").innerText();
  if (!versions.includes("版本与升级")) throw new Error(`versions page missing url=${page.url()} body=${versions.slice(0,300)}`);
  if (!versions.includes("Worker 版本")) throw new Error("worker version section missing");
  if (versions.includes("没有可用版本")) throw new Error("worker versions are empty");
  await page.screenshot({ path: "/tmp/e2e-local-gateway-versions.png", fullPage: true });
  console.log("ok versions");

  await page.goto(`${baseUrl}/management/workers`, { waitUntil: "networkidle", timeout: 45_000 });
  const workers = await page.locator("body").innerText();
  if (!workers.includes("Worker 中心")) throw new Error("workers page missing");
  await page.screenshot({ path: "/tmp/e2e-local-gateway-workers.png", fullPage: true });
  console.log("ok workers");
} finally {
  await browser.close();
}
