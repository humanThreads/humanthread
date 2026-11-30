"use client";

import Link from "next/link";
import { CalendarDays, Check, ChevronDown, Columns3, List, Search } from "lucide-react";
import { useState, type ReactNode } from "react";

interface TaskToolbarProps {
  relation: string;
  view: string;
  queryString: string;
  relationCounts: Record<string, number>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  members?: ReadonlyArray<{ id: string; name: string }>;
  actions?: ReactNode;
}

// Reviewed task scopes: the sample keeps one pill row for relation filters and
// pushes the list/board/calendar switch to the right edge.
const RELATIONS = [
  ["all", "全部"],
  ["assigned", "分配给我"],
  ["created", "我创建的"],
  ["participating", "我参与的"],
  ["following", "我关注的"],
  ["overdue", "本周到期"],
  ["in_review", "待验收"],
  ["blocked", "已阻塞"],
  ["completed", "已完成"],
  ["archived", "已归档"],
] as const;

const STATUS_OPTIONS = [
  ["backlog", "待规划"], ["todo", "待处理"], ["in_progress", "进行中"],
  ["in_review", "待验收"], ["completed", "已完成"], ["cancelled", "已取消"],
] as const;

const PRIORITY_OPTIONS = [
  ["0", "普通"], ["1", "较高"], ["2", "高"], ["3", "紧急"],
] as const;

const UNASSIGNED_PROJECT = "__none__";

function queryHref(queryString: string, changes: Record<string, string | null>) {
  const query = new URLSearchParams(queryString);
  for (const [key, value] of Object.entries(changes)) {
    if (value) query.set(key, value); else query.delete(key);
  }
  query.delete("taskId");
  query.delete("page");
  return `/tasks?${query.toString()}`;
}

/**
 * 应用多分类筛选：各分类的多选值合并成逗号分隔，互不覆盖。
 * 曾因每个分类各自 requestSubmit 且同名 name 覆盖，导致无法同时筛选。
 */
function filterHref(queryString: string, selection: ReadonlyArray<{ name: string; values: string[] }>) {
  const query = new URLSearchParams(queryString);
  for (const { name, values } of selection) {
    if (values.length) query.set(name, values.join(","));
    else query.delete(name);
  }
  // group 是看板分组方式，属于视图偏好，应用筛选时必须保留。
  query.delete("taskId");
  query.delete("page");
  return `/tasks?${query.toString()}`;
}

function queryValues(query: URLSearchParams, name: string) {
  return [...new Set(
    query.getAll(name)
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  )];
}

type FilterGroupKey = "project" | "status" | "priority" | "assignee";

// Cascading filter：左列选分类，右列多选该分类的选项。
// 关键：勾选只改本地状态，不立刻提交表单——否则整页重载会让弹窗一闪而过；
// 各分类的选择同时保留，点「应用筛选」才一次性提交。
export function CascadingTaskFilter({ groups, initialGroup = "project", onApply }: {
  groups: ReadonlyArray<{
    key: FilterGroupKey;
    label: string;
    name: string;
    options: ReadonlyArray<{ value: string; label: string }>;
    selected: readonly string[];
  }>;
  initialGroup?: FilterGroupKey;
  /** 应用筛选：把各分类的多选值交给调用方提交。 */
  onApply?: (selection: ReadonlyArray<{ name: string; values: string[] }>) => void;
}) {
  const [activeGroup, setActiveGroup] = useState<FilterGroupKey>(initialGroup);
  // 每个分类各自的勾选值，互不覆盖。
  const [selection, setSelection] = useState<Record<string, string[]>>(() => (
    Object.fromEntries(groups.map((group) => [group.name, [...group.selected]]))
  ));
  const active = groups.find((group) => group.key === activeGroup) ?? groups[0];
  const totalSelected = Object.values(selection).reduce((sum, values) => sum + values.length, 0);
  if (!active) return null;

  const toggle = (name: string, value: string) => {
    setSelection((current) => {
      const values = current[name] ?? [];
      const next = values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
      return { ...current, [name]: next };
    });
  };

  const apply = () => {
    onApply?.(Object.entries(selection).map(([name, values]) => ({ name, values })));
  };

  return (
    <details className="dashboard-task-toolbar__menu" data-filter-cascade="">
      <summary className="dashboard-filter-button" title="筛选任务">
        <span>筛选{totalSelected ? `（${totalSelected}）` : ""}</span>
        <ChevronDown aria-hidden="true" />
      </summary>
      <div className="dashboard-task-filter-cascade">
        <div className="dashboard-task-filter-cascade__groups" role="tablist" aria-label="筛选分类">
          {groups.map((group) => (
            <button
              key={group.key}
              type="button"
              role="tab"
              aria-selected={group.key === active.key}
              className={group.key === active.key ? "is-active" : undefined}
              onClick={() => setActiveGroup(group.key)}
            >
              <span>{group.label}</span>
              {(selection[group.name] ?? []).length ? <em>{(selection[group.name] ?? []).length}</em> : null}
            </button>
          ))}
        </div>
        <div className="dashboard-task-filter-cascade__options">
          {active.options.map((option) => {
            const checked = (selection[active.name] ?? []).includes(option.value);
            return (
              <label key={option.value}>
                <input
                  type="checkbox"
                  name={active.name}
                  value={option.value}
                  checked={checked}
                  onChange={() => toggle(active.name, option.value)}
                />
                <span className={checked ? "is-selected" : undefined}>{option.label}</span>
                {checked ? <Check aria-hidden="true" /> : null}
              </label>
            );
          })}
        </div>
        <div className="dashboard-task-filter-cascade__footer">
          <button type="button" className="dashboard-filter-button" onClick={apply}>应用筛选</button>
        </div>
      </div>
    </details>
  );
}

export function TaskToolbar({ relation, view, queryString, relationCounts, projects, members = [], actions }: TaskToolbarProps) {
  const currentQuery = new URLSearchParams(queryString);
  const preservedFields = [...currentQuery.entries()].filter(([key]) => !["search", "status", "project", "priority", "assignee", "sort", "group", "taskId", "page"].includes(key));
  const statusValues = queryValues(currentQuery, "status");
  const projectValues = queryValues(currentQuery, "project");
  const priorityValues = queryValues(currentQuery, "priority");
  const assigneeValues = queryValues(currentQuery, "assignee");
  const projectOptions = [
    ...projects.map((project) => ({ value: project.id, label: project.name })),
    { value: UNASSIGNED_PROJECT, label: "未归属项目" },
  ];
  return (
    <>
      <form
        aria-label="筛选任务"
        action="/tasks"
        method="get"
        className="dashboard-task-toolbar"
      >
        {preservedFields.map(([name, value], index) => <input key={`${name}:${index}`} type="hidden" name={name} value={value} />)}
        <label className="dashboard-field dashboard-field--search">
          <Search aria-hidden="true" />
          {/* 只在用户按回车时提交：自动提交会整页重载，打断正在输入的内容。 */}
          <input type="search" name="search" aria-label="搜索任务" defaultValue={currentQuery.get("search") ?? ""} placeholder="搜索任务、编号、负责人（回车搜索）" onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.form?.requestSubmit(); }} />
        </label>
        <div className="dashboard-task-toolbar__actions">
          <CascadingTaskFilter
            onApply={(selection) => { window.location.assign(filterHref(queryString, selection)); }}
            groups={[
              { key: "project", label: "项目", name: "project", options: projectOptions, selected: projectValues },
              { key: "status", label: "状态", name: "status", options: STATUS_OPTIONS.map(([value, label]) => ({ value, label })), selected: statusValues },
              { key: "priority", label: "优先级", name: "priority", options: PRIORITY_OPTIONS.map(([value, label]) => ({ value, label })), selected: priorityValues },
              { key: "assignee", label: "负责人", name: "assignee", options: members.map((member) => ({ value: member.id, label: member.name })), selected: assigneeValues },
            ]}
          />
          {view === "board" ? (
            <select className="dashboard-filter-button dashboard-filter-select" name="group" aria-label="看板分组"
              defaultValue={currentQuery.get("group") ?? "status"}
              onChange={(event) => { event.currentTarget.form?.requestSubmit(); }}>
              <option value="status">按状态</option><option value="assignee">按负责人</option><option value="priority">按优先级</option><option value="project">按项目</option>
            </select>
          ) : null}
        </div>
      </form>
      {/* 动作按钮放在筛选表单之外：它们不是筛选项，
          放在 form 内会被当成 submit，点击即整页重载（弹窗秒关）。 */}
      <div className="dashboard-task-toolbar__actions dashboard-task-toolbar__actions--outside">
        {actions}
      </div>
      <div className="dashboard-task-scopes">
        {RELATIONS.map(([key, label]) => (
          <Link
            key={key}
            href={queryHref(queryString, { relation: key })}
            className={relation === key ? "dashboard-task-scope is-active" : "dashboard-task-scope"}
            aria-current={relation === key ? "true" : undefined}
          >
            {label}
            <em>{relationCounts[key] ?? 0}</em>
          </Link>
        ))}
        <div className="dashboard-segmented dashboard-task-viewswitch" aria-label="任务视图">
          <Link href={queryHref(queryString, { view: "list" })} className={view === "list" ? "is-active" : undefined} aria-label="列表视图"><List aria-hidden="true" />列表</Link>
          <Link href={queryHref(queryString, { view: "board" })} className={view === "board" ? "is-active" : undefined} aria-label="看板视图"><Columns3 aria-hidden="true" />看板</Link>
          <Link href={queryHref(queryString, { view: "calendar" })} className={view === "calendar" ? "is-active" : undefined} aria-label="日历视图"><CalendarDays aria-hidden="true" />日历</Link>
        </div>
      </div>
    </>
  );
}
