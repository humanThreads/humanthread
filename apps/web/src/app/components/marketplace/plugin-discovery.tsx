"use client";

import { useMemo, useState } from "react";
import { Box, Search, ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";

import { TRUST_LABEL, type MarketplacePluginView, type PluginSource } from "../../../lib/marketplace/contracts";

type SourceFilter = PluginSource | "all";

const SOURCE_OPTIONS: ReadonlyArray<{ key: SourceFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "local", label: "本地已安装" },
  { key: "online", label: "在线可获取" },
];

function categoryFor(name: string): string {
  const value = name.toLowerCase();
  if (value.includes("codex") || value.includes("dsh")) return "Agent";
  if (value.includes("mcp")) return "MCP";
  if (value.includes("webdav") || value.includes("webdev")) return "存储";
  if (value.includes("playwright")) return "自动化";
  if (value.includes("sharp")) return "图像";
  if (value.includes("git")) return "Git";
  if (value.includes("docker")) return "运行时";
  return "工具";
}

function monogramFor(name: string): string {
  const scope = name.startsWith("@") ? name.slice(1).split("/")[0] ?? name : name;
  return (scope[0] ?? "P").toUpperCase();
}

function TrustIcon({ trust }: { trust: MarketplacePluginView["trust"] }) {
  if (trust === "trusted") return <ShieldCheck size={12} aria-hidden="true" />;
  if (trust === "revoked") return <ShieldX size={12} aria-hidden="true" />;
  return <ShieldAlert size={12} aria-hidden="true" />;
}

export function PluginDiscovery({ backend, plugins, siteAdmin = false, audit = [] }: {
  backend: "connected" | "pending";
  plugins: MarketplacePluginView[];
  siteAdmin?: boolean;
  audit?: Array<{ id: string; pluginId: string; action: string; reason: string; actorDigest: string; createdAt: string }>;
}) {
  const [source, setSource] = useState<SourceFilter>("all");
  const [query, setQuery] = useState("");

  const totals = useMemo(() => ({
    all: plugins.length,
    local: plugins.filter((plugin) => plugin.source === "local").length,
    online: plugins.filter((plugin) => plugin.source === "online").length,
  }), [plugins]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (source !== "all" && plugin.source !== source) return false;
      if (!needle) return true;
      return [plugin.name, plugin.publisher, plugin.license, categoryFor(plugin.name)]
        .some((value) => value.toLowerCase().includes(needle));
    });
  }, [plugins, query, source]);

  return (
    <div className="plugin-market">
      {backend === "pending" ? <div role="status" className="dashboard-alert">插件市场后端尚未接入：本页只展示本地/在线来源契约与空态，市场关闭时仍可本地导入。</div> : null}

      <div className="plugin-market__bar">
        <div className="plugin-seg" role="group" aria-label="插件来源">
          {SOURCE_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              className="plugin-seg__item"
              aria-pressed={source === option.key}
              onClick={() => setSource(option.key)}
            >
              {option.label}
              <span className="plugin-seg__count" aria-hidden="true">{totals[option.key]}</span>
            </button>
          ))}
        </div>

        <div className="plugin-market__tools">
          <span className="plugin-toolbar__count">共 {plugins.length} 个插件</span>
          <label className="plugin-search">
            <Search size={14} aria-hidden="true" />
            <input
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder="搜索插件、发布者或分类"
              aria-label="搜索插件"
            />
          </label>
        </div>
      </div>

      {filtered.length === 0 ? <div className="dashboard-empty"><strong>没有可显示的插件</strong><p>市场不可用时仍可从本地导入插件并继续核心工作流。</p></div> : (
        <ul className="plugin-grid">
          {filtered.map((plugin) => (
            <li key={plugin.id} className="plugin-card" data-tone={plugin.trust}>
              <div className="plugin-card__head">
                <span className="plugin-card__badge" aria-hidden="true">{monogramFor(plugin.name)}</span>
                <div className="plugin-card__ident">
                  <strong className="plugin-card__name" title={plugin.name}>{plugin.name}</strong>
                  <span className="plugin-card__version">v{plugin.version}</span>
                </div>
                <span className={`plugin-card__trust plugin-card__trust--${plugin.trust}`} title={`信任状态：${TRUST_LABEL[plugin.trust]}`}>
                  <TrustIcon trust={plugin.trust} />
                  {TRUST_LABEL[plugin.trust]}
                </span>
              </div>

              <div className="plugin-card__tags">
                <span className="plugin-card__tag">{categoryFor(plugin.name)}</span>
                <span className="plugin-card__tag plugin-card__tag--ghost">{plugin.source === "local" ? "本地" : "在线"}</span>
                <span className="plugin-card__tag plugin-card__tag--ghost">{plugin.license}</span>
              </div>

              <p className="plugin-card__meta">{plugin.publisher} · 兼容 {plugin.compatibility}</p>

              <div className="plugin-card__footer">
                <span className={plugin.installed ? "plugin-card__state plugin-card__state--ok" : "plugin-card__state"}>
                  <Box size={12} aria-hidden="true" />
                  {plugin.installed ? "已安装" : "未安装"}
                </span>
                {plugin.updateAvailable ? <span className="plugin-card__state plugin-card__state--warn">有新版本</span> : null}
                <span className="plugin-card__spacer" />
                {siteAdmin && plugin.trust !== "revoked" ? <button type="button" className="plugin-card__revoke" onClick={async () => {
                  const reason = window.prompt("下架原因（必填）");
                  if (!reason?.trim()) return;
                  const response = await fetch(`/api/marketplace/plugins/${encodeURIComponent(plugin.id)}/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason }) });
                  const payload = await response.json().catch(() => ({}));
                  if (!response.ok || !payload.ok) { window.alert(`下架失败：${payload.errorCode ?? response.status}`); return; }
                  window.location.reload();
                }}>下架</button> : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      {siteAdmin ? <section className="plugin-audit" aria-labelledby="market-audit-heading">
        <h2 id="market-audit-heading">治理审计</h2>
        {audit.length === 0 ? <p className="plugin-audit__empty">暂无治理记录。</p> : (
          <ul className="plugin-audit__list">
            {audit.map((entry) => (
              <li key={entry.id} className="plugin-audit__row">
                <time dateTime={entry.createdAt}>{entry.createdAt}</time>
                <span className="plugin-audit__action">{entry.action}</span>
                <span>插件 {entry.pluginId.slice(0, 8)}…</span>
                <span>{entry.reason}</span>
                <span>操作者 {entry.actorDigest.slice(0, 8)}…</span>
              </li>
            ))}
          </ul>
        )}
      </section> : null}
    </div>
  );
}
