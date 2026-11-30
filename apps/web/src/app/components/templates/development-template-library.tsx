"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { ArrowRight, Globe, LayoutGrid, Layers3, List, Lock, Plus, Search, Star, Trash2 } from "lucide-react";
import { WorkbenchButton } from "../workbench-ui";

export interface DevelopmentTemplateListItem {
  id: string;
  name: string;
  kind: string;
  version: number;
  status: "draft" | "published" | "deprecated";
  origin: "platform" | "space";
  spaceId: string | null;
  description: string | null;
  revision: number;
  createdByUserId?: string | null;
  isPublic?: boolean | undefined;
  industryTags?: readonly string[] | undefined;
  starCount?: number | undefined;
}

export const LOOP_MARKET_INDUSTRIES = [
  "农林牧渔", "石油石化", "煤炭", "金属及金属矿", "建材及非金属", "基础化工", "医药生物", "食品饮料", "纺织服装", "轻工制造", "汽车", "家用电器", "机械设备", "航空航天与国防", "电力设备", "信息技术", "建筑业", "房地产", "金融业", "交通运输、仓储及物流业", "环保", "公用事业", "文化传媒", "社会服务", "商业服务", "商贸零售", "公共管理、社会保障和社会组织", "综合",
] as const;

type Tab = "market" | "custom";
type View = "list" | "card";
type VisibilityChange = { template: DevelopmentTemplateListItem; isPublic: boolean };

export function DevelopmentTemplateCreateButton({ spaceId, spaceKey }: { spaceId?: string; spaceKey?: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function createTemplate() {
    if (!spaceId || pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/development-templates", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commandId: commandId(), spaceId, name: "未命名 Loop 模板" }),
      });
      const result = await response.json() as { ok?: boolean; result?: Record<string, unknown>; error?: string };
      const templateId = typeof result.result?.templateId === "string"
        ? result.result.templateId
        : typeof result.result?.id === "string" ? result.result.id : null;
      if (!response.ok || !result.ok || !templateId) throw new Error(result.error ?? "新建 Loop 模板失败");
      router.push(`/templates/development/${encodeURIComponent(templateId)}${spaceKey ? `?space=${encodeURIComponent(spaceKey)}` : ""}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "新建 Loop 模板失败");
    } finally {
      setPending(false);
    }
  }

  return <button type="button" className="dashboard-primary-button" disabled={!spaceId || pending} onClick={() => void createTemplate()} title={error ?? "新建模板"}>
    <Plus aria-hidden="true" />{pending ? "新建中" : "新建模板"}
  </button>;
}

export function DevelopmentTemplateLibrary({
  spaceId,
  spaceKey,
  templates,
  marketTemplates = [],
  starredTemplateIds = [],
  currentUserId,
  spaceRole,
}: {
  spaceId: string;
  spaceKey?: string;
  templates: readonly DevelopmentTemplateListItem[];
  marketTemplates?: readonly DevelopmentTemplateListItem[];
  starredTemplateIds?: readonly string[];
  currentUserId?: string;
  spaceRole?: "owner" | "admin" | "member" | "viewer" | null | undefined;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("market");
  const [view, setView] = useState<View>("card");
  const [sort, setSort] = useState<"published" | "stars">("published");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [visibilityChange, setVisibilityChange] = useState<VisibilityChange | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [starred, setStarred] = useState(() => new Set(starredTemplateIds));
  const custom = templates.filter((template) => template.origin === "space" && template.status !== "deprecated");
  const market = useMemo(() => sort === "stars"
    ? [...marketTemplates].sort((left, right) => (right.starCount ?? 0) - (left.starCount ?? 0) || left.name.localeCompare(right.name, "zh-CN"))
    : marketTemplates, [marketTemplates, sort]);

  const detailHref = (templateId: string) => `/templates/development/${encodeURIComponent(templateId)}${spaceKey ? `?space=${encodeURIComponent(spaceKey)}` : ""}`;
  const canManage = (template: DevelopmentTemplateListItem) => template.createdByUserId === currentUserId || spaceRole === "owner" || spaceRole === "admin";

  async function request(path: string, method: string, body: unknown) {
    const response = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json() as { ok?: boolean; result?: Record<string, unknown>; error?: string };
    if (!response.ok || !result.ok) throw new Error(result.error ?? "Loop 模板操作失败");
    return result.result ?? {};
  }

  async function copy(template: DevelopmentTemplateListItem) {
    if (pendingId) return;
    setPendingId(template.id); setMessage(null);
    try {
      const result = await request(`/api/development-templates/${encodeURIComponent(template.id)}/copy`, "POST", { commandId: commandId(), spaceId, name: `${template.name}（副本）` });
      const templateId = typeof result.templateId === "string" ? result.templateId : typeof result.id === "string" ? result.id : null;
      if (!templateId) throw new Error("复制 Loop 模板失败");
      router.push(detailHref(templateId));
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "复制 Loop 模板失败"); } finally { setPendingId(null); }
  }

  async function remove(template: DevelopmentTemplateListItem) {
    if (pendingId) return;
    setPendingId(template.id); setMessage(null);
    try { await request(`/api/development-templates/${encodeURIComponent(template.id)}/delete`, "POST", { commandId: commandId(), expectedRevision: template.revision }); router.refresh(); }
    catch (cause) { setMessage(cause instanceof Error ? cause.message : "删除 Loop 模板失败"); } finally { setPendingId(null); }
  }

  async function updatePublic(template: DevelopmentTemplateListItem, isPublic: boolean) {
    if (pendingId) return;
    setPendingId(template.id); setMessage(null);
    try {
      await request(`/api/development-templates/${encodeURIComponent(template.id)}/market`, "PATCH", {
        commandId: commandId(), expectedRevision: template.revision, isPublic, industryTags: template.industryTags ?? [],
      });
      router.refresh();
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "更新公开状态失败"); } finally { setPendingId(null); setVisibilityChange(null); }
  }

  async function toggleStar(template: DevelopmentTemplateListItem) {
    if (pendingId) return;
    setPendingId(template.id); setMessage(null);
    try {
      const result = await request(`/api/development-templates/${encodeURIComponent(template.id)}/star`, "POST", {});
      setStarred((current) => {
        const next = new Set(current);
        if (result.starred === true) next.add(template.id); else next.delete(template.id);
        return next;
      });
      router.refresh();
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : "星标操作失败"); } finally { setPendingId(null); }
  }

  const [query, setQuery] = useState("");
  const matchesQuery = (template: DevelopmentTemplateListItem) => {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [template.name, template.description ?? "", ...(template.industryTags ?? [])]
      .some((value) => value.toLowerCase().includes(needle));
  };
  const marketRows = market.filter(matchesQuery);
  const customRows = custom.filter(matchesQuery);
  const rows = tab === "market" ? marketRows : customRows;
  const scopeLabel = tab === "market" ? "Loop 市场" : "我的模版";
  const sortLabel = sort === "stars" ? "星标最多" : "最新发布";

  return <section className="dashboard-view-panel dashboard-template-workspace" data-template-workspace="" aria-label="模板工作区">
    <header className="dashboard-template-toolbar">
      <div className="dashboard-template-tabs" role="tablist" aria-label="模板范围">
        <button type="button" role="tab" aria-label="Loop 市场" aria-selected={tab === "market"} className={tab === "market" ? "is-active" : undefined} onClick={() => setTab("market")}>
          Loop 市场<em>{marketRows.length}</em>
        </button>
        <button type="button" role="tab" aria-label="我的模版" aria-selected={tab === "custom"} className={tab === "custom" ? "is-active" : undefined} onClick={() => setTab("custom")}>
          我的模版<em>{customRows.length}</em>
        </button>
      </div>
      <p className="dashboard-template-summary" role="status" aria-live="polite">
        {scopeLabel} · {rows.length} 个模板 · {sortLabel}
      </p>
      <div className="dashboard-template-controls">
        <label className="dashboard-field dashboard-field--compact dashboard-field--search">
          <Search aria-hidden="true" />
          <input type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜索模板、行业、说明" aria-label="搜索模板" />
        </label>
        {tab === "market" ? (
          <label className="dashboard-field dashboard-field--compact dashboard-template-sort">
            <span>排序</span>
            <select aria-label="市场排序" value={sort} onChange={(event) => setSort(event.currentTarget.value as "published" | "stars")}>
              <option value="published">最新发布</option>
              <option value="stars">星标最多</option>
            </select>
          </label>
        ) : null}
        <div className="dashboard-template-view" role="group" aria-label="展示方式">
          <button type="button" className={view === "card" ? "is-active" : undefined} aria-pressed={view === "card"} aria-label="卡片" title="卡片视图" onClick={() => setView("card")}><LayoutGrid aria-hidden="true" /></button>
          <button type="button" className={view === "list" ? "is-active" : undefined} aria-pressed={view === "list"} aria-label="列表" title="列表视图" onClick={() => setView("list")}><List aria-hidden="true" /></button>
        </div>
      </div>
    </header>
    {message ? <p className="dashboard-toast dashboard-template-toast" role="alert">{message}</p> : null}
    {rows.length === 0 ? (
      <p className="dashboard-task-empty">{tab === "market" ? "当前没有公开的 Loop 模板。" : "当前 Space 还没有我的 Loop 模版。"}</p>
    ) : (
      <div className={view === "card" ? "dashboard-template-results dashboard-template-results--card" : "dashboard-template-results dashboard-template-results--list"} data-template-results="">
        {view === "list" ? (
          <div className="dashboard-template-list-head" aria-hidden="true">
            <span>模板</span>
            <span>版本与来源</span>
            <span>操作</span>
          </div>
        ) : null}
        {rows.map((template) => (
          <article key={template.id} className="dashboard-template-card" data-template-card={template.id}>
            <header>
              <span className="dashboard-template-card__icon"><Layers3 aria-hidden="true" /></span>
              <span>
                <strong>{template.name}</strong>
                <small>{template.kind} · {template.origin === "platform" ? "平台来源" : "Space 来源"}</small>
              </span>
              <span className={template.status === "published" ? "dashboard-status dashboard-status--positive" : template.status === "deprecated" ? "dashboard-status dashboard-status--red" : "dashboard-status dashboard-status--amber"}>
                {template.status === "published" ? "已发布" : template.status === "deprecated" ? "已停用" : "草稿"}
              </span>
            </header>
            <p>{template.description ?? "未填写说明"}</p>
            <div className="dashboard-template-card__meta">
              <span>revision {template.revision}</span>
              {(template.industryTags ?? []).length ? <span>{template.industryTags!.slice(0, 2).join(" · ")}</span> : <span>未标注行业</span>}
              <span>{template.starCount ?? 0} 星标</span>
            </div>
            <footer>
              {tab === "market" ? (
                <>
                  <button className="dashboard-template-card__open" type="button" disabled={Boolean(pendingId)} onClick={() => void copy(template)}>
                    复制到我的模版<ArrowRight aria-hidden="true" />
                  </button>
                  <button className="dashboard-icon-button" type="button" disabled={Boolean(pendingId)} aria-pressed={starred.has(template.id)} aria-label={starred.has(template.id) ? `取消星标 ${template.starCount ?? 0}` : `星标 ${template.starCount ?? 0}`} title={starred.has(template.id) ? "取消星标" : "星标"} onClick={() => void toggleStar(template)}>
                    <Star aria-hidden="true" fill={starred.has(template.id) ? "currentColor" : "none"} />
                  </button>
                </>
              ) : canManage(template) ? (
                <>
                  <Link className="dashboard-template-card__open" href={detailHref(template.id)}>编辑<ArrowRight aria-hidden="true" /></Link>
                  <button className="dashboard-icon-button" type="button" role="switch" aria-checked={template.isPublic === true} disabled={Boolean(pendingId)} aria-label={`${template.name}公开状态`} title={template.isPublic ? "设为私有" : "公开到市场"} onClick={() => setVisibilityChange({ template, isPublic: !template.isPublic })}>
                    {template.isPublic ? <Globe aria-hidden="true" /> : <Lock aria-hidden="true" />}
                  </button>
                  <button className="dashboard-icon-button dashboard-secondary-button--danger" type="button" disabled={Boolean(pendingId)} aria-label={`删除${template.name}`} title="删除模板" onClick={() => void remove(template)}>
                    <Trash2 aria-hidden="true" />
                  </button>
                </>
              ) : (
                <Link className="dashboard-template-card__open" href={detailHref(template.id)}>查看<ArrowRight aria-hidden="true" /></Link>
              )}
            </footer>
          </article>
        ))}
      </div>
    )}
    {visibilityChange ? <VisibilityConfirmDialog change={visibilityChange} pending={pendingId === visibilityChange.template.id} onCancel={() => setVisibilityChange(null)} onConfirm={() => void updatePublic(visibilityChange.template, visibilityChange.isPublic)} /> : null}
  </section>;
}

function VisibilityConfirmDialog({ change, pending, onCancel, onConfirm }: { change: VisibilityChange; pending: boolean; onCancel: () => void; onConfirm: () => void }) {
  const title = change.isPublic ? "确认公开 Loop 模板" : "确认设为私有 Loop 模板";
  return <div className="fixed inset-0 z-50 grid place-items-center bg-[#17233a]/45 p-4" role="presentation">
    <section className="w-full max-w-md rounded-lg border border-[#ccd5e1] bg-white p-5 shadow-xl motion-safe:animate-[loop-dialog-in_180ms_ease-out]" role="dialog" aria-modal="true" aria-label={title}>
      <h2 className="text-base font-semibold text-[#17233a]">{title}</h2>
      <p className="mt-2 text-sm leading-6 text-[#5d6b83]">{change.isPublic ? `“${change.template.name}”将展示在 Loop 市场，其他用户可查看并复制该模版。` : `“${change.template.name}”将从 Loop 市场移除，其他用户将不能再查看或复制该模版。`}</p>
      <div className="mt-5 flex justify-end gap-2"><WorkbenchButton type="button" disabled={pending} onClick={onCancel}>取消</WorkbenchButton><WorkbenchButton type="button" variant={change.isPublic ? "primary" : "danger"} disabled={pending} onClick={onConfirm}>{pending ? "处理中" : change.isPublic ? "确认公开" : "确认设为私有"}</WorkbenchButton></div>
    </section>
  </div>;
}

function commandId(): string { return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `development-template-${Date.now().toString(36)}`; }
