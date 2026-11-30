import type { ManagementLogsView } from "../logs/console-view";
import type { GatewaySettingsView } from "../settings/store";
import type { InstallConsoleView } from "../settings/management-install";
import type { StorageConsoleView } from "../settings/management-storage";
import type { CredentialAuditAction } from "../vault/store";

const GATEWAY_ICON = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#1f5f8b"/><path d="M16 18h32v8H16zm0 20h20v8H16z" fill="#fff"/></svg>',
);

export function readGatewayIcon(): Buffer {
  return GATEWAY_ICON;
}

/* -------------------------------------------------------------------------- */
/* 视图投影类型（沿用原单页管理页的数据形状，供 credentials / model-sites 视图复用） */
/* -------------------------------------------------------------------------- */

export interface ManagementModelSiteView {
  siteId: string;
  name: string;
  provider: string;
  protocol: string;
  endpointHost: string;
  credentialVersion: number;
  models: readonly { model: string; displayName: string }[];
  routeCount: number;
  status: "enabled" | "disabled";
  health: "healthy" | "degraded" | "unavailable" | "unknown";
  revision: number;
  latestProbe: { outcome: string; latencyMs: number; checkedAt: string } | null;
  timeoutMs: number;
  maxRetries: number;
  maxConcurrency: number;
  priority: number;
  audit: readonly {
    action: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted" | "probe_succeeded" | "probe_failed";
    configVersion: number;
    occurredAt: string;
  }[];
}

export interface ManagementModelSitesView {
  projects: readonly {
    projectId: string;
    name: string;
    binding: "active";
    siteCount: number;
  }[];
  selectedProjectId: string | null;
  sites: readonly ManagementModelSiteView[];
}

export interface ManagementCredentialView {
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number | null;
  status: "configured" | "missing" | "rotation_required" | "revoked";
  executionTargets: readonly ("local_agent" | "worker")[];
  revision: number;
  sourceType: "humanthread" | "nacos" | "project_file" | "process";
  reference: string;
  updatedAt: string | null;
  /** 32 位作用域 HMAC 指纹（company + HA 组 + 项目 + 变量名），不可逆推明文。 */
  scopeRef: string;
  lastUsedAt: string | null;
  activeTaskCount: number;
}

export interface ManagementCredentialAuditView {
  name: string;
  action: CredentialAuditAction;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number | null;
  result: "succeeded" | "denied" | "failed";
  occurredAt: string;
  actorDigest: string | null;
  taskDigest: string | null;
}

export interface ManagementCredentialsView {
  projects: readonly {
    projectId: string;
    name: string;
    credentialCount: number;
    missingCredentialCount: number;
  }[];
  selectedProjectId: string | null;
  credentials: readonly ManagementCredentialView[];
  audit: readonly ManagementCredentialAuditView[];
}

export interface ManagementPageInput {
  authenticated?: boolean;
  companyRef: string;
  haGroupRef: string;
  role: "leader" | "standby";
  publicEndpoint: string | null;
  readiness?: { status: string; checks?: Record<string, string> };
  settings?: GatewaySettingsView;
  queueSize?: number;
  workerSlots?: readonly {
    slotId?: string;
    capacityKind?: "resident" | "elastic";
    lifecycle: string;
    health: string;
    taskShortId?: string | null;
    imageReference?: string | null;
    imageDigest?: string | null;
    imageVersionId?: string | null;
  }[];
  mounts?: readonly {
    projectSlug: string;
    mountName: string;
    backend: string;
    targetPath: string;
    writable: boolean;
    source?: string;
    capacityBytes?: number;
    health?: { status: string; reason: string | null; checkedAt: string };
  }[];
  mountProjectSlug?: string;
  storageSources?: readonly { sourceId: string; name: string; kind: string; endpoint: string }[];
  storageSourceKind?: string;
  csiDrivers?: readonly { name: string; backend: string }[];
  npmPlugins?: readonly { name: string; version: string; registry: string }[];
  gatewayVersion?: {
    current: { image: string; version: string; commit: string | null };
    history: readonly { action: string; fromImage: string; toImage: string; status: string; createdAt: string }[];
  };
  recentTasks?: readonly { taskShortId: string; state: string; updatedAt: string }[];
  audit?: readonly {
    version: number;
    changedFields: readonly string[];
    occurredAt: string;
    actorUserIdDigest: string;
  }[];
  modelSites?: ManagementModelSitesView;
  credentials?: ManagementCredentialsView;
  logs?: ManagementLogsView;
  /**
   * 日志清理运行时视图。
   * - `undefined`：未读取（非日志页）；
   * - `null`：读取失败；
   * - 对象：真实策略、预演结果与最近审计。
   */
  logCleanup?: ManagementLogCleanupView | null;
  /**
   * 执行队列快照。
   * - `undefined`：本次渲染没有读取该数据（非执行队列页）；
   * - `null`：读取失败，页面显示错误态；
   * - 数组：真实尝试列表，空数组表示空态。
   */
  executions?: readonly ManagementExecutionView[] | null;
  storage?: StorageConsoleView;
  install?: InstallConsoleView;
  environmentConfig?: {
    readonly "maven-settings.xml": string;
    readonly npmrc: string;
    readonly "pip.conf": string;
    readonly "worker.env": string;
  };
  toolchains?: readonly {
    readonly name: string;
    readonly version: string;
    readonly registry: string;
    readonly installedAt: string;
  }[];
  packs?: readonly {
    readonly kind: string;
    readonly name: string;
    readonly version: string;
    readonly entry: string;
    readonly digest: string;
  }[];
  projectBindingSync?: {
    status: "not_configured" | "not_attempted" | "success" | "error";
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastErrorCode: string | null;
    projectCount: number;
  };
}

/** 日志清理视图：策略、预演与最近审计，全部来自网关本地表。 */
export interface ManagementLogCleanupView {
  policy: { retentionDays: number; projectCapacityBytes: number; keepAttemptsPerTask: number; window: { start: string; end: string }; coldArchivePrefix?: string };
  withinWindow: boolean;
  candidates: number;
  plannedBytes: number;
  affectedTasks: number;
  oldestAt: string | null;
  audit: readonly {
    cleanupId: string;
    status: "completed" | "partial" | "dry_run";
    deletedBytes: number;
    plannedBytes: number;
    operator: string;
    finishedAt: string;
    error?: string;
  }[];
}

/** 执行队列行：只读展示一次尝试的身份与租约状态，不出现父任务业务状态。 */
export interface ManagementExecutionView {
  attemptId: string;
  requestId: string;
  taskShortId: string;
  projectSlug: string;
  state: "queued" | "claimed" | "running" | "succeeded" | "failed" | "cancelled";
  leaseGeneration: number;
  leaseOwner: string | null;
  startedAt: string | null;
  reason: string | null;
}

/* -------------------------------------------------------------------------- */
/* 导航与路由：4 组 11 页（2026-11-30 收敛：安装三页合「执行环境与包」、日志清理并 */
/* 入日志中心、安装引导降级为总览区块，新增「执行队列」）                          */
/* -------------------------------------------------------------------------- */

export type ManagementPageId =
  | "overview"
  | "executions"
  | "workers"
  | "mounts"
  | "logs"
  | "packages"
  | "environments"
  | "versions"
  | "storage"
  | "credentials"
  | "model-sites";

export type ManagementNavGroup = "运行" | "存储与日志" | "执行环境" | "设置";

export interface ManagementConsolePage {
  id: ManagementPageId;
  /** 浏览器可访问路径；/management 为总览。 */
  path: string;
  label: string;
  group: ManagementNavGroup;
  description: string;
  /** 页面主操作（每页只有一个；运行时未接入的能力以禁用态呈现）。 */
  primaryAction: { label: string; href?: string; pending?: boolean };
}

export const MANAGEMENT_CONSOLE_PAGES: readonly ManagementConsolePage[] = [
  {
    id: "overview",
    path: "/management",
    label: "总览",
    group: "运行",
    description: "现在能不能接任务、卡在哪里、下一步做什么。",
    primaryAction: { label: "查看待处理", href: "#todo-list" },
  },
  {
    id: "executions",
    path: "/management/executions",
    label: "执行队列",
    group: "运行",
    description: "按执行尝试追踪认领、租约代次、在跑与失败原因；父任务状态由平台维护。",
    primaryAction: { label: "刷新队列", href: "/management/executions" },
  },
  {
    id: "workers",
    path: "/management/workers",
    label: "Worker 中心",
    group: "运行",
    description: "谁在跑什么、用的哪个镜像、阻塞在哪里；运行配置在此修改。",
    primaryAction: { label: "修改运行配置", href: "#settings-form" },
  },
  {
    id: "mounts",
    path: "/management/mounts",
    label: "项目挂载",
    group: "运行",
    description: "一个项目可挂多个可写挂载点，每个挂载点独立锁、容量与健康检查。",
    primaryAction: { label: "新建挂载", pending: true },
  },
  {
    id: "logs",
    path: "/management/logs",
    label: "日志中心",
    group: "存储与日志",
    description: "按项目 → 任务 → Attempt 回溯历史日志，并在同页维护保留与清理策略。",
    primaryAction: { label: "刷新索引", href: "/management/logs" },
  },
  {
    id: "packages",
    path: "/management/packages",
    label: "执行环境与包",
    group: "执行环境",
    description: "基础镜像、平台 Pack、npm 插件与 CLI 工具链都在这一页安装与核对。",
    primaryAction: { label: "安装工具版本", href: "#toolchain-form" },
  },
  {
    id: "environments",
    path: "/management/environments",
    label: "环境配置",
    group: "设置",
    description: "Maven、npm、pip 与普通环境变量由网关维护并注入 Worker；密钥只走 Vault。",
    primaryAction: { label: "保存配置", href: "#environment-form" },
  },
  {
    id: "versions",
    path: "/management/versions",
    label: "版本与升级",
    group: "执行环境",
    description: "维护 Worker 基础镜像版本与回滚，并按不可变 Digest 升级网关自身。",
    primaryAction: { label: "切换 Worker 版本", href: "#worker-image-form" },
  },
  {
    id: "storage",
    path: "/management/storage",
    label: "存储设置",
    group: "设置",
    description: "状态库、Worker /data、项目挂载、包与日志的存储来源统一配置与探测。",
    primaryAction: { label: "保存存储设置", pending: true },
  },
  {
    id: "credentials",
    path: "/management/credentials",
    label: "凭证中心",
    group: "设置",
    description: "项目凭证只在本执行网关加密保存；页面只展示脱敏元数据。",
    primaryAction: { label: "新增凭证", href: "#credentials-panel" },
  },
  {
    id: "model-sites",
    path: "/management/model-sites",
    label: "模型站点",
    group: "设置",
    description: "模型站点与上游密钥只保存在本网关；凭证值不回显到页面、平台或任务证据。",
    primaryAction: { label: "新增模型站点", href: "#model-sites-panel" },
  },
];

export const MANAGEMENT_CONSOLE_NAV_GROUPS: readonly {
  label: ManagementNavGroup;
  pages: readonly ManagementPageId[];
}[] = [
  { label: "运行", pages: ["overview", "executions", "workers", "mounts"] },
  { label: "存储与日志", pages: ["logs"] },
  { label: "执行环境", pages: ["packages", "versions"] },
  { label: "设置", pages: ["environments", "storage", "credentials", "model-sites"] },
];

/**
 * 已被合并或降级的旧路径 → 现行页面。
 *
 * 保留映射而不是直接 404：聚合页、书签与服务端日志里仍有旧链接，直接消失会让
 * 用户以为网关坏了。这里只做页内跳转，不再渲染旧页面。
 */
const CONSOLIDATED_PAGE_ALIASES: Readonly<Record<string, ManagementPageId>> = {
  "/management/log-cleanup": "logs",
  "/management/packs": "packages",
  "/management/plugins": "packages",
  "/management/toolchains": "packages",
  "/management/install": "overview",
};

const PAGE_BY_ID = new Map(MANAGEMENT_CONSOLE_PAGES.map((page) => [page.id, page]));

export function managementConsolePage(id: string): ManagementConsolePage {
  return PAGE_BY_ID.get(id as ManagementPageId) ?? PAGE_BY_ID.get("overview")!;
}

/**
 * 把 URL 路径映射到控制台页面。
 *
 * `/management/credentials` 与 `/management/model-sites` 同时是既有的 JSON 管理接口
 * （GET 返回脱敏数据）。为避免破坏接口，只有浏览器导航（Accept 含 text/html）才渲染
 * 页面；其它客户端仍拿到 JSON。
 */
export function matchManagementConsolePage(
  pathname: string,
  acceptHeader?: string | null,
): ManagementPageId | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
  if (normalized === "/management") return "overview";
  const direct = MANAGEMENT_CONSOLE_PAGES.find((page) => page.path === normalized);
  if (direct && direct.id !== "credentials" && direct.id !== "model-sites") return direct.id;
  if (normalized === "/management/credentials" && acceptsHtml(acceptHeader)) return "credentials";
  if (normalized === "/management/model-sites" && acceptsHtml(acceptHeader)) return "model-sites";
  // 已合并/降级的旧路径：浏览器导航落到现行页面，数据客户端仍然拿不到页面。
  const alias = CONSOLIDATED_PAGE_ALIASES[normalized];
  if (alias && acceptsHtml(acceptHeader)) return alias;
  return null;
}

function acceptsHtml(acceptHeader: string | null | undefined): boolean {
  return typeof acceptHeader === "string" && /\btext\/html\b/iu.test(acceptHeader);
}

export interface ManagementConsoleInput extends ManagementPageInput {
  page: ManagementPageId | string;
}

/* -------------------------------------------------------------------------- */
/* 四态：空态 / 加载中 / 阻塞 / 错误（文字 + 色彩双编码）                        */
/* -------------------------------------------------------------------------- */

export type ConsoleStateTone = "empty" | "loading" | "blocked" | "error";

export interface ConsoleStateAction {
  label: string;
  href?: string;
  disabled?: boolean;
}

export interface ConsoleStateInput {
  tone: ConsoleStateTone;
  title: string;
  description: string;
  primaryAction?: ConsoleStateAction;
  secondaryAction?: ConsoleStateAction;
}

const CONSOLE_STATE_LABEL: Record<ConsoleStateTone, string> = {
  empty: "空态",
  loading: "加载中",
  blocked: "阻塞",
  error: "错误",
};

const CONSOLE_STATE_ICON: Record<ConsoleStateTone, string> = {
  empty: "○",
  loading: "◌",
  blocked: "!",
  error: "✕",
};

export function renderConsoleState(input: ConsoleStateInput): string {
  const label = CONSOLE_STATE_LABEL[input.tone];
  const primary = input.primaryAction ? renderStateAction(input.primaryAction, "primary") : "";
  const secondary = input.secondaryAction ? renderStateAction(input.secondaryAction, "ghost") : "";
  return `<div class="state is-${input.tone}" role="${input.tone === "blocked" || input.tone === "error" ? "alert" : "status"}">
    <span class="state-mark" aria-hidden="true">${CONSOLE_STATE_ICON[input.tone]}</span>
    <div class="state-body">
      <p class="state-tone">${label}</p>
      <p class="state-title">${escapeHtml(input.title)}</p>
      <p class="state-desc">${escapeHtml(input.description)}</p>
      ${primary || secondary ? `<div class="state-actions">${primary}${secondary}</div>` : ""}
    </div>
  </div>`;
}

function renderStateAction(action: ConsoleStateAction, tone: "primary" | "ghost"): string {
  const label = escapeHtml(action.label);
  if (action.href) return `<a class="btn ${tone}" href="${escapeHtml(action.href)}">${label}</a>`;
  return `<button class="btn ${tone}" type="button" disabled aria-disabled="true">${label}</button>`;
}

/* -------------------------------------------------------------------------- */
/* 页面渲染入口                                                                */
/* -------------------------------------------------------------------------- */

export function renderManagementConsole(input: ManagementConsoleInput): string {
  if (!input.authenticated) return renderManagementConsoleEntry();
  const page = managementConsolePage(String(input.page ?? "overview"));
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" href="/gateway-icon.svg" type="image/svg+xml">
  <title>HumanThread 执行网关 · ${escapeHtml(page.label)}</title>
  <style>${CONSOLE_CSS}</style>
</head>
<body>
  <a class="skip-link" href="#console-main">跳到主内容</a>
  ${renderConsoleTopBar(input)}
  <div class="shell">
    <aside class="sidebar" aria-label="控制台导航">
      ${renderConsoleNav(page.id)}
      <div class="aside-foot">
        <b>安全边界</b><br>
        凭证与上游密钥只在本网关加密保存，页面不回显明文；绑定令牌、私钥与密文不会出现在此控制台。
        <div class="divider"></div>
        <b>状态约定</b><br>
        空态、加载中、阻塞、错误四态都有文字说明与操作入口，状态不只用颜色表达。
      </div>
    </aside>
    <main id="console-main" tabindex="-1">
      <div class="page-head">
        <div>
          <h1>${escapeHtml(page.label)}</h1>
          <p>${escapeHtml(page.description)}</p>
        </div>
        <div class="actions">${renderPageHeadActions(page, input)}</div>
      </div>
      ${renderPageContent(page, input)}
    </main>
  </div>
  <script>${renderRestartScript()}</script>
</body>
</html>`;
}

function renderRestartScript(): string {
  return `
    const restartButton = document.querySelector("#gateway-restart");
    if (restartButton) restartButton.addEventListener("click", async () => {
      if (!window.confirm("重启网关会中断正在运行的 Worker 任务，确定继续？")) return;
      restartButton.disabled = true;
      restartButton.textContent = "重启中…";
      try {
        const response = await fetch("/management/restart", { method: "POST" });
        if (!response.ok) throw new Error("restart_failed");
        restartButton.textContent = "已提交重启";
        const notice = document.createElement("div");
        notice.className = "restart-notice";
        notice.setAttribute("role", "status");
        notice.textContent = "网关正在重启，约 10 秒后自动刷新。";
        document.querySelector("main")?.prepend(notice);
        window.setTimeout(() => window.location.reload(), 10000);
      } catch {
        restartButton.disabled = false;
        restartButton.textContent = "重启网关";
        window.alert("重启失败，请稍后重试或检查网关 ServiceAccount 权限。");
      }
    });
  `;
}

function renderConsoleTopBar(input: ManagementExtraState): string {
  const readiness = input.readiness?.status ?? "checking";
  const readinessTone = readiness === "ready" ? "ok" : readiness === "degraded" ? "warn" : readiness === "blocked" ? "danger" : "mute";
  const readinessLabel = readiness === "ready"
    ? "可接任务"
    : readiness === "degraded" ? "降级运行" : readiness === "blocked" ? "未就绪" : "状态检查中";
  const roleLabel = input.role === "leader" ? "主节点" : "备用节点";
  return `<header class="top">
    <div class="brand">
      <span class="logo" aria-hidden="true">◈</span>
      <span>本地执行网关<small>HumanThread · 公司内网执行面</small></span>
    </div>
    <div class="top-meta">
      <span class="chip mute">管理会话 · 已认证</span>
      <span class="chip info">公司 · ${escapeHtml(input.companyRef)}</span>
      <span class="chip info">HA 组 ${escapeHtml(input.haGroupRef)}</span>
      <span class="role ${input.role === "standby" ? "standby" : ""}"><span class="dot" aria-hidden="true"></span>${roleLabel}</span>
      <span class="chip ${readinessTone}">就绪 · ${readinessLabel}</span>
      <button class="btn ghost top-restart" id="gateway-restart" type="button">重启网关</button>
    </div>
  </header>`;
}

type ManagementExtraState = Pick<
  ManagementConsoleInput,
  "companyRef" | "haGroupRef" | "role" | "readiness" | "publicEndpoint"
>;

function renderConsoleNav(activePage: ManagementPageId): string {
  return `<nav class="nav" aria-label="网关页面">
${MANAGEMENT_CONSOLE_NAV_GROUPS.map((group) => `      <div class="nav-group">${escapeHtml(group.label)}</div>
${group.pages.map((id) => {
    const page = managementConsolePage(id);
    const active = id === activePage;
    return `      <a href="${escapeHtml(page.path)}" data-page="${escapeHtml(page.id)}"${active ? ' class="active" aria-current="page"' : ""}><span class="dot" aria-hidden="true"></span>${escapeHtml(page.label)}</a>`;
  }).join("\n")}`).join("\n")}
    </nav>`;
}

function renderPageHeadActions(page: ManagementConsolePage, input: ManagementConsoleInput): string {
  const refresh = `<a class="btn ghost" href="${escapeHtml(page.path)}">刷新</a>`;
  if (page.primaryAction.pending) {
    return `<button class="btn primary" type="button" disabled aria-disabled="true" title="运行时能力未接入，当前不可用">${escapeHtml(page.primaryAction.label)}</button>${refresh}`;
  }
  if (page.id === "credentials") {
    const credentials = input.credentials ?? { projects: [], selectedProjectId: null, credentials: [], audit: [] };
    return `<button id="credential-create" type="button"${credentials.selectedProjectId ? "" : ' aria-disabled="true" disabled'}>新增凭证</button>${refresh}`;
  }
  if (page.id === "model-sites") {
    const modelSites = input.modelSites ?? { projects: [], selectedProjectId: null, sites: [] };
    return `<button id="model-site-create" type="button"${modelSites.selectedProjectId ? "" : ' aria-disabled="true" disabled'}>新增模型站点</button>${refresh}`;
  }
  if (page.primaryAction.href) {
    return `<a class="btn primary" href="${escapeHtml(page.primaryAction.href)}">${escapeHtml(page.primaryAction.label)}</a>${refresh}`;
  }
  return refresh;
}

function renderPageContent(page: ManagementConsolePage, input: ManagementConsoleInput): string {
  switch (page.id) {
    case "overview":
      return renderOverviewPage(input);
    case "workers":
      return renderWorkersPage(input);
    case "mounts":
      return renderMountsPage(input);
    case "logs":
      return renderLogsPage(input);
    case "executions":
      return renderExecutionsPage(input);
    case "packages":
      return renderPackagesPage(input);
    case "environments":
      return renderEnvironmentsPage(input);
    case "versions":
      return renderVersionsPage(input);
    case "storage":
      return renderStoragePage(input);
    case "credentials":
      return renderCredentialsPage(input);
    case "model-sites":
      return renderModelSitesPage(input);
  }
}

/* -------------------------------------------------------------------------- */
/* 1. 总览                                                                     */
/* -------------------------------------------------------------------------- */

const EXECUTION_STATE_LABEL: Readonly<Record<ManagementExecutionView["state"], string>> = {
  queued: "排队中",
  claimed: "已认领",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const EXECUTION_STATE_TONE: Readonly<Record<ManagementExecutionView["state"], "ok" | "warn" | "danger" | "info" | "mute">> = {
  queued: "mute",
  claimed: "info",
  running: "info",
  succeeded: "ok",
  failed: "danger",
  cancelled: "warn",
};

/**
 * 执行队列：新执行主线的唯一可见面。
 *
 * 它只回答“这一次尝试现在归谁、处在哪个阶段、为什么没动”，
 * 不与 Worker 中心重复：Worker 中心看资源占用，这里看执行身份与租约。
 */
function renderExecutionsPage(input: ManagementConsoleInput): string {
  const executions = input.executions;
  if (executions === null) {
    return `<div class="card">${renderConsoleState({
      tone: "error",
      title: "执行队列读取失败",
      description: "无法读取本网关的执行尝试列表；请确认网关已注册到平台后刷新本页。",
      primaryAction: { label: "重新读取", href: "/management/executions" },
      secondaryAction: { label: "查看总览", href: "/management" },
    })}</div>`;
  }
  const rows = executions ?? [];
  const running = rows.filter((row) => row.state === "running").length;
  const claimed = rows.filter((row) => row.state === "claimed").length;
  const failed = rows.filter((row) => row.state === "failed").length;
  const queued = rows.filter((row) => row.state === "queued").length;
  return `<div class="grid g4">
      ${renderKpi("执行中", String(running), "已拿到租约并正在执行")}
      ${renderKpi("已认领", String(claimed), "认领成功但尚未进入执行")}
      ${renderKpi("排队中", String(queued), "等待认领")}
      ${renderKpi("失败", String(failed), "带原因，需要人工判断是否重试")}
    </div>
    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>执行尝试</h2><span class="sub">attemptId 为调度主键，租约代次用于拒绝迟到回报</span><span class="right">${chip(rows.length > 0 ? "info" : "mute", `${rows.length} 条`)}</span></div>
      ${rows.length > 0
        ? renderTable(
            ["尝试", "任务 / 项目", "状态", "租约代次", "持有者", "开始时间", "原因"],
            rows.map((row) => [
              `<code>${escapeHtml(row.attemptId)}</code><div class="small muted mono">${escapeHtml(row.requestId)}</div>`,
              `<span class="mono">${escapeHtml(row.taskShortId)}</span><div class="small muted">${escapeHtml(row.projectSlug)}</div>`,
              chip(EXECUTION_STATE_TONE[row.state], EXECUTION_STATE_LABEL[row.state]),
              String(row.leaseGeneration),
              row.leaseOwner ? `<code>${escapeHtml(row.leaseOwner)}</code>` : '<span class="muted">未认领</span>',
              row.startedAt ? escapeHtml(row.startedAt) : '<span class="muted">—</span>',
              row.reason ? escapeHtml(row.reason) : '<span class="muted">—</span>',
            ]),
          )
        : renderConsoleState({
          tone: "empty",
          title: "当前没有执行尝试",
          description: "平台下发协作尝试后，这里会显示认领、租约与执行状态。",
          secondaryAction: { label: "查看执行环境与包", href: "/management/packages" },
        })}
    </div>
    <p class="foot">父任务状态与验收由平台维护；本页只呈现网关侧执行身份，不代替任务状态。执行中槽位的资源占用见 <a href="/management/workers">Worker 中心</a>。</p>`;
}

function renderOverviewPage(input: ManagementConsoleInput): string {
  const readinessStatus = input.readiness?.status ?? "checking";
  const checks = input.readiness?.checks ?? {};
  const slots = input.workerSlots ?? [];
  const runningSlots = slots.filter((slot) => slot.lifecycle === "running").length;
  const busySlots = slots.filter((slot) => slot.taskShortId).length;
  const todoItems = renderOverviewTodoItems(input);
  const roleLabel = input.role === "leader" ? "主节点" : "备用节点";
  const endpoint = input.publicEndpoint ? escapeHtml(input.publicEndpoint) : "未配置公开入口";
  const readinessTone = readinessStatus === "ready" ? "ok" : readinessStatus === "degraded" ? "warn" : readinessStatus === "blocked" ? "danger" : "mute";
  const readinessLabel = readinessStatus === "ready"
    ? "可接新任务"
    : readinessStatus === "degraded" ? "降级运行（部分检查未通过）" : readinessStatus === "blocked" ? "未就绪，暂不可接任务" : "检查中";
  return `<div class="banner ${readinessTone}">
      <span class="state-tone">就绪状态</span>
      <b>${escapeHtml(readinessLabel)}</b>
      <span class="muted">· ${roleLabel} · ${input.publicEndpoint ? escapeHtml(input.publicEndpoint) : "未配置公开入口"} · 详细结果见 <a href="/ready" target="_blank" rel="noreferrer">/ready</a></span>
    </div>

    <div class="grid g4">
      ${renderKpi("网关状态", roleLabel, `就绪检查 ${checksPassed(checks)}/${Object.keys(checks).length || 0} 通过`)}
      ${renderKpi("Worker 槽位", `${runningSlots} / ${slots.length}`, `${busySlots} 忙碌 · ${slots.length - busySlots} 空闲`)}
      ${renderKpi("排队任务", String(input.queueSize ?? 0), "本地调度队列")}
      ${renderKpi("待处理", String(renderOverviewTodoCount(input)), "每项都有入口")}
    </div>

    <div class="two-col" style="margin-top:14px">
      <div class="card" id="todo-list">
        <div class="card-h"><h2>待处理</h2><span class="sub">按影响排序，每项一键入口</span><span class="right">${chip(renderOverviewTodoCount(input) > 0 ? "warn" : "ok", `${renderOverviewTodoCount(input)} 项`)}</span></div>
        ${todoItems || renderConsoleState({
          tone: "empty",
          title: "暂无待处理项",
          description: "就绪检查、配置重启与项目同步均无阻塞。",
          secondaryAction: { label: "查看 Worker 中心", href: "/management/workers" },
        })}
      </div>
      <div class="card">
        <div class="card-h"><h2>存储与日志</h2><span class="sub">真实只读用量</span><span class="right">${chip("info", "只读")}</span></div>
        ${input.storage ? `<dl class="kv">
          <dt>数据目录</dt><dd><code>${escapeHtml(input.storage.dataDir)}</code></dd>
          <dt>状态库</dt><dd>${input.storage.gatewayDatabase.sizeBytes === null ? "读取失败" : formatLogBytes(input.storage.gatewayDatabase.sizeBytes)}${input.storage.gatewayDatabase.walSizeBytes === null ? "" : ` · ${formatLogBytes(input.storage.gatewayDatabase.walSizeBytes)} WAL`}</dd>
          <dt>磁盘可用</dt><dd>${input.storage.disk ? `${formatLogBytes(input.storage.disk.availableBytes)} / ${formatLogBytes(input.storage.disk.totalBytes)}` : "读取失败"}</dd>
          <dt>日志根目录</dt><dd><code>${escapeHtml(input.storage.logsDir)}</code></dd>
        </dl>
        <p class="muted small">数据来自真实路径与 statfs。日志中心展示索引与脱敏正文；清理调度与挂载注册表运行时尚未接入。</p>` : renderConsoleState({
          tone: "loading",
          title: "正在读取存储信息",
          description: "读取数据目录、状态库文件与磁盘容量。",
          secondaryAction: { label: "打开存储设置", href: "/management/storage" },
        })}
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>运行概览</h2><span class="sub">网关身份、就绪检查与项目同步</span><span class="right">${chip(readinessTone, readinessLabel)}</span></div>
      <dl class="kv">
        <dt>公司引用</dt><dd>${escapeHtml(input.companyRef)}</dd>
        <dt>网关节点</dt><dd>${roleLabel}</dd>
        <dt>HA 组</dt><dd>${escapeHtml(input.haGroupRef)}</dd>
        <dt>公开入口</dt><dd>${endpoint}</dd>
        <dt>配置版本</dt><dd>版本 ${input.settings?.version ?? 0} · ${escapeHtml(input.settings?.source ?? "unconfigured")}${input.settings?.updatedAt ? ` · 最近保存 ${escapeHtml(input.settings.updatedAt)}` : ""}</dd>
      </dl>
      <div class="divider"></div>
      <div class="health" aria-label="就绪检查">
        ${Object.entries(checks).map(([name, value]) => `<span class="chip ${value === "passed" ? "ok" : "danger"}">${escapeHtml(name)} · ${escapeHtml(value)}</span>`).join("") || '<span class="chip mute">等待检查</span>'}
        <a class="chip info" href="/ready" target="_blank" rel="noreferrer">/ready 详细结果</a>
      </div>
      ${renderProjectBindingSync(input.projectBindingSync)}
      ${input.settings?.restartRequired ? '<p class="security-note">运行配置已保存，等待网关重启生效。Worker 版本选择无需重启，且只影响后续新任务。</p>' : ""}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>最近任务</h2><span class="sub">行内「查看日志」入口不跳页</span><span class="right">${chip("info", `${(input.recentTasks ?? []).length} 条`)}</span></div>
      ${renderRecentTasksTable(input.recentTasks ?? [])}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>配置审计</h2><span class="sub">最近 20 条配置变更</span></div>
      ${renderAuditTable(input.audit ?? [])}
    </div>

    ${renderInstallSection(input)}`;
}

function renderOverviewTodoCount(input: ManagementConsoleInput): number {
  return renderOverviewTodoItemList(input).length;
}

function renderOverviewTodoItems(input: ManagementConsoleInput): string {
  return renderOverviewTodoItemList(input).map((item) => `<div class="item">
      <span class="icon-sq ${item.tone}" aria-hidden="true">${item.glyph}</span>
      <div class="grow"><b>${escapeHtml(item.title)}</b><div class="small muted">${escapeHtml(item.description)}</div></div>
      <a class="btn sm" href="${escapeHtml(item.href)}">${escapeHtml(item.action)}</a>
    </div>`).join("");
}

interface OverviewTodoItem {
  tone: "info" | "warn" | "danger";
  glyph: string;
  title: string;
  description: string;
  href: string;
  action: string;
}

function renderOverviewTodoItemList(input: ManagementConsoleInput): OverviewTodoItem[] {
  const items: OverviewTodoItem[] = [];
  const readinessStatus = input.readiness?.status ?? "checking";
  if (readinessStatus !== "ready") {
    const failed = Object.entries(input.readiness?.checks ?? {})
      .filter(([, value]) => value !== "passed")
      .map(([name, value]) => `${name}：${value}`);
    items.push({
      tone: "danger",
      glyph: "!",
      title: `网关未就绪（${readinessStatus}）`,
      description: failed.length > 0 ? `未通过检查：${failed.join("、")}` : "就绪检查尚未通过，暂不可接新任务。",
      href: "/ready",
      action: "打开详细结果",
    });
  }
  if (input.settings?.restartRequired) {
    items.push({
      tone: "warn",
      glyph: "◔",
      title: "运行配置待重启生效",
      description: "已保存的运行配置在网关重启后生效；Worker 版本选择不需要重启。",
      href: "/management/workers#settings-form",
      action: "查看运行配置",
    });
  }
  const sync = input.projectBindingSync;
  if (sync && sync.status === "error") {
    items.push({
      tone: "danger",
      glyph: "!",
      title: "项目绑定同步失败",
      description: `错误码 ${sync.lastErrorCode ?? "unknown"}；上次成功 ${sync.lastSuccessAt ?? "无记录"}。`,
      href: "/management/mounts",
      action: "查看项目挂载",
    });
  } else if (sync && (sync.status === "not_configured" || sync.status === "not_attempted")) {
    items.push({
      tone: "info",
      glyph: "↺",
      title: sync.status === "not_configured" ? "尚未配置项目绑定同步" : "项目绑定尚未同步",
      description: `当前项目数 ${sync.projectCount}；完成平台绑定后此处会自动同步。`,
      href: "/management/mounts",
      action: "查看项目挂载",
    });
  }
  return items;
}

function renderProjectBindingSync(sync: ManagementConsoleInput["projectBindingSync"]): string {
  if (!sync) return "";
  const label = sync.status === "success" ? "同步正常"
    : sync.status === "error" ? "同步失败"
      : sync.status === "not_configured" ? "未配置" : "尚未同步";
  const tone = sync.status === "success" ? "ok" : sync.status === "error" ? "danger" : "mute";
  return `<div class="health" aria-label="项目同步状态">
    <span class="chip ${tone}">项目同步 · ${label}</span>
    <span class="chip">项目数 ${sync.projectCount}</span>
    ${sync.lastErrorCode ? `<span class="chip danger">错误码 · ${escapeHtml(sync.lastErrorCode)}</span>` : ""}
    ${sync.lastAttemptAt ? `<span class="chip">上次尝试 · ${escapeHtml(sync.lastAttemptAt)}</span>` : ""}
    ${sync.lastSuccessAt ? `<span class="chip">上次成功 · ${escapeHtml(sync.lastSuccessAt)}</span>` : ""}
  </div>`;
}

function renderRecentTasksTable(tasks: readonly { taskShortId: string; state: string; updatedAt: string }[]): string {
  if (tasks.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "暂无本地任务",
      description: "网关还没有接收到调度任务；任务分配后会出现在这里。",
      secondaryAction: { label: "查看 Worker 中心", href: "/management/workers" },
    });
  }
  return renderTable(
    ["任务", "状态", "更新时间", "日志"],
    tasks.map((task) => [
      `<span class="mono">${escapeHtml(task.taskShortId)}</span>`,
      renderStateChip(task.state),
      escapeHtml(task.updatedAt),
      `<a href="/management/logs?task=${encodeURIComponent(task.taskShortId)}">查看日志</a>`,
    ]),
  );
}

function renderAuditTable(audit: readonly { version: number; changedFields: readonly string[]; occurredAt: string }[]): string {
  if (audit.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "暂无配置修改记录",
      description: "保存运行配置或切换 Worker 版本后会写入配置审计。",
    });
  }
  return renderTable(
    ["版本", "变更字段", "时间"],
    audit.map((entry) => [String(entry.version), escapeHtml(entry.changedFields.join("、")), escapeHtml(entry.occurredAt)]),
  );
}

/* -------------------------------------------------------------------------- */
/* 2. Worker 中心                                                              */
/* -------------------------------------------------------------------------- */

function renderWorkersPage(input: ManagementConsoleInput): string {
  const slots = input.workerSlots ?? [];
  const runningSlots = slots.filter((slot) => slot.lifecycle === "running").length;
  const onlineSlots = slots.filter((slot) => slot.health === "online" || slot.health === "healthy").length;
  const busySlots = slots.filter((slot) => slot.taskShortId).length;
  const resident = input.settings?.concurrency.residentSlots ?? 0;
  const elastic = input.settings?.concurrency.elasticLimit ?? 0;
  return `<div class="grid g4">
      ${renderKpi("在线槽位", `${onlineSlots} / ${slots.length}`, "有心跳的槽位 / 槽位记录总数")}
      ${renderKpi("执行中", String(runningSlots), `${busySlots} 个已绑定任务`)}
      ${renderKpi("排队任务", String(input.queueSize ?? 0), "本地调度队列")}
      ${renderKpi("容量配置", `${resident} + ${elastic}`, "常驻 + 弹性槽位")}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>槽位卡片</h2><span class="sub">基础镜像、任务与健康状态</span><span class="right">${chip(slots.length > 0 ? "info" : "mute", `${slots.length} 个槽位`)}</span></div>
      ${slots.length > 0
        ? `<div class="workers">${slots.map((slot) => renderWorkerSlotCard(slot)).join("")}</div>`
        : renderConsoleState({
          tone: "empty",
          title: "暂无 Worker 槽位",
          description: "槽位由网关 Worker 监管创建；当前快照中没有槽位记录。",
          primaryAction: { label: "新建槽位", disabled: true },
          secondaryAction: { label: "前往版本与升级", href: "/management/versions" },
        })}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>Worker 槽位实跑版本</h2><span class="sub">升级或回滚只影响后续新任务</span></div>
      ${renderWorkerSlotsTable(slots)}
    </div>

    ${renderWorkerRuntimeCard(input)}
    ${renderRuntimeSettingsForm(input)}
    <p class="foot">升级或回滚只影响后续新任务；运行中的任务继续使用原版本。容量变更在网关重启后生效。</p>
    <p class="foot">槽位 offline 表示没有心跳：空闲槽位在无任务时不会常驻 Worker 进程，offline 属正常；只在 running 槽位 offline 时才表示异常。</p>`;
}

function renderWorkerSlotCard(slot: NonNullable<ManagementConsoleInput["workerSlots"]>[number]): string {
  const lifecycleTone = slot.lifecycle === "running" ? "ok" : slot.lifecycle === "blocked" || slot.lifecycle === "failed" ? "danger" : "mute";
  const healthTone = slot.health === "online" || slot.health === "healthy" ? "ok" : slot.health === "degraded" ? "warn" : slot.health === "offline" || slot.health === "unhealthy" ? "danger" : "mute";
  const blocked = slot.lifecycle === "blocked" || slot.lifecycle === "failed" || slot.health === "offline" || slot.health === "unhealthy";
  return `<div class="wcard ${slot.lifecycle === "running" ? "run" : ""} ${blocked ? "block" : ""}">
      <div class="wtop">
        <span class="dot" aria-hidden="true"></span>
        <span class="name">槽位 ${escapeHtml(slot.slotId ?? "未命名")}</span>
        <span class="right">${chip(lifecycleTone, slot.lifecycle)}${chip("mute", slot.capacityKind === "elastic" ? "弹性" : "常驻")}</span>
      </div>
      <div class="wline">任务 <b class="mono">${slot.taskShortId ? escapeHtml(slot.taskShortId) : "无任务 · 可接单"}</b></div>
      <div class="wline">基础镜像 <span class="mono">${slot.imageReference ? escapeHtml(slot.imageReference) : "尚未绑定任务镜像"}</span></div>
      <div class="wline">版本 <span class="mono">${slot.imageVersionId ? escapeHtml(shortVersionId(slot.imageVersionId)) : "—"}</span></div>
      <div class="wline">健康 ${chip(healthTone, slot.health)}</div>
      <div class="wline">Agent 包 / 挂载 <span class="muted">运行时未接入（HT100141 / HT100142）</span></div>
      <div class="marquee">${blocked ? `阻塞：${escapeHtml(slot.health)} · 恢复操作需运行时接入后提供` : "运行中槽位保留领取任务时冻结的镜像与包引用"}</div>
    </div>`;
}

function renderWorkerSlotsTable(slots: NonNullable<ManagementConsoleInput["workerSlots"]>): string {
  if (slots.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "暂无槽位版本记录",
      description: "创建槽位后，这里会显示每个槽位实际运行的镜像引用与版本 ID。",
      secondaryAction: { label: "前往版本与升级", href: "/management/versions" },
    });
  }
  return renderTable(
    ["槽位", "容量", "状态", "任务", "实跑版本"],
    slots.map((slot) => [
      `<code>${escapeHtml(slot.slotId ?? "未命名槽位")}</code>`,
      slot.capacityKind === "elastic" ? "弹性" : "常驻",
      escapeHtml(`${slot.lifecycle} · ${slot.health}`),
      slot.taskShortId ? escapeHtml(slot.taskShortId) : "空闲",
      slot.imageReference && slot.imageDigest && slot.imageVersionId
        ? `<div class="worker-slot-version"><span>${escapeHtml(shortVersionId(slot.imageVersionId))}</span><small>${escapeHtml(slot.imageReference)}</small></div>`
        : '<span class="muted">尚未绑定任务镜像</span>',
    ]),
  );
}

function renderWorkerRuntimeCard(input: ManagementConsoleInput): string {
  const runtime = input.settings?.workerRuntime ?? null;
  const selectedWorkerImage = input.settings?.workerImageVersion ?? null;
  const roleLabel = input.role === "leader" ? "主节点" : "备用节点";
  return `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>Worker 运行环境</h2><span class="sub">当前生效的 Worker 运行配置</span><span class="right">${chip("info", runtime ? runtime.kind : "未配置")}</span></div>
      ${runtime ? `<dl class="kv">
        <dt>运行模式</dt><dd>${escapeHtml(runtime.kind)}</dd>
        <dt>数据根目录</dt><dd><code>${escapeHtml(runtime.dataRoot)}</code></dd>
        <dt>${runtime.kind === "kubernetes" ? "命名空间" : "数据卷"}</dt><dd>${escapeHtml(runtime.kind === "kubernetes" ? runtime.namespace : runtime.dataVolume)}</dd>
        <dt>${runtime.kind === "kubernetes" ? "数据 PVC" : "网关端点"}</dt><dd>${escapeHtml(runtime.kind === "kubernetes" ? runtime.dataClaim : runtime.gatewayEndpoint)}</dd>
        <dt>ImagePullSecret</dt><dd>${runtime.kind === "kubernetes" && runtime.imagePullSecret ? "已配置" : "未配置"}</dd>
        <dt>网关端点</dt><dd>${escapeHtml(runtime.gatewayEndpoint)}</dd>
      </dl>` : renderConsoleState({
        tone: "empty",
        title: "尚未配置 Worker 运行环境",
        description: "在下方运行配置中选择运行模式、数据根目录与槽位数量并保存。",
      })}
      <div class="divider"></div>
      <dl class="kv">
        <dt>当前 Worker 版本</dt><dd><strong id="worker-image-current">${selectedWorkerImage ? escapeHtml(`${selectedWorkerImage.sourceName} · ${selectedWorkerImage.versionTag}`) : "尚未选择平台 Worker 版本"}</strong></dd>
        <dt>网关节点</dt><dd>${roleLabel}</dd>
        <dt>配置版本</dt><dd>版本 ${input.settings?.version ?? 0} · ${escapeHtml(input.settings?.source ?? "unconfigured")}${input.settings?.updatedAt ? ` · 最近保存 ${escapeHtml(input.settings.updatedAt)}` : ""}</dd>
      </dl>
      ${selectedWorkerImage ? `<div class="worker-runtime-grid">
        <div class="worker-runtime-field"><small>镜像引用</small><code>${escapeHtml(selectedWorkerImage.imageReference)}</code></div>
        <div class="worker-runtime-field"><small>版本 ID</small><code>${escapeHtml(selectedWorkerImage.versionId)}</code></div>
      </div>` : ""}
    </div>`;
}

function renderRuntimeSettingsForm(input: ManagementConsoleInput): string {
  const runtime = input.settings?.workerRuntime ?? null;
  const selectedWorkerImage = input.settings?.workerImageVersion ?? null;
  return `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>修改运行配置</h2><span class="sub">保存后在网关重启时生效；运行中的 Worker 不会被静默替换</span></div>
      <form id="settings-form">
        <input id="worker-image-version-id" name="workerImageVersionId" type="hidden" value="${escapeHtml(selectedWorkerImage?.versionId ?? "")}">
        <div class="form-grid">
          <label>运行模式
            <select id="runtime-kind" name="kind">
              <option value="kubernetes" ${runtime?.kind === "kubernetes" ? "selected" : ""}>Kubernetes</option>
              <option value="docker" ${runtime?.kind === "docker" ? "selected" : ""}>Docker</option>
            </select>
          </label>
          <label>常驻槽位
            <input id="resident-slots" type="number" min="1" max="1024" value="${input.settings?.concurrency.residentSlots ?? 3}">
          </label>
          <label>弹性槽位
            <input id="elastic-limit" type="number" min="0" max="1024" value="${input.settings?.concurrency.elasticLimit ?? 2}">
          </label>
        </div>
        <details class="advanced-runtime">
          <summary>高级运行时参数（已按当前网关自动填好，通常无需修改）</summary>
          <p class="muted">数据卷会按 HA 组自动命名并创建；命名空间、拉取密钥和网关端点使用本网关的默认值。</p>
          <div class="form-grid">
            <label>Worker 数据根目录
              <input id="runtime-data-root" value="${escapeHtml(runtime?.dataRoot ?? "/data")}">
            </label>
            <label>Kubernetes namespace
              <input id="runtime-namespace" value="${escapeHtml(runtime?.kind === "kubernetes" ? runtime.namespace : "humanthread-gateway")}">
            </label>
            <label>数据 PVC（自动命名）
              <input id="runtime-data-claim" value="${escapeHtml(runtime?.kind === "kubernetes" ? runtime.dataClaim : `humanthread-worker-data-${input.haGroupRef}`)}">
            </label>
            <label>Docker 数据卷
              <input id="runtime-data-volume" value="${escapeHtml(runtime?.kind === "docker" ? runtime.dataVolume : "humanthread-worker-data")}">
            </label>
            <label>ImagePullSecret
              <input id="runtime-pull-secret" value="${escapeHtml(runtime?.kind === "kubernetes" ? runtime.imagePullSecret ?? "harbor-registry" : "")}">
            </label>
            <label>Worker 网关端点
              <input id="runtime-endpoint" value="${escapeHtml(runtime?.gatewayEndpoint ?? `http://humanthread-local-gateway.${runtime?.kind === "kubernetes" ? runtime.namespace : "humanthread-gateway"}.svc:43180`)}">
            </label>
          </div>
        </details>
        <label>模型别名（逗号分隔）
          <input id="model-aliases" value="${escapeHtml((input.settings?.modelAliases ?? []).join(", "))}">
        </label>
        <p class="muted">当前 Worker 版本：${selectedWorkerImage ? escapeHtml(`${selectedWorkerImage.sourceName} · ${selectedWorkerImage.versionTag}`) : "尚未选择"}（版本选择与回滚见「版本与升级」页）</p>
        <div class="actions">
          <button type="submit">保存配置</button>
          <button type="button" id="gateway-restart-button" hidden>立即重启网关</button>
          <p id="notice" aria-live="polite">保存后需重启网关生效。</p>
        </div>
      </form>
    </div>
    <script>${renderRuntimeSettingsScript(input)}</script>`;
}

/* -------------------------------------------------------------------------- */
/* 3. 项目挂载（登记 + 卷注入已接入；WebDAV/宿主路径仍为占位适配器）            */
/* -------------------------------------------------------------------------- */

function renderMountsPage(input: ManagementConsoleInput): string {
  const mounts = input.mounts ?? [];
  const projectSlug = input.mountProjectSlug ?? "";
  const backends = [
    ["PVC", "Kubernetes 持久卷声明", "已注入 Worker Pod"],
    ["NFS", "共享卷挂载", "已注入 Worker Pod"],
    ["MinIO-CSI", "Kubernetes CSI 卷", "已注入 Worker Pod（需先物化）"],
    ["WebDAV", "HTTP 只读/可写挂载", "占位适配器 · 未注入卷"],
    ["本地宿主路径", "宿主机目录直挂", "占位适配器 · 仅登记"],
  ];
  return `<div class="card">
      <div class="card-h"><h2>登记项目挂载点</h2><span class="sub">目标路径固定为 /projects/&lt;slug&gt;/&lt;mount-name&gt;</span><span class="right">${chip("info", "已登记 ≠ 已挂载")}</span></div>
      <form id="mount-create-form" class="form-grid">
        <label>项目 slug
          <input name="projectSlug" value="${escapeHtml(projectSlug)}" placeholder="humanthread" pattern="[a-z0-9][a-z0-9-]{0,62}" required>
        </label>
        <label>挂载点名称
          <input name="mountName" value="main" placeholder="main" pattern="[a-z0-9][a-z0-9-]{0,62}" required>
        </label>
        <label>后端
          <select name="backend">
            <option value="pvc">PVC</option>
            <option value="nfs">NFS</option>
            <option value="webdav">WebDAV</option>
            <option value="minio-csi">MinIO-CSI</option>
          </select>
        </label>
        <label>存储源
          ${(input.storageSources?.length ?? 0) > 0
            ? `<select name="source" id="mount-source-select" required>
                <option value="">选择已配置的存储源…</option>
                ${(input.storageSources ?? []).map((source) => `<option value="${escapeHtml(source.sourceId)}" data-kind="${escapeHtml(source.kind)}">${escapeHtml(source.name)} · ${escapeHtml(source.kind)}</option>`).join("")}
              </select>`
            : `<span class="muted small">还没有存储源，请先到 <a href="/management/storage">存储设置</a> 添加。</span>`}
        </label>
        <label>容量上限
          <input name="capacityBytes" placeholder="例如 20G、500M，留空不限制">
        </label>
        <label class="switch-field">可写
          <span class="switch"><input type="checkbox" name="writable" checked><span class="slider"></span></span>
        </label>
        <button class="btn primary" type="submit">登记挂载点</button>
      </form>
      <p class="muted small">已登记且配置了存储源（PVC / NFS / MinIO-CSI）的挂载点会解析为 Worker Pod 卷并注入；WebDAV 与本地宿主路径目前只有占位适配器，登记后不会注入真实卷。</p>
      <div id="mount-form-status" class="small" role="status"></div>
    </div>

    <div class="two-col" style="margin-top:14px">
      <div class="card">
        <div class="card-h"><h2>已登记挂载点</h2><span class="sub">${escapeHtml(projectSlug || "全部项目")}</span><span class="right">${chip(mounts.length > 0 ? "info" : "mute", `${mounts.length} 个`)}</span></div>
        ${mounts.length > 0 ? renderTable(["挂载点", "后端", "源", "可写", "容量", "健康", "操作"], mounts.map((mount) => [
          `<code>${escapeHtml(mount.targetPath)}</code>`,
          escapeHtml(mount.backend),
          mount.source ? `<code>${escapeHtml(mount.source)}</code>` : "—",
          mount.writable ? "可写" : "只读",
          mount.capacityBytes === undefined ? "—" : formatLogBytes(mount.capacityBytes),
          mount.health ? `${escapeHtml(mount.health.status)}${mount.health.reason ? ` · ${escapeHtml(mount.health.reason)}` : ""}` : "未探测",
          `<button class="btn sm" type="button" data-mount-action="probe" data-project="${escapeHtml(mount.projectSlug)}" data-mount="${escapeHtml(mount.mountName)}">探测</button>
           <button class="btn sm" type="button" data-mount-action="toggle" data-project="${escapeHtml(mount.projectSlug)}" data-mount="${escapeHtml(mount.mountName)}" data-writable="${mount.writable ? "0" : "1"}">${mount.writable ? "设为只读" : "设为可写"}</button>
           <button class="btn sm" type="button" data-mount-action="delete" data-project="${escapeHtml(mount.projectSlug)}" data-mount="${escapeHtml(mount.mountName)}">删除</button>`,
        ])) : renderConsoleState({
          tone: "empty",
          title: "当前项目还没有挂载点",
          description: "在上方表单登记第一个项目挂载点；先到「存储设置」配好存储源，登记后即可注入 Worker Pod。",
          primaryAction: { label: "查看存储设置", href: "/management/storage" },
        })}
      </div>
      <div class="card">
        <div class="card-h"><h2>支持的后端</h2><span class="sub">PVC / NFS / CSI 已注入，WebDAV 与宿主路径为占位</span><span class="right">${chip("info", "部分占位")}</span></div>
        ${renderTable(["后端", "用途", "运行时状态"], backends)}
      </div>
    </div>
    <p class="foot">/projects、/packs、/logs 为系统挂载，Worker 不可改。项目挂载登记已持久化，PVC / NFS / MinIO-CSI 存储源会解析为 Worker Pod 卷并注入；WebDAV 与本地宿主路径仍是占位适配器。</p>
    <script>${renderMountFormScript()}</script>`;
}

function renderMountFormScript(): string {
  return `(() => {
    const form = document.getElementById("mount-create-form");
    const status = document.getElementById("mount-form-status");
    if (!form || !status) return;
    const sourceSelect = document.getElementById("mount-source-select");
    const backendSelect = form.querySelector("select[name=backend]");
    sourceSelect?.addEventListener("change", () => {
      const option = sourceSelect.selectedOptions[0];
      const kind = option?.getAttribute("data-kind");
      if (kind && backendSelect) backendSelect.value = kind;
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const payload = {
        projectSlug: String(data.get("projectSlug") || "").trim(),
        mountName: String(data.get("mountName") || "").trim(),
        backend: String(data.get("backend") || ""),
        writable: data.get("writable") === "on",
        storageSourceId: String(data.get("source") || "").trim() || undefined,
        capacityBytes: String(data.get("capacityBytes") || "").trim() || undefined,
      };
      status.textContent = "正在登记…";
      const response = await fetch("/management/mounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) {
        status.textContent = "登记失败：" + (result.errorCode || result.error || response.status);
        return;
      }
      window.location.href = "/management/mounts?project=" + encodeURIComponent(payload.projectSlug);
    });
    for (const button of document.querySelectorAll("[data-mount-action]")) {
      button.addEventListener("click", async () => {
        const action = button.getAttribute("data-mount-action");
        const projectSlug = button.getAttribute("data-project") || "";
        const mountName = button.getAttribute("data-mount") || "main";
        if (action === "delete" && !window.confirm("删除挂载点 " + mountName + "？")) return;
        const body = action === "delete"
          ? { action: "delete", projectSlug, mountName }
          : { action: "update", projectSlug, mountName, writable: button.getAttribute("data-writable") === "1" };
        status.textContent = "正在提交…";
        const response = await fetch("/management/mounts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) {
          status.textContent = "操作失败：" + (result.errorCode || result.error || response.status);
          return;
        }
        window.location.reload();
      });
    }
  })();`;
}

/* -------------------------------------------------------------------------- */
/* 4. 日志中心（真实只读索引 + 脱敏正文）                                       */
/* -------------------------------------------------------------------------- */

function renderLogsPage(input: ManagementConsoleInput): string {
  const view = input.logs;
  if (!view) {
    return `<div class="card">
        <div class="card-h"><h2>日志中心</h2><span class="sub">项目 → 任务 → Attempt</span><span class="right">${chip("info", "读取中")}</span></div>
        ${renderConsoleState({
          tone: "loading",
          title: "正在读取日志索引",
          description: "网关正在增量扫描 /logs 共享存储；索引只读、不复制日志正文。",
          secondaryAction: { label: "重新读取", href: "/management/logs" },
        })}
      </div>
      ${renderLogCleanupSection(input)}
      <p class="foot">历史日志路径约定 /logs/&lt;companyDigest&gt;/&lt;project&gt;/&lt;taskShortId&gt;/&lt;attempt&gt;/worker.jsonl；网关只读索引，不依赖 Worker 存活。清理策略模块已实现（HT100144），运行时调度未接入。</p>`;
  }

  const middle = view.state === "ready"
    ? `${renderLogsFilterForm(view)}
      <div class="logs-toolbar">
        <span class="muted small">已选 ${escapeHtml(view.selected.taskShortId ?? "")} · ${escapeHtml(view.selected.attempt ?? "")} · ${view.lines.length} 行</span>
        <span class="right">${chip("ok", view.filters.level ? `级别 ${view.filters.level}` : "全部级别")}${view.filters.keyword ? chip("info", `关键字 ${view.filters.keyword}`) : ""}${view.filters.from || view.filters.to ? chip("info", "时间过滤") : ""}</span>
      </div>
      ${renderLogsLines(view)}
      ${renderLogsPager(view)}`
    : `${renderLogsFilterForm(view)}${renderLogsState(view)}`;

  return `<div class="logs-layout">
    <div class="card">${renderLogsTree(view)}</div>
    <div class="card">${middle}</div>
    <div class="card">${renderLogsContext(view)}</div>
  </div>
  ${renderLogCleanupSection(input)}
  <p class="foot">历史日志由 Worker 直写共享存储，网关只读索引；正文不写索引、不上报平台，凭证与 Token 在采集器侧脱敏后落盘。清理策略模块已实现（HT100144），运行时调度未接入。</p>`;
}

function renderLogsState(view: ManagementLogsView): string {
  if (view.state === "unavailable") {
    return renderConsoleState({
      tone: "error",
      title: "日志索引暂不可用",
      description: `错误码 ${view.errorCode ?? "gateway_logs_index_unavailable"}：网关暂时读不到 /logs 共享存储或索引。请确认日志挂载已就绪，然后重新扫描。`,
      primaryAction: { label: "重新扫描", href: "/management/logs" },
      secondaryAction: { label: "返回总览", href: "/management" },
    });
  }
  if (view.state === "error") {
    return renderConsoleState({
      tone: "error",
      title: "日志读取失败",
      description: `错误码 ${view.errorCode ?? "gateway_logs_read_failed"}：过滤条件不合法或索引读取失败；清除过滤条件后可重试。`,
      primaryAction: { label: "清除过滤", href: "/management/logs" },
    });
  }
  if (view.state === "not_found") {
    return renderConsoleState({
      tone: "blocked",
      title: "404 · 找不到指定的任务或 Attempt",
      description: `错误码 ${view.errorCode ?? "gateway_logs_task_not_found"}：该任务或 Attempt 可能已被清理，或索引尚未扫描到对应日志目录。`,
      primaryAction: { label: "返回最新日志", href: "/management/logs" },
    });
  }
  return renderConsoleState({
    tone: "empty",
    title: "还没有可查看的历史日志",
    description: "Worker 还没有把日志写入 /logs 共享存储，或索引尚未扫描到新的 Attempt。任务开始运行后刷新本页即可查看。",
    secondaryAction: { label: "刷新索引", href: "/management/logs" },
  });
}

function renderLogsTree(view: ManagementLogsView): string {
  const header = `<div class="card-h"><h2>任务与 Attempt</h2><span class="sub">项目 → 任务 → Attempt</span><span class="right">${chip("info", `${view.tasks.length} 个任务`)}</span></div>`;
  if (view.tasks.length === 0) {
    return `${header}${renderConsoleState({
      tone: "empty",
      title: "还没有日志任务",
      description: "历史日志索引为空；任务开始写入日志后这里会出现任务与 Attempt。",
    })}`;
  }
  const projects = new Map<string, ManagementLogsView["tasks"]>();
  for (const task of view.tasks) {
    const list = projects.get(task.project) ?? [];
    projects.set(task.project, [...list, task]);
  }
  const nodes = [...projects.entries()].map(([project, tasks]) => `<div class="logs-project">${escapeHtml(project)}</div>
    ${tasks.map((task) => {
    const active = task.taskShortId === view.selected.taskShortId;
    return `<a class="logs-task${active ? " active" : ""}" href="${escapeHtml(logsHref(view, { task: task.taskShortId, attempt: null, offset: null }))}"${active ? ' aria-current="true"' : ""}><span class="mono">${escapeHtml(task.taskShortId)}</span><span class="muted small">${task.lines} 行</span></a>
      ${active
        ? `<div class="logs-attempts">${task.attempts.map((attempt) => {
          const attemptActive = attempt.attempt === view.selected.attempt;
          return `<a class="logs-attempt${attemptActive ? " active" : ""}" href="${escapeHtml(logsHref(view, { task: task.taskShortId, attempt: attempt.attempt, offset: null }))}"${attemptActive ? ' aria-current="true"' : ""}><span class="mono">${escapeHtml(attempt.attempt)}</span><span class="muted small">${attempt.lines} 行</span></a>`;
        }).join("")}</div>`
        : ""}`;
  }).join("")}`).join("");
  return `${header}<div class="logs-tree">${nodes}</div>`;
}

function renderLogsFilterForm(view: ManagementLogsView): string {
  const levels = ["", "debug", "info", "warn", "error"];
  const selected = (value: string) => value === (view.filters.level ?? "") ? " selected" : "";
  return `<form class="log-filter" method="get" action="/management/logs">
      <input type="hidden" name="task" value="${escapeHtml(view.selected.taskShortId ?? "")}">
      <input type="hidden" name="attempt" value="${escapeHtml(view.selected.attempt ?? "")}">
      <label>级别
        <select name="level">
          ${levels.map((level) => `<option value="${level}"${selected(level)}>${level === "" ? "全部" : level}</option>`).join("")}
        </select>
      </label>
      <label>关键字
        <input name="keyword" value="${escapeHtml(view.filters.keyword ?? "")}" maxlength="200" placeholder="包含文本（不区分大小写）">
      </label>
      <label>开始时间（ISO）
        <input name="from" value="${escapeHtml(view.filters.from ?? "")}" placeholder="2026-11-04T09:00:00.000Z">
      </label>
      <label>结束时间（ISO）
        <input name="to" value="${escapeHtml(view.filters.to ?? "")}" placeholder="2026-11-04T10:00:00.000Z">
      </label>
      <div class="actions full-width">
        <button class="btn primary sm" type="submit">应用过滤</button>
        <a class="btn ghost sm" href="/management/logs">清除过滤</a>
        <span class="muted small">按 offset 分页读取；日志正文不写索引。</span>
      </div>
    </form>`;
}

function renderLogsLines(view: ManagementLogsView): string {
  if (view.lines.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "当前过滤条件下没有日志行",
      description: view.eof
        ? "已到已索引日志末尾；可调整级别、时间或关键字后重试。"
        : "下一页还有日志行，可继续翻页或尾随。",
      secondaryAction: { label: "清除过滤", href: "/management/logs" },
    });
  }
  return `<div class="log-view" role="log" aria-label="日志行" tabindex="0">
    ${view.lines.map((line) => `<div class="log-line is-${line.level}">
      <span class="log-seq">#${line.seq}</span>
      <time datetime="${escapeHtml(line.ts)}">${escapeHtml(line.ts)}</time>
      <span class="log-level ${line.level}">${line.level}</span>
      <span class="log-stream">${escapeHtml(line.stream)}</span>
      <span class="log-message">${escapeHtml(line.message)}${line.redacted ? ' <span class="chip mute">已脱敏</span>' : ""}</span>
    </div>`).join("")}
  </div>`;
}

function renderLogsPager(view: ManagementLogsView): string {
  const first = view.offset > 0
    ? `<a class="btn ghost sm" href="${escapeHtml(logsHref(view, { task: view.selected.taskShortId, attempt: view.selected.attempt, offset: 0 }))}">回到第一页</a>`
    : "";
  const next = view.eof
    ? '<button class="btn sm" type="button" disabled aria-disabled="true">已到末尾</button>'
    : `<a class="btn primary sm" href="${escapeHtml(logsHref(view, { task: view.selected.taskShortId, attempt: view.selected.attempt, offset: view.nextOffset }))}">下一页 / 尾随新行</a>`;
  return `<div class="logs-pager">
    <span class="muted small">偏移 ${view.offset} → ${view.nextOffset}${view.eof ? " · 已到已索引日志末尾" : ""}</span>
    <span class="right">${first}${next}</span>
  </div>`;
}

function renderLogsContext(view: ManagementLogsView): string {
  const context = view.context;
  return `<div class="card-h"><h2>上下文</h2><span class="sub">路径 / 大小 / 保留</span></div>
    <dl class="kv">
      <dt>日志路径</dt><dd><code>${escapeHtml(context?.path ?? view.logsRoot ?? "未挂载")}</code></dd>
      <dt>大小</dt><dd>${formatLogBytes(context?.bytes ?? 0)} · ${context?.lines ?? 0} 行</dd>
      <dt>首次写入</dt><dd>${escapeHtml(context?.firstTs ?? "—")}</dd>
      <dt>最近写入</dt><dd>${escapeHtml(context?.lastTs ?? "—")}</dd>
      <dt>保留策略</dt><dd>默认 30 天 / 每项目 20 GB；清理策略模块已实现（HT100144），运行时调度未接入</dd>
      <dt>读取方式</dt><dd>按 offset 流式读取，不整文件载入</dd>
    </dl>
    <div class="divider"></div>
    <p class="muted small">索引只存元数据（id、公司摘要、项目、任务、Attempt、级别、时间、seq、offset、size、path），不含日志正文；正文与敏感值不上报平台。</p>
    <p class="muted small">索引生成时间 ${escapeHtml(view.generatedAt)}</p>`;
}

function logsHref(
  view: ManagementLogsView,
  overrides: { task: string | null; attempt: string | null; offset: number | null },
): string {
  const params = new URLSearchParams();
  const task = overrides.task ?? view.selected.taskShortId;
  const attempt = overrides.attempt ?? view.selected.attempt;
  if (task) params.set("task", task);
  if (attempt) params.set("attempt", attempt);
  if (view.filters.level) params.set("level", view.filters.level);
  if (view.filters.keyword) params.set("keyword", view.filters.keyword);
  if (view.filters.from) params.set("from", view.filters.from);
  if (view.filters.to) params.set("to", view.filters.to);
  if (overrides.offset !== null && overrides.offset > 0) params.set("offset", String(overrides.offset));
  const query = params.toString();
  return query ? `/management/logs?${query}` : "/management/logs";
}

function formatLogBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/* -------------------------------------------------------------------------- */
/* 5. 日志保留与清理（并入日志中心；清理库已实现，运行时调度未接入）             */
/* -------------------------------------------------------------------------- */

/**
 * 清理策略区。它不再是独立导航页：运行时调度没接时单独一页长期空置，
 * 而用户真正需要的是“日志在哪、占多少、怎么清”在同一页里连着看。
 */
function renderLogCleanupSection(input: ManagementConsoleInput): string {
  const view = input.logCleanup;
  if (view === null) {
    return `<div class="card" style="margin-top:14px">
        <div class="card-h"><h2>保留与清理策略</h2><span class="sub">先预演、再执行、留审计</span><span class="right">${chip("danger", "读取失败")}</span></div>
        ${renderConsoleState({
          tone: "error",
          title: "清理状态读取失败",
          description: "无法读取清理策略、预演结果或审计记录；请确认网关状态库可读后刷新本页。",
          secondaryAction: { label: "刷新", href: "/management/logs" },
        })}
      </div>`;
  }
  const policy = view?.policy;
  const summary = view
    ? `<div class="grid g4">
        ${renderKpi("保留天数", String(policy!.retentionDays), "超过即进入候选")}
        ${renderKpi("每项目上限", formatLogBytes(policy!.projectCapacityBytes), "超出按最旧优先清理")}
        ${renderKpi("每任务保留", `${policy!.keepAttemptsPerTask} 次`, "只保留最近 Attempt")}
        ${renderKpi("预演候选", `${view.candidates} 个`, view.candidates > 0 ? `预计释放 ${formatLogBytes(view.plannedBytes)}` : "当前无需清理")}
      </div>
      <div class="health" style="margin-top:10px">
        <span class="chip ${view.withinWindow ? "ok" : "warn"}">清理窗口 · ${escapeHtml(policy!.window.start)}–${escapeHtml(policy!.window.end)} ${view.withinWindow ? "（当前在窗口内）" : "（当前不在窗口内）"}</span>
        <span class="chip">影响任务 ${view.affectedTasks}</span>
        <span class="chip">最旧 ${escapeHtml(view.oldestAt ?? "—")}</span>
        <span class="chip ${policy!.coldArchivePrefix ? "ok" : "mute"}">冷归档 ${policy!.coldArchivePrefix ? "已配置" : "未配置"}</span>
      </div>`
    : "";
  const audit = view?.audit ?? [];
  return `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>保留与清理策略</h2><span class="sub">先预演、再执行、留审计</span><span class="right">${chip(view ? "ok" : "mute", view ? "运行时已接入" : "未读取")}</span></div>
      ${summary}
      ${audit.length > 0
        ? renderTable(["清理批次", "状态", "计划", "已删除", "操作人", "完成时间", "备注"], audit.map((entry) => [
            `<code>${escapeHtml(entry.cleanupId)}</code>`,
            entry.status === "completed" ? chip("ok", "已完成") : entry.status === "partial" ? chip("warn", "部分失败") : chip("info", "预演"),
            formatLogBytes(entry.plannedBytes),
            formatLogBytes(entry.deletedBytes),
            escapeHtml(entry.operator),
            escapeHtml(entry.finishedAt),
            entry.error ? escapeHtml(entry.error) : "—",
          ]))
        : renderConsoleState({
          tone: "empty",
          title: "还没有清理记录",
          description: "策略与预演已接入；执行需在清理窗口内并写入审计，运行中 Attempt 永不进入候选。",
          secondaryAction: { label: "刷新索引", href: "/management/logs" },
        })}
      <p class="muted small">自动定时调度尚未接入：当前策略与预演可读，执行需由运维显式触发；运行中任务的当前 Attempt 不会被删除。</p>
    </div>`;
}

/* -------------------------------------------------------------------------- */
/* 6. 基础镜像与 Agent 包（安装与验签已接入；任务冻结挂载未接入）                 */
/* -------------------------------------------------------------------------- */

/**
 * 执行环境与包：合并原先的「基础镜像与 Agent 包」「插件市场」「Agent 工具链」三页。
 *
 * 三个入口装的东西都落在共享 PVC 的 /data 下，分三页只会让用户不知道去哪找；
 * 这里按「基础镜像 → 平台 Pack → npm 插件 → CLI 工具链」的顺序并列，各自保留原表单。
 */
function renderPackagesPage(input: ManagementConsoleInput): string {
  return `${renderPacksSection(input)}
    ${renderPluginsSection(input)}
    ${renderToolchainsSection(input)}`;
}

function renderPluginsSection(input: ManagementConsoleInput): string {
  const plugins = input.npmPlugins ?? [];
  return `<div class="card">
      <div class="card-h"><h2>Worker 软件插件</h2><span class="sub">npm 包安装到共享 PVC，默认国内加速源</span><span class="right">${chip(plugins.length > 0 ? "ok" : "mute", `${plugins.length} 个已安装`)}</span></div>
      ${plugins.length > 0
        ? renderTable(["插件包", "版本", "来源"], plugins.map((plugin) => [
            `<code>${escapeHtml(plugin.name)}</code>`,
            escapeHtml(plugin.version),
            `<code>${escapeHtml(plugin.registry)}</code>`,
          ]))
        : '<p class="muted">还没有安装软件插件。MinIO/S3、WebDAV 等插件从这里安装到 Worker。</p>'}
      <p class="muted small">插件市场只放用户态软件包（MinIO S3 客户端、WebDAV 客户端、CLI 等），不安装 CSI 驱动。</p>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>安装 npm 插件</h2><span class="sub">默认 registry.npmmirror.com，可切换内网源或自定义来源</span></div>
      <form id="plugin-install-form" class="form-grid">
        <label>包名
          <input name="name" placeholder="minio" pattern="[a-z0-9@/._-]+" required>
        </label>
        <label>版本
          <input name="version" placeholder="8.0.5" required>
        </label>
        <label>npm 源
          <select name="registryPreset" id="plugin-registry-preset">
            <option value="https://registry.npmmirror.com">国内加速（npmmirror）</option>
            <option value="http://internal.example.com:8081/repository/npm-public/">内网 npm</option>
            <option value="custom">自定义来源</option>
          </select>
        </label>
        <label>自定义 URL
          <input name="customRegistry" id="plugin-custom-registry" placeholder="https://registry.example.com/" disabled>
        </label>
        <div class="form-actions"><button class="btn primary sm" type="submit">安装插件</button></div>
        <p id="plugin-install-status" class="small" role="status"></p>
      </form>
    </div>
    <script>${renderPluginInstallScript()}</script>`;
}

function renderPluginInstallScript(): string {
  return `(() => {
    const form = document.getElementById("plugin-install-form");
    const status = document.getElementById("plugin-install-status");
    if (!form || !status) return;
    const preset = document.getElementById("plugin-registry-preset");
    const custom = document.getElementById("plugin-custom-registry");
    preset?.addEventListener("change", () => { if (custom) custom.disabled = preset.value !== "custom"; });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const registryPreset = String(data.get("registryPreset") || "https://registry.npmmirror.com");
      const registry = registryPreset === "custom" ? String(data.get("customRegistry") || "").trim() : registryPreset;
      status.textContent = "正在安装…";
      const response = await fetch("/management/plugins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: String(data.get("name") || "").trim(), version: String(data.get("version") || "").trim(), registry }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) { status.textContent = "安装失败：" + (result.errorCode || response.status); return; }
      status.textContent = "安装成功，正在刷新…";
      window.location.reload();
    });
  })();`;
}

function renderPacksSection(input: ManagementConsoleInput): string {
  const selected = input.settings?.workerImageVersion ?? null;
  const baseImageCard = `<div class="card">
      <div class="card-h"><h2>当前 Worker 基础镜像</h2><span class="sub">镜像只含 OS 基础、运行时、网关客户端、包加载器与日志采集器</span><span class="right">${chip(selected ? "ok" : "mute", selected ? "已选择" : "未选择")}</span></div>
      ${selected ? `<dl class="kv">
        <dt>来源</dt><dd>${escapeHtml(selected.sourceName)}</dd>
        <dt>版本</dt><dd>${escapeHtml(selected.versionTag)}</dd>
        <dt>镜像引用</dt><dd><code>${escapeHtml(selected.imageReference)}</code></dd>
        <dt>Digest</dt><dd><code>${escapeHtml(selected.digest)}</code></dd>
        <dt>使用槽位</dt><dd>${(input.workerSlots ?? []).length} 个槽位快照引用该镜像版本</dd>
      </dl>` : renderConsoleState({
        tone: "empty",
        title: "尚未选择平台 Worker 基础镜像",
        description: "先在「版本与升级」选择不可变镜像版本，Agent / 环境 / 插件包才能按兼容矩阵登记。",
        secondaryAction: { label: "前往版本与升级", href: "/management/versions" },
      })}
    </div>`;
  const installed = input.packs ?? [];
  return `${baseImageCard}
    ${installed.length > 0 ? `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>已安装 Pack</h2><span class="sub">来自共享 PVC 的 /packs 只读扫描；从平台安装会二次校验摘要与签名</span><span class="right">${chip("warn", `${installed.length} 个`)}</span></div>
      <table class="table"><thead><tr><th>类型</th><th>名称</th><th>版本</th><th>入口</th><th>Digest</th></tr></thead><tbody>
        ${installed.map((pack) => `<tr><td>${escapeHtml(pack.kind)}</td><td>${escapeHtml(pack.name)}</td><td>${escapeHtml(pack.version)}</td><td><code>${escapeHtml(pack.entry)}</code></td><td><code>${escapeHtml(pack.digest)}</code></td></tr>`).join("")}
      </tbody></table>
    </div>` : ""}
    <div class="state is-blocked" role="alert" style="margin-top:14px">
      <span class="state-mark" aria-hidden="true">!</span>
      <div class="state-body">
        <p class="state-tone">阻塞</p>
        <p class="state-title">安装与验签已接入，任务冻结引用未接入</p>
        <p class="state-desc">从平台按插件包版本安装会下载归档、校验 digest 并用平台信任根验签，再解压到共享 PVC 的 /packs（HT100141）；任务启动时按冻结的包引用挂载尚未接入，当前${installed.length > 0 ? "已安装的包只用于查看" : "无已安装 Pack"}。</p>
        <div class="state-actions">
          <button class="btn primary" type="button" disabled aria-disabled="true">登记包</button>
          <a class="btn ghost" href="/management">返回总览</a>
        </div>
      </div>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>从平台安装 Pack</h2><span class="sub">按平台插件包版本 ID 下载、验签并解压到共享 PVC</span></div>
      <div class="form-grid">
        <label>插件包版本 ID
          <input id="pack-version-id" placeholder="32 位小写十六进制" autocomplete="off">
        </label>
      </div>
      <div class="actions"><button id="pack-install" type="button">安装 Pack</button><p id="pack-notice" aria-live="polite"></p></div>
    </div>
    <script>${renderPackInstallScript()}</script>
    <div class="two-col" style="margin-top:14px">
      <div class="card">
        <div class="card-h"><h2>已实现（库 + 单测）</h2><span class="sub">manifest、信任根与冻结</span><span class="right">${chip("ok", "已实现")}</span></div>
        <ul class="plan-list">
          <li>manifest v2 解析校验：schemaVersion / kind / name / version / entry / compat / digest / signature。</li>
          <li>签名校验复用平台插件信任根，网关只验签与缓存，不自建本地信任根。</li>
          <li>兼容范围（baseImage semver + contract）不满足直接拒绝登记。</li>
          <li>任务冻结 name@version + digest，运行中不可替换，回滚只改引用。</li>
        </ul>
      </div>
      <div class="card">
        <div class="card-h"><h2>未接入（运行时）</h2><span class="sub">任务冻结挂载</span><span class="right">${chip("warn", "未接运行时")}</span></div>
        <div class="list">
          <div class="item"><span class="icon-sq warn" aria-hidden="true">!</span><div class="grow"><b>任务冻结挂载</b><div class="small muted">任务启动时按 baseImageDigest + 包版本冻结挂载尚未接入；已安装包目前不会自动进入新任务。</div></div></div>
        </div>
      </div>
    </div>
    <p class="foot">基础镜像版本在「版本与升级」切换；Pack 安装后由只读扫描列出，任务冻结挂载接入前不会自动进入新任务。</p>`;
}

/* -------------------------------------------------------------------------- */
/* 7. 版本与升级                                                                */
/* -------------------------------------------------------------------------- */

function renderPackInstallScript(): string {
  return `
    const button = document.querySelector("#pack-install");
    const notice = document.querySelector("#pack-notice");
    if (button) button.addEventListener("click", async () => {
      const packageVersionId = document.querySelector("#pack-version-id").value.trim();
      if (!/^[a-f0-9]{32}$/u.test(packageVersionId)) {
        notice.textContent = "请输入 32 位小写十六进制的插件包版本 ID。";
        return;
      }
      button.disabled = true;
      notice.textContent = "正在下载、验签并安装...";
      const response = await fetch("/management/packs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ packageVersionId }),
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.ok === true) {
        notice.textContent = "安装完成，正在刷新...";
        window.location.reload();
        return;
      }
      notice.textContent = "安装失败：" + (payload?.errorCode ?? response.status);
      button.disabled = false;
    });`;
}

function renderEnvironmentsPage(input: ManagementConsoleInput): string {
  const config = input.environmentConfig;
  return `<div class="card">
      <div class="card-h"><h2>Worker 环境配置</h2><span class="sub">写入共享 PVC 的 /data/env，Worker 启动时注入；密钥请用凭证中心，不要写在这里</span></div>
      <form id="environment-form">
        <label>Maven settings.xml
          <textarea id="env-maven" rows="8" spellcheck="false">${escapeHtml(config?.["maven-settings.xml"] ?? "")}</textarea>
        </label>
        <label>npm .npmrc
          <textarea id="env-npmrc" rows="4" spellcheck="false">${escapeHtml(config?.npmrc ?? "")}</textarea>
        </label>
        <label>pip.conf
          <textarea id="env-pip" rows="4" spellcheck="false">${escapeHtml(config?.["pip.conf"] ?? "")}</textarea>
        </label>
        <label>普通环境变量（KEY=VALUE，每行一个）
          <textarea id="env-worker" rows="4" spellcheck="false">${escapeHtml(config?.["worker.env"] ?? "")}</textarea>
        </label>
        <div class="actions"><button type="submit">保存配置</button><p id="environment-notice" aria-live="polite"></p></div>
      </form>
    </div>
    <script>${renderEnvironmentScript()}</script>`;
}

function renderEnvironmentScript(): string {
  return `
    const form = document.querySelector("#environment-form");
    const notice = document.querySelector("#environment-notice");
    if (form) form.addEventListener("submit", async (event) => {
      event.preventDefault();
      notice.textContent = "正在保存...";
      const response = await fetch("/management/environments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          "maven-settings.xml": document.querySelector("#env-maven").value,
          npmrc: document.querySelector("#env-npmrc").value,
          "pip.conf": document.querySelector("#env-pip").value,
          "worker.env": document.querySelector("#env-worker").value,
        }),
      });
      const payload = await response.json().catch(() => null);
      notice.textContent = response.ok && payload?.ok === true
        ? "已保存；新启动的 Worker 生效。"
        : "保存失败：" + (payload?.errorCode ?? response.status);
    });`;
}

function renderToolchainsSection(input: ManagementConsoleInput): string {
  const tools = input.toolchains ?? [];
  return `<div class="card">
      <div class="card-h"><h2>已安装工具链</h2><span class="sub">来自共享 PVC 的 /data/toolchains；由网关从 npm 安装，任务冻结版本</span><span class="right">${chip(tools.length > 0 ? "ok" : "mute", `${tools.length} 个版本`)}</span></div>
      ${tools.length > 0 ? `<table class="table"><thead><tr><th>工具</th><th>版本</th><th>Registry</th><th>安装时间</th></tr></thead><tbody>
        ${tools.map((tool) => `<tr><td>${escapeHtml(tool.name)}</td><td>${escapeHtml(tool.version)}</td><td><code>${escapeHtml(tool.registry)}</code></td><td>${escapeHtml(tool.installedAt)}</td></tr>`).join("")}
      </tbody></table>` : renderConsoleState({
        tone: "empty",
        title: "还没有安装任何工具版本",
        description: "Codex 等 CLI 由网关从 npm 安装到共享 PVC；不需要平台包上传。",
      })}
    </div>
    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>安装工具版本</h2><span class="sub">精确版本，安装到共享 PVC 后由 Worker 优先加载</span></div>
      <form id="toolchain-form">
        <div class="form-grid">
          <label>工具名
            <input id="toolchain-name" value="@openai/codex" autocomplete="off">
          </label>
          <label>版本
            <input id="toolchain-version" placeholder="例如 0.161.0" autocomplete="off">
          </label>
        </div>
        <div class="actions"><button type="submit">安装</button><p id="toolchain-notice" aria-live="polite"></p></div>
      </form>
    </div>
    <script>${renderToolchainScript()}</script>`;
}

function renderToolchainScript(): string {
  return `
    const form = document.querySelector("#toolchain-form");
    const notice = document.querySelector("#toolchain-notice");
    if (form) form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = document.querySelector("#toolchain-name").value.trim();
      const version = document.querySelector("#toolchain-version").value.trim();
      if (!/^(?:@[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\/)?[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u.test(name) || !/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u.test(version)) {
        notice.textContent = "工具名或版本格式不正确。";
        return;
      }
      notice.textContent = "正在安装，可能需要几分钟...";
      const response = await fetch("/management/toolchains", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, version }),
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.ok === true) {
        notice.textContent = "安装完成，正在刷新...";
        window.location.reload();
        return;
      }
      notice.textContent = "安装失败：" + (payload?.errorCode ?? response.status);
    });`;
}

function renderGatewayUpgradeCard(version: NonNullable<ManagementConsoleInput["gatewayVersion"]>): string {
  return `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>网关自身升级</h2><span class="sub">改自己的 Deployment，使用不可变 Digest</span><span class="right">${chip("info", version.current.version)}</span></div>
      <dl class="kv">
        <dt>当前镜像</dt><dd><code>${escapeHtml(version.current.image)}</code></dd>
        <dt>版本</dt><dd>${escapeHtml(version.current.version)}${version.current.commit ? ` · ${escapeHtml(version.current.commit)}` : ""}</dd>
      </dl>
      <form id="gateway-upgrade-form" class="form-grid">
        <label>目标镜像（repo@sha256:...）
          <input name="targetImage" placeholder="internal.example.com/library/humanthread-local-gateway@sha256:..." required>
        </label>
        <div class="form-actions">
          <button class="btn primary sm" type="submit">升级网关</button>
          <button class="btn sm" type="button" id="gateway-rollback">回滚上一版本</button>
        </div>
        <p id="gateway-upgrade-status" class="small" role="status"></p>
      </form>
      ${version.history.length > 0 ? renderTable(["动作", "从", "到", "状态", "时间"], version.history.map((row) => [
        row.action === "rollback" ? "回滚" : "升级",
        `<code>${escapeHtml(row.fromImage)}</code>`,
        `<code>${escapeHtml(row.toImage)}</code>`,
        row.status === "applied" ? "已应用" : "失败",
        escapeHtml(row.createdAt),
      ])) : '<p class="muted small">暂无升级记录。</p>'}
    </div>
    <script>${renderGatewayUpgradeScript()}</script>`;
}

function renderGatewayUpgradeScript(): string {
  return `(() => {
    const form = document.getElementById("gateway-upgrade-form");
    const status = document.getElementById("gateway-upgrade-status");
    if (!form || !status) return;
    const submit = async (payload) => {
      status.textContent = "正在提交…";
      const response = await fetch("/management/gateway-upgrade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) { status.textContent = "失败：" + (result.errorCode || response.status); return; }
      status.textContent = "已提交，网关 Pod 会滚动重启；恢复后刷新本页。";
    };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submit({ action: "upgrade", targetImage: String(new FormData(form).get("targetImage") || "").trim() });
    });
    document.getElementById("gateway-rollback")?.addEventListener("click", () => {
      if (window.confirm("回滚到上一版本？")) submit({ action: "rollback" });
    });
  })();`;
}

function renderVersionsPage(input: ManagementConsoleInput): string {
  const settings = input.settings;
  const selected = settings?.workerImageVersion ?? null;
  return `<div class="grid g4">
      ${renderKpi("当前 Worker 版本", selected ? `${selected.sourceName} · ${selected.versionTag}` : "未选择", selected ? `镜像 ${shortDigest(selected.digest)}` : "从下方目录选择")}
      ${renderKpi("配置版本", String(settings?.version ?? 0), `来源 ${settings?.source ?? "unconfigured"}`)}
      ${renderKpi("最近保存", settings?.updatedAt ?? "无记录", settings?.restartRequired ? "等待网关重启生效" : "配置已生效")}
      ${renderKpi("网关自身版本", input.gatewayVersion?.current.version ?? "未读取", input.gatewayVersion?.current.commit ? `提交 ${input.gatewayVersion.current.commit}` : "镜像 Digest 不可变")}
    </div>

    <div class="two-col" style="margin-top:14px">
      <div class="card">
        <div class="card-h"><h2>当前基础镜像</h2><span class="sub">按任务冻结，运行中不可替换</span><span class="right">${chip(selected ? "ok" : "mute", selected ? "已选择" : "未选择")}</span></div>
        ${selected ? `<dl class="kv">
          <dt>来源</dt><dd>${escapeHtml(selected.sourceName)}</dd>
          <dt>版本</dt><dd>${escapeHtml(selected.versionTag)}</dd>
          <dt>镜像引用</dt><dd><code>${escapeHtml(selected.imageReference)}</code></dd>
          <dt>Digest</dt><dd><code>${escapeHtml(selected.digest)}</code></dd>
          <dt>版本 ID</dt><dd><code>${escapeHtml(selected.versionId)}</code></dd>
        </dl>` : renderConsoleState({
          tone: "empty",
          title: "尚未选择平台 Worker 版本",
          description: "从下方「Worker 版本维护」选择后保存；切换只影响后续新任务。",
          secondaryAction: { label: "查看可用版本目录", href: "/management/versions#worker-image-form" },
        })}
        <p class="muted">配置版本 ${settings?.version ?? 0} · ${escapeHtml(settings?.source ?? "unconfigured")}${settings?.updatedAt ? ` · 最近保存 ${escapeHtml(settings.updatedAt)}` : ""}</p>
      </div>
      <div class="card">
        <div class="card-h"><h2>网关版本与升级计划</h2><span class="sub">通道、预检、滚动升级与回滚</span><span class="right">${chip("warn", "滚动升级未接入")}</span></div>
        ${renderConsoleState({
          tone: "blocked",
          title: "滚动升级计划未接入",
          description: "网关自身升级已可用（下方「网关自身升级」按不可变 Digest 改自己的 Deployment）；通道、预检、滚动与自动回滚计划尚未接入（HT100145）。",
          primaryAction: { label: "创建升级计划", disabled: true },
        })}
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>Worker 版本维护</h2><span class="sub">平台维护可选择的标准与公司 Worker 目录</span></div>
      <p class="muted">切换只影响后续新任务；忙碌槽位保留领取任务时冻结的版本。历史选择来自网关配置审计，可直接回滚。</p>
      <form id="worker-image-form">
        <label>选择 Worker 版本
          <select id="runtime-worker-image-version" name="workerImageVersionId" required>
            ${selected
              ? `<option value="${escapeHtml(selected.versionId)}" selected>${escapeHtml(`${selected.sourceName} · ${selected.versionTag}`)} · 当前</option>`
              : '<option value="">正在读取可用版本...</option>'}
          </select>
        </label>
        <p id="worker-image-catalog-status" aria-live="polite" class="muted" data-state="loading">加载中：正在读取可用版本…</p>
        <div class="actions">
          <button type="submit" id="worker-image-submit">切换 Worker 版本</button>
          <p id="worker-image-notice" aria-live="polite" class="muted">升级或回滚只影响后续新任务；运行中的任务继续使用原版本。</p>
        </div>
      </form>
      <h3>版本历史与回滚</h3>
      <p class="muted">手动选择历史版本即可回滚；历史记录来自网关配置审计。</p>
      <div id="worker-image-history" class="worker-version-history" aria-live="polite">
        ${selected
          ? `<div class="worker-version-history__row">
              <div><strong>${escapeHtml(`${selected.sourceName} · ${selected.versionTag}`)}</strong><small>${escapeHtml(selected.imageReference)}</small><small>配置版本 ${settings?.version ?? 0} · 当前选择</small></div>
            </div>`
          : '<p class="muted">正在读取历史版本...</p>'}
      </div>
    </div>
    ${input.gatewayVersion ? renderGatewayUpgradeCard(input.gatewayVersion) : ""}
    <p class="foot">运行配置（运行模式、数据根目录、槽位数量、模型别名）在 <a href="/management/workers#settings-form">Worker 中心</a> 修改。</p>
    <script>${renderWorkerImageScript(input)}</script>`;
}

/* -------------------------------------------------------------------------- */
/* 8. 安装引导（已降级为总览区块；八步模型 + 真实就绪探测）                      */
/* -------------------------------------------------------------------------- */

function renderInstallSection(input: ManagementConsoleInput): string {
  const view = input.install;
  if (!view) {
    return `<div class="card">${renderConsoleState({
      tone: "error",
      title: "安装信息暂不可用",
      description: "无法读取安装方式、就绪探测与八步引导状态；请确认网关进程可访问 /ready 后刷新本页。",
      primaryAction: { label: "重新读取", href: "/management/install" },
      secondaryAction: { label: "查看 /ready", href: "/ready" },
    })}</div>
    <p class="foot">安装矩阵与八步模型来自库实现（HT100146）；运行时安装状态未接入时本页只展示真实就绪探测结果。</p>`;
  }
  const statusChip = (status: InstallConsoleView["steps"][number]["status"]) => {
    const tone = status === "passed" ? "ok" : status === "blocked" ? "danger" : status === "pending" ? "warn" : "mute";
    const label = status === "passed" ? "已通过" : status === "blocked" ? "阻塞" : status === "pending" ? "待确认" : "未知";
    return chip(tone, label);
  };
  const passed = view.steps.filter((step) => step.status === "passed").length;
  const checkEntries = Object.entries(view.checks);
  return `<div class="grid g4">
      ${renderKpi("安装方式", view.methodLabel, `来源 ${view.methodSource}`)}
      ${renderKpi("就绪门禁", view.ready ? "已就绪" : view.readinessStatus ?? "未知", view.ready ? "容器 Running 不等于就绪，探针已通过" : "以 /ready 探针结果为准")}
      ${renderKpi("八步引导", `${passed} / ${view.steps.length}`, "仅统计探针可证明的步骤")}
      ${renderKpi("一次性令牌", "标准输入", "仅经 stdin 投递，本页不显示令牌")}
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>八步引导</h2><span class="sub">绑定 → 环境 → 存储 → 挂载 → 容量 → 模型 → 探针 → 就绪</span><span class="right">${chip("info", "只读")}</span></div>
      <div class="list">
        ${view.steps.map((step) => `<div class="item">
          <span class="icon-sq ${step.status === "passed" ? "ok" : step.status === "blocked" ? "warn" : "mute"}" aria-hidden="true">${step.index}</span>
          <div class="grow"><b>${escapeHtml(step.title)}</b> ${statusChip(step.status)}<div class="small muted">${escapeHtml(step.detail)}</div></div>
        </div>`).join("")}
      </div>
    </div>

    <div class="two-col" style="margin-top:14px">
      <div class="card">
        <div class="card-h"><h2>就绪门禁</h2><span class="sub">存储 / Worker / 平台探针</span><span class="right">${chip(view.ready ? "ok" : "warn", view.readinessStatus ?? "未检查")}</span></div>
        <div class="health">
          ${checkEntries.length > 0
            ? checkEntries.map(([name, value]) => `<span class="chip ${value === "passed" ? "ok" : "danger"}">${escapeHtml(name)} · ${escapeHtml(value)}</span>`).join("")
            : '<span class="chip mute">等待 /ready 报告探针结果</span>'}
          <a class="chip info" href="/ready" target="_blank" rel="noreferrer">/ready 详细结果</a>
        </div>
        <p class="muted small">容器 Running / 页面可打开不构成就绪证据；只有真实探针通过才允许接任务。</p>
      </div>
      <div class="card">
        <div class="card-h"><h2>一次性令牌投递</h2><span class="sub">只经 stdin，不落盘、不回显</span><span class="right">${chip("info", "stdin")}</span></div>
        <p>${escapeHtml(view.tokenDelivery.note)}</p>
        <p class="muted small">本页不读取令牌文件、不显示令牌内容，也不提供带令牌的命令示例。安装方式：${escapeHtml(view.methodLabel)}；数据目录 <code>${escapeHtml(view.dataDir)}</code>，日志根目录 <code>${escapeHtml(view.logsDir)}</code>。</p>
      </div>
    </div>
    <p class="foot">环境、存储、挂载、容量与模型步骤按网关真实配置判定；未读取到的状态仍标记“未知”，不冒充完成。本页只读，不提供安装执行按钮。</p>`;
}

/* -------------------------------------------------------------------------- */
/* 9. 存储设置（真实路径/容量只读视图）                                          */
/* -------------------------------------------------------------------------- */

function renderStorageSourcesSection(input: ManagementConsoleInput): string {
  const sourceKind = input.storageSourceKind ?? "pvc";
  return `<div class="card" style="margin-top:14px">
      <div class="card-h"><h2>存储源</h2><span class="sub">先在这里配置，再到项目挂载选择</span><span class="right">${chip((input.storageSources?.length ?? 0) > 0 ? "ok" : "warn", `${input.storageSources?.length ?? 0} 个`)}</span></div>
      <p class="muted small">同一类型可以添加多个（例如多个 PVC、多个 NFS 源）；名称唯一，项目挂载时按名称选择。按“类型”填写对应一组字段，不相关的组留空即可。保存时会按所选类型校验并探测。</p>
      <form id="storage-source-form" class="form-grid">
        <label>名称
          <input name="name" placeholder="worker-data" pattern="[a-z0-9][a-z0-9-]{0,62}" required>
        </label>
        <label>类型
          <select name="kind" id="storage-source-kind" onchange="window.location='/management/storage?sourceKind='+encodeURIComponent(this.value)">
            <option value="pvc"${sourceKind === "pvc" ? " selected" : ""}>PVC</option>
            <option value="nfs"${sourceKind === "nfs" ? " selected" : ""}>NFS</option>
            <option value="webdav"${sourceKind === "webdav" ? " selected" : ""}>WebDAV</option>
            <option value="minio-csi"${sourceKind === "minio-csi" ? " selected" : ""}>MinIO-CSI</option>
          </select>
        </label>
        <fieldset data-kind-group="pvc" class="form-grid"${sourceKind === "pvc" ? "" : " hidden"}><legend>PVC 填写</legend>
          <label>命名空间
            <input name="namespace" placeholder="humanthread-gateway" value="humanthread-gateway">
          </label>
          <label>PVC 名称
            <input name="claim" placeholder="humanthread-worker-data-...">
          </label>
        </fieldset>
        <fieldset data-kind-group="nfs" class="form-grid"${sourceKind === "nfs" ? "" : " hidden"}><legend>NFS 填写</legend>
          <label>NFS 服务器
            <input name="server" placeholder="192.0.2.10">
          </label>
          <label>Export 路径
            <input name="exportPath" placeholder="/data/projects">
          </label>
        </fieldset>
        <fieldset data-kind-group="webdav" class="form-grid"${sourceKind === "webdav" ? "" : " hidden"}><legend>WebDAV 填写（需要 CSI 驱动）</legend>
          <label>WebDAV URL
            <input name="url" placeholder="https://dav.example.com/projects">
          </label>
          <label>用户名
            <input name="username" autocomplete="username" placeholder="WebDAV 用户名">
          </label>
          <label>密码
            <input name="password" type="password" autocomplete="new-password" placeholder="WebDAV 密码">
          </label>

          <label>volumeHandle
            <input name="volumeHandle" placeholder="webdav-projects">
          </label>
        </fieldset>
        <fieldset data-kind-group="minio-csi" class="form-grid"${sourceKind === "minio-csi" ? "" : " hidden"}><legend>MinIO-CSI 填写（需要 CSI 驱动）</legend>
          <label>MinIO Endpoint
            <input name="endpoint" placeholder="https://minio.example.com">
          </label>
          <label>Bucket
            <input name="bucket" placeholder="projects">
          </label>
          <label>Access Key
            <input name="accessKey" autocomplete="off" placeholder="MinIO Access Key">
          </label>
          <label>Secret Key
            <input name="secretKey" type="password" autocomplete="new-password" placeholder="MinIO Secret Key">
          </label>
        </fieldset>
        <div class="form-actions"><button class="btn primary sm" type="submit">测试并保存</button></div>
      </form>
      <p class="muted small">保存前会实际探测：PVC 查 <code>Bound</code>，NFS 连 2049，WebDAV 发 PROPFIND，MinIO 查健康接口；探测失败不会保存。</p>
      <div id="storage-source-status" class="small" role="status"></div>
      ${(input.storageSources?.length ?? 0) > 0
        ? renderTable(["名称", "类型", "源", "操作"], (input.storageSources ?? []).map((source) => [
            escapeHtml(source.name),
            escapeHtml(source.kind),
            `<code>${escapeHtml(source.endpoint)}</code>`,
            `<button class="btn sm" type="button" data-storage-source-delete="${escapeHtml(source.sourceId)}">删除</button>`,
          ]))
        : '<p class="muted small">还没有存储源。先添加一个 PVC/NFS/WebDAV/MinIO 源，项目挂载页才能选择。</p>'}
    </div>

`;
}

function renderStoragePage(input: ManagementConsoleInput): string {
  const view = input.storage;
  if (!view) {
    return `<div class="card">${renderConsoleState({
      tone: "error",
      title: "存储信息暂不可用",
      description: "无法读取数据目录、状态库文件或磁盘容量；请检查网关进程权限后刷新本页。",
      primaryAction: { label: "重新读取", href: "/management/storage" },
      secondaryAction: { label: "查看就绪检查", href: "/ready" },
    })}</div>
    ${renderStorageSourcesSection(input)}
    <p class="foot">存储路径观测暂不可用，但存储源配置仍可在此维护。</p>`;
  }
  const database = view.gatewayDatabase;
  const disk = view.disk;
  const wal = database.walSizeBytes === null ? "未发现 WAL 文件" : formatLogBytes(database.walSizeBytes);
  return `<div class="grid g4">
      ${renderKpi("数据目录", view.dataDir, "网关 SQLite 与本地状态根目录")}
      ${renderKpi("状态库", database.sizeBytes === null ? "读取失败" : formatLogBytes(database.sizeBytes), database.errorCode ?? `${wal} · ${database.journalMode ?? "journal 未知"}`)}
      ${renderKpi("磁盘可用", disk ? formatLogBytes(disk.availableBytes) : "读取失败", disk ? `总容量 ${formatLogBytes(disk.totalBytes)}` : (view.diskErrorCode ?? "statfs 不可用"))}
      ${renderKpi("共享卷 / 锁", view.sharedStatePath ? "已配置" : "未配置", view.sharedStatePath ?? "单机模式（无共享卷）")}
    </div>

    ${renderStorageSourcesSection(input)}
    <div class="two-col" style="margin-top:14px">
      <div class="card">
        <div class="card-h"><h2>状态库文件</h2><span class="sub">SQLite + WAL + shared memory</span><span class="right">${chip(database.errorCode ? "danger" : "ok", database.errorCode ?? "可读")}</span></div>
        ${renderTable(["文件", "路径", "大小"], [
          ["gateway.db", `<code>${escapeHtml(database.path)}</code>`, database.sizeBytes === null ? "读取失败" : formatLogBytes(database.sizeBytes)],
          ["WAL", `<code>${escapeHtml(`${database.path}-wal`)}</code>`, database.walSizeBytes === null ? "不存在" : formatLogBytes(database.walSizeBytes)],
          ["SHM", `<code>${escapeHtml(`${database.path}-shm`)}</code>`, database.shmSizeBytes === null ? "不存在" : formatLogBytes(database.shmSizeBytes)],
        ])}
        <p class="muted small">journal_mode：${escapeHtml(database.journalMode ?? "未读取")}。WAL 与 SHM 在 checkpoint / 关闭后可能不存在，缺失不代表异常。</p>
      </div>
      <div class="card">
        <div class="card-h"><h2>磁盘与共享卷</h2><span class="sub">statfs 与 HA 路径</span><span class="right">${chip(disk ? "ok" : "warn", disk ? "已读取" : "不可用")}</span></div>
        <dl class="kv">
          <dt>数据目录</dt><dd><code>${escapeHtml(view.dataDir)}</code></dd>
          <dt>磁盘可用</dt><dd>${disk ? formatLogBytes(disk.availableBytes) : "读取失败"}</dd>
          <dt>磁盘总容量</dt><dd>${disk ? formatLogBytes(disk.totalBytes) : (view.diskErrorCode ?? "未知")}</dd>
          <dt>共享状态卷</dt><dd>${view.sharedStatePath ? `<code>${escapeHtml(view.sharedStatePath)}</code>` : "未配置（单机模式）"}</dd>
          <dt>共享卷 WAL</dt><dd>${view.sharedStateWalPath ? `<code>${escapeHtml(view.sharedStateWalPath)}</code>` : "未配置"}</dd>
          <dt>Redis（HA 租约）</dt><dd>${view.redisConfigured ? "已配置（不显示连接串）" : "未配置"}</dd>
        </dl>
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-h"><h2>日志根目录与 spool</h2><span class="sub">只读路径</span><span class="right">${chip("info", "只读")}</span></div>
      <dl class="kv">
        <dt>日志根目录</dt><dd><code>${escapeHtml(view.logsDir)}</code></dd>
        <dt>日志 spool</dt><dd>${view.spoolDir ? `<code>${escapeHtml(view.spoolDir)}</code>` : "未配置（运行时日志 spool 未接入）"}</dd>
        <dt>索引正文</dt><dd>索引只存元数据；日志正文不写索引、不上报平台。</dd>
      </dl>
      <p class="muted small">生成时间 ${escapeHtml(view.generatedAt)}。路径与容量是只读观测值；运行与存储配置在下方表单修改。</p>
    </div>

    <p class="foot">运行模式、数据根目录、命名空间、数据 PVC、ImagePullSecret 与槽位数量统一在 <a href="/management/workers#settings-form">Worker 中心</a> 修改，避免两处写同一份配置。项目挂载点清单见 <a href="/management/mounts">项目挂载</a>。</p>
    <script>${renderStorageSourceScript()}</script>`;
}

function renderStorageSourceScript(): string {
  return `(() => {
    const form = document.getElementById("storage-source-form");
    const status = document.getElementById("storage-source-status");
    if (!form || !status) return;
    const sourceSelect = document.getElementById("mount-source-select");
    const backendSelect = form.querySelector("select[name=backend]");
    sourceSelect?.addEventListener("change", () => {
      const option = sourceSelect.selectedOptions[0];
      const kind = option?.getAttribute("data-kind");
      if (kind && backendSelect) backendSelect.value = kind;
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const kind = String(data.get("kind") || "pvc");
      const options = {};
      for (const key of ["namespace", "claim", "server", "exportPath", "url", "endpoint", "bucket", "username", "password", "accessKey", "secretKey"]) {
        const value = String(data.get(key) || "").trim();
        if (value) options[key] = value;
      }
      const endpoint = kind === "pvc" ? String(options.claim || "")
        : kind === "nfs" ? String(options.server || "")
          : String(options.url || options.endpoint || "");
      const payload = { action: "create", name: String(data.get("name") || "").trim(), kind, endpoint, options };
      status.textContent = "正在保存…";
      const response = await fetch("/management/storage-sources", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) { status.textContent = "保存失败：" + (result.errorCode || response.status); return; }
      window.location.reload();
    });
    for (const button of document.querySelectorAll("[data-storage-source-delete]")) {
      button.addEventListener("click", async () => {
        if (!window.confirm("删除该存储源？")) return;
        const response = await fetch("/management/storage-sources", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", sourceId: button.getAttribute("data-storage-source-delete") }) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) { status.textContent = "删除失败：" + (result.errorCode || response.status); return; }
        window.location.reload();
      });
    }
  })();`;
}

/* -------------------------------------------------------------------------- */
/* 10. 凭证中心                                                                 */
/* -------------------------------------------------------------------------- */

function renderCredentialsPage(input: ManagementConsoleInput): string {
  const credentials = input.credentials ?? { projects: [], selectedProjectId: null, credentials: [], audit: [] };
  const credentialProject = credentials.projects.find((project) => project.projectId === credentials.selectedProjectId);
  return `<div class="card" id="credentials-panel">
      <div class="card-h"><h2>凭证中心</h2><span class="sub">只在本执行网关加密保存</span><span class="right">${chip(credentialProject ? "ok" : "mute", credentialProject ? "已选择项目" : "未绑定项目")}</span></div>
      <p class="muted">Git、数据库、MCP、许可证和通用环境变量只在本执行网关加密保存。Worker 领取权限按任务绑定，页面只展示脱敏元数据。</p>
      <div class="site-toolbar">
        <label>项目作用域
          <select id="credential-project" ${credentials.projects.length === 0 ? 'aria-disabled="true" disabled' : ""}>
            ${credentials.projects.length === 0
              ? '<option value="">尚未绑定可配置项目</option>'
              : credentials.projects.map((project) => `<option value="${escapeHtml(project.projectId)}" ${project.projectId === credentials.selectedProjectId ? "selected" : ""}>${escapeHtml(project.name)} · ${project.credentialCount} 项${project.missingCredentialCount > 0 ? ` · ${project.missingCredentialCount} 项待补充` : ""}</option>`).join("")}
          </select>
        </label>
      </div>
      ${credentialProject
        ? renderCredentialsTable(credentials.credentials) + renderCredentialAuditTable(credentials.audit ?? [])
        : renderConsoleState({
          tone: "empty",
          title: "尚未绑定可配置项目",
          description: "请先完成项目执行网关绑定，再维护项目环境凭证。",
          secondaryAction: { label: "返回总览", href: "/management" },
        })}
      ${credentialProject
        ? `<form id="credential-form" class="site-form" hidden>
            <div class="form-grid">
              <label>凭证变量名<input id="credential-name" required maxlength="191" pattern="[A-Z_][A-Z0-9_]*" placeholder="DB_PASSWORD" autocomplete="off"></label>
              <label>用途<select id="credential-purpose"><option value="database">数据库</option><option value="git">Git</option><option value="license">许可证</option><option value="mcp">MCP</option><option value="other">通用环境变量</option></select></label>
              <label>凭证值<input id="credential-value" type="password" required autocomplete="new-password"></label>
            </div>
            <div class="actions"><button type="submit">保存凭证</button><button type="button" id="credential-cancel">取消</button></div>
          </form>`
        : ""}
      <p id="credential-notice" aria-live="polite" class="muted"></p>
    </div>
    <p class="foot">凭证值不会写入页面、平台或任务证据；轮换后旧版本立即失效，撤销后 Worker 无法再领取该凭证。</p>
    <script>${renderCredentialScript()}</script>`;
}

/* -------------------------------------------------------------------------- */
/* 11. 模型站点                                                                 */
/* -------------------------------------------------------------------------- */

function renderModelSitesPage(input: ManagementConsoleInput): string {
  const modelSites = input.modelSites ?? { projects: [], selectedProjectId: null, sites: [] };
  const selectedProject = modelSites.projects.find((project) => project.projectId === modelSites.selectedProjectId);
  return `<div class="card" id="model-sites-panel">
      <div class="card-h"><h2>模型站点</h2><span class="sub">模型站点与上游密钥只保存在本执行网关</span><span class="right">${chip(selectedProject ? "ok" : "mute", selectedProject ? `${modelSites.sites.length} 个站点` : "未绑定项目")}</span></div>
      <p class="muted">模型站点和上游密钥只保存在本执行网关。凭证值不会回显到页面、平台或任务证据。</p>
      <div class="site-toolbar">
        <label>项目作用域
          <select id="model-site-project" ${modelSites.projects.length === 0 ? 'aria-disabled="true" disabled' : ""}>
            ${modelSites.projects.length === 0
              ? '<option value="">尚未绑定本项目</option>'
              : modelSites.projects.map((project) => `<option value="${escapeHtml(project.projectId)}" ${project.projectId === modelSites.selectedProjectId ? "selected" : ""}>${escapeHtml(project.name)} · ${project.siteCount} 个站点</option>`).join("")}
          </select>
        </label>
      </div>
      ${selectedProject
        ? `<div class="site-toolbar">
            <label>搜索<input id="model-site-search" placeholder="站点名或模型名"></label>
            <label>Provider
              <select id="model-site-provider-filter">
                <option value="">全部</option>
                ${[...new Set(modelSites.sites.map((site) => site.provider))].sort().map((provider) => `<option value="${escapeHtml(provider)}">${escapeHtml(provider)}</option>`).join("")}
              </select>
            </label>
          </div>${renderModelSitesTable(modelSites.sites)}<script>${renderModelSiteFilterScript()}</script>`
        : renderConsoleState({
          tone: "empty",
          title: "当前网关尚未绑定可配置项目",
          description: "请先在项目设置中完成“项目执行网关绑定”，再回到这里维护模型站点。",
          secondaryAction: { label: "返回总览", href: "/management" },
        })}
      ${selectedProject
        ? `<form id="model-site-form" class="site-form" hidden>
            <div class="form-grid">
              <label>站点名称<input id="model-site-name" required maxlength="191"></label>
              <label>Provider<input id="model-site-provider" required maxlength="64" placeholder="openai"></label>
              <label>协议<select id="model-site-protocol"><option value="openai_responses">OpenAI Responses</option><option value="anthropic_messages">Anthropic Messages</option></select></label>
              <label>上游地址<input id="model-site-endpoint" type="url" required placeholder="https://provider.internal/v1/"></label>
              <label class="full-width">模型清单（每行：模型 ID | 显示名称）
                <textarea id="model-site-models" required rows="5" placeholder="gpt-5.2 | GPT 5.2"></textarea>
                <span class="site-discover-row"><button type="button" id="model-site-discover">自动拉取模型</button><span class="muted">按上游地址、协议与密钥自动填充，仍可手动编辑；编辑时优先使用已保存凭据</span></span>
              </label>
              <label>凭证变量名<input id="model-site-credential-name" required value="MODEL_API_KEY"></label>
              <label>上游访问密钥<input id="model-site-secret" type="password" required autocomplete="new-password"><span id="model-site-secret-hint" class="muted"></span></label>
            </div>
            <div class="form-grid">
              <label>超时（毫秒）<input id="model-site-timeout" type="number" min="100" max="600000" required value="60000"></label>
              <label>最大重试<input id="model-site-retries" type="number" min="0" max="10" required value="2"></label>
              <label>最大并发<input id="model-site-concurrency" type="number" min="1" max="10000" required value="8"></label>
              <label>优先级<input id="model-site-priority" type="number" min="0" required value="10"></label>
            </div>
            <div class="actions"><button type="submit" id="model-site-submit">保存模型站点</button><button type="button" id="model-site-cancel">取消</button></div>
          </form>`
        : ""}
      <p id="model-site-notice" aria-live="polite" class="muted"></p>
    </div>
    <p class="foot">模型站点保存后路由立即刷新；上游密钥不会回显，轮换需要重新输入。</p>
    <script>${renderModelSitesScript()}</script>`;
}

/* -------------------------------------------------------------------------- */
/* 渲染工具                                                                    */
/* -------------------------------------------------------------------------- */

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function chip(tone: "ok" | "warn" | "danger" | "info" | "mute", label: string): string {
  return `<span class="chip ${tone}">${escapeHtml(label)}</span>`;
}

function renderKpi(label: string, value: string, note: string): string {
  return `<div class="card kpi"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div><div class="note">${escapeHtml(note)}</div></div>`;
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return `<div class="table-scroll table-wrap"><table>
      <thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>`;
}

function renderStateChip(state: string): string {
  const normalized = state.toLowerCase();
  const tone = /run|active|execut|deliver|succeed|complete/iu.test(normalized) ? "ok"
    : /block|fail|error|cancel|reject/iu.test(normalized) ? "danger"
      : /queue|wait|pending|pause|hold/iu.test(normalized) ? "warn"
        : /idle|draft|create|offline/iu.test(normalized) ? "mute" : "info";
  return `<span class="chip ${tone}">${escapeHtml(state)}</span>`;
}

function checksPassed(checks: Record<string, string>): number {
  return Object.values(checks).filter((value) => value === "passed").length;
}

function shortVersionId(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

function shortDigest(value: string): string {
  const match = /^(sha256:)?([a-f0-9]{8})[a-f0-9]*([a-f0-9]{4})$/iu.exec(value);
  return match ? `${match[1] ?? ""}${match[2]}…${match[3]}` : value;
}

/* -------------------------------------------------------------------------- */
/* 表格：凭证与模型站点（沿用原单页行内数据属性与内联 JS 约定）                    */
/* -------------------------------------------------------------------------- */

function renderModelSiteFilterScript(): string {
  return `(() => {
    const search = document.getElementById("model-site-search");
    const provider = document.getElementById("model-site-provider-filter");
    if (!search || !provider) return;
    const rows = [...document.querySelectorAll("tr[data-model-site]")];
    const apply = () => {
      const query = search.value.trim().toLowerCase();
      const selected = provider.value;
      for (const row of rows) {
        const text = (row.textContent || "").toLowerCase();
        const matchQuery = !query || text.includes(query);
        const matchProvider = !selected || row.getAttribute("data-provider") === selected;
        row.hidden = !(matchQuery && matchProvider);
      }
    };
    search.addEventListener("input", apply);
    provider.addEventListener("change", apply);
  })();`;
}

function renderModelSitesTable(sites: readonly ManagementModelSiteView[]): string {
  if (sites.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "还没有模型站点",
      description: "新增站点后，模型路由和上游鉴权会立即由本执行网关管理。",
    });
  }
  return `<div class="table-scroll"><table>
    <thead><tr><th scope="col">站点</th><th scope="col">协议</th><th scope="col">模型</th><th scope="col">凭据</th><th scope="col">健康</th><th scope="col">维护</th></tr></thead>
    <tbody>${sites.map((site) => `<tr data-model-site="${escapeHtml(site.siteId)}" data-site-name="${escapeHtml(site.name)}" data-provider="${escapeHtml(site.provider)}" data-protocol="${escapeHtml(site.protocol)}" data-endpoint="${escapeHtml(site.endpointHost)}" data-models="${escapeHtml(site.models.map((model) => `${model.model} | ${model.displayName}`).join("\\n"))}" data-timeout="${site.timeoutMs}" data-retries="${site.maxRetries}" data-concurrency="${site.maxConcurrency}" data-priority="${site.priority}">
      <td><strong>${escapeHtml(site.name)}</strong><br><span class="muted">${escapeHtml(site.endpointHost)}</span></td>
      <td>${escapeHtml(site.provider)}<br><span class="muted">${escapeHtml(site.protocol)}</span></td>
      <td><details class="model-models"><summary>${site.models.length} 个模型</summary><p>${site.models.map((model) => escapeHtml(model.displayName)).join("、")}</p></details><span class="muted small">${site.routeCount} 条路由</span></td>
      <td>${site.credentialVersion === 0 ? "未配置" : `凭据版本 ${site.credentialVersion}`}</td>
      <td><span class="health-${escapeHtml(site.health)}">${escapeHtml(modelSiteHealthLabel(site.health))}</span>${site.latestProbe ? `<br><span class="muted">${site.latestProbe.latencyMs} ms</span>` : ""}</td>
      <td><div class="site-row-actions"><button type="button" data-site-action="edit" data-site-id="${escapeHtml(site.siteId)}" data-revision="${site.revision}">编辑</button><button type="button" data-site-action="probe" data-site-id="${escapeHtml(site.siteId)}" data-revision="${site.revision}">探测</button><button type="button" data-site-action="rotate" data-site-id="${escapeHtml(site.siteId)}" data-revision="${site.revision}">轮换密钥</button><button type="button" data-site-action="${site.status === "enabled" ? "disable" : "enable"}" data-site-id="${escapeHtml(site.siteId)}" data-revision="${site.revision}">${site.status === "enabled" ? "停用" : "启用"}</button><button type="button" data-site-action="delete" data-site-id="${escapeHtml(site.siteId)}" data-revision="${site.revision}">删除</button></div></td>
    </tr><tr><td colspan="6"><details><summary>站点审计</summary>${site.audit.length === 0 ? '<p class="muted">暂无站点操作记录。</p>' : `<ul>${site.audit.map((entry) => `<li>${escapeHtml(modelSiteAuditLabel(entry.action))} · 配置版本 ${entry.configVersion} · ${escapeHtml(entry.occurredAt)}</li>`).join("")}</ul>`}</details></td></tr>`).join("")}</tbody>
  </table></div>`;
}

function modelSiteHealthLabel(health: ManagementModelSiteView["health"]): string {
  return health === "healthy" ? "健康" : health === "degraded" ? "降级" : health === "unavailable" ? "不可用" : "未探测";
}

function modelSiteAuditLabel(action: ManagementModelSiteView["audit"][number]["action"]): string {
  return action === "created" ? "已创建"
    : action === "updated" ? "已更新"
      : action === "rotated" ? "已轮换密钥"
        : action === "enabled" ? "已启用"
          : action === "disabled" ? "已停用"
            : action === "deleted" ? "已删除"
              : action === "probe_succeeded" ? "探测成功" : "探测失败";
}

function renderCredentialsTable(credentials: readonly ManagementCredentialView[]): string {
  if (credentials.length === 0) {
    return renderConsoleState({
      tone: "empty",
      title: "还没有项目凭证",
      description: "新增后，凭证值只写入本地网关，页面不会回显。",
    });
  }
  return `<div class="table-scroll"><table>
    <thead><tr><th scope="col">变量名</th><th scope="col">用途</th><th scope="col">执行端</th><th scope="col">来源</th><th scope="col">版本</th><th scope="col">状态</th><th scope="col">作用域指纹</th><th scope="col">最近使用</th><th scope="col">影响任务</th><th scope="col">更新时间</th><th scope="col">维护</th></tr></thead>
    <tbody>${credentials.map((credential) => `<tr data-credential="${escapeHtml(credential.name)}">
      <td><strong>${escapeHtml(credential.name)}</strong></td>
      <td><span class="credential-purpose">${escapeHtml(credentialPurposeLabel(credential.purpose))}</span></td>
      <td>${credential.executionTargets.map((target) => escapeHtml(executionTargetLabel(target))).join("、")}</td>
      <td>${escapeHtml(credentialSourceLabel(credential.sourceType))}<br><span class="muted">${escapeHtml(credential.reference)}</span></td>
      <td>${credential.version === null ? "未配置" : `版本 ${credential.version}`}<br><span class="muted">需求 r${credential.revision}</span></td>
      <td><span class="credential-status-${escapeHtml(credential.status)}">${escapeHtml(credentialStatusLabel(credential.status))}</span></td>
      <td><code class="muted" title="作用域 HMAC 指纹（不可逆推明文）">${escapeHtml(credential.scopeRef.slice(0, 12))}…</code></td>
      <td>${credential.lastUsedAt ? escapeHtml(credential.lastUsedAt) : "从未使用"}</td>
      <td>${credential.activeTaskCount > 0 ? `${credential.activeTaskCount} 个执行中任务` : "无"}</td>
      <td>${credential.updatedAt ? escapeHtml(credential.updatedAt) : "未配置"}</td>
      <td><div class="site-row-actions">${credential.status === "configured" ? `<button type="button" data-credential-action="rotate" data-credential-name="${escapeHtml(credential.name)}" data-purpose="${escapeHtml(credential.purpose)}" data-version="${credential.version}">轮换</button><button type="button" data-credential-action="revoke" data-credential-name="${escapeHtml(credential.name)}" data-purpose="${escapeHtml(credential.purpose)}" data-version="${credential.version}">撤销</button>` : credential.status === "rotation_required" ? `<button type="button" data-credential-action="create" data-credential-name="${escapeHtml(credential.name)}" data-purpose="${escapeHtml(credential.purpose)}">更新</button>` : `<button type="button" data-credential-action="create" data-credential-name="${escapeHtml(credential.name)}" data-purpose="${escapeHtml(credential.purpose)}">${credential.status === "missing" ? "录入" : "重新录入"}</button>`}<button type="button" data-credential-action="delete" data-credential-name="${escapeHtml(credential.name)}" data-purpose="${escapeHtml(credential.purpose)}">删除</button></div></td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function renderCredentialAuditTable(audit: ManagementCredentialsView["audit"]): string {
  if (audit.length === 0) return '<p class="muted">空态：暂无凭证操作审计。</p>';
  return `<h3>最近凭证操作审计</h3>
  <div class="table-scroll"><table>
    <thead><tr><th scope="col">时间</th><th scope="col">变量名</th><th scope="col">动作</th><th scope="col">用途</th><th scope="col">版本</th><th scope="col">结果</th><th scope="col">主体</th><th scope="col">任务</th></tr></thead>
    <tbody>${audit.map((entry) => `<tr>
      <td>${escapeHtml(entry.occurredAt)}</td>
      <td><code>${escapeHtml(entry.name)}</code></td>
      <td>${escapeHtml(credentialAuditActionLabel(entry.action))}</td>
      <td>${escapeHtml(credentialPurposeLabel(entry.purpose))}</td>
      <td>${entry.version === null ? "—" : `v${entry.version}`}</td>
      <td>${escapeHtml(credentialAuditResultLabel(entry.result))}</td>
      <td><code class="muted" title="操作主体摘要">${escapeHtml((entry.actorDigest ?? "—").slice(0, 8))}…</code></td>
      <td><code class="muted" title="关联任务摘要">${escapeHtml((entry.taskDigest ?? "—").slice(0, 8))}…</code></td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function credentialAuditActionLabel(action: ManagementCredentialsView["audit"][number]["action"]): string {
  return action === "created" ? "新增" : action === "rotated" ? "轮换"
    : action === "revoked" ? "撤销" : action === "deleted" ? "删除"
      : action === "granted" ? "发放预约" : action === "denied" ? "拒绝申请" : "代理使用";
}

function credentialAuditResultLabel(result: ManagementCredentialsView["audit"][number]["result"]): string {
  return result === "succeeded" ? "成功" : result === "denied" ? "拒绝" : "失败";
}

function credentialStatusLabel(status: ManagementCredentialView["status"]): string {
  return status === "configured" ? "已配置" : status === "missing" ? "缺失" : status === "rotation_required" ? "待轮换" : "已撤销";
}

function executionTargetLabel(target: ManagementCredentialView["executionTargets"][number]): string {
  return target === "worker" ? "Worker" : "本地 Agent";
}

function credentialSourceLabel(source: ManagementCredentialView["sourceType"]): string {
  return source === "humanthread" ? "网关托管" : source === "nacos" ? "Nacos" : source === "project_file" ? "项目文件" : "进程环境";
}

function credentialPurposeLabel(purpose: ManagementCredentialView["purpose"]): string {
  return purpose === "database" ? "数据库" : purpose === "git" ? "Git" : purpose === "license" ? "许可证" : purpose === "mcp" ? "MCP" : "通用";
}

/* -------------------------------------------------------------------------- */
/* 内联脚本：运行配置（Worker 中心）                                             */
/* -------------------------------------------------------------------------- */

function renderRuntimeSettingsScript(input: ManagementConsoleInput): string {
  const runtime = input.settings?.workerRuntime ?? null;
  const selectedWorkerImage = input.settings?.workerImageVersion ?? null;
  return `
    const form = document.querySelector("#settings-form");
    const notice = document.querySelector("#notice");
    const restartButton = document.querySelector("#gateway-restart-button");
    if (form) form.addEventListener("submit", async (event) => {
      event.preventDefault();
      notice.textContent = "正在保存...";
      const kind = document.querySelector("#runtime-kind").value;
      const endpoint = document.querySelector("#runtime-endpoint").value.trim();
      const dataRoot = document.querySelector("#runtime-data-root").value.trim();
      const image = ${JSON.stringify(selectedWorkerImage?.imageReference ?? runtime?.image ?? "")};
      let selectedVersionId = document.querySelector("#worker-image-version-id")?.value ?? "";
      let expectedVersion = ${input.settings?.version ?? 0};
      try {
        const currentResponse = await fetch("/management/settings", { cache: "no-store" });
        const current = await currentResponse.json();
        expectedVersion = Number(current?.settings?.version ?? expectedVersion);
        selectedVersionId = selectedVersionId || String(current?.settings?.workerImageVersion?.versionId ?? "");
      } catch {
        // Fall back to the server-rendered version; the PUT will return a conflict if stale.
      }
      if (!image) {
        notice.textContent = "请先选择平台 Worker 版本。";
        return;
      }
      if (!selectedVersionId) {
        notice.textContent = "请先选择平台 Worker 版本。";
        return;
      }
      const workerRuntime = kind === "kubernetes" ? {
        kind, image, dataRoot,
        namespace: document.querySelector("#runtime-namespace").value.trim(),
        dataClaim: document.querySelector("#runtime-data-claim").value.trim(),
        imagePullSecret: document.querySelector("#runtime-pull-secret").value.trim() || null,
        gatewayEndpoint: endpoint,
      } : {
        kind, image, dataRoot,
        dataVolume: document.querySelector("#runtime-data-volume").value.trim(),
        gatewayEndpoint: endpoint,
      };
      const response = await fetch("/management/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion,
          workerRuntime,
          workerImageVersionId: selectedVersionId,
          modelAliases: document.querySelector("#model-aliases").value.split(",").map((value) => value.trim()).filter(Boolean),
          residentSlots: Number(document.querySelector("#resident-slots").value),
          elasticLimit: Number(document.querySelector("#elastic-limit").value),
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        notice.textContent = payload?.errorCode === "management_authentication_required" ? "请从平台“打开网关”重新进入" : (payload?.message || "配置保存失败");
        return;
      }
      notice.textContent = "配置已保存，需要重启网关后生效。";
      if (restartButton) {
        restartButton.hidden = false;
        restartButton.onclick = async () => {
          restartButton.disabled = true;
          notice.textContent = "正在重启网关，请稍候刷新页面…";
          try {
            const response = await fetch("/management/restart", { method: "POST" });
            if (!response.ok) throw new Error("restart_failed");
          } catch {
            notice.textContent = "自动重启失败，请执行：kubectl -n " + ${JSON.stringify(process.env.POD_NAMESPACE?.trim() || "humanthread-gateway")} + " rollout restart deployment/humanthread-local-gateway";
          }
        };
      }
    });
  `;
}

/* -------------------------------------------------------------------------- */
/* 内联脚本：Worker 版本目录与回滚（版本与升级）                                  */
/* -------------------------------------------------------------------------- */

function renderWorkerImageScript(input: ManagementConsoleInput): string {
  return `
    const workerImageForm = document.querySelector("#worker-image-form");
    const workerImageSelect = document.querySelector("#runtime-worker-image-version");
    const workerImageNotice = document.querySelector("#worker-image-notice");
    const workerImageCatalogStatus = document.querySelector("#worker-image-catalog-status");
    const workerImageHistory = document.querySelector("#worker-image-history");
    let workerSettingsVersion = ${input.settings?.version ?? 0};
    async function loadWorkerImageCatalog() {
      if (!workerImageForm || !workerImageSelect) return;
      try {
        const response = await fetch("/management/settings", { cache: "no-store" });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error("catalog_unavailable");
        workerSettingsVersion = Number(payload?.settings?.version ?? workerSettingsVersion);
        const selectedVersionId = payload?.settings?.workerImageVersion?.versionId ?? "";
        const options = [];
        for (const source of Array.isArray(payload?.workerImages) ? payload.workerImages : []) {
          for (const version of Array.isArray(source.versions) ? source.versions : []) {
            options.push({
              value: version.id,
              label: source.name + " · " + version.tag + (version.id === selectedVersionId ? " · 当前" : ""),
            });
          }
        }
        workerImageSelect.replaceChildren(...options.map((option) => {
          const element = document.createElement("option");
          element.value = option.value;
          element.textContent = option.label;
          element.selected = option.value === selectedVersionId;
          return element;
        }));
        workerImageSelect.disabled = options.length === 0;
        workerImageCatalogStatus.textContent = payload?.workerImageCatalogError
          ? "错误：可用版本暂时无法读取（" + payload.workerImageCatalogError + "），请稍后重试。"
          : options.length === 0 ? "空态：平台尚未发布可选择的 Worker 版本。" : "共 " + options.length + " 个可选版本。";
        renderWorkerImageHistory(payload?.workerImageHistory, selectedVersionId);
      } catch {
        workerImageCatalogStatus.textContent = "错误：可用版本暂时无法读取，请稍后重试。";
      }
    }
    function renderWorkerImageHistory(history, selectedVersionId) {
      if (!workerImageHistory) return;
      const entries = Array.isArray(history) ? history : [];
      if (entries.length === 0) {
        workerImageHistory.innerHTML = '<p class="muted">空态：暂无历史选择。</p>';
        return;
      }
      workerImageHistory.replaceChildren(...entries.map((entry) => {
        const row = document.createElement("div");
        row.className = "worker-version-history__row";
        const details = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = entry.sourceName + " · " + entry.versionTag;
        const reference = document.createElement("small");
        reference.textContent = entry.imageReference;
        const metadata = document.createElement("small");
        metadata.textContent = "配置版本 " + entry.settingsVersion + " · " + entry.occurredAt;
        details.append(title, reference, metadata);
        row.append(details);
        if (entry.versionId !== selectedVersionId) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = "回滚到此版本";
          button.dataset.workerVersionId = entry.versionId;
          button.addEventListener("click", () => selectWorkerVersion(entry.versionId, "正在回滚 Worker 版本..."));
          row.append(button);
        }
        return row;
      }));
    }
    async function selectWorkerVersion(versionId, message) {
      if (!versionId || !workerImageNotice) return;
      workerImageNotice.textContent = message;
      try {
        const response = await fetch("/management/worker-image", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedVersion: workerSettingsVersion, workerImageVersionId: versionId }),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          workerImageNotice.textContent = payload?.errorCode === "gateway_settings_version_conflict"
            ? "配置版本已变化，请刷新后重试。"
            : payload?.errorCode === "management_authentication_required"
              ? "请从平台“打开网关”重新进入。"
              : "Worker 版本切换失败。";
          return;
        }
        workerImageNotice.textContent = "Worker 版本已保存；后续新任务将使用所选版本。";
        location.reload();
      } catch {
        workerImageNotice.textContent = "Worker 版本切换失败，请重试。";
      }
    }
    if (workerImageForm) workerImageForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      await selectWorkerVersion(workerImageSelect?.value ?? "", "正在切换 Worker 版本...");
    });
    void loadWorkerImageCatalog();
  `;
}

/* -------------------------------------------------------------------------- */
/* 内联脚本：凭证中心（沿用原单页行为）                                          */
/* -------------------------------------------------------------------------- */

function renderCredentialScript(): string {
  return `
    const credentialProjectSelect = document.querySelector("#credential-project");
    const credentialForm = document.querySelector("#credential-form");
    const credentialNotice = document.querySelector("#credential-notice");
    const credentialCreate = document.querySelector("#credential-create");
    if (credentialProjectSelect) credentialProjectSelect.addEventListener("change", () => {
      const search = new URLSearchParams(location.search);
      search.set("projectId", credentialProjectSelect.value);
      location.search = search.toString();
    });
    if (credentialCreate && credentialForm) credentialCreate.addEventListener("click", () => {
      credentialForm.hidden = false;
      document.querySelector("#credential-name").focus();
    });
    const credentialCancel = document.querySelector("#credential-cancel");
    if (credentialCancel && credentialForm) credentialCancel.addEventListener("click", () => {
      credentialForm.hidden = true;
      document.querySelector("#credential-value").value = "";
    });
    if (credentialForm) credentialForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      credentialNotice.textContent = "正在保存凭证...";
      const secretInput = document.querySelector("#credential-value");
      const response = await fetch("/management/credentials", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: credentialProjectSelect.value,
          name: document.querySelector("#credential-name").value.trim(),
          purpose: document.querySelector("#credential-purpose").value,
          value: secretInput.value,
          expectedVersion: null,
        }),
      });
      const payload = await response.json().catch(() => null);
      secretInput.value = "";
      if (!response.ok) {
        credentialNotice.textContent = payload?.errorCode === "management_authentication_required"
          ? "请从平台“打开网关”重新进入"
          : (payload?.errorCode === "credential_version_conflict" ? "该凭证已存在，请使用轮换操作" : "凭证保存失败");
        return;
      }
      credentialNotice.textContent = "凭证已保存。";
      location.reload();
    });
    async function handleCredentialAction(event) {
      const button = event.currentTarget;
      const action = button.dataset.credentialAction;
      const name = button.dataset.credentialName;
      const purpose = button.dataset.purpose;
      const version = Number(button.dataset.version);
      if (!action || !name || !purpose || !credentialForm || !credentialProjectSelect) return;
      if (action === "create") {
        document.querySelector("#credential-name").value = name;
        document.querySelector("#credential-purpose").value = purpose;
        credentialForm.hidden = false;
        document.querySelector("#credential-value").focus();
        return;
      }
      if (action === "delete") {
        if (!confirm("删除将移除该凭证的全部分版本，Worker 之后无法申请；是否继续？")) return;
        button.disabled = true;
        credentialNotice.textContent = "正在删除凭证...";
        try {
          const response = await fetch("/management/credentials/" + encodeURIComponent(name), {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ projectId: credentialProjectSelect.value }),
          });
          if (!response.ok) {
            credentialNotice.textContent = "凭证删除失败，请刷新后重试。";
            return;
          }
          credentialNotice.textContent = "凭证已删除。";
          location.reload();
        } finally {
          button.disabled = false;
        }
        return;
      }
      if (!version) return;
      if (action === "revoke" && !confirm("撤销后 Worker 将无法再领取该凭证，是否继续？")) return;
      const value = action === "rotate" ? window.prompt("输入新的凭证值") || "" : null;
      if (action === "rotate" && !value) {
        credentialNotice.textContent = "未输入新的凭证值。";
        return;
      }
      button.disabled = true;
      credentialNotice.textContent = action === "rotate" ? "正在轮换凭证..." : "正在撤销凭证...";
      try {
        const path = action === "rotate"
          ? "/management/credentials/" + encodeURIComponent(name)
          : "/management/credentials/" + encodeURIComponent(name) + "/revoke";
        const response = await fetch(path, {
          method: action === "rotate" ? "PUT" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(action === "rotate"
            ? { projectId: credentialProjectSelect.value, name, purpose, value, expectedVersion: version }
            : { projectId: credentialProjectSelect.value, version }),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          credentialNotice.textContent = payload?.errorCode === "credential_version_conflict"
            ? "凭证版本已变化，请刷新后重试"
            : "凭证操作失败";
          return;
        }
        credentialNotice.textContent = action === "rotate" ? "凭证已轮换。" : "凭证已撤销。";
        location.reload();
      } catch {
        credentialNotice.textContent = "凭证操作失败，请重试。";
      } finally {
        button.disabled = false;
      }
    }
    document.querySelectorAll("[data-credential-action]").forEach((button) => {
      button.addEventListener("click", handleCredentialAction);
    });
  `;
}

/* -------------------------------------------------------------------------- */
/* 内联脚本：模型站点（沿用原单页行为）                                          */
/* -------------------------------------------------------------------------- */

function renderModelSitesScript(): string {
  return `
    const projectSelect = document.querySelector("#model-site-project");
    const siteForm = document.querySelector("#model-site-form");
    const siteNotice = document.querySelector("#model-site-notice");
    const createButton = document.querySelector("#model-site-create");
    if (projectSelect) projectSelect.addEventListener("change", () => {
      const search = new URLSearchParams(location.search);
      search.set("projectId", projectSelect.value);
      location.search = search.toString();
    });
    if (createButton && siteForm) createButton.addEventListener("click", () => {
      resetModelSiteForm();
    });
    const cancel = document.querySelector("#model-site-cancel");
    if (cancel && siteForm) cancel.addEventListener("click", () => {
      siteForm.hidden = true;
      resetModelSiteForm();
      siteForm.hidden = true;
    });
    function setSiteFormEditable(creating) {
      document.querySelector("#model-site-provider").disabled = !creating;
      document.querySelector("#model-site-protocol").disabled = !creating;
      document.querySelector("#model-site-endpoint").disabled = !creating;
      document.querySelector("#model-site-credential-name").disabled = !creating;
      document.querySelector("#model-site-secret").required = creating;
      document.querySelector("#model-site-secret-hint").textContent = creating ? "" : "编辑模型清单不会更换已保存的上游密钥；输入新密钥可重新拉取模型校验。";
      document.querySelector("#model-site-submit").textContent = creating ? "创建模型站点" : "保存模型站点";
    }
    function resetModelSiteForm() {
      if (!siteForm) return;
      delete siteForm.dataset.siteId;
      delete siteForm.dataset.revision;
      siteForm.reset();
      setSiteFormEditable(true);
      siteForm.hidden = false;
      document.querySelector("#model-site-name").focus();
    }
    if (siteForm) siteForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      siteNotice.textContent = "正在保存模型站点...";
      const models = document.querySelector("#model-site-models").value.split("\\n")
        .map((line) => line.trim()).filter(Boolean).map((line) => {
          const [model, ...display] = line.split("|").map((part) => part.trim());
          return { model, displayName: display.join(" | ") || model };
        });
      const creating = !siteForm.dataset.siteId;
      const body = {
        projectId: projectSelect.value,
        name: document.querySelector("#model-site-name").value.trim(),
        models,
        timeoutMs: Number(document.querySelector("#model-site-timeout").value),
        maxRetries: Number(document.querySelector("#model-site-retries").value),
        maxConcurrency: Number(document.querySelector("#model-site-concurrency").value),
        priority: Number(document.querySelector("#model-site-priority").value),
        ...(creating ? {
          provider: document.querySelector("#model-site-provider").value.trim(),
          protocol: document.querySelector("#model-site-protocol").value,
          endpoint: document.querySelector("#model-site-endpoint").value.trim(),
          credentialName: document.querySelector("#model-site-credential-name").value.trim(),
          upstreamSecret: document.querySelector("#model-site-secret").value,
        } : { expectedRevision: Number(siteForm.dataset.revision) }),
      };
      const response = await fetch(creating ? "/management/model-sites" : "/management/model-sites/" + siteForm.dataset.siteId, {
        method: siteForm.dataset.siteId ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        siteNotice.textContent = payload?.errorCode === "management_authentication_required"
          ? "登录已过期，请从平台“打开网关”重新进入"
          : payload?.errorCode === "model_site_version_conflict"
            ? "版本已变化，请刷新后重试"
            : payload?.errorCode === "model_site_credential_in_use"
              ? "同名凭证已被其他模型站点使用，请更换凭证变量名"
              : payload?.errorCode === "model_site_project_not_bound"
                ? "项目未绑定当前网关，请先在项目设置中完成绑定"
                : payload?.errorCode === "model_site_project_binding_mismatch"
                  ? "项目绑定的网关与当前网关不一致"
                  : payload?.errorCode === "model_discovery_authentication_failed"
                    ? "上游鉴权失败，请检查密钥"
                    : payload?.errorCode
                      ? "模型站点保存失败：" + payload.errorCode
                      : "模型站点保存失败";
        return;
      }
      document.querySelector("#model-site-secret").value = "";
      siteNotice.textContent = creating ? "模型站点已创建。" : "模型站点已更新。";
      location.reload();
    });

    async function handleModelSiteAction(event) {
      const button = event.currentTarget;
      const action = button.dataset.siteAction;
      const siteId = button.dataset.siteId;
      const revision = Number(button.dataset.revision);
      if (!action || !siteId || !revision || !siteForm || !projectSelect) return;
      if (action === "edit") {
        const row = button.closest("[data-model-site]");
        if (!row) return;
        siteForm.dataset.siteId = siteId;
        siteForm.dataset.revision = String(revision);
        siteForm.hidden = false;
        document.querySelector("#model-site-name").value = row.dataset.siteName || "";
        document.querySelector("#model-site-provider").value = row.dataset.provider || "";
        document.querySelector("#model-site-protocol").value = row.dataset.protocol || "openai_responses";
        document.querySelector("#model-site-endpoint").value = row.dataset.endpoint || "";
        document.querySelector("#model-site-models").value = row.dataset.models || "";
        document.querySelector("#model-site-timeout").value = row.dataset.timeout || "60000";
        document.querySelector("#model-site-retries").value = row.dataset.retries || "2";
        document.querySelector("#model-site-concurrency").value = row.dataset.concurrency || "8";
        document.querySelector("#model-site-priority").value = row.dataset.priority || "10";
        setSiteFormEditable(false);
        document.querySelector("#model-site-secret").value = "";
        document.querySelector("#model-site-name").focus();
        return;
      }
      if (action === "delete" && !confirm("删除后该站点将立即停止路由，现有请求结算完成后撤销临时密钥；是否继续？")) return;

      button.disabled = true;
      siteNotice.textContent = action === "probe" ? "正在探测模型站点..." : "正在更新模型站点...";
      try {
        const path = action === "probe"
          ? "/management/model-sites/" + siteId + "/probe"
          : action === "rotate"
            ? "/management/model-sites/" + siteId + "/credential"
            : action === "enable" || action === "disable"
              ? "/management/model-sites/" + siteId + "/enabled"
              : "/management/model-sites/" + siteId;
        const body = action === "probe"
          ? { projectId: projectSelect.value }
          : action === "rotate"
            ? {
                projectId: projectSelect.value,
                expectedRevision: revision,
                secret: window.prompt("输入新的上游访问密钥") || "",
              }
            : action === "enable" || action === "disable"
              ? { projectId: projectSelect.value, expectedRevision: revision, enabled: action === "enable" }
              : { projectId: projectSelect.value, expectedRevision: revision };
        if (action === "rotate" && !body.secret) {
          siteNotice.textContent = "未输入新的上游访问密钥。";
          return;
        }
        const requestBody = action === "rotate"
          ? { projectId: body.projectId, expectedRevision: body.expectedRevision, credential: body.secret }
          : body;
        const response = await fetch(path, {
          method: action === "delete" ? "DELETE" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(requestBody),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          siteNotice.textContent = payload?.errorCode === "management_authentication_required"
            ? "请从平台“打开网关”重新进入"
            : payload?.errorCode === "model_site_version_conflict"
              ? "版本已变化，请刷新后重试"
              : "模型站点操作失败";
          return;
        }
        siteNotice.textContent = action === "probe"
          ? "探测完成，结果已更新。"
          : "模型站点已更新，路由已立即刷新。";
        location.reload();
      } catch {
        siteNotice.textContent = "模型站点操作失败，请重试。";
      } finally {
        button.disabled = false;
      }
    }
    document.querySelectorAll("[data-site-action]").forEach((button) => {
      button.addEventListener("click", handleModelSiteAction);
    });
    const discoverButton = document.querySelector("#model-site-discover");
    if (discoverButton && siteForm && projectSelect && siteNotice) {
      discoverButton.addEventListener("click", async () => {
        const creating = !siteForm.dataset.siteId;
        const endpoint = document.querySelector("#model-site-endpoint").value.trim();
        const protocol = document.querySelector("#model-site-protocol").value;
        const secret = document.querySelector("#model-site-secret").value;
        if (creating && (!endpoint || !secret)) {
          siteNotice.textContent = "请先填写上游地址、协议与上游访问密钥。";
          return;
        }
        const keyField = "api" + "Key";
        const body = creating
          ? { projectId: projectSelect.value, endpoint, protocol, [keyField]: secret }
          : { projectId: projectSelect.value, siteId: siteForm.dataset.siteId, ...(secret ? { [keyField]: secret } : {}) };
        discoverButton.disabled = true;
        siteNotice.textContent = "正在拉取模型…";
        try {
          const response = await fetch("/management/model-sites/discover-models", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          const payload = await response.json().catch(() => null);
          if (!response.ok || !payload || payload.ok !== true) {
            siteNotice.textContent = discoveryErrorMessage(payload && payload.errorCode);
            return;
          }
          const models = Array.isArray(payload.models) ? payload.models : [];
          document.querySelector("#model-site-models").value = models
            .map((model) => model.displayName && model.displayName !== model.model
              ? model.model + " | " + model.displayName
              : model.model)
            .join("\\n");
          siteNotice.textContent = "已拉取 " + models.length + " 个模型，可继续手动编辑。";
        } catch {
          siteNotice.textContent = "模型拉取失败，请重试。";
        } finally {
          discoverButton.disabled = false;
        }
      });
    }
    function discoveryErrorMessage(code) {
      if (code === "management_authentication_required") return "请从平台“打开网关”重新进入";
      if (code === "model_discovery_authentication_failed") return "上游鉴权失败，请检查协议与上游密钥";
      if (code === "model_discovery_rate_limited") return "上游限流，请稍后重试";
      if (code === "model_discovery_unreachable") return "上游不可达或超时，请检查地址与网络";
      if (code === "model_discovery_invalid_response") return "上游返回的模型列表无法识别";
      if (code === "model_discovery_empty") return "上游未返回任何模型";
      return "模型拉取失败，请检查地址、协议与密钥";
    }
  `;
}

/* -------------------------------------------------------------------------- */
/* 未认证入口（保留平台「打开网关」票据交换流程）                                 */
/* -------------------------------------------------------------------------- */

function renderManagementConsoleEntry(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <link rel="icon" href="/gateway-icon.svg" type="image/svg+xml">
  <title>HumanThread 执行网关</title>
  <style>
    :root { color-scheme: light; font-family: ui-sans-serif, system-ui, sans-serif; color: #17233a; background: #eef3fa; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      background: radial-gradient(900px 520px at 8% -8%, rgba(9,105,218,.16), transparent 60%),
        radial-gradient(760px 480px at 96% 4%, rgba(31,136,61,.10), transparent 62%), #eef3fa; }
    main { width: min(560px, 100%); border: 1px solid rgba(255,255,255,.95); border-radius: 14px; background: rgba(255,255,255,.7);
      box-shadow: 0 22px 54px rgba(31,58,102,.11), 0 5px 16px rgba(31,58,102,.05); backdrop-filter: blur(22px) saturate(160%); padding: 28px; }
    h1 { margin: 0; font-size: 22px; letter-spacing: 0; }
    p { color: #5d6b83; line-height: 1.6; }
    a { display: inline-flex; min-height: 40px; align-items: center; padding: 8px 14px; border-radius: 9px; background: #0969da; color: #fff; text-decoration: none; font-weight: 600; }
    code { overflow-wrap: anywhere; }
    :focus-visible { outline: 2px solid #0969da; outline-offset: 2px; }
  </style>
</head>
<body>
  <main>
    <h1>HumanThread 执行网关</h1>
    <p>请从 HumanThread 平台的企业网关页面打开管理控制台。</p>
    <p id="launch-message" class="muted">正在验证管理入口...</p>
    <a href="/">重新验证</a>
  </main>
  <script>
    (() => {
      const message = document.querySelector("#launch-message");
      const match = location.hash.match(/^#grant=([^&]+)$/u);
      if (!match) {
        message.textContent = "需要通过平台“打开网关”进入。";
        return;
      }
      const candidateProjectId = new URLSearchParams(location.search).get("projectId");
      const projectId = candidateProjectId && /^[A-Za-z0-9._~-]{1,191}$/u.test(candidateProjectId)
        ? candidateProjectId
        : null;
      const destination = projectId ? "/?projectId=" + encodeURIComponent(projectId) : "/";
      const grant = decodeURIComponent(match[1]);
      history.replaceState(null, "", destination);
      void fetch("/management/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: grant }),
      }).then(async (response) => {
        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          message.textContent = payload?.errorCode === "launch_ticket_expired"
            ? "管理入口已过期，请回到平台重新打开。"
            : "管理入口无效，请回到平台重新打开。";
          return;
        }
        location.replace(destination);
      }).catch(() => {
        message.textContent = "管理入口验证失败，请回到平台重新打开。";
      });
    })();
  </script>
</body>
</html>`;
}

/* -------------------------------------------------------------------------- */
/* 设计令牌与样式（glass：ink/paper/signal/positive/warning/danger，圆角 8/14）   */
/* -------------------------------------------------------------------------- */

const CONSOLE_CSS = `
    :root {
      color-scheme: light;
      --ink: #17233a; --ink-soft: #33425c; --muted: #5d6b83;
      --paper: #eef3fa; --paper-deep: #e7eefa; --raised: #fbfdff;
      --line: #ccd5e1; --line-soft: #dde4ee; --strong-line: #97a5b7;
      --signal: #0969da; --signal-strong: #0550ae; --signal-soft: rgba(9,105,218,.1);
      --positive: #1f883d; --positive-soft: rgba(31,136,61,.12);
      --warning: #9a6700; --warning-soft: rgba(154,103,0,.12);
      --danger: #cf222e; --danger-soft: rgba(207,34,46,.12);
      --glass-fill: rgba(255,255,255,.55); --glass-fill-strong: rgba(255,255,255,.8);
      --glass-border: rgba(255,255,255,.95);
      --glass-shadow: 0 22px 54px rgba(31,58,102,.11), 0 5px 16px rgba(31,58,102,.05);
      --radius: 14px; --radius-sm: 8px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { margin: 0; min-height: 100%; }
    body {
      font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
      color: var(--ink);
      background:
        radial-gradient(900px 520px at 8% -8%, rgba(9,105,218,.16), transparent 60%),
        radial-gradient(760px 480px at 96% 4%, rgba(31,136,61,.10), transparent 62%),
        radial-gradient(700px 520px at 60% 108%, rgba(9,105,218,.10), transparent 65%),
        var(--paper);
      background-attachment: fixed;
    }
    a { color: var(--signal); text-decoration: none; }
    a:hover { text-decoration: underline; }
    :focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; }
    .skip-link { position: absolute; left: -999px; top: 8px; z-index: 40; padding: 8px 14px; border-radius: var(--radius-sm); background: var(--raised); color: var(--ink); }
    .skip-link:focus { left: 12px; }
    .mono, code { font-family: var(--mono); font-size: 12px; }
    code { background: rgba(9,105,218,.08); padding: 1px 6px; border-radius: 6px; color: var(--signal-strong); overflow-wrap: anywhere; }
    .muted { color: var(--muted); }
    .small { font-size: 12px; }
    h1, h2, h3 { letter-spacing: .2px; }
    .top {
      position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 16px;
      padding: 10px 20px; border-bottom: 1px solid var(--line-soft);
      background: linear-gradient(180deg, rgba(255,255,255,.78), rgba(255,255,255,.62));
      backdrop-filter: blur(20px) saturate(160%);
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; }
    .logo { width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg, #0969da, #55a2ff); display: grid; place-items: center; color: #fff; font-size: 15px; box-shadow: 0 6px 14px rgba(9,105,218,.3); }
    .brand small { display: block; font-weight: 500; color: var(--muted); font-size: 11px; }
    .top-restart { margin-left: 4px; }
    .restart-notice { margin-bottom: 14px; padding: 10px 12px; border: 1px solid rgba(9,105,218,.25); border-radius: 10px; background: rgba(9,105,218,.06); color: var(--signal-strong); font-size: 13px; }
    .top-meta { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
    .role { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--signal-soft); color: var(--signal-strong); font-size: 12px; font-weight: 600; }
    .role.standby { background: var(--warning-soft); color: var(--warning); }
    .shell { display: grid; grid-template-columns: 224px minmax(0, 1fr); min-height: calc(100vh - 51px); }
    .sidebar { border-right: 1px solid var(--line-soft); padding: 14px 12px 24px; background: linear-gradient(180deg, rgba(255,255,255,.42), rgba(255,255,255,.18)); backdrop-filter: blur(14px); }
    .nav-group { margin: 14px 0 4px; padding: 0 10px; font-size: 11px; letter-spacing: .12em; color: var(--muted); font-weight: 700; }
    .nav a { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 9px; color: var(--ink-soft); font-weight: 560; }
    .nav a:hover { background: rgba(9,105,218,.06); text-decoration: none; }
    .nav a.active { background: linear-gradient(180deg, rgba(9,105,218,.14), rgba(9,105,218,.08)); color: var(--signal-strong); box-shadow: inset 0 0 0 1px rgba(9,105,218,.16); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; opacity: .9; flex: none; }
    .aside-foot { margin-top: 18px; padding: 12px; border: 1px dashed var(--line); border-radius: 12px; color: var(--muted); font-size: 12px; background: rgba(255,255,255,.35); }
    .aside-foot b { color: var(--ink-soft); }
    main { padding: 22px 26px 60px; max-width: 1360px; min-width: 0; }
    .page-head { display: flex; align-items: flex-end; gap: 14px; margin: 2px 0 16px; flex-wrap: wrap; }
    .page-head h1 { font-size: 22px; margin: 0; }
    .page-head p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
    .page-head .actions { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
    .btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 9px; border: 1px solid var(--line); background: var(--raised); color: var(--ink); font: inherit; font-weight: 600; font-size: 13px; cursor: pointer; }
    .btn:hover { text-decoration: none; border-color: var(--strong-line); }
    .btn.primary { background: linear-gradient(180deg, #0d74e7, #0969da); border-color: transparent; color: #fff; box-shadow: 0 8px 18px rgba(9,105,218,.24); }
    .btn.ghost { background: rgba(255,255,255,.5); }
    .btn.sm { padding: 4px 9px; font-size: 12px; }
    .form-actions { display: flex; align-items: end; gap: 8px; }
    .switch-field { display: flex; align-items: center; gap: 8px; }
    .model-models summary { cursor: pointer; font-size: 12px; color: var(--muted); }
    .model-models p { margin: 6px 0 0; font-size: 12px; line-height: 1.6; max-width: 320px; }
    .switch { position: relative; display: inline-block; width: 38px; height: 22px; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .switch .slider { position: absolute; inset: 0; background: #c9d1d9; border-radius: 999px; transition: .18s; }
    .switch .slider::before { content: ""; position: absolute; width: 16px; height: 16px; left: 3px; top: 3px; background: #fff; border-radius: 50%; transition: .18s; }
    .switch input:checked + .slider { background: #0969da; }
    .switch input:checked + .slider::before { transform: translateX(16px); }
    .btn:disabled, .btn[disabled] { opacity: .55; cursor: not-allowed; }
    .chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid transparent; white-space: nowrap; }
    .chip.ok { background: var(--positive-soft); color: var(--positive); }
    .chip.warn { background: var(--warning-soft); color: var(--warning); }
    .chip.danger { background: var(--danger-soft); color: var(--danger); }
    .chip.info { background: var(--signal-soft); color: var(--signal-strong); }
    .chip.mute { background: rgba(93,107,131,.12); color: var(--muted); }
    .card { background: var(--glass-fill); border: 1px solid var(--glass-border); border-radius: var(--radius); box-shadow: var(--glass-shadow); backdrop-filter: blur(22px) saturate(160%); padding: 16px; min-width: 0; }
    .card-h { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
    .card-h h2 { font-size: 15px; margin: 0; }
    .card-h .sub { color: var(--muted); font-size: 12px; }
    .card-h .right { margin-left: auto; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .grid { display: grid; gap: 14px; }
    .g4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .g3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .g2, .two-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .two-col { display: grid; gap: 14px; }
    .kpi { padding: 14px 16px; }
    .kpi .label { color: var(--muted); font-size: 12px; font-weight: 600; }
    .kpi .value { font-size: 24px; font-weight: 720; margin: 4px 0 2px; overflow-wrap: anywhere; }
    .kpi .note { font-size: 12px; color: var(--muted); }
    .bar { height: 8px; border-radius: 99px; background: rgba(9,105,218,.12); overflow: hidden; }
    .bar > i { display: block; height: 100%; border-radius: 99px; background: linear-gradient(90deg, #0969da, #5aa8ff); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { color: var(--muted); font-weight: 600; text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line-soft); white-space: nowrap; font-size: 12px; }
    td { padding: 9px 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
    tr:last-child td { border-bottom: 0; }
    .table-wrap { overflow-x: auto; min-width: 0; border-radius: 10px; }
    .table-scroll { overflow-x: auto; min-width: 0; }
    .table-scroll table { min-width: max-content; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--line-soft); border-radius: 10px; background: rgba(255,255,255,.45); }
    .item .grow { flex: 1; min-width: 0; }
    .icon-sq { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; font-size: 14px; flex: none; }
    .icon-sq.ok { background: var(--positive-soft); color: var(--positive); }
    .icon-sq.warn { background: var(--warning-soft); color: var(--warning); }
    .icon-sq.danger { background: var(--danger-soft); color: var(--danger); }
    .icon-sq.info { background: var(--signal-soft); color: var(--signal); }
    .divider { height: 1px; background: var(--line-soft); margin: 12px 0; }
    .banner { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; padding: 8px 12px; border-radius: 10px; font-size: 12px; font-weight: 600; flex-wrap: wrap; }
    .banner.ok { background: var(--positive-soft); color: var(--positive); }
    .banner.warn { background: var(--warning-soft); color: var(--warning); }
    .banner.danger { background: var(--danger-soft); color: var(--danger); }
    .banner.mute { background: rgba(93,107,131,.12); color: var(--muted); }
    .banner .state-tone { margin: 0; }
    .banner .muted { font-weight: 500; }
    .state { display: flex; gap: 12px; align-items: flex-start; padding: 16px; border: 1px dashed var(--line); border-radius: var(--radius-sm); background: rgba(255,255,255,.55); }
    .state.is-empty { border-color: var(--line); }
    .state.is-loading { border-style: solid; border-color: rgba(9,105,218,.3); background: var(--signal-soft); }
    .state.is-blocked { border-style: solid; border-color: rgba(154,103,0,.35); background: var(--warning-soft); }
    .state.is-error { border-style: solid; border-color: rgba(207,34,46,.35); background: var(--danger-soft); }
    .state-mark { width: 30px; height: 30px; flex: none; border-radius: 9px; display: grid; place-items: center; font-weight: 800; background: rgba(93,107,131,.12); color: var(--muted); }
    .state.is-loading .state-mark { background: var(--signal-soft); color: var(--signal-strong); }
    .state.is-blocked .state-mark { background: var(--warning-soft); color: var(--warning); }
    .state.is-error .state-mark { background: var(--danger-soft); color: var(--danger); }
    .state-body { min-width: 0; display: grid; gap: 4px; }
    .state-tone { margin: 0; font-size: 11px; font-weight: 700; letter-spacing: .12em; color: var(--muted); }
    .state-title { margin: 0; font-weight: 700; color: var(--ink); }
    .state-desc { margin: 0; color: var(--muted); font-size: 13px; }
    .state-successor { margin: 0; font-size: 12px; color: var(--signal-strong); font-weight: 600; }
    .state-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
    .plan-list { margin: 0; padding-left: 18px; color: var(--ink-soft); display: grid; gap: 6px; }
    .health { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .kv { display: grid; grid-template-columns: 120px 1fr; gap: 6px 10px; font-size: 13px; margin: 0; }
    .kv dt { color: var(--muted); font-weight: 600; }
    .kv dd { margin: 0; color: var(--ink-soft); overflow-wrap: anywhere; }
    .workers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    .wcard { padding: 12px; border-radius: 12px; border: 1px solid var(--line-soft); background: rgba(255,255,255,.6); display: flex; flex-direction: column; gap: 8px; min-width: 0; min-height: 168px; }
    .wcard.run { border-color: rgba(9,105,218,.35); box-shadow: inset 0 0 0 1px rgba(9,105,218,.12); }
    .wcard.block { border-color: rgba(207,34,46,.3); background: rgba(207,34,46,.035); }
    .wtop { display: flex; align-items: center; gap: 8px; }
    .wtop .name { font-weight: 700; font-size: 12px; color: var(--ink-soft); overflow-wrap: anywhere; }
    .wtop .right { margin-left: auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .wline { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .wline b { color: var(--ink-soft); font-weight: 600; }
    .marquee { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-top: 6px; border-top: 1px dashed var(--line-soft); }
    .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    form { display: grid; gap: 12px; }
    label { display: grid; gap: 6px; font-size: 13px; color: #435168; }
    input, select, textarea { width: 100%; min-height: 38px; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: var(--radius-sm); background: #fff; font: inherit; color: var(--ink); }
    textarea { min-height: 110px; resize: vertical; }
    .actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .actions p { margin: 0; }
    .full-width { grid-column: 1 / -1; }
    .site-toolbar { display: flex; align-items: end; justify-content: space-between; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
    .site-toolbar label { width: min(360px, 100%); }
    .site-form { border-top: 1px solid var(--line-soft); padding-top: 16px; margin-top: 16px; }
    .site-row-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .site-discover-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 4px; }
    .site-discover-row button { min-height: 32px; padding: 5px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--raised); color: var(--ink); font: inherit; font-size: 12px; cursor: pointer; }
    .site-row-actions button { min-height: 32px; padding: 5px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--raised); color: var(--ink); font: inherit; font-size: 12px; cursor: pointer; }
    .credential-purpose { display: inline-flex; padding: 3px 7px; border: 1px solid var(--line-soft); border-radius: 4px; background: rgba(255,255,255,.6); font-size: 12px; white-space: nowrap; }
    .credential-status-revoked { color: var(--danger); font-weight: 600; }
    .credential-status-missing, .credential-status-rotation_required { color: var(--warning); font-weight: 600; }
    .credential-status-configured { color: var(--positive); font-weight: 600; }
    .health-healthy { color: var(--positive); }
    .health-degraded, .health-unknown { color: var(--warning); }
    .health-unavailable { color: var(--danger); }
    .security-note { margin-top: 12px; padding: 10px 12px; border: 1px solid rgba(154,103,0,.35); border-radius: var(--radius-sm); background: var(--warning-soft); color: var(--warning); font-size: 13px; }
    .worker-runtime-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; min-width: 0; }
    .worker-runtime-field { display: grid; gap: 4px; min-width: 0; }
    .worker-runtime-field small { color: var(--muted); }
    .worker-runtime-field code { min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
    .worker-slot-version { display: grid; gap: 3px; min-width: 220px; }
    .worker-slot-version small { color: var(--muted); overflow-wrap: anywhere; }
    .worker-version-history { display: grid; gap: 8px; }
    .worker-version-history__row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
    .worker-version-history__row:last-child { border-bottom: 0; }
    .worker-version-history__row div { display: grid; gap: 3px; min-width: 0; }
    .worker-version-history__row small { color: var(--muted); overflow-wrap: anywhere; }
    .worker-version-history__row button { flex: 0 0 auto; min-height: 32px; padding: 5px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--raised); color: var(--ink); font: inherit; font-size: 12px; cursor: pointer; }
    .foot { margin-top: 18px; color: var(--muted); font-size: 12px; }
    .logs-layout { display: grid; grid-template-columns: 264px minmax(0, 1fr) 264px; gap: 14px; align-items: start; }
    .logs-tree { display: flex; flex-direction: column; gap: 4px; }
    .logs-project { margin-top: 8px; padding: 0 6px; font-size: 11px; letter-spacing: .08em; color: var(--muted); font-weight: 700; }
    .logs-task, .logs-attempt { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 8px; color: var(--ink-soft); }
    .logs-task:hover, .logs-attempt:hover { background: rgba(9,105,218,.06); text-decoration: none; }
    .logs-task.active, .logs-attempt.active { background: var(--signal-soft); color: var(--signal-strong); font-weight: 600; }
    .logs-attempts { display: flex; flex-direction: column; gap: 2px; margin-left: 14px; border-left: 1px dashed var(--line-soft); padding-left: 8px; }
    .logs-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 12px 0 8px; }
    .logs-toolbar .right { margin-left: auto; display: flex; gap: 6px; flex-wrap: wrap; }
    .log-filter { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; align-items: end; }
    .log-view { display: flex; flex-direction: column; gap: 2px; max-height: 540px; overflow: auto; padding: 10px;
      border: 1px solid var(--line-soft); border-radius: 10px; background: rgba(255,255,255,.55);
      font-family: var(--mono); font-size: 12px; }
    .log-line { display: grid; grid-template-columns: 52px 170px 52px 56px minmax(0, 1fr); gap: 8px; align-items: baseline;
      padding: 2px 4px; border-radius: 6px; }
    .log-line:nth-child(odd) { background: rgba(9,105,218,.035); }
    .log-line time { color: var(--muted); white-space: nowrap; }
    .log-seq { color: var(--muted); }
    .log-stream { color: var(--muted); }
    .log-level { font-weight: 700; text-transform: lowercase; }
    .log-level.debug { color: var(--muted); }
    .log-level.info { color: var(--signal-strong); }
    .log-level.warn { color: var(--warning); }
    .log-level.error { color: var(--danger); }
    .log-message { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
    .logs-pager { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
    .logs-pager .right { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
    @media (max-width: 1180px) {
      .g4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .workers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 900px) {
      .shell { grid-template-columns: minmax(0, 1fr); }
      .sidebar { border-right: 0; border-bottom: 1px solid var(--line-soft); padding-bottom: 12px; }
      .nav { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
      .nav-group { width: 100%; margin: 10px 0 2px; }
      main { padding: 18px 16px 48px; max-width: none; }
      .two-col, .g2, .g3, .g4 { grid-template-columns: minmax(0, 1fr); }
      .logs-layout { grid-template-columns: minmax(0, 1fr); }
      .log-filter { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .log-line { grid-template-columns: 40px minmax(0, 1fr) 46px; }
      .log-line time, .log-stream { display: none; }
      .workers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .top { flex-wrap: wrap; }
    }
    @media (max-width: 560px) {
      .form-grid { grid-template-columns: 1fr; }
      .worker-runtime-grid { grid-template-columns: 1fr; }
      .workers { grid-template-columns: 1fr; }
      .worker-version-history__row { align-items: stretch; flex-direction: column; }
      .log-filter { grid-template-columns: 1fr; }
      .kv { grid-template-columns: 1fr; gap: 2px 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }
  `;
