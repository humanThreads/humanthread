"use client";

import { BookOpen, Clock3, GitBranch, Search, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { EmptyState, StatusPill } from "../workbench-ui";

export const KNOWLEDGE_WORKSPACE_TABS = ["query", "progress", "review", "architecture"] as const;
export type KnowledgeWorkspaceTab = (typeof KNOWLEDGE_WORKSPACE_TABS)[number];

export interface KnowledgeSearchItem {
  score: number;
  entryId: string | null;
  version: number | null;
  stableKey: string | null;
  title: string | null;
  entryType: string | null;
  content: string | null;
  headingPath: string[];
  tags: string[];
  chunkIndex: number;
  contentDigest: string | null;
}

export interface KnowledgeArchitectureViewItem {
  id: string;
  stableKey: string;
  title: string;
  latestVersion: number;
  updatedAt: string;
}

export interface KnowledgeProgressItem {
  id: string;
  status: string;
  stage: string;
  progress: number;
  processedChunks: number;
  totalChunks: number;
  failureMessage: string | null;
}

interface KnowledgeSearchApi {
  search(query: string): Promise<KnowledgeSearchItem[]>;
}

const TAB_LABELS: Record<KnowledgeWorkspaceTab, string> = {
  query: "查询",
  progress: "进度",
  review: "审核",
  architecture: "架构",
};

const TAB_ICONS = {
  query: Search,
  progress: Clock3,
  review: ShieldCheck,
  architecture: GitBranch,
} as const;

export function KnowledgeWorkspace({
  projectId,
  initialTab = "query",
  architectureViews,
  progress,
  reviewPanel,
  api = createBrowserSearchApi(projectId),
}: {
  projectId: string;
  initialTab?: KnowledgeWorkspaceTab;
  architectureViews: KnowledgeArchitectureViewItem[];
  progress: KnowledgeProgressItem[];
  reviewPanel: React.ReactNode;
  api?: KnowledgeSearchApi;
}) {
  const [activeTab, setActiveTab] = useState<KnowledgeWorkspaceTab>(initialTab);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<KnowledgeSearchItem[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);

  async function runSearch() {
    const value = query.trim();
    if (!value) return;
    setState("loading");
    setMessage(null);
    try {
      const items = await api.search(value);
      setResults(items);
      setState("idle");
    } catch (error) {
      setResults([]);
      setState("error");
      setMessage(error instanceof Error ? error.message : "知识查询失败");
    }
  }

  function selectTab(tab: KnowledgeWorkspaceTab, focus = false) {
    setActiveTab(tab);
    if (focus) document.getElementById(`knowledge-tab-${tab}`)?.focus();
  }

  function onTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? KNOWLEDGE_WORKSPACE_TABS.length - 1
        : event.key === "ArrowLeft"
          ? (index - 1 + KNOWLEDGE_WORKSPACE_TABS.length) % KNOWLEDGE_WORKSPACE_TABS.length
          : (index + 1) % KNOWLEDGE_WORKSPACE_TABS.length;
    const nextTab = KNOWLEDGE_WORKSPACE_TABS[nextIndex];
    if (nextTab) selectTab(nextTab, true);
  }

  return (
    <section className="dashboard-view-panel dashboard-knowledge-workspace" data-knowledge-workspace="">
      <nav className="dashboard-detail-tabs" role="tablist" aria-label="知识库视图">
        {KNOWLEDGE_WORKSPACE_TABS.map((tab, index) => {
          const Icon = TAB_ICONS[tab];
          const active = activeTab === tab;
          return <button key={tab} id={`knowledge-tab-${tab}`} type="button" role="tab" aria-selected={active} aria-controls={`knowledge-panel-${tab}`} tabIndex={active ? 0 : -1} className={active ? "is-active" : undefined} onClick={() => selectTab(tab)} onKeyDown={(event) => onTabKeyDown(event, index)}>
            <Icon size={14} aria-hidden="true" />{TAB_LABELS[tab]}
          </button>;
        })}
      </nav>

      {activeTab === "query" ? (
        <section className="dashboard-detail-section" id="knowledge-panel-query" role="tabpanel" aria-labelledby="knowledge-tab-query">
          <header><div><strong>知识查询</strong><small>默认仅查询当前项目；空间共享知识需要在项目策略中订阅</small></div></header>
          <div className="dashboard-detail-split">
            <form className="dashboard-settings-form dashboard-settings-form--narrow" onSubmit={(event) => { event.preventDefault(); void runSearch(); }}>
              <label className="dashboard-field dashboard-field--wide">
                <span>问题或关键词</span>
                <input id="knowledge-query" type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜索规则、决策、接口或项目经验" />
              </label>
              <div className="dashboard-decision-actions">
                <button type="submit" className="dashboard-primary-button" disabled={state === "loading" || !query.trim()}>{state === "loading" ? "查询中" : "查询"}</button>
              </div>
              {message ? <p role="alert" className="dashboard-footnote">{message}</p> : null}
            </form>
            <div className="dashboard-detail-list" aria-live="polite">
              {results.length === 0 ? <EmptyState title="尚未选择知识结果" description="输入问题或关键词后，这里会显示条目摘要、来源、关系和关联文档。" /> : results.map((item) => (
                <article key={`${item.entryId ?? item.stableKey ?? item.contentDigest}:${item.chunkIndex}`}>
                  <header><strong>{item.title ?? item.stableKey ?? "知识片段"}</strong><span>{item.entryType ? <StatusPill tone="blue">{item.entryType}</StatusPill> : null}<small>匹配度 {(item.score * 100).toFixed(0)}%</small></span></header>
                  {item.headingPath.length > 0 ? <small>{item.headingPath.join(" / ")}</small> : null}
                  <p>{item.content ?? "无摘要"}</p>
                  <footer>
                    {item.entryId && item.version !== null ? <Link href={`/projects/${encodeURIComponent(projectId)}/knowledge/entries/${encodeURIComponent(item.entryId)}?version=${item.version}`}>打开知识条目 v{item.version}</Link> : <span />}
                    <span className="dashboard-chip-row">{item.tags.map((tag) => <em key={tag}>{tag}</em>)}</span>
                  </footer>
                </article>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      {activeTab === "progress" ? (
        <section className="dashboard-detail-section" id="knowledge-panel-progress" role="tabpanel" aria-labelledby="knowledge-tab-progress">
          <header><div><strong>入库进度</strong><small>{progress.length} 个批次</small></div></header>
          {progress.length === 0 ? <EmptyState title="暂无入库批次" description="候选提交到平台后，这里会显示校验、分块、向量化和索引进度。" /> : <div className="dashboard-detail-list">
            {progress.map((item) => <article key={item.id}>
              <header><strong>批次 {item.id.slice(0, 8)}</strong><span><StatusPill tone={item.status === "searchable" ? "success" : item.status === "failed" ? "danger" : item.status === "review_required" ? "warning" : "blue"}>{item.stage}</StatusPill><small>{item.progress}%</small></span></header>
              <span className="dashboard-progress"><i style={{ width: `${Math.max(0, Math.min(100, item.progress))}%` }} /></span>
              <small>已处理 {item.processedChunks} / {item.totalChunks} 个分块{item.failureMessage ? ` · ${item.failureMessage}` : ""}</small>
            </article>)}
          </div>}
        </section>
      ) : null}

      {activeTab === "review" ? <section className="dashboard-detail-section" id="knowledge-panel-review" role="tabpanel" aria-labelledby="knowledge-tab-review"><header><div><strong>知识审核</strong><small>候选批次与自动发布策略</small></div></header>{reviewPanel}</section> : null}

      {activeTab === "architecture" ? (
        <section className="dashboard-detail-section" id="knowledge-panel-architecture" role="tabpanel" aria-labelledby="knowledge-tab-architecture">
          <header><div><strong>架构视图</strong><small>{architectureViews.length} 个可浏览视图</small></div></header>
          {architectureViews.length === 0 ? <EmptyState title="暂无架构视图" description="知识 Worker 发布架构 Bundle 后，这里会显示可进入的整体关系和节点视图。" /> : <div className="dashboard-detail-list">
            {architectureViews.map((view) => <Link key={view.id} href={`/projects/${encodeURIComponent(projectId)}/knowledge/architecture/${encodeURIComponent(view.id)}`}><BookOpen aria-hidden="true" /><span><strong>{view.title}</strong><small>{view.stableKey} · v{view.latestVersion}</small></span><span className="dashboard-status dashboard-status--blue">打开</span></Link>)}
          </div>}
        </section>
      ) : null}
    </section>
  );
}

function createBrowserSearchApi(projectId: string): KnowledgeSearchApi {
  return {
    async search(query) {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/knowledge/search?q=${encodeURIComponent(query)}`);
      const body = await response.json() as { ok?: boolean; result?: { items?: KnowledgeSearchItem[] } | { result?: { items?: KnowledgeSearchItem[] } }; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "知识查询失败");
      const result = "items" in (body.result ?? {}) ? body.result as { items?: KnowledgeSearchItem[] } : (body.result as { result?: { items?: KnowledgeSearchItem[] } })?.result;
      return result?.items ?? [];
    },
  };
}
