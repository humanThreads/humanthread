import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ONBOARDING_STEPS } from "../onboarding/steps";
import { openGatewayDatabase } from "../persistence/sqlite";
import type { ManagementLogsView } from "../logs/console-view";
import { readManagementSession } from "../settings/management-http";
import { loadInstallConsoleView } from "../settings/management-install";
import { loadManagementLogsView } from "../settings/management-logs";
import { createSqliteManagementSessionStore, MANAGEMENT_SESSION_COOKIE } from "../settings/management-session";
import { loadStorageConsoleView } from "../settings/management-storage";
import { matchManagementConsolePage, renderManagementConsole } from "./management-console";

const NOW = new Date("2026-11-04T12:00:00.000Z");
const SCOPE = { companyId: "company-fixture", haGroupId: "a".repeat(32), nodeId: "b".repeat(32) };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function logsView(): ManagementLogsView {
  const path = `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`;
  return {
    state: "ready",
    errorCode: null,
    logsRoot: "/logs",
    tasks: [{
      companyDigest: "b".repeat(32),
      project: "交付平台",
      taskShortId: "HT100143",
      lines: 2,
      lastTs: "2026-11-04T09:00:02.000Z",
      attempts: [{ attempt: "attempt-1", lines: 2, bytes: 512, firstTs: "2026-11-04T09:00:01.000Z", lastTs: "2026-11-04T09:00:02.000Z", path }],
    }],
    selected: { project: "交付平台", taskShortId: "HT100143", attempt: "attempt-1" },
    attempts: [{ attempt: "attempt-1", lines: 2, bytes: 512, firstTs: "2026-11-04T09:00:01.000Z", lastTs: "2026-11-04T09:00:02.000Z", path }],
    lines: [
      {
        offset: 0,
        size: 128,
        seq: 1,
        ts: "2026-11-04T09:00:01.000Z",
        level: "info",
        stream: "stdout",
        message: "worker started",
        redacted: false,
      },
      {
        offset: 128,
        size: 128,
        seq: 2,
        ts: "2026-11-04T09:00:02.000Z",
        level: "error",
        stream: "stderr",
        message: "Authorization: Bearer <redacted> boom <script>alert(1)</script>",
        redacted: true,
      },
    ],
    offset: 0,
    nextOffset: 0,
    eof: true,
    filters: { level: null, keyword: null, from: null, to: null },
    context: { path, bytes: 512, lines: 2, firstTs: "2026-11-04T09:00:01.000Z", lastTs: "2026-11-04T09:00:02.000Z" },
    generatedAt: "2026-11-04T09:05:00.000Z",
  };
}

async function startSessionHarness(): Promise<{ baseUrl: string; token: string; dataDir: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "gateway-console-session-"));
  const database = await openGatewayDatabase({ path: join(dataDir, "gateway.db"), mode: "single", dataDir });
  const sessionStore = createSqliteManagementSessionStore(database);
  const token = sessionStore.create({ userId: "user-1", ...SCOPE }, NOW);
  const logs = { loadView: async () => logsView() };
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const page = url.pathname === "/" ? "overview" : matchManagementConsolePage(url.pathname, request.headers.accept);
    if (!page) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end();
      return;
    }
    const webRequest = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
      headers: { cookie: request.headers.cookie ?? "" },
    });
    const session = readManagementSession(webRequest, { scope: SCOPE, sessionStore, now: () => NOW });
    const storage = session && (page === "storage" || page === "overview")
      ? await loadStorageConsoleView({
          dataDir,
          logsDir: "/logs",
          journalMode: String(database.pragma("journal_mode")),
          statfs: async () => ({ bavail: 2_048, bsize: 4_096, blocks: 4_096 }),
          now: () => NOW,
        })
      : undefined;
    const logsResult = session && page === "logs"
      ? await loadManagementLogsView({ logs, url, now: () => NOW })
      : undefined;
    const install = session && page === "overview"
      ? loadInstallConsoleView({
          dataDir,
          logsDir: "/logs",
          workerRuntime: null,
          environment: { KUBERNETES_SERVICE_HOST: "192.0.2.10" },
          readiness: { status: "blocked", checks: { storage: "passed", worker: "failed", platform: "not_run" } },
          now: () => NOW,
        })
      : undefined;
    const html = renderManagementConsole({
      page,
      authenticated: Boolean(session),
      companyRef: SCOPE.companyId,
      haGroupRef: SCOPE.haGroupId,
      role: "leader",
      publicEndpoint: "https://gateway.example.cn",
      ...(session ? { readiness: { status: "blocked", checks: { storage: "passed", worker: "failed" } } } : {}),
      ...(logsResult ? { logs: logsResult } : {}),
      ...(storage ? { storage } : {}),
      ...(install ? { install } : {}),
    });
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(html);
  });
  const listening = new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("console session harness did not bind");
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { baseUrl: `http://127.0.0.1:${address.port}`, token, dataDir };
}

describe("management console session rendering over local HTTP", () => {
  it("renders real log rows, redaction and escaping only inside the session", async () => {
    const harness = await startSessionHarness();
    const page = await fetch(`${harness.baseUrl}/management/logs`, {
      headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${harness.token}` },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("任务与 Attempt");
    expect(html).toContain("worker started");
    expect(html).toContain("已脱敏");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toMatch(/bindingToken|privateKey/iu);

    const anonymous = await fetch(`${harness.baseUrl}/management/logs`);
    const anonymousHtml = await anonymous.text();
    expect(anonymousHtml).toContain("请从 HumanThread 平台");
    expect(anonymousHtml).not.toContain("worker started");
  });

  it("renders real storage paths and disk capacity from the running data directory", async () => {
    const harness = await startSessionHarness();
    const response = await fetch(`${harness.baseUrl}/management/storage`, {
      headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${harness.token}` },
    });
    const html = await response.text();
    expect(html).toContain(harness.dataDir);
    expect(html).toContain("gateway.db");
    expect(html).toContain("磁盘可用");
    // 运行配置表单已收敛到 Worker 中心，存储页只保留存储源与路径观测。
    expect(html).toContain("/management/workers#settings-form");

    const anonymous = await fetch(`${harness.baseUrl}/management/storage`);
    expect(await anonymous.text()).not.toContain(harness.dataDir);
  });

  it("renders the eight installation steps and the stdin token note", async () => {
    const harness = await startSessionHarness();
    // 安装引导已降级为总览区块，旧路径按合并映射落到总览。
    const response = await fetch(`${harness.baseUrl}/management/install`, {
      // 合并路径只在浏览器导航（Accept 含 text/html）时落到现行页面；
      // 数据客户端仍应拿不到页面，这一条由 management-console-ia 用例锁定。
      headers: { cookie: `${MANAGEMENT_SESSION_COOKIE}=${harness.token}`, accept: "text/html" },
    });
    const html = await response.text();
    expect(html).toContain("Kubernetes（集群内运行）");
    for (const step of ONBOARDING_STEPS) expect(html).toContain(step.title);
    expect(html).toContain("标准输入");
    expect(html).toContain("运行时安装引导状态未接入");
    expect(html).not.toContain("接续 HT1001");
  });
});
