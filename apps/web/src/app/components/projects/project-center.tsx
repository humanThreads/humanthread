"use client";

import Link from "next/link";
import { ArrowUpRight, FolderKanban, Plus, Search } from "lucide-react";
import { useEffect, useState } from "react";
import type { ProjectHealth, ProjectListItem } from "../../../lib/workbench/workbench-projects";
import { EmptyState, StatusPill, WorkbenchButton } from "../workbench-ui";
import { ProjectCreateDialog, type ProjectCreateManagerOption, type ProjectCreateSpaceOption } from "./project-create-dialog";

const healthLabels: Record<ProjectHealth, string> = {
  healthy: "健康",
  at_risk: "有风险",
  blocked: "受阻",
  complete: "已完成",
  unknown: "状态未知",
};

function healthTone(health: ProjectHealth): "success" | "warning" | "danger" | "blue" | "default" {
  if (health === "healthy") return "success";
  if (health === "at_risk") return "warning";
  if (health === "blocked") return "danger";
  if (health === "complete") return "blue";
  return "default";
}

function dateLabel(value: Date) {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(value);
}

function projectQuery(input: { search?: string; status?: string; health?: string; filtersOpen?: boolean; spaceKey?: string; page?: number }): string {
  const params = new URLSearchParams();
  if (input.search) params.set("search", input.search);
  if (input.status) params.set("status", input.status);
  if (input.health) params.set("health", input.health);
  if (input.filtersOpen) params.set("filters", "1");
  if (input.spaceKey) params.set("space", input.spaceKey);
  if (input.page) params.set("page", String(input.page));
  const query = params.toString();
  return `/projects${query ? `?${query}` : ""}`;
}

const PROJECT_STATUS_FILTERS = [
  { value: "", label: "全部状态" },
  { value: "draft", label: "草稿" },
  { value: "active", label: "进行中" },
  { value: "completed", label: "已完成" },
  { value: "cancelled", label: "已取消" },
] as const;

export function ProjectCenter({ projects, spaceLabel, search = "", status = "", health = "", filtersOpen = false, spaces = [], managers = [], initialSpaceId, initialCreateOpen = false, onProjectCreated, pagination, spaceKey }: { pagination?: { page: number; pageSize: number; total: number }; spaceKey?: string; projects: readonly ProjectListItem[]; spaceLabel: string; search?: string; status?: string; health?: string; filtersOpen?: boolean; spaces?: readonly ProjectCreateSpaceOption[]; managers?: readonly ProjectCreateManagerOption[]; initialSpaceId?: string; initialCreateOpen?: boolean; onProjectCreated?(result: { projectId: string; version: number }): void }) {
  const [createOpen, setCreateOpen] = useState(initialCreateOpen);
  useEffect(() => {
    // `initialCreateOpen` is already the initial state; this only covers the
    // ?create=1 deep link. Opening inside a frame callback keeps the modal from
    // appearing mid-hydration.
    if (initialCreateOpen) return;
    if (new URLSearchParams(window.location.search).get("create") !== "1") return;
    const frame = window.requestAnimationFrame(() => setCreateOpen(true));
    return () => window.cancelAnimationFrame(frame);
  }, [initialCreateOpen]);
  function created(result: { projectId: string; version: number }) {
    if (onProjectCreated) onProjectCreated(result);
    else window.location.assign(`/projects/${encodeURIComponent(result.projectId)}`);
  }
  const scope = health === "at_risk" || health === "blocked" ? "risk" : "all";
  const scopedProjects = projects;
  const query = (input: Parameters<typeof projectQuery>[0]) => projectQuery({ ...input, ...(spaceKey ? { spaceKey } : {}) });

  return (
    <><section className="dashboard-view-panel dashboard-project-center" data-project-center="" aria-label="项目中心">
      <header className="dashboard-task-toolbar" id="project-filters">
        <form method="get" className="dashboard-task-toolbar__form">
          {spaceKey ? <input type="hidden" name="space" value={spaceKey} /> : null}
          {status ? <input type="hidden" name="status" value={status} /> : null}
          {health ? <input type="hidden" name="health" value={health} /> : null}
          {filtersOpen ? <input type="hidden" name="filters" value="1" /> : null}
          <label className="dashboard-field dashboard-field--search">
            <Search aria-hidden="true" />
            <input name="search" maxLength={500} defaultValue={search} placeholder="搜索项目、目标、负责人" aria-label="搜索项目" />
          </label>
        </form>
        {filtersOpen ? null : <div className="dashboard-task-toolbar__actions">
          <div className="dashboard-filter-row" aria-label="项目范围">
            <Link href={query({ search, status, filtersOpen })} className={!health ? "is-active" : undefined} aria-current={!health ? "true" : undefined}>全部 {pagination ? null : <em>{projects.length}</em>}</Link>
            <Link href={query({ search, status, health: "healthy", filtersOpen })} className={health === "healthy" ? "is-active" : undefined} aria-current={health === "healthy" ? "true" : undefined}>健康 {pagination ? null : <em>{projects.filter((project) => project.health === "healthy" || project.health === "complete").length}</em>}</Link>
            <Link href={query({ search, status, health: "at_risk", filtersOpen })} className={scope === "risk" ? "is-active" : undefined} aria-current={scope === "risk" ? "true" : undefined}>风险 {pagination ? null : <em>{projects.filter((project) => project.health === "at_risk" || project.health === "blocked").length}</em>}</Link>
          </div>
        </div>}
      </header>
      {filtersOpen ? <section className="dashboard-project-filters" aria-label="项目筛选">
        <div className="dashboard-project-filters__group">
          <small>项目状态</small>
          <div className="dashboard-filter-row">
            {PROJECT_STATUS_FILTERS.map((option) => <Link
              key={option.value || "all"}
              href={query({ search, health, status: option.value, filtersOpen: true })}
              className={(status || "") === option.value ? "is-active" : undefined}
              aria-current={(status || "") === option.value ? "true" : undefined}
            >{option.label}</Link>)}
          </div>
        </div>
        <div className="dashboard-project-filters__group">
          <small>健康状态</small>
          <div className="dashboard-filter-row">
            <Link href={query({ search, status, filtersOpen: true })} className={!health ? "is-active" : undefined} aria-current={!health ? "true" : undefined}>全部</Link>
            <Link href={query({ search, status, health: "healthy", filtersOpen: true })} className={health === "healthy" ? "is-active" : undefined} aria-current={health === "healthy" ? "true" : undefined}>健康</Link>
            <Link href={query({ search, status, health: "at_risk", filtersOpen: true })} className={health === "at_risk" ? "is-active" : undefined} aria-current={health === "at_risk" ? "true" : undefined}>风险</Link>
          </div>
        </div>
        <Link className="dashboard-project-filters__clear" href={query({ filtersOpen: true })}>清除筛选</Link>
      </section> : null}
      {scopedProjects.length === 0 ? <EmptyState title="当前空间还没有匹配项目" description="创建一个项目，先写清目标，再逐步拆分阶段、里程碑和任务。" action={<WorkbenchButton type="button" onClick={() => setCreateOpen(true)} variant="primary" size="small"><Plus size={14} />创建项目</WorkbenchButton>} /> : (
        <div className="dashboard-project-cards" data-project-cards="">
          {scopedProjects.map((project) => (
            <Link key={project.id} className="dashboard-project-entry" data-project-card={project.id} href={`/projects/${encodeURIComponent(project.id)}`}>
              <span className="dashboard-project-entry__icon"><FolderKanban aria-hidden="true" /></span>
              <span className="dashboard-project-entry__main">
                <span className="dashboard-project-entry__title">
                  <strong>{project.name}</strong>
                  <span className={project.health === "healthy" || project.health === "complete" ? "dashboard-status dashboard-status--positive" : project.health === "blocked" ? "dashboard-status dashboard-status--red" : "dashboard-status dashboard-status--amber"}>
                    {healthLabels[project.health]}
                  </span>
                </span>
                <small>{project.objectiveExcerpt ?? "尚未填写项目目标"}</small>
                <span className="dashboard-project-entry__facts">
                  <span>{project.nextMilestone?.name ?? "暂无里程碑"}</span>
                  <span>{project.stageProgress.completed} / {project.stageProgress.total}</span>
                  <span>任务 {project.openTaskCount}</span>
                  <span>阻塞 {project.blockedTaskCount}</span>
                  <span>逾期 {project.overdueTaskCount}</span>
                  <span>{project.spaceLabel}</span>
                  <span>更新 {dateLabel(project.updatedAt)}</span>
                </span>
              </span>
              <span className="dashboard-project-entry__progress">
                <span className="dashboard-progress"><i style={{ width: `${project.stageProgress.percent}%` }} /></span>
                <em>{project.stageProgress.percent}%</em>
              </span>
              <span className="dashboard-project-entry__open" aria-hidden="true"><ArrowUpRight /></span>
            </Link>
          ))}
        </div>
      )}
      {pagination ? <nav aria-label="项目分页" className="dashboard-task-toolbar">
        <span>共{pagination.total}个项目 · 第{pagination.page}页 / 共{Math.max(1, Math.ceil(pagination.total / pagination.pageSize))}页</span>
        <div className="dashboard-task-toolbar__actions">
          {pagination.page > 1 ? <Link href={query({ search, status, health, filtersOpen, page: pagination.page - 1 })}>上一页</Link> : null}
          {pagination.page * pagination.pageSize < pagination.total ? <Link href={query({ search, status, health, filtersOpen, page: pagination.page + 1 })}>下一页</Link> : null}
        </div>
      </nav> : null}
    </section><ProjectCreateDialog open={createOpen} spaces={spaces} managers={managers} {...(initialSpaceId ? { initialSpaceId } : {})} onOpenChange={setCreateOpen} onCreated={created} /></>
  );
}
