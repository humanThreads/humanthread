import { describe, expect, it } from "vitest";

import { ONBOARDING_STEPS } from "../onboarding/steps";
import {
  MANAGEMENT_CONSOLE_NAV_GROUPS,
  MANAGEMENT_CONSOLE_PAGES,
  matchManagementConsolePage,
  readGatewayIcon,
  renderConsoleState,
  renderManagementConsole,
  type ManagementConsoleInput,
  type ManagementPageId,
} from "./management-console";

const BASE_INPUT: ManagementConsoleInput = {
  page: "overview",
  authenticated: true,
  companyRef: "company-fixture",
  haGroupRef: "a".repeat(32),
  role: "leader",
  publicEndpoint: "https://gateway.example.cn",
};

function renderPage(page: ManagementPageId, overrides: Partial<ManagementConsoleInput> = {}): string {
  return renderManagementConsole({ ...BASE_INPUT, page, ...overrides });
}

const SETTINGS_FIXTURE: NonNullable<ManagementConsoleInput["settings"]> = {
  version: 4,
  updatedAt: "2026-11-03T08:00:00.000Z",
  restartRequired: false,
  source: "persisted",
  runtimeSource: "persisted",
  workerRuntime: {
    kind: "kubernetes",
    image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    dataRoot: "/data",
    namespace: "humanthread-gateway",
    dataClaim: "worker-data",
    imagePullSecret: null,
    gatewayEndpoint: "http://humanthread-local-gateway:43180",
  },
  workerImageVersion: {
    versionId: "1".repeat(32),
    sourceId: "2".repeat(32),
    sourceName: "标准 Worker",
    versionTag: "20261103-a",
    repository: "registry.internal/worker",
    digest: `sha256:${"a".repeat(64)}`,
    imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
  },
  modelAliases: [],
  concurrency: { residentSlots: 1, elasticLimit: 0 },
};

const DOCKER_SETTINGS_FIXTURE: NonNullable<ManagementConsoleInput["settings"]> = {
  ...SETTINGS_FIXTURE,
  workerRuntime: {
    kind: "docker",
    image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    dataRoot: "/data",
    dataVolume: "worker-data",
    gatewayEndpoint: "http://gateway.internal:43180",
  },
};

const CREDENTIALS_FIXTURE: NonNullable<ManagementConsoleInput["credentials"]> = {
  projects: [{
    projectId: "project-a",
    name: "交付平台",
    credentialCount: 3,
    missingCredentialCount: 1,
  }],
  selectedProjectId: "project-a",
  credentials: [
    {
      name: "GIT_TOKEN",
      purpose: "git",
      version: 3,
      status: "configured",
      executionTargets: ["worker"],
      revision: 2,
      sourceType: "humanthread",
      reference: "GIT_TOKEN",
      updatedAt: "2026-11-02T09:00:00.000Z",
      scopeRef: "a".repeat(32),
      lastUsedAt: "2026-11-02T09:05:00.000Z",
      activeTaskCount: 2,
    },
    {
      name: "DB_PASSWORD",
      purpose: "database",
      version: null,
      status: "missing",
      executionTargets: ["worker"],
      revision: 3,
      sourceType: "humanthread",
      reference: "DB_PASSWORD",
      updatedAt: null,
      scopeRef: "b".repeat(32),
      lastUsedAt: null,
      activeTaskCount: 0,
    },
  ],
  audit: [{
    name: "GIT_TOKEN",
    action: "granted",
    purpose: "git",
    version: 3,
    result: "succeeded",
    occurredAt: "2026-11-02T09:05:00.000Z",
    actorDigest: "c".repeat(32),
    taskDigest: "d".repeat(32),
  }],
};

const MODEL_SITES_FIXTURE: NonNullable<ManagementConsoleInput["modelSites"]> = {
  projects: [{
    projectId: "project-a",
    name: "交付平台",
    binding: "active",
    siteCount: 1,
  }],
  selectedProjectId: "project-a",
  sites: [{
    siteId: "c".repeat(32),
    name: "Primary OpenAI",
    provider: "openai",
    protocol: "openai_responses",
    endpointHost: "provider.internal",
    credentialVersion: 1,
    models: [{ model: "gpt-5.2", displayName: "GPT 5.2" }],
    routeCount: 1,
    status: "enabled",
    health: "healthy",
    revision: 1,
    latestProbe: { outcome: "healthy", latencyMs: 42, checkedAt: "2026-11-02T08:00:00.000Z" },
    timeoutMs: 60_000,
    maxRetries: 2,
    maxConcurrency: 8,
    priority: 10,
    audit: [{ action: "rotated", configVersion: 2, occurredAt: "2026-11-02T08:05:00.000Z" }],
  }],
};

const LOGS_FIXTURE: NonNullable<ManagementConsoleInput["logs"]> = {
  state: "ready",
  errorCode: null,
  logsRoot: "/logs",
  tasks: [{
    companyDigest: "b".repeat(32),
    project: "交付平台",
    taskShortId: "HT100143",
    lines: 3,
    lastTs: "2026-11-04T09:00:03.000Z",
    attempts: [{
      attempt: "attempt-1",
      lines: 3,
      bytes: 2048,
      firstTs: "2026-11-04T09:00:01.000Z",
      lastTs: "2026-11-04T09:00:03.000Z",
      path: `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`,
    }],
  }],
  selected: { project: "交付平台", taskShortId: "HT100143", attempt: "attempt-1" },
  attempts: [{
    attempt: "attempt-1",
    lines: 3,
    bytes: 2048,
    firstTs: "2026-11-04T09:00:01.000Z",
    lastTs: "2026-11-04T09:00:03.000Z",
    path: `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`,
  }],
  lines: [
    {
      offset: 0,
      size: 120,
      seq: 1,
      ts: "2026-11-04T09:00:01.000Z",
      level: "info",
      stream: "stdout",
      message: "worker started",
      redacted: false,
    },
    {
      offset: 120,
      size: 120,
      seq: 2,
      ts: "2026-11-04T09:00:02.000Z",
      level: "error",
      stream: "stderr",
      message: "boom <script>alert(1)</script>",
      redacted: true,
    },
  ],
  offset: 0,
  nextOffset: 240,
  eof: false,
  filters: { level: "error", keyword: "boom", from: null, to: null },
  context: {
    path: `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`,
    bytes: 2048,
    lines: 3,
    firstTs: "2026-11-04T09:00:01.000Z",
    lastTs: "2026-11-04T09:00:03.000Z",
  },
  generatedAt: "2026-11-04T09:05:00.000Z",
};

const STORAGE_FIXTURE: NonNullable<ManagementConsoleInput["storage"]> = {
  generatedAt: "2026-11-04T12:00:00.000Z",
  dataDir: "/var/lib/humanthread-gateway",
  logsDir: "/logs",
  spoolDir: "/data/logs-spool",
  gatewayDatabase: {
    path: "/var/lib/humanthread-gateway/gateway.db",
    sizeBytes: 1_234_567,
    walSizeBytes: 4_096,
    shmSizeBytes: 32,
    journalMode: "wal",
    errorCode: null,
  },
  disk: {
    path: "/var/lib/humanthread-gateway",
    availableBytes: 20 * 1024 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024 * 1024,
  },
  diskErrorCode: null,
  sharedStatePath: "/var/lib/humanthread-ha/gateway-ha.db",
  sharedStateWalPath: "/var/lib/humanthread-ha/gateway-ha.db-wal",
  redisConfigured: true,
  errors: [],
};

const INSTALL_FIXTURE: NonNullable<ManagementConsoleInput["install"]> = {
  generatedAt: "2026-11-04T12:00:00.000Z",
  method: "kubernetes",
  methodLabel: "Kubernetes（集群内运行）",
  methodSource: "KUBERNETES_SERVICE_HOST",
  ready: false,
  readinessStatus: "blocked",
  checks: { storage: "passed", worker: "failed", platform: "not_run" },
  steps: ONBOARDING_STEPS.map((step, index) => ({
    key: step.key,
    title: step.title,
    index: index + 1,
    status: index === 6 ? "blocked" as const : index === 0 ? "passed" as const : "unknown" as const,
    detail: index === 6 ? "worker_failed" : index === 0 ? "platform=passed" : "运行时安装引导状态未接入",
  })),
  tokenDelivery: {
    channel: "stdin",
    note: "一次性绑定令牌只经标准输入（stdin）投递，不进入命令行参数、环境变量或日志；本页不显示令牌。",
  },
  dataDir: "/var/lib/humanthread-gateway",
  logsDir: "/logs",
  errors: [],
};

describe("management console information architecture", () => {
  it("defines the consolidated 11 pages across 4 navigation groups", () => {
    expect(MANAGEMENT_CONSOLE_PAGES).toHaveLength(11);
    expect(new Set(MANAGEMENT_CONSOLE_PAGES.map((page) => page.id)).size).toBe(11);
    expect(MANAGEMENT_CONSOLE_NAV_GROUPS.map((group) => group.label)).toEqual([
      "运行",
      "存储与日志",
      "执行环境",
      "设置",
    ]);
    const grouped = MANAGEMENT_CONSOLE_NAV_GROUPS.flatMap((group) => group.pages);
    expect([...grouped].sort()).toEqual(MANAGEMENT_CONSOLE_PAGES.map((page) => page.id).sort());
    for (const page of MANAGEMENT_CONSOLE_PAGES) {
      expect(page.label.length).toBeGreaterThan(0);
      expect(page.description.length).toBeGreaterThan(0);
      expect(page.primaryAction.label.length).toBeGreaterThan(0);
      expect(page.path.startsWith("/management")).toBe(true);
    }
    expect(MANAGEMENT_CONSOLE_PAGES.map((page) => page.label)).toEqual([
      "总览",
      "执行队列",
      "Worker 中心",
      "项目挂载",
      "日志中心",
      "执行环境与包",
      "环境配置",
      "版本与升级",
      "存储设置",
      "凭证中心",
      "模型站点",
    ]);
  });

  it("renders every page with its heading and exactly one highlighted navigation entry", () => {
    for (const page of MANAGEMENT_CONSOLE_PAGES) {
      const html = renderPage(page.id);
      expect(html).toContain("<!doctype html>");
      expect(html).toContain('<link rel="icon" href="/gateway-icon.svg" type="image/svg+xml">');
      expect(html).toContain(`<h1>${page.label}</h1>`);
      expect(html).toContain(`data-page="${page.id}" class="active" aria-current="page"`);
      expect(html.match(/aria-current="page"/gu) ?? []).toHaveLength(1);
      for (const sibling of MANAGEMENT_CONSOLE_PAGES) {
        expect(html).toContain(`data-page="${sibling.id}"`);
      }
    }
  });

  it("maps /management and /management/<page> to the matching console page", () => {
    expect(matchManagementConsolePage("/management", null)).toBe("overview");
    expect(matchManagementConsolePage("/management/", null)).toBe("overview");
    expect(matchManagementConsolePage("/management/executions")).toBe("executions");
    expect(matchManagementConsolePage("/management/workers")).toBe("workers");
    expect(matchManagementConsolePage("/management/mounts")).toBe("mounts");
    expect(matchManagementConsolePage("/management/logs")).toBe("logs");
    expect(matchManagementConsolePage("/management/packages")).toBe("packages");
    expect(matchManagementConsolePage("/management/versions")).toBe("versions");
    expect(matchManagementConsolePage("/management/storage")).toBe("storage");
    expect(matchManagementConsolePage("/management/unknown")).toBeNull();
    expect(matchManagementConsolePage("/management/settings")).toBeNull();
    // 合并/降级的旧路径：只有浏览器导航才落到现行页面。
    expect(matchManagementConsolePage("/management/log-cleanup", "text/html")).toBe("logs");
    expect(matchManagementConsolePage("/management/packs", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/plugins", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/toolchains", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/install", "text/html")).toBe("overview");
    expect(matchManagementConsolePage("/management/packs", "application/json")).toBeNull();

    expect(matchManagementConsolePage("/management/credentials", "text/html,application/xhtml+xml")).toBe("credentials");
    expect(matchManagementConsolePage("/management/model-sites", "text/html")).toBe("model-sites");
    expect(matchManagementConsolePage("/management/credentials", "application/json")).toBeNull();
    expect(matchManagementConsolePage("/management/model-sites", "application/json")).toBeNull();
    expect(matchManagementConsolePage("/management/credentials", null)).toBeNull();
    expect(matchManagementConsolePage("/management/model-sites", null)).toBeNull();
  });

  it("renders library-only capabilities as blocked runtime states with honest copy", () => {
    const mounts = renderPage("mounts");
    expect(mounts).toContain("mount-create-form");
    expect(mounts).toContain("登记项目挂载点");
    expect(mounts).toContain("NFS");
    expect(mounts).toContain("WebDAV");
    expect(mounts).toContain("MinIO");
    expect(mounts).toContain("PVC");
    expect(mounts).toContain("已登记 ≠ 已挂载");
    expect(mounts).toContain("存储设置");

    // 日志清理已并入日志中心同一页，并读取真实策略/预演/审计。
    const logs = renderPage("logs", {
      logCleanup: {
        policy: { retentionDays: 30, projectCapacityBytes: 20 * 1024 ** 3, keepAttemptsPerTask: 3, window: { start: "02:00", end: "04:00" } },
        withinWindow: false,
        candidates: 2,
        plannedBytes: 4096,
        affectedTasks: 1,
        oldestAt: "2026-01-01T00:00:00.000Z",
        audit: [],
      },
    });
    expect(logs).toContain("保留与清理策略");
    expect(logs).toContain("预演候选");
    expect(logs).toContain("清理窗口");
    expect(logs).toContain("运行中 Attempt");

    const packages = renderPage("packages");
    expect(packages).toContain("HT100141");
    expect(packages).toContain("安装与验签已接入，任务冻结引用未接入");
    expect(packages).toContain("当前无已安装 Pack");

    const versions = renderPage("versions", { settings: SETTINGS_FIXTURE });
    expect(versions).toContain("HT100145");
    expect(versions).toContain("滚动升级计划未接入");
    expect(versions).toContain("网关自身升级已可用");
  });

  it("never promises a follow-up task or claims unfinished runtime wiring", () => {
    for (const page of MANAGEMENT_CONSOLE_PAGES) {
      const html = renderPage(page.id, {
        settings: SETTINGS_FIXTURE,
        logs: LOGS_FIXTURE,
        storage: STORAGE_FIXTURE,
        install: INSTALL_FIXTURE,
      });
      expect(html).not.toContain("接续 HT1001");
      expect(html).not.toContain("开工后即可填充真实数据");
      expect(html).not.toContain("计划中的关键能力");
      expect(html).not.toContain("等待接续");
    }
  });

  it("covers empty, loading, blocked and error states with text and colour encoding", () => {
    const empty = renderConsoleState({ tone: "empty", title: "空", description: "没有数据" });
    expect(empty).toContain("state is-empty");
    expect(empty).toContain("空态");
    expect(empty).toContain('role="status"');

    const loading = renderConsoleState({ tone: "loading", title: "读取中", description: "正在加载" });
    expect(loading).toContain("state is-loading");
    expect(loading).toContain("加载中");

    const blocked = renderConsoleState({ tone: "blocked", title: "被阻塞", description: "依赖未就绪" });
    expect(blocked).toContain("state is-blocked");
    expect(blocked).toContain("阻塞");
    expect(blocked).toContain('role="alert"');

    const error = renderConsoleState({ tone: "error", title: "失败", description: "请求失败" });
    expect(error).toContain("state is-error");
    expect(error).toContain("错误");
    expect(error).toContain('role="alert"');
  });

  it("renders readiness, capacity, tasks and audit on the overview", () => {
    const html = renderPage("overview", {
      readiness: { status: "ready", checks: { storage: "passed", worker: "passed", platform: "passed" } },
      settings: SETTINGS_FIXTURE,
      queueSize: 3,
      workerSlots: [{
        slotId: "slot-a",
        capacityKind: "resident",
        lifecycle: "running",
        health: "online",
        taskShortId: "HT100137",
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      }],
      recentTasks: [{ taskShortId: "HT100137", state: "running", updatedAt: "2026-11-03T08:00:00.000Z" }],
      audit: [{ version: 4, changedFields: ["workerRuntime", "residentSlots"], occurredAt: "2026-11-03T08:00:00.000Z", actorUserIdDigest: "d".repeat(32) }],
      projectBindingSync: {
        status: "success",
        lastAttemptAt: "2026-11-03T07:00:00.000Z",
        lastSuccessAt: "2026-11-03T07:00:00.000Z",
        lastErrorCode: null,
        projectCount: 2,
      },
    });

    expect(html).toContain("可接新任务");
    expect(html).toContain("主节点");
    expect(html).toContain("公司引用");
    expect(html).toContain("company-fixture");
    expect(html).toContain("/ready");
    expect(html).toContain("排队任务");
    expect(html).toContain("1 / 1");
    expect(html).toContain("最近任务");
    expect(html).toContain("HT100137");
    expect(html).toContain("查看日志");
    expect(html).toContain('href="/management/logs?task=HT100137"');
    expect(html).toContain("配置审计");
    expect(html).toContain("workerRuntime、residentSlots");
    expect(html).toContain("项目同步 · 同步正常");
    expect(html).toContain("项目数 2");
  });

  it("surfaces blocking, restart and binding-error conditions as readable todo items", () => {
    const html = renderPage("overview", {
      readiness: { status: "blocked", checks: { storage: "passed", worker: "failed" } },
      settings: { ...SETTINGS_FIXTURE, restartRequired: true },
      projectBindingSync: {
        status: "error",
        lastAttemptAt: "2026-11-03T07:00:00.000Z",
        lastSuccessAt: null,
        lastErrorCode: "platform_rejected",
        projectCount: 0,
      },
    });

    expect(html).toContain("网关未就绪（blocked）");
    expect(html).toContain("未通过检查：worker：failed");
    expect(html).toContain("运行配置待重启生效");
    expect(html).toContain("项目绑定同步失败");
    expect(html).toContain("platform_rejected");
    expect(html).toContain("同步失败");
    expect(html).not.toMatch(/signature|nonce|x-gateway|privateKey|publicKey/iu);
  });

  it("keeps worker slots, immutable image references and runtime configuration", () => {
    const html = renderPage("workers", {
      settings: SETTINGS_FIXTURE,
      queueSize: 2,
      workerSlots: [{
        slotId: "slot-a",
        capacityKind: "resident",
        lifecycle: "running",
        health: "online",
        taskShortId: "HT100137",
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      }, {
        slotId: "slot-b",
        capacityKind: "elastic",
        lifecycle: "idle",
        health: "online",
        taskShortId: null,
        imageReference: null,
        imageDigest: null,
        imageVersionId: null,
      }],
    });

    expect(html).toContain("Worker 槽位实跑版本");
    expect(html).toContain("升级或回滚只影响后续新任务");
    expect(html).toContain("slot-a");
    expect(html).toContain("HT100137");
    expect(html).toContain("11111111…11111111");
    expect(html).toContain("registry.internal/worker@sha256:");
    expect(html).toContain("尚未绑定任务镜像");
    expect(html).toContain("Worker 运行环境");
    expect(html).toContain("修改运行配置");
    expect(html).toContain('id="settings-form"');
    expect(html).toContain('id="runtime-data-volume"');
    expect(html).toContain('workerImageVersionId: selectedVersionId');
    expect(html).toContain('fetch("/management/settings"');
    expect(html).toContain("保存配置");
    expect(html).not.toContain('id="runtime-image"');
  });

  it("submits Docker data volumes separately from Kubernetes claims", () => {
    const html = renderPage("workers", { settings: DOCKER_SETTINGS_FIXTURE });

    expect(html).toContain('document.querySelector("#runtime-data-root").value.trim()');
    expect(html).toContain('document.querySelector("#runtime-data-volume").value.trim()');
    expect(html).not.toMatch(/#runtime-data-volume'\)\.value\.trim\(\),\s+gatewayEndpoint/gu);
    expect(html).toContain("dataVolume: document.querySelector(\"#runtime-data-volume\").value.trim()");
  });

  it("selects an immutable Worker catalog version on the versions page instead of a free-form image", () => {
    const html = renderPage("versions", { settings: SETTINGS_FIXTURE });

    expect(html).toContain('id="runtime-worker-image-version"');
    expect(html).toContain('name="workerImageVersionId"');
    expect(html).toContain("标准 Worker · 20261103-a");
    expect(html).toContain("版本历史与回滚");
    expect(html).toContain("历史记录来自网关配置审计");
    expect(html).toContain("workerImages");
    expect(html).toContain("workerImageHistory");
    expect(html).toContain("button.dataset.workerVersionId = entry.versionId");
    expect(html).toContain('fetch("/management/settings"');
    expect(html).toContain('fetch("/management/worker-image"');
    expect(html).toContain("回滚到此版本");
    expect(html).toContain("当前基础镜像");
    expect(html).toContain("滚动升级计划未接入");
    expect(html).not.toContain('id="runtime-image"');
  });

  it("keeps the credentials center form, inline JS and project scoping", () => {
    const html = renderPage("credentials", { credentials: CREDENTIALS_FIXTURE });

    expect(html).toContain("凭证中心");
    expect(html).toContain('id="credential-project"');
    expect(html).toContain('id="credential-create"');
    expect(html).toContain("GIT_TOKEN");
    expect(html).toContain("数据库");
    expect(html).toContain("版本 3");
    expect(html).toContain("1 项待补充");
    expect(html).toContain("缺失");
    expect(html).toContain('data-credential-action="create"');
    expect(html).toContain('if (action === "create")');
    expect(html).toContain('document.querySelector("#credential-name").value = name');
    expect(html).toContain('data-credential-action="rotate"');
    expect(html).toContain('data-credential-action="revoke"');
    expect(html).toContain('fetch("/management/credentials"');
    expect(html).toContain('method: action === "rotate" ? "PUT" : "POST"');
    expect(html).toContain("撤销后 Worker 将无法再领取该凭证，是否继续？");
    expect(html).toContain('autocomplete="new-password"');
    expect(html).not.toMatch(/fixture-secret|hmacv1|fingerprint|ciphertext|encrypted/iu);
  });

  it("shows scope fingerprint, usage impact, audit trail and delete confirmation on the credentials center", () => {
    const html = renderPage("credentials", { credentials: CREDENTIALS_FIXTURE });

    expect(html).toContain("作用域指纹");
    expect(html).toContain("aaaaaaaaaaaa…");
    expect(html).toContain("最近使用");
    expect(html).toContain("2026-11-02T09:05:00.000Z");
    expect(html).toContain("2 个执行中任务");
    expect(html).toContain("最近凭证操作审计");
    expect(html).toContain("发放预约");
    expect(html).toContain("成功");
    expect(html).toContain("cccccccc…");
    expect(html).toContain("dddddddd…");
    expect(html).toContain('data-credential-action="delete"');
    expect(html).toContain("删除将移除该凭证的全部分版本，Worker 之后无法申请；是否继续？");
    expect(html).toContain('fetch("/management/credentials/" + encodeURIComponent(name), {');
    expect(html).toContain('method: "DELETE"');
    expect(html).not.toMatch(/fixture-secret|hmacv1|Bearer |ciphertext|"plaintext"/iu);
  });

  it("submits credential values once and never renders them back into the DOM", () => {
    const html = renderPage("credentials", { credentials: CREDENTIALS_FIXTURE });

    expect(html).toContain('id="credential-value" type="password" required autocomplete="new-password"');
    expect(html).not.toMatch(/id="credential-value"[^>]*value="/u);
    expect(html).not.toMatch(/<input[^>]*name="value"[^>]*value="/iu);
    expect(html).toContain('document.querySelector("#credential-value").value = ""');
  });

  it("disables credential writes when no project is bound", () => {
    const html = renderPage("credentials", {
      credentials: { projects: [], selectedProjectId: null, credentials: [] },
    });
    expect(html).toContain("尚未绑定可配置项目");
    expect(html).toContain('id="credential-create" type="button" aria-disabled="true" disabled');
  });

  it("keeps the model site center form, probe/rotate actions and redacted data", () => {
    const html = renderPage("model-sites", { modelSites: MODEL_SITES_FIXTURE });

    expect(html).toContain("模型站点");
    expect(html).toContain('id="model-site-project"');
    expect(html).toContain('id="model-site-create"');
    expect(html).toContain("Primary OpenAI");
    expect(html).toContain("provider.internal");
    expect(html).toContain("凭据版本 1");
    expect(html).toContain("/management/model-sites");
    expect(html).toContain('data-site-action="rotate"');
    expect(html).toContain('data-site-action="edit"');
    expect(html).toContain('addEventListener("click", handleModelSiteAction)');
    expect(html).toContain('"/management/model-sites/" + siteId');
    expect(html).toContain("credential: body.secret");
    expect(html).toContain("站点审计");
    expect(html).toContain("轮换密钥");
    expect(html).toContain("配置版本 2");
    expect(html).toContain("模型清单（每行：模型 ID | 显示名称）");
    expect(html).toContain('method: siteForm.dataset.siteId ? "PUT" : "POST"');
    expect(html).toContain("版本已变化，请刷新后重试");
    expect(html).not.toContain("fixture-upstream-key");
    expect(html).not.toMatch(/apiKey|authorization|ciphertext|encrypted/iu);
  });

  it("shows a binding empty state instead of a writable site form when no project is eligible", () => {
    const html = renderPage("model-sites", {
      modelSites: { projects: [], selectedProjectId: null, sites: [] },
    });
    expect(html).toContain("尚未绑定本项目");
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("项目执行网关绑定");
  });

  it("does not reflect tokens, private keys or ciphertext on any page", () => {
    const overrides: Partial<ManagementConsoleInput> = {
      settings: SETTINGS_FIXTURE,
      credentials: CREDENTIALS_FIXTURE,
      modelSites: MODEL_SITES_FIXTURE,
      readiness: { status: "ready", checks: { storage: "passed" } },
      queueSize: 1,
      workerSlots: [{
        slotId: "slot-a",
        lifecycle: "running",
        health: "online",
        taskShortId: "HT100137",
        imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
        imageDigest: `sha256:${"a".repeat(64)}`,
        imageVersionId: "1".repeat(32),
      }],
      recentTasks: [{ taskShortId: "HT100137", state: "running", updatedAt: "2026-11-03T08:00:00.000Z" }],
      audit: [{ version: 4, changedFields: ["workerRuntime"], occurredAt: "2026-11-03T08:00:00.000Z", actorUserIdDigest: "d".repeat(32) }],
      projectBindingSync: {
        status: "success",
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastErrorCode: null,
        projectCount: 0,
      },
    };
    for (const page of MANAGEMENT_CONSOLE_PAGES) {
      const html = renderPage(page.id, overrides);
      expect(html).not.toMatch(/bindingToken|privateKey|credentialValue|encryptedValue|hmacv1|ciphertext|fixture-secret|fixture-upstream-key/iu);
    }
  });

  it("escapes reflected configuration values", () => {
    const html = renderPage("overview", { companyRef: "<script>alert(1)</script>" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("renders only the launch shell without runtime data before authentication", () => {
    const html = renderManagementConsole({
      ...BASE_INPUT,
      authenticated: false,
      settings: SETTINGS_FIXTURE,
      credentials: CREDENTIALS_FIXTURE,
      modelSites: MODEL_SITES_FIXTURE,
    });

    expect(html).toContain("正在验证管理入口");
    expect(html).toContain('<link rel="icon" href="/gateway-icon.svg" type="image/svg+xml">');
    expect(html).toContain("/management/session");
    expect(html).not.toContain("company-fixture");
    expect(html).not.toContain("private-model-alias");
    expect(html).not.toContain("workerRuntime");
    expect(html).not.toContain('data-page="overview"');
    expect(html).not.toMatch(/#grant=[A-Za-z0-9._~-]+/u);
  });

  it("preserves only the validated project query while exchanging the launch ticket", () => {
    const html = renderManagementConsole({ ...BASE_INPUT, authenticated: false });

    expect(html).toContain('new URLSearchParams(location.search).get("projectId")');
    expect(html).toContain("/^[A-Za-z0-9._~-]{1,191}$/u.test(candidateProjectId)");
    expect(html).toContain('const destination = projectId ? "/?projectId=" + encodeURIComponent(projectId) : "/"');
    expect(html).toContain('history.replaceState(null, "", destination)');
    expect(html).toContain("location.replace(destination)");
    expect(html).not.toContain("payload?.path");
    expect(html).not.toContain("location.href");
  });

  it("keeps each page focused on its own primary section", () => {
    const overview = renderPage("overview");
    expect(overview).not.toContain('id="credential-project"');
    expect(overview).not.toContain('id="model-site-project"');
    expect(overview).not.toContain('id="settings-form"');

    const credentials = renderPage("credentials");
    expect(credentials).not.toContain('id="model-site-project"');
    expect(credentials).not.toContain('id="settings-form"');

    const modelSites = renderPage("model-sites");
    expect(modelSites).not.toContain('id="credential-project"');

    const versions = renderPage("versions");
    expect(versions).not.toContain('id="settings-form"');
  });

  it("keeps hidden credential and model-site forms out of the initial layout", () => {
    for (const page of ["workers", "credentials", "model-sites"] as const) {
      const html = renderPage(page);
      expect(html).toContain("[hidden] { display: none !important; }");
    }
    const credentials = renderPage("credentials", { credentials: CREDENTIALS_FIXTURE });
    expect(credentials).toContain('id="credential-form" class="site-form" hidden');
    const modelSites = renderPage("model-sites", { modelSites: MODEL_SITES_FIXTURE });
    expect(modelSites).toContain('id="model-site-form" class="site-form" hidden');
  });

  it("degrades to a single column on tablet and mobile viewports", () => {
    const html = renderPage("workers");
    expect(html).toContain("@media (max-width: 900px)");
    expect(html).toContain("@media (max-width: 560px)");
    expect(html).toContain("@media (prefers-reduced-motion: reduce)");
    expect(html).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.two-col, \.g2, \.g3, \.g4 \{ grid-template-columns: minmax\(0, 1fr\); \}/u);
    expect(html).toMatch(/@media \(max-width: 560px\) \{[\s\S]*?\.worker-runtime-grid \{ grid-template-columns: 1fr; \}/u);
    expect(html).toContain(".table-scroll table { min-width: max-content; }");
    expect(html).toContain(".worker-runtime-field code { min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }");
  });

  it("supplies a same-origin icon for the console pages", () => {
    const icon = readGatewayIcon();
    expect(icon.subarray(0, 4).toString()).toBe("<svg");
    expect(icon.toString()).toContain('viewBox="0 0 64 64"');
  });

  it("shows only the fields for the selected storage source kind", () => {
    const html = renderPage("storage", { storageSourceKind: "nfs" });
    expect(html).toContain('data-kind-group="nfs" class="form-grid"');
    expect(html).toMatch(/data-kind-group="pvc"[^>]*hidden/u);
    expect(html).toContain('<option value="nfs" selected>NFS</option>');
  });

  it("offers domestic npm by default with custom registry fallback", () => {
    const html = renderPage("packages");
    expect(html).toContain("https://registry.npmmirror.com");
    expect(html).toContain("国内加速");
    expect(html).toContain("自定义来源");
    expect(html).not.toContain("CSIDriver");
  });

  it("filters model sites by search and provider", () => {
    const html = renderPage("model-sites", { modelSites: MODEL_SITES_FIXTURE });
    expect(html).toContain("model-site-search");
    expect(html).toContain("model-site-provider-filter");
    expect(html).toContain("站点名或模型名");
  });

  it("renders storage source form even when storage metrics are unavailable", () => {
    const html = renderPage("storage");
    expect(html).toContain("storage-source-form");
    expect(html).toContain("PVC 填写");
    expect(html).toContain("NFS 填写");
    expect(html).toContain("WebDAV 填写");
    expect(html).toContain("MinIO-CSI 填写");
  });

  it("renders real storage paths, database/WAL sizes and disk capacity", () => {
    const html = renderPage("storage", { storage: STORAGE_FIXTURE });
    expect(html).toContain("/var/lib/humanthread-gateway");
    expect(html).toContain("gateway.db");
    expect(html).toContain("1.2 MB");
    expect(html).toContain("WAL");
    expect(html).toContain("磁盘可用");
    expect(html).toContain("20.0 GB");
    expect(html).toContain("100.0 GB");
    expect(html).toContain("/logs");
    expect(html).toContain("/data/logs-spool");
    expect(html).toContain("/var/lib/humanthread-ha/gateway-ha.db");
    expect(html).toContain("Redis");
    expect(html).toContain("storage-source-form");
    expect(html).toContain("存储源");
    // 运行配置表单一并收敛到 Worker 中心，存储页只保留存储源与路径观测。
    expect(html).toContain("/management/workers#settings-form");
    expect(html).not.toMatch(/redis:\/\/|password=|BEGIN [A-Z ]*PRIVATE KEY/iu);
  });

  it("renders the eight-step installation guide with honest pending states", () => {
    // 安装引导降级为总览区块，旧页面路径由 IA 用例保证回落到总览。
    const html = renderPage("overview", { install: INSTALL_FIXTURE });
    expect(html).toContain("Kubernetes（集群内运行）");
    for (const step of ONBOARDING_STEPS) expect(html).toContain(step.title);
    expect(html).toContain("运行时安装引导状态未接入");
    expect(html).toContain("标准输入");
    expect(html).toContain("不显示令牌");
    expect(html).toContain("就绪门禁");
    expect(html).toContain("/ready");
  });

  it("degrades storage and installation pages to a readable error state", () => {
    const storage = renderPage("storage");
    expect(storage).toContain("存储信息暂不可用");
    expect(storage).toContain('href="/management/storage"');
    const install = renderPage("install");
    expect(install).toContain("安装信息暂不可用");
    expect(install).toContain('href="/management/install"');
  });

  it("renders the log center with the task tree, filter form, log lines, pager and context", () => {
    const html = renderPage("logs", { logs: LOGS_FIXTURE });

    expect(html).toContain("任务与 Attempt");
    expect(html).toContain("HT100143");
    expect(html).toContain("attempt-1");
    expect(html).toContain("worker started");
    expect(html).toContain("应用过滤");
    expect(html).toContain("清除过滤");
    expect(html).toContain("下一页 / 尾随新行");
    expect(html).toContain("offset=240");
    expect(html).toContain("上下文");
    expect(html).toContain("按 offset 流式读取，不整文件载入");
    expect(html).toContain("已脱敏");
    expect(html).toContain("日志路径");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toMatch(/bindingToken|privateKey|credentialValue/iu);
  });

  it("renders empty, 404, unavailable and error states for the log center", () => {
    const empty = renderPage("logs", {
      logs: { ...LOGS_FIXTURE, state: "empty", tasks: [], attempts: [], lines: [], context: null },
    });
    expect(empty).toContain("还没有可查看的历史日志");

    const notFound = renderPage("logs", {
      logs: { ...LOGS_FIXTURE, state: "not_found", errorCode: "gateway_logs_attempt_not_found", lines: [] },
    });
    expect(notFound).toContain("404 · 找不到指定的任务或 Attempt");
    expect(notFound).toContain("gateway_logs_attempt_not_found");

    const unavailable = renderPage("logs", {
      logs: {
        ...LOGS_FIXTURE,
        state: "unavailable",
        errorCode: "gateway_logs_root_unavailable",
        tasks: [],
        attempts: [],
        lines: [],
        context: null,
      },
    });
    expect(unavailable).toContain("日志索引暂不可用");
    expect(unavailable).toContain("gateway_logs_root_unavailable");

    const failed = renderPage("logs", {
      logs: { ...LOGS_FIXTURE, state: "error", errorCode: "gateway_logs_filter_invalid", lines: [] },
    });
    expect(failed).toContain("日志读取失败");
    expect(failed).toContain("gateway_logs_filter_invalid");

    const loading = renderPage("logs");
    expect(loading).toContain("正在读取日志索引");
  });
});

describe("model discovery console affordance", () => {
  it("adds a discovery button that fills the model textarea and maps stable error codes", () => {
    const html = renderPage("model-sites", { modelSites: MODEL_SITES_FIXTURE });

    expect(html).toContain('id="model-site-discover"');
    expect(html).toContain("自动拉取模型");
    expect(html).toContain("/management/model-sites/discover-models");
    expect(html).toContain("正在拉取模型…");
    expect(html).toContain("已拉取 ");
    expect(html).toContain("可继续手动编辑");
    expect(html).toContain("#model-site-models");
    expect(html).toContain("model_discovery_authentication_failed");
    expect(html).toContain("model_discovery_rate_limited");
    expect(html).toContain("model_discovery_unreachable");
    expect(html).toContain("model_discovery_invalid_response");
    expect(html).toContain("model_discovery_empty");
    expect(html).toContain("上游鉴权失败");
    expect(html).toContain("上游限流");
    expect(html).toContain("上游不可达");
    expect(html).toContain("模型列表无法识别");
    expect(html).toContain("未返回任何模型");
    expect(html).toContain("siteId: siteForm.dataset.siteId");
    expect(html).not.toContain("fixture-upstream-key");
    expect(html).not.toMatch(/apiKey\s*[:=]\s*["'][^"']+["']|authorization:ciphertext/iu);
  });
});
