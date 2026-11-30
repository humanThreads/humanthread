"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, LoaderCircle } from "lucide-react";
import { Panel, WorkbenchButton } from "../workbench-ui";
import { DevelopmentTemplateLoopPreviews, normalizeDevelopmentTemplateLoopVersions, type DevelopmentTemplateLoopPreview } from "./development-template-loop-previews";
import { ProjectRepositoryCredentialWizard } from "./project-repository-credential-wizard";
import { ProjectWorkerRuntimeEnvironment } from "./project-worker-runtime-environment";
import { workerRuntimeEnvironmentSchema, type WorkerRuntimeEnvironment } from "../../../lib/orchestration/worker-runtime-environment";
import {
  MCP_CHECKLIST_RESERVED_SERVER_NAME,
  normalizeProjectMcpConfiguration,
  type ProjectMcpConfiguration,
  type ProjectMcpServer,
} from "@humanthread/shared";

type McpDraft = {
  id: string | null;
  name: string;
  enabled: boolean;
  transport: ProjectMcpServer["transport"];
  url: string;
  authMode: "none" | "bearer" | "header";
  bearerTokenRef: string;
  headers: Array<{ name: string; secretRef: string }>;
  command: string;
  argsText: string;
  envRefsText: string;
  startupTimeoutSec: string;
  toolTimeoutSec: string;
  enabledToolsText: string;
  disabledToolsText: string;
};

function emptyMcpDraft(): McpDraft {
  return {
    id: null,
    name: "",
    enabled: true,
    transport: "streamable_http",
    url: "",
    authMode: "none",
    bearerTokenRef: "",
    headers: [{ name: "", secretRef: "" }],
    command: "",
    argsText: "",
    envRefsText: "",
    startupTimeoutSec: "30",
    toolTimeoutSec: "300",
    enabledToolsText: "",
    disabledToolsText: "",
  };
}

function draftFromServer(server: ProjectMcpServer): McpDraft {
  const draft = emptyMcpDraft();
  draft.id = server.id;
  draft.name = server.name;
  draft.enabled = server.enabled;
  draft.transport = server.transport;
  draft.startupTimeoutSec = String(server.startupTimeoutSec);
  draft.toolTimeoutSec = String(server.toolTimeoutSec);
  draft.enabledToolsText = server.enabledTools.join(", ");
  draft.disabledToolsText = server.disabledTools.join(", ");
  if (server.transport === "streamable_http") {
    draft.url = server.url;
    draft.authMode = server.authMode;
    draft.bearerTokenRef = server.bearerTokenRef ?? "";
    draft.headers = server.headers.length > 0 ? server.headers.map((header) => ({ ...header })) : [{ name: "", secretRef: "" }];
  } else {
    draft.command = server.command;
    draft.argsText = server.args.join("\n");
    draft.envRefsText = server.envRefs.join(", ");
  }
  return draft;
}

function splitMcpList(value: string): string[] {
  return value.split(/[\n,]+/u).map((item) => item.trim()).filter(Boolean);
}

function lowercaseSecretName(value: string): string {
  return value.trim().toUpperCase();
}

function serverFromDraft(draft: McpDraft): ProjectMcpServer {
  const base = {
    name: draft.name.trim(),
    enabled: draft.enabled,
    startupTimeoutSec: Number(draft.startupTimeoutSec || "30"),
    toolTimeoutSec: Number(draft.toolTimeoutSec || "300"),
    enabledTools: splitMcpList(draft.enabledToolsText),
    disabledTools: splitMcpList(draft.disabledToolsText),
  };
  if (draft.transport === "stdio") {
    return {
      ...base,
      id: draft.id ?? undefined,
      transport: "stdio",
      command: draft.command.trim(),
      args: splitMcpList(draft.argsText),
      envRefs: splitMcpList(draft.envRefsText).map(lowercaseSecretName),
    } as ProjectMcpServer;
  }
  const headers = draft.authMode === "header"
    ? draft.headers
        .map((header) => ({ name: header.name.trim(), secretRef: lowercaseSecretName(header.secretRef) }))
        .filter((header) => header.name && header.secretRef)
    : [];
  return {
    ...base,
    id: draft.id ?? undefined,
    transport: "streamable_http",
    url: draft.url.trim(),
    authMode: draft.authMode,
    ...(draft.authMode === "bearer" && draft.bearerTokenRef.trim() ? { bearerTokenRef: lowercaseSecretName(draft.bearerTokenRef) } : {}),
    headers,
  } as ProjectMcpServer;
}

function mcpErrorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (cause && typeof cause === "object" && typeof Reflect.get(cause, "message") === "string") return String(Reflect.get(cause, "message"));
  return "MCP 配置无效";
}

function mcpSecretRefs(server: ProjectMcpServer): string[] {
  if (server.transport === "stdio") return server.envRefs;
  return [
    ...(server.bearerTokenRef ? [server.bearerTokenRef] : []),
    ...server.headers.map((header) => header.secretRef),
  ];
}

function mcpTransportLabel(transport: ProjectMcpServer["transport"]): string {
  return transport === "streamable_http" ? "streamable HTTP" : "stdio";
}

export function ProjectSettingsPanel({
  projectId,
  spaceId,
  shortCode,
  version,
  canEdit,
  developmentTemplateKey,
  developmentTemplateVersion,
  developmentTemplateConfig,
  productionBranch,
  stagingBranch,
  releaseAgentProfileId,
  developmentLoopVersionId,
  releaseLoopVersionId,
  environmentConfiguration,
  environmentConfigurationVersion,
  mcpConfiguration: initialMcpConfiguration,
  workerResource,
  gatewayManageHref = null,
  projectName = "",
  objective = null,
  section = "all",
}: {
  projectId: string;
  spaceId: string;
  shortCode: string | null | undefined;
  version: number;
  canEdit: boolean;
  developmentTemplateKey: string | null;
  developmentTemplateVersion: number | null;
  developmentTemplateConfig: unknown;
  productionBranch: string | null;
  stagingBranch: string | null;
  releaseAgentProfileId: string | null;
  developmentLoopVersionId?: string | null;
  releaseLoopVersionId?: string | null;
  environmentConfiguration?: unknown;
  environmentConfigurationVersion?: number;
  mcpConfiguration?: unknown;
  workerResource?: { repositoryUrl: string; branchPolicy: { allowedBranches: string[] } };
  gatewayManageHref?: string | null;
  projectName?: string;
  objective?: string | null;
  section?: "all" | "short-code" | "environment" | "overview";
}) {
  const router = useRouter();
  const [value, setValue] = useState(shortCode ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [developmentError, setDevelopmentError] = useState<string | null>(null);
  const [developmentPending, setDevelopmentPending] = useState(false);
  const [upgradeConfirmed, setUpgradeConfirmed] = useState(false);
  const [templates, setTemplates] = useState<Array<{
    key: string;
    kind?: string;
    name: string;
    version: number;
    executionPolicy?: Record<string, unknown>;
    triggerPolicy?: Record<string, unknown>;
    developmentLoopVersionId?: string | null;
    releaseLoopVersionId?: string | null;
  }>>([]);
  const [loopVersions, setLoopVersions] = useState<DevelopmentTemplateLoopPreview[]>([]);
  const [releaseAgents, setReleaseAgents] = useState<Array<{ id: string; name: string; provider: string }>>([]);
  const [templateKey, setTemplateKey] = useState(developmentTemplateKey ?? "");
  const [templateVersion, setTemplateVersion] = useState(developmentTemplateVersion ?? 1);
  const [production, setProduction] = useState(productionBranch ?? readConfigString(developmentTemplateConfig, "productionBranch"));
  const [staging, setStaging] = useState(stagingBranch ?? readConfigString(developmentTemplateConfig, "stagingBranch"));
  const [releaseAgent, setReleaseAgent] = useState(releaseAgentProfileId ?? readConfigString(developmentTemplateConfig, "releaseAgentProfileId"));
  const initialEnvironment = readEnvironmentConfiguration(environmentConfiguration);
  const [environmentEntries, setEnvironmentEntries] = useState(initialEnvironment.entries);
  const [workerRuntime, setWorkerRuntime] = useState<WorkerRuntimeEnvironment | undefined>(initialEnvironment.workerRuntime);
  const [environmentPending, setEnvironmentPending] = useState(false);
  const [environmentError, setEnvironmentError] = useState<string | null>(null);
  const [editingEnvironmentIndex, setEditingEnvironmentIndex] = useState<number | null>(null);
  const [environmentDraft, setEnvironmentDraft] = useState<EnvironmentEntry>(() => emptyEnvironmentEntry());
  // 已绑定执行网关的项目：凭证需求声明由网关凭证中心维护，平台只读展示，避免两处漂移。
  const declarationsReadOnly = Boolean(gatewayManageHref);
  const [mcpConfiguration, setMcpConfiguration] = useState<ProjectMcpConfiguration>(() => {
    if (initialMcpConfiguration === null || initialMcpConfiguration === undefined) return { schemaVersion: 1, servers: [] };
    try { return normalizeProjectMcpConfiguration(initialMcpConfiguration); }
    catch { return { schemaVersion: 1, servers: [] }; }
  });
  const [mcpInvalid, setMcpInvalid] = useState(false);
  const [mcpPending, setMcpPending] = useState(false);
  const [mcpLoading, setMcpLoading] = useState(true);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [editingMcpIndex, setEditingMcpIndex] = useState<number | null>(null);
  const [mcpDraft, setMcpDraft] = useState<McpDraft>(() => emptyMcpDraft());
  const developmentConfigured = Boolean(developmentTemplateKey);

  useEffect(() => {
    if (!canEdit || !spaceId || section !== "all") return;
    const controller = new AbortController();
    void fetch(`/api/development-templates?spaceId=${encodeURIComponent(spaceId)}&projectId=${encodeURIComponent(projectId)}`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.clone().json() as { ok: boolean; result?: { templates?: Array<{ key: string; kind?: string; name: string; version: number; executionPolicy?: Record<string, unknown>; triggerPolicy?: Record<string, unknown>; developmentLoopVersionId?: string | null; releaseLoopVersionId?: string | null }>; loopVersions?: DevelopmentTemplateLoopPreview[]; agentProfiles?: Array<{ id: string; name: string; provider: string }> }; error?: string };
        if (!response.ok || !body.ok) throw new Error(body.error ?? "开发模板加载失败");
        setTemplates(body.result?.templates ?? []);
        setLoopVersions(normalizeDevelopmentTemplateLoopVersions(body.result?.loopVersions));
        setReleaseAgents(body.result?.agentProfiles ?? []);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setDevelopmentError(cause instanceof Error ? cause.message : "开发模板加载失败");
      });
    return () => controller.abort();
  }, [canEdit, projectId, section, spaceId]);

  useEffect(() => {
    if (!canEdit || !projectId || section !== "environment") return;
    const controller = new AbortController();
    void fetch(`/api/projects/${encodeURIComponent(projectId)}/mcp-configuration`, { signal: controller.signal })
      .then(async (response) => {
        const body = await response.json() as {
          ok?: boolean;
          result?: {
            configuration?: unknown;
            configurationInvalid?: boolean;
          };
          error?: string;
        };
        if (!response.ok || !body.ok) throw new Error(body.error ?? "项目 MCP 配置加载失败");
        const configuration = body.result?.configuration === null || body.result?.configuration === undefined
          ? { schemaVersion: 1 as const, servers: [] }
          : normalizeProjectMcpConfiguration(body.result.configuration);
        setMcpConfiguration(configuration);
        setMcpInvalid(body.result?.configurationInvalid === true);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setMcpError(cause instanceof Error ? cause.message : "项目 MCP 配置加载失败");
      })
      .finally(() => setMcpLoading(false));
    return () => controller.abort();
  }, [canEdit, projectId, section]);

  if (!canEdit) return null;
  const activeTemplate = selectedTemplate(templates, developmentTemplateKey ?? "", developmentTemplateVersion ?? 0);
  const persistedPrevious = { developmentLoopVersionId, releaseLoopVersionId };
  const selected = selectedTemplate(templates, templateKey, templateVersion);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shortCode: value, expectedVersion: version }),
      });
      const body = await response.json() as { error?: string; code?: string };
      if (!response.ok) throw new Error(body.error ?? (body.code === "version_conflict" ? "项目已被其他人更新，请刷新后重试。" : "项目简称保存失败。"));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "项目简称保存失败。");
    } finally {
      setPending(false);
    }
  }

  async function submitDevelopmentMode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (developmentPending) return;
    if (!templateKey || !production.trim() || !staging.trim() || !releaseAgent) {
      setDevelopmentError("请填写开发模式、生产分支、预发分支和发版 Agent。");
      return;
    }
    if (production.trim() === staging.trim()) {
      setDevelopmentError("预发分支不能与生产分支相同。");
      return;
    }
    if (developmentConfigured && !upgradeConfirmed) {
      setUpgradeConfirmed(true);
      setDevelopmentError(null);
      return;
    }
    setDevelopmentPending(true);
    setDevelopmentError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(developmentConfigured ? {
          expectedVersion: version,
          developmentTemplateUpgrade: {
            key: templateKey,
            version: templateVersion,
            config: { productionBranch: production.trim(), stagingBranch: staging.trim(), releaseAgentProfileId: releaseAgent, taskBranchPattern: "{year}-{shortId}" },
          },
        } : {
          developmentTemplateKey: templateKey,
          developmentTemplateVersion: templateVersion,
          developmentTemplateConfig: { productionBranch: production.trim(), stagingBranch: staging.trim(), releaseAgentProfileId: releaseAgent, taskBranchPattern: "{year}-{shortId}" },
          expectedVersion: version,
        }),
      });
      const body = await response.json() as { ok: boolean; error?: string; code?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? (body.code === "version_conflict" ? "项目已被其他人更新，请刷新后重试。" : "开发模式保存失败。"));
      router.refresh();
    } catch (cause) {
      setDevelopmentError(cause instanceof Error ? cause.message : "开发模式保存失败。");
    } finally {
      setDevelopmentPending(false);
    }
  }

  async function submitEnvironment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEnvironmentPending(true); setEnvironmentError(null);
    try {
      const entries = environmentEntries.map(({ id, ...entry }) => id && /^[a-f0-9]{32}$/u.test(id) ? { id, ...entry } : entry);
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: version, environmentConfiguration: { schemaVersion: 1, entries, ...(workerRuntime ? { workerRuntime } : {}) } }) });
      const body = await response.json() as { ok: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "环境配置保存失败");
      router.refresh();
    } catch (cause) { setEnvironmentError(cause instanceof Error ? cause.message : "环境配置保存失败"); }
    finally { setEnvironmentPending(false); }
  }

  function editEnvironment(index: number) {
    setEditingEnvironmentIndex(index);
    setEnvironmentDraft(environmentEntries[index] ?? emptyEnvironmentEntry());
  }

  function saveEnvironmentDraft() {
    const name = environmentDraft.name.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*$/u.test(name) || !environmentDraft.purpose.trim() || !environmentDraft.reference.trim() || environmentDraft.executionTargets.length === 0) {
      setEnvironmentError("请填写有效的变量名、用途、执行端与来源引用。");
      return;
    }
    const next = { ...environmentDraft, name, purpose: environmentDraft.purpose.trim(), reference: environmentDraft.reference.trim() };
    setEnvironmentEntries((current) => editingEnvironmentIndex === null ? [...current, next] : current.map((entry, index) => index === editingEnvironmentIndex ? next : entry));
    setEditingEnvironmentIndex(null); setEnvironmentDraft(emptyEnvironmentEntry()); setEnvironmentError(null);
  }

  function editMcpServer(index: number) {
    const server = mcpConfiguration.servers[index];
    if (!server) return;
    setEditingMcpIndex(index);
    setMcpDraft(draftFromServer(server));
    setMcpError(null);
  }

  function saveMcpDraft() {
    try {
      const server = serverFromDraft(mcpDraft);
      const duplicate = mcpConfiguration.servers.some((candidate, index) => index !== editingMcpIndex
        && candidate.name.toLowerCase() === server.name.toLowerCase());
      if (duplicate) throw new Error("MCP 服务名不能重复");
      const next = editingMcpIndex === null
        ? [...mcpConfiguration.servers, server]
        : mcpConfiguration.servers.map((candidate, index) => index === editingMcpIndex ? server : candidate);
      setMcpConfiguration(normalizeProjectMcpConfiguration({ schemaVersion: 1, servers: next }));
      setEditingMcpIndex(null);
      setMcpDraft(emptyMcpDraft());
      setMcpError(null);
    } catch (cause) {
      setMcpError(mcpErrorMessage(cause));
    }
  }

  function removeMcpServer(index: number) {
    setMcpConfiguration((current) => ({
      ...current,
      servers: current.servers.filter((_, itemIndex) => itemIndex !== index),
    }));
    if (editingMcpIndex === index) {
      setEditingMcpIndex(null);
      setMcpDraft(emptyMcpDraft());
    }
  }

  function toggleMcpServer(index: number) {
    setMcpConfiguration((current) => normalizeProjectMcpConfiguration({
      ...current,
      servers: current.servers.map((server, itemIndex) => itemIndex === index ? { ...server, enabled: !server.enabled } : server),
    }));
  }

  async function saveMcpConfiguration() {
    setMcpPending(true);
    setMcpError(null);
    try {
      const normalized = normalizeProjectMcpConfiguration(mcpConfiguration);
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/mcp-configuration`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: version, configuration: normalized }),
      });
      const body = await response.json() as { ok?: boolean; result?: unknown; error?: string; code?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? (body.code === "version_conflict" ? "项目已被其他人更新，请刷新后重试。" : "项目 MCP 配置保存失败"));
      setMcpConfiguration(normalized);
      setMcpInvalid(false);
      router.refresh();
    } catch (cause) {
      setMcpError(mcpErrorMessage(cause));
    } finally {
      setMcpPending(false);
    }
  }

  const overviewBlock = section === "overview" ? (
    <section className="dashboard-detail-section">
      <header>
        <strong>基础信息与开发配置</strong>
        <small>项目名称与目标由项目归属维护；开发模式决定任务分支、测试与发布门禁</small>
      </header>
      <form className="grid gap-2" onSubmit={(event) => void submitDevelopmentMode(event)}>
      <div className="dashboard-detail-fields">
        <label className="dashboard-detail-field">
          <small>项目名称</small>
          <input aria-label="项目名称" value={projectName} readOnly />
        </label>
        <label className="dashboard-detail-field">
          <small>项目目标</small>
          <input aria-label="项目目标" value={objective ?? ""} readOnly placeholder="尚未填写项目目标" />
        </label>
        <label className="dashboard-detail-field">
          <small>开发模式</small>
          <select aria-label="开发模式" value={templateKey ? templateOptionValue(templateKey, templateVersion) : ""} onChange={(event) => { const template = templates.find((candidate) => templateOptionValue(candidate.key, candidate.version) === event.target.value); setTemplateKey(template?.key ?? ""); setTemplateVersion(template?.version ?? 1); setUpgradeConfirmed(false); }} disabled={developmentPending}>
            <option value="">请选择</option>
            {templates.map((template) => <option key={templateOptionValue(template.key, template.version)} value={templateOptionValue(template.key, template.version)}>{template.name} · v{template.version}</option>)}
          </select>
        </label>
        <label className="dashboard-detail-field">
          <small>发版 Agent</small>
          <select aria-label="发版 Agent" value={releaseAgent} onChange={(event) => setReleaseAgent(event.target.value)} disabled={developmentPending}>
            <option value="">请选择</option>
            {releaseAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.provider}</option>)}
          </select>
        </label>
        <label className="dashboard-detail-field">
          <small>生产分支</small>
          <input aria-label="生产分支" value={production} onChange={(event) => setProduction(event.target.value)} disabled={developmentPending} placeholder="main" />
        </label>
        <label className="dashboard-detail-field">
          <small>预发分支</small>
          <input aria-label="预发分支" value={staging} onChange={(event) => setStaging(event.target.value)} disabled={developmentPending} placeholder="staging" />
        </label>
      </div>
        <div className="dashboard-decision-actions">
          <button type="submit" className="dashboard-primary-button" disabled={developmentPending || !templates.length}>
            {developmentPending ? "保存中" : developmentConfigured ? upgradeConfirmed ? "确认升级" : "准备升级" : "保存概览"}
          </button>
          {developmentError ? <span role="alert" className="dashboard-footnote">{developmentError}</span> : null}
        </div>
        {developmentConfigured && upgradeConfirmed ? <UpgradeDisclosure previous={activeTemplate} next={selected} persistedPrevious={persistedPrevious} loopVersions={loopVersions} /> : null}
      </form>
    </section>
  ) : null;

  // The reviewed overview renders its sections as direct children of the tab
  // panel, so it must not gain an extra wrapper level.
  if (section === "overview") return overviewBlock;

  return (
    <div className="dashboard-project-settings-panels">
      {(section === "all" || section === "short-code") ? <section className="dashboard-detail-section dashboard-settings-short-code">
        <header><div><strong>项目简称</strong><small>用于任务编号前缀</small></div></header>
        <p className="dashboard-detail-lead">2–12 位大写字母或数字；修改后新任务使用新前缀，历史任务编号保持不变。</p>
        <form className="dashboard-settings-form dashboard-settings-form--narrow" onSubmit={submit}>
        <label className="dashboard-detail-field" htmlFor="project-short-code">
          <small>项目简称</small>
          <input id="project-short-code" aria-label="项目简称" aria-describedby="project-short-code-help" value={value} onChange={(event) => setValue(event.target.value.toUpperCase().replace(/[^A-Z0-9]/gu, "").slice(0, 12))} disabled={pending} required minLength={2} maxLength={12} />
          <span id="project-short-code-help" className="dashboard-footnote">同一 Space 内不能重复。</span>
        </label>
        {error ? <p role="alert" className="dashboard-footnote">{error}</p> : null}
        <div className="dashboard-decision-actions">
          <button type="submit" className="dashboard-primary-button" disabled={pending || value.trim().length < 2}>
            {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" size={14} aria-hidden="true" /> : null}
            {pending ? "保存中" : "保存简称"}
          </button>
        </div>
        </form>
      </section> : null}
      {section === "all" ? <Panel title="开发模式">
        {developmentConfigured ? <div className="grid gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{developmentTemplateKey === "branch-development" ? "分支开发" : developmentTemplateKey}</span><span className="rounded-full bg-[#dafbe1] px-2 py-0.5 text-xs font-semibold text-[#1a7f37]">已配置</span></div>
          <dl className="grid gap-2 sm:grid-cols-3"><div><dt className="text-xs text-[#5d6b83]">生产分支</dt><dd className="font-mono text-[#17233a]">{productionBranch ?? "未设置"}</dd></div><div><dt className="text-xs text-[#5d6b83]">预发分支</dt><dd className="font-mono text-[#17233a]">{stagingBranch ?? "未设置"}</dd></div><div><dt className="text-xs text-[#5d6b83]">发版 Agent</dt><dd className="text-[#17233a]">{releaseAgents.find((agent) => agent.id === releaseAgentProfileId)?.name ?? releaseAgentProfileId ?? "未设置"}</dd></div></dl>
          <p className="text-xs leading-5 text-[#5d6b83]">该项目已绑定任务开发 Loop 和里程碑 Loop。配置变更只影响后续新运行，不会修改已经创建的 Loop 运行。</p>
        </div> : null}
        <form className="mt-4 grid gap-4 border-t border-[#dde4ee] pt-4" onSubmit={(event) => void submitDevelopmentMode(event)}>
          <div className="grid gap-2 border border-[#ccd5e1] bg-[#f2f5fa] p-3 text-sm leading-5 text-[#5d6b83]">
            <p><strong className="text-[#17233a]">开发模式是什么？</strong>它是一组项目级约束，决定任务分支规则、预发合并方式、业务测试和生产发布门禁。初始化后会一次性绑定两个 Loop，后续按模板执行。</p>
            {selectedTemplate(templates, templateKey, templateVersion)?.kind === "branch-development" ? <p><strong className="text-[#17233a]">分支开发模式会做什么？</strong>每个任务在独立的 <code className="font-mono text-[#17233a]">{"{year}-{shortId}"}</code> 分支完成并测试，不直接进入预发；里程碑发版时，系统逐一合入任务分支、处理冲突、重跑业务测试，人工确认通过后才进入生产。</p> : <p><strong className="text-[#17233a]">当前模板会做什么？</strong>它会按模板定义初始化项目约束，并绑定对应的 Loop；选择模板后，下方会显示该模板的分支、集成和触发策略。</p>}
          </div>
          <label className="grid max-w-md gap-1.5 text-sm font-semibold" htmlFor="project-development-template">开发模式<select id="project-development-template" aria-label="开发模式" value={templateKey ? templateOptionValue(templateKey, templateVersion) : ""} onChange={(event) => { const template = templates.find((candidate) => templateOptionValue(candidate.key, candidate.version) === event.target.value); setTemplateKey(template?.key ?? ""); setTemplateVersion(template?.version ?? 1); setUpgradeConfirmed(false); }} disabled={developmentPending} className="h-10 rounded-md border border-[#ccd5e1] bg-white px-3 text-sm font-normal"><option value="">请选择</option>{templates.map((template) => <option key={`${template.key}:${template.version}`} value={templateOptionValue(template.key, template.version)}>{template.name}</option>)}</select></label>
          {selected ? <><TemplatePreview template={selected} /><DevelopmentTemplateLoopPreviews template={selected} loopVersions={loopVersions} /></> : <p className="text-xs text-[#5d6b83]">请选择一个模板查看它的具体约束，再填写分支和发版 Agent。</p>}
          <div className="grid gap-4 sm:grid-cols-2"><label className="grid gap-1.5 text-sm font-semibold" htmlFor="project-production-branch">生产分支<input id="project-production-branch" aria-label="生产分支" value={production} onChange={(event) => setProduction(event.target.value)} disabled={developmentPending} className="h-10 rounded-md border border-[#ccd5e1] bg-white px-3 font-mono text-sm font-normal" /></label><label className="grid gap-1.5 text-sm font-semibold" htmlFor="project-staging-branch">预发分支<input id="project-staging-branch" aria-label="预发分支" value={staging} onChange={(event) => setStaging(event.target.value)} disabled={developmentPending} className="h-10 rounded-md border border-[#ccd5e1] bg-white px-3 font-mono text-sm font-normal" /></label></div>
          <label className="grid max-w-md gap-1.5 text-sm font-semibold" htmlFor="project-release-agent">发版 Agent<select id="project-release-agent" aria-label="发版 Agent" value={releaseAgent} onChange={(event) => setReleaseAgent(event.target.value)} disabled={developmentPending} className="h-10 rounded-md border border-[#ccd5e1] bg-white px-3 text-sm font-normal"><option value="">请选择</option>{releaseAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.provider}</option>)}</select></label>
          {developmentError ? <p role="alert" className="text-sm text-[#cf222e]">{developmentError}</p> : null}
          {developmentConfigured && upgradeConfirmed ? <UpgradeDisclosure previous={activeTemplate} next={selected} persistedPrevious={persistedPrevious} loopVersions={loopVersions} /> : null}
          <div><WorkbenchButton type="submit" size="small" variant="primary" disabled={developmentPending || !templates.length}>{developmentPending ? "保存中" : developmentConfigured ? upgradeConfirmed ? "确认升级" : "准备升级" : "初始化开发模式"}</WorkbenchButton></div>
        </form>
      </Panel> : null}
      {(section === "all" || section === "environment") ? <section className="dashboard-detail-section dashboard-settings-environment">
        <header>
          <div><strong>环境与凭证</strong><small>变量声明、凭据引用与仓库配置；凭据值由执行网关托管</small></div>
          {gatewayManageHref ? <WorkbenchButton href={gatewayManageHref} target="_blank" rel="noreferrer" size="small" variant="primary"><KeyRound size={14} aria-hidden="true" />打开执行网关维护凭证与模型站点</WorkbenchButton> : null}
        </header>
        <p className="mb-3 rounded-md border border-[#dde4ee] bg-[#eef3fa] px-3 py-2 text-xs leading-5 text-[#5d6b83]">凭证值、上游模型密钥和模型站点仅在本执行网关保存。这里只维护变量名、用途和执行范围。</p>
        <form className="dashboard-settings-form" onSubmit={(event) => void submitEnvironment(event)}>
          <p className="text-xs leading-5 text-[#5d6b83]">项目只维护一套环境配置。这里保存变量名、用途、执行端、来源和状态，不保存 Token、密码或其他明文凭证。当前配置版本：{environmentConfigurationVersion ?? 1}</p>
          <details className="dashboard-settings-advanced"><summary><span><strong>运行环境与缓存</strong><small>开发环境、挂载目录与非敏感运行变量</small></span><span aria-hidden="true">展开</span></summary><ProjectWorkerRuntimeEnvironment value={workerRuntime} onChange={setWorkerRuntime} /></details>
          <div className="dashboard-settings-list dashboard-environment-list">{environmentEntries.map((entry, index) => <div key={entry.id ?? entry.name} className="grid gap-2 rounded-md border border-[#ccd5e1] bg-white p-3 text-sm"><div className="flex items-center justify-between"><span className="font-mono font-semibold">{entry.name}</span><span className={entry.status === "configured" ? "text-[#1a7f37]" : "text-[#9a6700]"}>{entry.sourceType === "humanthread" ? "已声明 · 待网关核验" : entry.status === "configured" ? "已配置" : entry.status === "missing" ? "待补充" : "待校验"}</span></div><span className="text-xs text-[#5d6b83]">{entry.purpose} · {entry.sourceType} · {entry.executionTargets.join("、")}</span>{entry.sourceType === "humanthread" ? <span className="rounded border border-[#dde4ee] bg-[#f2f5fa] px-2 py-1.5 text-xs leading-5 text-[#5d6b83]">凭据值由本地执行网关托管；这里只声明变量名和执行范围。</span> : null}{declarationsReadOnly ? null : <div className="flex gap-3"><button type="button" className="text-xs text-[#0969da]" onClick={() => editEnvironment(index)}>编辑 {entry.name}</button><button type="button" className="text-xs text-[#cf222e]" onClick={() => setEnvironmentEntries((current) => current.filter((_, itemIndex) => itemIndex !== index))}>删除 {entry.name}</button></div>}</div>)}</div>
          {environmentEntries.length === 0 ? <p className="text-sm text-[#5d6b83]">尚未配置环境项，可在后续引导中添加。</p> : null}
          {declarationsReadOnly
            ? <p className="rounded-md border border-[#dde4ee] bg-[#eef3fa] px-3 py-2 text-xs leading-5 text-[#5d6b83]">凭证需求声明已由本地执行网关承载。请点右上角“打开执行网关维护凭证与模型站点”，在网关「环境凭证」中新增、轮换或撤销；平台这里只保留只读展示，避免两处配置不一致。</p>
            : <details className="dashboard-settings-advanced"><summary><span><strong>{editingEnvironmentIndex === null ? "新增环境配置" : `编辑 ${environmentDraft.name || "环境配置"}`}</strong><small>变量名、用途、执行端与来源</small></span><span aria-hidden="true">展开</span></summary><fieldset className="grid gap-3 rounded-md border border-[#ccd5e1] bg-[#f2f5fa] p-3"><legend className="sr-only">{editingEnvironmentIndex === null ? "新增环境配置" : `编辑 ${environmentDraft.name || "环境配置"}`}</legend><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><label className="grid gap-1 text-xs font-semibold">环境变量名<input aria-label="环境变量名" value={environmentDraft.name} onChange={(event) => { const name = event.currentTarget.value; setEnvironmentDraft((draft) => ({ ...draft, name })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label><label className="grid gap-1 text-xs font-semibold">配置用途<input aria-label="配置用途" value={environmentDraft.purpose} onChange={(event) => { const purpose = event.currentTarget.value; setEnvironmentDraft((draft) => ({ ...draft, purpose })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal" /></label><label className="grid gap-1 text-xs font-semibold">来源类型<select aria-label="来源类型" value={environmentDraft.sourceType} onChange={(event) => { const sourceType = event.currentTarget.value as EnvironmentEntry["sourceType"]; setEnvironmentDraft((draft) => ({ ...draft, sourceType })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal"><option value="humanthread">HumanThread 托管</option><option value="nacos">Nacos</option><option value="project_file">项目配置文件</option><option value="process">进程环境</option></select></label><label className="grid gap-1 text-xs font-semibold">来源引用<input aria-label="来源引用" value={environmentDraft.reference} onChange={(event) => { const reference = event.currentTarget.value; setEnvironmentDraft((draft) => ({ ...draft, reference })); }} placeholder="变量名或配置路径" className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal" /></label></div><div className="flex flex-wrap gap-3 text-xs"><span className="font-semibold">可用端：</span>{(["worker", "local_agent"] as const).map((target) => <label key={target} className="flex items-center gap-1"><input type="checkbox" checked={environmentDraft.executionTargets.includes(target)} onChange={(event) => { const checked = event.currentTarget.checked; setEnvironmentDraft((draft) => ({ ...draft, executionTargets: checked ? [...draft.executionTargets, target] : draft.executionTargets.filter((item) => item !== target) })); }} />{target === "worker" ? "Worker" : "Local Agent"}</label>)}<label className="flex items-center gap-1">状态<select aria-label="配置状态" value={environmentDraft.status} onChange={(event) => { const status = event.currentTarget.value as EnvironmentEntry["status"]; setEnvironmentDraft((draft) => ({ ...draft, status })); }} className="rounded border border-[#ccd5e1] bg-white px-1"><option value="missing">待补充</option><option value="unverified">待校验</option><option value="configured">已声明</option></select></label></div><div className="flex gap-2"><WorkbenchButton type="button" size="small" onClick={saveEnvironmentDraft}>添加到列表</WorkbenchButton>{editingEnvironmentIndex !== null ? <WorkbenchButton type="button" size="small" variant="secondary" onClick={() => { setEditingEnvironmentIndex(null); setEnvironmentDraft(emptyEnvironmentEntry()); }}>取消编辑</WorkbenchButton> : null}</div></fieldset></details>}
          {environmentError ? <p role="alert" className="text-sm text-[#cf222e]">{environmentError}</p> : null}
          <div><WorkbenchButton type="submit" size="small" variant="primary" disabled={environmentPending}>{environmentPending ? "保存中" : "保存环境配置"}</WorkbenchButton></div>
        </form>
        {section === "environment" ? <details className="dashboard-settings-advanced"><summary><span><strong>项目仓库与凭证</strong><small>仓库提供方、加密凭证与真实拉取校验</small></span><span aria-hidden="true">展开</span></summary><ProjectRepositoryCredentialWizard
          projectId={projectId}
          version={version}
          canEdit={canEdit}
          gatewayManageHref={gatewayManageHref}
          {...(workerResource?.repositoryUrl ? { initialRepositoryUrl: workerResource.repositoryUrl } : {})}
          {...(workerResource?.branchPolicy.allowedBranches ? { initialBranches: workerResource.branchPolicy.allowedBranches } : {})}
        /></details> : null}
      </section> : null}
      {section === "environment" ? <section className="dashboard-detail-section dashboard-settings-mcp">
        <header><div><strong>MCP 服务</strong><small>项目 Worker 内的 Codex 工具服务</small></div></header>
        <p className="text-xs leading-5 text-[#5d6b83]">平台只保存服务地址、命令与凭证引用，不连接 MCP 服务。Worker 领取项目任务时会把这些配置写入隔离的 Codex <code className="font-mono">config.toml</code>，实际访问由 Worker 发起。</p>
        {mcpInvalid ? <p role="alert" className="text-sm text-[#9a6700]">当前项目 MCP 配置无法解析，保存前请检查并修正下面的服务配置。</p> : null}
        {mcpLoading ? <p className="text-sm text-[#5d6b83]">正在加载 MCP 配置…</p> : null}
        <div className="dashboard-settings-list">
          {mcpConfiguration.servers.map((server, index) => <div key={server.id} className="grid gap-2 rounded-md border border-[#ccd5e1] bg-white p-3 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="grid gap-1">
                <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{server.name}</span><span className="rounded-full bg-[#ddf4ff] px-2 py-0.5 text-xs font-semibold text-[#0969da]">{mcpTransportLabel(server.transport)}</span><span className={server.enabled ? "text-xs text-[#1a7f37]" : "text-xs text-[#9a6700]"}>{server.enabled ? "已启用" : "已停用"}</span></div>
                <span className="break-all font-mono text-xs text-[#5d6b83]">{server.transport === "streamable_http" ? server.url : [server.command, ...server.args].join(" ")}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="text-xs text-[#0969da]" onClick={() => toggleMcpServer(index)}>{server.enabled ? "停用" : "启用"} {server.name}</button>
                <button type="button" className="text-xs text-[#0969da]" onClick={() => editMcpServer(index)}>编辑 {server.name}</button>
                <button type="button" className="text-xs text-[#cf222e]" onClick={() => removeMcpServer(index)}>删除 {server.name}</button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1 text-xs text-[#5d6b83]"><span>启动超时 {server.startupTimeoutSec}s</span><span>·</span><span>工具超时 {server.toolTimeoutSec}s</span>{server.enabledTools.length > 0 ? <><span>·</span><span>启用工具 {server.enabledTools.join("、")}</span></> : null}{server.disabledTools.length > 0 ? <><span>·</span><span>禁用工具 {server.disabledTools.join("、")}</span></> : null}</div>
            {mcpSecretRefs(server).length > 0 ? <div className="grid gap-1 text-xs text-[#5d6b83]">{mcpSecretRefs(server).map((secretRef) => <span key={secretRef} className="rounded border border-[#dde4ee] bg-[#f2f5fa] px-2 py-1.5"><code className="font-mono text-[#17233a]">{secretRef}</code><span className="ml-2">凭据值由本地执行网关托管</span></span>)}</div> : <span className="text-xs text-[#5d6b83]">未引用托管凭证</span>}
          </div>)}
        </div>
        {mcpConfiguration.servers.length === 0 && !mcpLoading ? <p className="text-sm text-[#5d6b83]">尚未配置 MCP 服务。</p> : null}
        <details className="dashboard-settings-advanced"><summary><span><strong>{editingMcpIndex === null ? "新增 MCP 服务" : `编辑 ${mcpDraft.name || "MCP 服务"}`}</strong><small>远程 HTTP 或容器内 stdio</small></span><span aria-hidden="true">展开</span></summary>
          <fieldset className="grid gap-3 rounded-md border border-[#ccd5e1] bg-[#f2f5fa] p-3">
            <legend className="sr-only">{editingMcpIndex === null ? "新增 MCP 服务" : `编辑 ${mcpDraft.name || "MCP 服务"}`}</legend>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <label className="grid gap-1 text-xs font-semibold">MCP 服务名<input aria-label="MCP 服务名" value={mcpDraft.name} onChange={(event) => { const name = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, name })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label>
              <label className="grid gap-1 text-xs font-semibold">MCP 传输方式<select aria-label="MCP 传输方式" value={mcpDraft.transport} onChange={(event) => { const transport = event.currentTarget.value as McpDraft["transport"]; setMcpDraft((draft) => ({ ...draft, transport })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal"><option value="streamable_http">streamable HTTP</option><option value="stdio">stdio</option></select></label>
              <label className="flex items-center gap-2 pt-5 text-xs font-semibold"><input type="checkbox" aria-label="启用 MCP 服务" checked={mcpDraft.enabled} onChange={(event) => { const enabled = event.currentTarget.checked; setMcpDraft((draft) => ({ ...draft, enabled })); }} />启用该服务</label>
              <label className="grid gap-1 text-xs font-semibold">启动超时（秒）<input aria-label="MCP 启动超时（秒）" type="number" min={1} max={120} value={mcpDraft.startupTimeoutSec} onChange={(event) => { const startupTimeoutSec = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, startupTimeoutSec })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal" /></label>
              <label className="grid gap-1 text-xs font-semibold">工具超时（秒）<input aria-label="MCP 工具超时（秒）" type="number" min={1} max={3600} value={mcpDraft.toolTimeoutSec} onChange={(event) => { const toolTimeoutSec = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, toolTimeoutSec })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal" /></label>
            </div>
            {mcpDraft.transport === "streamable_http" ? <div className="grid gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="grid gap-1 text-xs font-semibold">MCP 地址<input aria-label="MCP 地址" value={mcpDraft.url} onChange={(event) => { const url = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, url })); }} placeholder="https://mcp.internal/mcp" className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label>
                <label className="grid gap-1 text-xs font-semibold">MCP 鉴权方式<select aria-label="MCP 鉴权方式" value={mcpDraft.authMode} onChange={(event) => { const authMode = event.currentTarget.value as McpDraft["authMode"]; setMcpDraft((draft) => ({ ...draft, authMode })); }} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 text-sm font-normal"><option value="none">无鉴权</option><option value="bearer">Bearer</option><option value="header">自定义 Header</option></select></label>
              </div>
              {mcpDraft.authMode === "bearer" ? <label className="grid max-w-md gap-1 text-xs font-semibold">Bearer 凭证名<input aria-label="Bearer 凭证名" value={mcpDraft.bearerTokenRef} onChange={(event) => { const bearerTokenRef = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, bearerTokenRef })); }} placeholder="HT_MCP_LENS_TOKEN" className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label> : null}
              {mcpDraft.authMode === "header" ? <div className="grid gap-2">{mcpDraft.headers.map((header, index) => <div key={index} className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-xs font-semibold">Header 名称<input aria-label={index === 0 ? "Header 名称" : `Header ${index + 1} 名称`} value={header.name} onChange={(event) => { const name = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, headers: draft.headers.map((item, itemIndex) => itemIndex === index ? { ...item, name } : item) })); }} placeholder={index === 0 ? "X-Tenant" : "X-Project"} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label><div className="grid gap-1"><label className="grid gap-1 text-xs font-semibold">Header 凭证名<input aria-label={index === 0 ? "Header 凭证名" : `Header ${index + 1} 凭证名`} value={header.secretRef} onChange={(event) => { const secretRef = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, headers: draft.headers.map((item, itemIndex) => itemIndex === index ? { ...item, secretRef } : item) })); }} placeholder={index === 0 ? "HT_MCP_LENS_TENANT" : "HT_MCP_PROJECT"} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label>{mcpDraft.headers.length > 1 ? <button type="button" className="justify-self-start text-xs text-[#cf222e]" onClick={() => setMcpDraft((draft) => ({ ...draft, headers: draft.headers.filter((_, itemIndex) => itemIndex !== index) }))}>删除 Header {index + 1}</button> : null}</div></div>)}<WorkbenchButton type="button" size="small" variant="secondary" onClick={() => setMcpDraft((draft) => ({ ...draft, headers: [...draft.headers, { name: "", secretRef: "" }] }))}>添加 Header</WorkbenchButton></div> : null}
            </div> : <div className="grid gap-3">
              <label className="grid gap-1 text-xs font-semibold">MCP 命令<input aria-label="MCP 命令" value={mcpDraft.command} onChange={(event) => { const command = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, command })); }} placeholder="/usr/local/bin/lens-mcp" className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label>
              <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-xs font-semibold">MCP 参数<textarea aria-label="MCP 参数" value={mcpDraft.argsText} onChange={(event) => { const argsText = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, argsText })); }} placeholder="每行一个参数" rows={3} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label><label className="grid gap-1 text-xs font-semibold">stdio 环境变量<textarea aria-label="stdio 环境变量" value={mcpDraft.envRefsText} onChange={(event) => { const envRefsText = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, envRefsText })); }} placeholder="HT_MCP_LOCAL_TOKEN" rows={3} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label></div>
            </div>}
            <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-xs font-semibold">启用工具<textarea aria-label="启用工具" value={mcpDraft.enabledToolsText} onChange={(event) => { const enabledToolsText = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, enabledToolsText })); }} placeholder="逗号或换行分隔，留空表示不限制" rows={2} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label><label className="grid gap-1 text-xs font-semibold">禁用工具<textarea aria-label="禁用工具" value={mcpDraft.disabledToolsText} onChange={(event) => { const disabledToolsText = event.currentTarget.value; setMcpDraft((draft) => ({ ...draft, disabledToolsText })); }} placeholder="逗号或换行分隔" rows={2} className="rounded border border-[#ccd5e1] bg-white px-2 py-2 font-mono text-sm font-normal" /></label></div>
            <div className="flex flex-wrap gap-2"><WorkbenchButton type="button" size="small" onClick={saveMcpDraft}>添加到 MCP 服务</WorkbenchButton>{editingMcpIndex !== null ? <WorkbenchButton type="button" size="small" variant="secondary" onClick={() => { setEditingMcpIndex(null); setMcpDraft(emptyMcpDraft()); }}>取消编辑</WorkbenchButton> : null}</div>
          </fieldset>
        </details>
        {mcpError ? <p role="alert" className="text-sm text-[#cf222e]">{mcpError}</p> : null}
        <div><WorkbenchButton type="button" size="small" variant="primary" onClick={() => void saveMcpConfiguration()} disabled={mcpPending || mcpLoading}>{mcpPending ? "保存中" : "保存 MCP 配置"}</WorkbenchButton></div>
      </section> : null}
    </div>
  );
}

function readConfigString(value: unknown, key: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" ? candidate : "";
}

type EnvironmentEntry = {
  id?: string;
  name: string;
  purpose: string;
  executionTargets: Array<"local_agent" | "worker">;
  sourceType: "humanthread" | "nacos" | "project_file" | "process";
  sourceConfig?: { projectPath?: string; namespace?: string; group?: string; dataId?: string };
  status: "configured" | "missing" | "unverified";
  reference: string;
  revision: number;
};

function readEnvironmentConfiguration(value: unknown): { entries: EnvironmentEntry[]; workerRuntime?: WorkerRuntimeEnvironment } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { entries: [] };
  const workerRuntimeResult = workerRuntimeEnvironmentSchema.safeParse((value as { workerRuntime?: unknown }).workerRuntime);
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return workerRuntimeResult.success ? { entries: [], workerRuntime: workerRuntimeResult.data } : { entries: [] };
  return { entries: entries.flatMap((candidate): EnvironmentEntry[] => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const item = candidate as Partial<EnvironmentEntry>;
    return typeof item.id === "string" && typeof item.name === "string" && typeof item.purpose === "string" && typeof item.reference === "string"
      && Array.isArray(item.executionTargets) && (item.sourceType === "humanthread" || item.sourceType === "nacos" || item.sourceType === "project_file" || item.sourceType === "process")
      && (item.status === "configured" || item.status === "missing" || item.status === "unverified") && typeof item.revision === "number"
      ? [{ id: item.id, name: item.name, purpose: item.purpose, reference: item.reference, executionTargets: item.executionTargets.filter((target): target is "local_agent" | "worker" => target === "local_agent" || target === "worker"), sourceType: item.sourceType, status: item.status, revision: item.revision, ...(item.sourceConfig && typeof item.sourceConfig === "object" ? { sourceConfig: item.sourceConfig } : {}) }]
      : [];
  }), ...(workerRuntimeResult.success ? { workerRuntime: workerRuntimeResult.data } : {}) };
}

function emptyEnvironmentEntry(): EnvironmentEntry {
  return { name: "", purpose: "", executionTargets: ["worker"], sourceType: "humanthread", reference: "", status: "missing", revision: 1 };
}

type DevelopmentTemplatePreview = {
  key: string;
  kind?: string;
  name: string;
  version: number;
  executionPolicy?: Record<string, unknown>;
  triggerPolicy?: Record<string, unknown>;
  developmentLoopVersionId?: string | null;
  releaseLoopVersionId?: string | null;
};

function selectedTemplate(templates: DevelopmentTemplatePreview[], key: string, version: number) {
  return templates.find((template) => template.key === key && template.version === version) ?? null;
}

function templateOptionValue(key: string, version: number) {
  return JSON.stringify([key, version]);
}

function UpgradeDisclosure({ previous, next, persistedPrevious, loopVersions }: { previous: DevelopmentTemplatePreview | null; next: DevelopmentTemplatePreview | null; persistedPrevious: { developmentLoopVersionId?: string | null | undefined; releaseLoopVersionId?: string | null | undefined }; loopVersions: readonly DevelopmentTemplateLoopPreview[] }) {
  const changes = [
    ["任务开发 Loop", persistedPrevious.developmentLoopVersionId, next?.developmentLoopVersionId],
    ["里程碑 Loop", persistedPrevious.releaseLoopVersionId, next?.releaseLoopVersionId],
  ];
  return <div className="grid gap-2 border border-[#dde4ee] bg-[#fff8c5] p-3 text-xs leading-5 text-[#5d6b83]">
    <p>确认后将切换开发模式，并同时更新两个关联 Loop。每个 Loop 始终使用其当前激活版本。</p>
    <ul className="grid gap-1">{changes.map(([role, previousId, nextId]) => <li key={role}><span className="font-semibold text-[#17233a]">{role}</span>：{loopVersionLabel(previousId, loopVersions, "当前版本不可用")} 至 {loopVersionLabel(nextId, loopVersions, "目标版本不可用")}</li>)}</ul>
  </div>;
}

function loopVersionLabel(id: string | null | undefined, loopVersions: readonly DevelopmentTemplateLoopPreview[], fallback: string) {
  if (!id) return <code className="font-mono">{fallback}</code>;
  const version = loopVersions.find((candidate) => candidate.id === id);
  return <>{version?.definition?.name ?? fallback}</>;
}

function TemplatePreview({ template }: { template: DevelopmentTemplatePreview }) {
  const policy = template.executionPolicy ?? {};
  const triggers = template.triggerPolicy?.releaseTriggers;
  const branchPattern = typeof policy.taskBranchPattern === "string" ? policy.taskBranchPattern : "按模板定义";
  const integration = policy.integrationMode === "local_merge_test_push" ? "本地合并、测试后推送预发" : "按模板定义";
  return <div className="grid gap-2 border border-[#ccd5e1] p-3 text-xs leading-5 text-[#5d6b83]">
    <div className="font-semibold text-[#17233a]">{template.name}</div>
    <div className="grid gap-1 sm:grid-cols-3"><span>任务分支：<code className="font-mono text-[#17233a]">{branchPattern}</code></span><span>集成方式：{integration}</span><span>发版触发：{Array.isArray(triggers) && triggers.length > 0 ? triggers.map(String).join("、") : "按模板定义"}</span></div>
    <p>初始化后会生成一个任务开发 Loop 和一个里程碑 Loop；上方分支和 Agent 字段会写入项目配置，Loop 绑定始终解析到各自当前激活版本。</p>
  </div>;
}
