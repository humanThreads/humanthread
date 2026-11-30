"use client";

import { AlertTriangle, ArrowRightLeft, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

type MigrationEntry = {
  kind: "model_site" | "route" | "environment_credential";
  sourceRef: string;
  platformRef: string;
  name: string;
  provider: string | null;
  model: string | null;
  purpose: string | null;
  version: number;
  scopeRef: string | null;
  status: "pending" | "migrated" | "blocked";
  blockedReason: string | null;
};

type MigrationBlocker = { code: string; message: string; sourceRef: string | null };

type MigrationManifest = {
  projectId: string;
  haGroupId: string;
  bindingVersion: number;
  gatewayId: string | null;
  gatewayOnline: boolean;
  entries: MigrationEntry[];
  blockers: MigrationBlocker[];
  counts: { modelSites: number; routes: number; environmentCredentials: number; dependencyTasks: number };
};

type MigrationBatch = {
  batchId: string;
  projectId: string;
  bindingVersion: number;
  status: "created" | "prepared" | "dispatched" | "succeeded" | "failed" | "cleaned" | "rolled_back";
  manifest: MigrationManifest;
  receipt: {
    restartVerified: boolean;
    backupDigest: string;
    backupVerified: boolean;
    completedAt: string;
    entries: Array<{ sourceRef: string; version: number; scopeRef: string; result: string }>;
  } | null;
  cleanup: {
    modelSites: { before: number; after: number };
    environmentCredentials: { before: number; after: number };
    bootstrapTokens: { before: number; after: number };
    cleanedAt: string;
  } | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};

type MigrationProject = { projectId: string; name: string; haGroupId: string; bindingVersion: number };

type PanelData = {
  batches: MigrationBatch[];
  manifest: MigrationManifest | null;
  projects: MigrationProject[];
};

const STATUS_LABELS: Record<MigrationBatch["status"], string> = {
  created: "待下发",
  prepared: "已准备",
  dispatched: "等待网关回执",
  succeeded: "网关已接管",
  failed: "失败",
  cleaned: "旧密文已清理",
  rolled_back: "已回滚",
};

const KIND_LABELS: Record<MigrationEntry["kind"], string> = {
  model_site: "模型站点",
  route: "路由",
  environment_credential: "环境凭证",
};

export function GatewayMigrationPanel({ companyId, pollIntervalMs = 15_000 }: {
  companyId: string;
  pollIntervalMs?: number;
}) {
  const [projects, setProjects] = useState<MigrationProject[]>([]);
  const [projectId, setProjectId] = useState("");
  const [batches, setBatches] = useState<MigrationBatch[]>([]);
  const [manifest, setManifest] = useState<MigrationManifest | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // 迁移面板数据量较大，默认折叠；展开后才读取清单并轮询，避免门禁/设置页每次渲染都发起迁移请求。
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(async (targetProjectId: string, signal?: AbortSignal) => {
    const query = targetProjectId ? `?projectId=${encodeURIComponent(targetProjectId)}` : "";
    const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/gateway-migrations${query}`, {
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) throw new Error(typeof payload?.message === "string" ? payload.message : "迁移状态读取失败");
    const nextProjects = Array.isArray(payload?.projects) ? payload.projects as MigrationProject[] : [];
    setProjects(nextProjects);
    setBatches(Array.isArray(payload?.batches) ? payload.batches as MigrationBatch[] : []);
    setManifest(payload?.manifest && typeof payload.manifest === "object" ? payload.manifest as MigrationManifest : null);
    if (!targetProjectId && nextProjects[0]) setProjectId(nextProjects[0].projectId);
  }, [companyId]);

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    void load(projectId, controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : "迁移状态读取失败");
    });
    return () => controller.abort();
  }, [expanded, load, projectId]);

  useEffect(() => {
    if (!expanded || !projectId) return;
    const timer = window.setInterval(() => {
      void load(projectId).catch(() => undefined);
    }, pollIntervalMs);
    return () => window.clearInterval(timer);
  }, [expanded, load, pollIntervalMs, projectId]);

  async function act(action: "prepare" | "dispatch" | "cleanup" | "rollback", batchId?: string) {
    if (pending) return;
    setPending(true);
    setNotice(null);
    try {
      const body = action === "prepare"
        ? { action, projectId }
        : action === "rollback"
          ? { action, batchId, reason: "管理员在迁移页面回滚" }
          : { action, batchId };
      const response = await fetch(`/api/companies/${encodeURIComponent(companyId)}/gateway-migrations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) throw new Error(typeof payload?.message === "string" ? payload.message : "迁移操作失败");
      setNotice(action === "prepare" ? "已创建迁移批次，请确认无阻塞后下发网关。"
        : action === "dispatch" ? "已下发网关，等待回执、重启回读和备份恢复验证。"
          : action === "cleanup" ? "旧密文已清理，绑定、版本和审计记录保留。" : "已回滚，旧路径继续可用但不会下发新明文。");
      await load(projectId);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "迁移操作失败");
    } finally {
      setPending(false);
    }
  }

  const activeBatch = batches[0] ?? null;
  const ready = Boolean(projectId && manifest && manifest.blockers.length === 0 && manifest.gatewayOnline);

  return (
    <section className="dashboard-settings-section">
      <header className="dashboard-settings-section__header">
        <div>
          <h3><ArrowRightLeft aria-hidden="true" size={16} />模型与环境凭证迁移</h3>
          <p>将平台旧模型站点与环境凭证一次性迁入公司执行网关；平台只保留脱敏清单、版本和审计。</p>
        </div>
        <button
          type="button"
          className="dashboard-secondary-button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起迁移面板" : "展开迁移面板"}
        </button>
        <select
          aria-label="选择迁移项目"
          value={projectId}
          onChange={(event) => setProjectId(event.target.value)}
          disabled={pending || projects.length === 0}
        >
          {projects.length === 0 ? <option value="">暂无已绑定执行网关的项目</option> : null}
          {projects.map((project) => (
            <option key={project.projectId} value={project.projectId}>{project.name}</option>
          ))}
        </select>
      </header>

      {!expanded ? (
        <p className="dashboard-footnote">展开后可查看迁移清单、创建批次、下发网关、清理旧密文或回滚。</p>
      ) : null}
      {notice ? <p className="dashboard-footnote" role="status">{notice}</p> : null}
      {!expanded ? null : projects.length === 0 ? (
        <p className="dashboard-footnote">当前公司还没有绑定执行网关的项目，先完成项目绑定后再迁移。</p>
      ) : null}

      {manifest ? (
        <div className="dashboard-settings-grid">
          <article className="dashboard-settings-card">
            <header>
              <strong>迁移清单</strong>
              <span className={`dashboard-status ${ready ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>
                {ready ? "可迁移" : "存在阻塞"}
              </span>
            </header>
            <p className="dashboard-footnote">
              模型站点 {manifest.counts.modelSites} · 路由 {manifest.counts.routes} ·
              环境凭证 {manifest.counts.environmentCredentials} · 活跃任务 {manifest.counts.dependencyTasks}
            </p>
            {manifest.blockers.length > 0 ? (
              <ul className="dashboard-footnote">
                {manifest.blockers.map((blocker) => (
                  <li key={`${blocker.code}:${blocker.sourceRef ?? ""}`}>
                    <AlertTriangle aria-hidden="true" size={13} /> {blocker.message}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="dashboard-settings-list">
              {manifest.entries.map((entry) => (
                <div key={entry.sourceRef} className="dashboard-settings-row">
                  <span className="dashboard-settings-row__icon"><ArrowRightLeft aria-hidden="true" size={14} /></span>
                  <span className="dashboard-settings-row__body">
                    <strong>{entry.name}</strong>
                    <small>
                      {KIND_LABELS[entry.kind]} · v{entry.version}
                      {entry.provider ? ` · ${entry.provider}` : ""}
                      {entry.model ? ` · ${entry.model}` : ""}
                      {entry.purpose ? ` · ${entry.purpose}` : ""}
                      {entry.scopeRef ? ` · 作用域 ${entry.scopeRef.slice(0, 8)}` : " · 等待网关返回作用域指纹"}
                    </small>
                  </span>
                  <span className={`dashboard-status ${entry.status === "migrated" ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>
                    {entry.status === "migrated" ? "已迁移" : entry.status === "blocked" ? "阻塞" : "待迁移"}
                  </span>
                </div>
              ))}
            </div>
          </article>

          <article className="dashboard-settings-card">
            <header>
              <strong>迁移控制</strong>
              <span className="dashboard-footnote">批次 {activeBatch ? activeBatch.batchId.slice(0, 8) : "未创建"}</span>
            </header>
            <p className="dashboard-footnote">
              顺序：创建批次 → 下发网关 → 网关回执（身份、公司、HA 组、项目、绑定版本、条目版本匹配）→
              重启回读 + 加密备份恢复验证 → 清理平台旧密文。任一步失败都不会提前清理。
            </p>
            <div className="dashboard-settings-row__actions">
              <button type="button" className="dashboard-primary-button" disabled={pending || !ready} onClick={() => void act("prepare")}>
                <ArrowRightLeft aria-hidden="true" size={14} />创建迁移批次
              </button>
              <button
                type="button"
                className="dashboard-secondary-button"
                disabled={pending || !activeBatch || activeBatch.status !== "created"}
                onClick={() => void act("dispatch", activeBatch!.batchId)}
              >
                <RefreshCw aria-hidden="true" size={14} />下发网关
              </button>
              {activeBatch?.status === "succeeded" ? (
                <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => void act("cleanup", activeBatch.batchId)}>
                  <Trash2 aria-hidden="true" size={14} />清理平台旧密文
                </button>
              ) : null}
              {activeBatch && activeBatch.status !== "cleaned" && activeBatch.status !== "rolled_back" ? (
                <button type="button" className="dashboard-secondary-button dashboard-secondary-button--danger" disabled={pending} onClick={() => void act("rollback", activeBatch.batchId)}>
                  <ShieldCheck aria-hidden="true" size={14} />回滚
                </button>
              ) : null}
            </div>
            {activeBatch ? (
              <p className="dashboard-footnote" role="status">
                当前状态：{STATUS_LABELS[activeBatch.status]}
                {activeBatch.receipt
                  ? ` · 重启回读${activeBatch.receipt.restartVerified ? "通过" : "未通过"} · 备份${activeBatch.receipt.backupVerified ? "已验证" : "未验证"}`
                  : ""}
                {activeBatch.cleanup
                  ? ` · 清理计数：模型密文 ${activeBatch.cleanup.modelSites.before}→${activeBatch.cleanup.modelSites.after}，环境密文 ${activeBatch.cleanup.environmentCredentials.before}→${activeBatch.cleanup.environmentCredentials.after}，启动 Token ${activeBatch.cleanup.bootstrapTokens.before}→${activeBatch.cleanup.bootstrapTokens.after}`
                  : ""}
                {activeBatch.lastErrorCode ? ` · 失败码：${activeBatch.lastErrorCode}` : ""}
              </p>
            ) : null}
          </article>
        </div>
      ) : null}

      {batches.length > 0 ? (
        <div className="dashboard-settings-list">
          {batches.map((batch) => (
            <div key={batch.batchId} className="dashboard-settings-row">
              <span className="dashboard-settings-row__icon"><RefreshCw aria-hidden="true" size={14} /></span>
              <span className="dashboard-settings-row__body">
                <strong>{batch.batchId.slice(0, 12)}</strong>
                <small>
                  {STATUS_LABELS[batch.status]} · 绑定版本 v{batch.bindingVersion} ·
                  {new Date(batch.updatedAt).toLocaleString("zh-CN")}
                  {batch.lastErrorCode ? ` · ${batch.lastErrorCode}` : ""}
                </small>
              </span>
              <span className={`dashboard-status ${batch.status === "cleaned" || batch.status === "succeeded" ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>
                {STATUS_LABELS[batch.status]}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
