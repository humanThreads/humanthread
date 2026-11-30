"use client";

import { useMemo, useState } from "react";
import { Search } from "lucide-react";

export interface PluginInstallationView {
  id: string;
  packageId: string;
  displayName: string;
  version: string;
  digest: string;
  status: "enabled" | "disabled" | "uninstalled";
  revision: number;
  grantedProjectCount: number;
  updatedAt: string;
}

export interface PluginCatalogView {
  id: string;
  packageId: string;
  version: string;
  displayName: string;
  digest: string;
  scanStatus?: string;
}

interface PluginConsoleProps {
  companyId: string;
  canManage: boolean;
  installations: PluginInstallationView[];
  catalog: PluginCatalogView[];
}

type PendingAction =
  | { type: "install"; packageVersion: PluginCatalogView }
  | { type: "upgrade"; installation: PluginInstallationView; packageVersion: PluginCatalogView }
  | { type: "rollback" | "disable" | "enable" | "uninstall"; installation: PluginInstallationView };

const STATUS_LABEL: Record<PluginInstallationView["status"], string> = {
  enabled: "已启用",
  disabled: "已禁用",
  uninstalled: "已卸载",
};

const CONFIRM_TITLE: Record<PendingAction["type"], string> = {
  install: "确认安装插件",
  upgrade: "确认升级插件",
  rollback: "确认回滚插件",
  uninstall: "确认卸载插件",
  enable: "确认启用插件",
  disable: "确认禁用插件",
};

export function PluginConsole({ companyId, canManage, installations, catalog }: PluginConsoleProps) {
  const [items, setItems] = useState(installations);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const filtered = useMemo(() => items.filter((item) => {
    const text = `${item.displayName} ${item.packageId} ${item.version}`.toLowerCase();
    return !query.trim() || text.includes(query.trim().toLowerCase());
  }), [items, query]);

  const reload = async () => {
    const response = await fetch(`/api/plugins/installations?companyId=${encodeURIComponent(companyId)}`, { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok) throw new Error(payload.error ?? "读取插件列表失败");
    setItems(payload.result ?? []);
  };

  const submit = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const commandId = crypto.randomUUID();
      if (pending.type === "install") {
        const response = await fetch("/api/plugins/installations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commandId, companyId, packageVersionId: pending.packageVersion.id }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error ?? "安装失败");
      } else {
        const installation = pending.installation;
        const body = pending.type === "upgrade"
          ? { action: "upgrade", packageVersionId: pending.packageVersion.id }
          : { action: pending.type };
        const response = await fetch(`/api/plugins/installations/${installation.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commandId, companyId, expectedRevision: installation.revision, ...body }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error ?? "操作失败");
      }
      await reload();
      setNotice(pending.type === "install" ? "安装已提交" : "操作已提交");
      setPending(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const packageForUpgrade = (item: PluginInstallationView) => catalog.find((candidate) => (
    candidate.packageId === item.packageId
    && candidate.version !== item.version
    && (candidate.scanStatus ?? "passed") === "passed"
  )) ?? null;

  return (
    <div className="plugin-installed">
      <div className="plugin-toolbar">
        <label className="plugin-search">
          <Search size={14} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索插件、包名或版本"
            aria-label="搜索插件"
          />
        </label>
        <span className="plugin-toolbar__count">{filtered.length} 个插件</span>
        {!canManage ? <span className="plugin-toolbar__note">只读：需要 owner 或 admin</span> : null}
      </div>

      {error ? <div role="alert" className="dashboard-alert dashboard-alert--danger">{error}</div> : null}
      {notice ? <div role="status" className="dashboard-alert">{notice}</div> : null}

      {filtered.length === 0 ? (
        <div className="dashboard-empty">
          <strong>还没有可显示的插件</strong>
          <p>安装后会显示版本、权限范围、启用状态和可回滚版本。</p>
        </div>
      ) : (
        <div className="plugin-panel">
          <table className="plugin-table">
            <caption>已安装插件</caption>
            <colgroup>
              <col style={{ width: "33%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "11%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "30%" }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">插件</th>
                <th scope="col">状态</th>
                <th scope="col">版本</th>
                <th scope="col">项目授权</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => {
                const upgrade = packageForUpgrade(item);
                return (
                  <tr key={item.id}>
                    <td>
                      <span className="plugin-table__ident">
                        <span className="plugin-table__dot" data-status={item.status} aria-hidden="true" />
                        <span className="plugin-table__text">
                          <strong title={item.displayName}>{item.displayName}</strong>
                          <small title={`${item.packageId} · 摘要 ${item.digest}`}>{item.packageId} · 摘要 {item.digest.slice(0, 12)}…</small>
                        </span>
                      </span>
                    </td>
                    <td><span className={`plugin-status plugin-status--${item.status}`}>{STATUS_LABEL[item.status]}</span></td>
                    <td><span className="plugin-table__mono">v{item.version}</span></td>
                    <td>{item.grantedProjectCount} 个项目</td>
                    <td>
                      <span className="plugin-table__actions">
                        {canManage && item.status === "enabled" && upgrade ? <button type="button" className="plugin-action" onClick={() => setPending({ type: "upgrade", installation: item, packageVersion: upgrade })}>升级到 {upgrade.version}</button> : null}
                        {canManage && item.status === "enabled" ? <button type="button" className="plugin-action" onClick={() => setPending({ type: "rollback", installation: item })}>回滚</button> : null}
                        {canManage && item.status === "enabled" ? <button type="button" className="plugin-action" onClick={() => setPending({ type: "disable", installation: item })}>禁用</button> : null}
                        {canManage && item.status === "disabled" ? <button type="button" className="plugin-action" onClick={() => setPending({ type: "enable", installation: item })}>启用</button> : null}
                        {canManage && item.status !== "uninstalled" ? <button type="button" className="plugin-action plugin-action--danger" onClick={() => setPending({ type: "uninstall", installation: item })}>卸载</button> : null}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {canManage && catalog.length > 0 ? (
        <section className="plugin-installable" aria-labelledby="plugin-install-heading">
          <div className="plugin-installable__head">
            <h2 id="plugin-install-heading">可安装版本</h2>
            <p>安装前需要确认签名、摘要、来源与权限范围；不展示明文凭证。</p>
          </div>
          <ul className="plugin-installable__list">
            {catalog.map((candidate) => (
              <li key={candidate.id} className="plugin-installable__row">
                <span className="plugin-installable__ident">
                  <strong>{candidate.displayName}</strong>
                  <small>{candidate.version} · {candidate.packageId}</small>
                </span>
                <button type="button" className="plugin-action" onClick={() => setPending({ type: "install", packageVersion: candidate })}>安装</button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {pending ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="plugin-confirm-title"
          className="plugin-dialog"
          onClick={(event) => { if (event.target === event.currentTarget && !busy) setPending(null); }}
        >
          <div className="plugin-dialog__panel">
            <h2 id="plugin-confirm-title" className="plugin-dialog__title">{CONFIRM_TITLE[pending.type]}</h2>
            <p className="plugin-dialog__body">
              {pending.type === "install" ? `${pending.packageVersion.displayName} ${pending.packageVersion.version}` : pending.installation.displayName}
              ：请确认来源、摘要、许可证和权限差异；操作会写入审计。
            </p>
            <div className="plugin-dialog__actions">
              <button type="button" className="dashboard-secondary-button" disabled={busy} onClick={() => setPending(null)}>取消</button>
              <button
                type="button"
                className={pending.type === "uninstall" || pending.type === "disable" ? "dashboard-secondary-button dashboard-secondary-button--danger" : "dashboard-primary-button"}
                disabled={busy}
                onClick={submit}
              >
                {busy ? "提交中…" : "确认"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
