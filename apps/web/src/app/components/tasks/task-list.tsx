"use client";

import Link from "next/link";
import { AlertTriangle, ArrowDown, ArrowUp, Ban, CheckCircle2, ChevronRight, CircleAlert, Clock3, Pause, Play, RotateCcw, Workflow } from "lucide-react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { buildTaskCenterHref } from "./task-detail-navigation";

export const TASK_LIST_COLUMNS = ["任务", "状态", "负责人", "优先级", "截止时间", "项目", "子任务"] as const;

// Sorting lives on the column headers, matching the reviewed table: the sort
// control was removed from the toolbar and each sortable header toggles.
export const TASK_LIST_SORT_COLUMNS: Record<string, { asc: string; desc: string }> = {
  "任务": { asc: "created_desc", desc: "updated_desc" },
  "优先级": { asc: "priority_desc", desc: "priority_desc" },
  "截止时间": { asc: "due_asc", desc: "due_asc" },
};

function sortHref(queryString: string, sort: string) {
  const query = new URLSearchParams(queryString);
  query.set("sort", sort);
  query.delete("taskId");
  query.delete("page");
  const serialized = query.toString();
  return serialized ? `/tasks?${serialized}` : "/tasks";
}

export interface TaskListItem {
  id: string;
  shortId: string | null;
  title: string;
  statusCategory: string;
  status: { id: string | null; name: string; category: string; color: string };
  visibility: string;
  priority: number;
  startAt: Date | string | null;
  dueAt: Date | string | null;
  overdue: boolean;
  version: number;
  createdAt: Date | string;
  updatedAt: Date | string;
  createdById: string | null;
  assignee: { id: string; name: string; avatarUrl: string | null } | null;
  project: { id: string; name: string } | null;
  blocker: { id: string; reason: string; ownerUserId: string | null; createdAt: Date | string } | null;
  archivedAt?: Date | string | null;
  labels: Array<{ id: string; name: string; color: string }>;
  childCount: number;
  automation: unknown;
  loopRun?: {
    id: string;
    status: string;
    progress: { completed: number; total: number; percent: number };
    pendingInteraction?: { id: string; kind: string; status: string } | null;
  } | null;
}

const PRIORITIES: Record<number, string> = { 0: "普通", 1: "较高", 2: "高", 3: "紧急" };

// Reviewed status tones: the sample keeps every row on the same soft pill
// vocabulary instead of the legacy saturated badges.
function statusTone(category: string) {
  if (category === "completed") return "dashboard-status--positive";
  if (category === "cancelled") return "dashboard-status--neutral";
  if (category === "in_review") return "dashboard-status--amber";
  if (category === "backlog" || category === "todo") return "dashboard-status--neutral";
  return "dashboard-status--blue";
}

function priorityTone(priority: number) {
  if (priority >= 3) return "dashboard-status--red";
  if (priority === 2) return "dashboard-status--amber";
  return "dashboard-status--neutral";
}

function statusPillClass(category: string) {
  return `dashboard-status ${statusTone(category)}`;
}

function priorityPillClass(priority: number) {
  return `dashboard-status ${priorityTone(priority)}`;
}

function formatDate(value: Date | string | null) {
  if (!value) return "未安排";
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(new Date(value));
}

function statusCommands(status: string) {
  if (status === "backlog") return [["move_to_todo", "移到待处理"], ["cancel", "取消"]];
  if (status === "todo") return [["start", "开始"], ["cancel", "取消"]];
  if (status === "in_progress") return [["submit_for_review", "提交验收"], ["complete", "完成"], ["cancel", "取消"]];
  if (status === "in_review") return [["accept", "通过"], ["reject", "驳回"], ["cancel", "取消"]];
  return [["reopen", "重新打开"]];
}

export function TaskList({ tasks, selectedTaskIds, selectionMode = false, currentTaskId, queryString = "", loading = false, error, archivedView = false, selectionBar, sort, onSelectionChange, onCommand, onPreview }: {
  tasks: readonly TaskListItem[]; selectedTaskIds: string[]; currentTaskId?: string | undefined; queryString?: string; loading?: boolean; error?: string; archivedView?: boolean;
  selectionMode?: boolean;
  selectionBar?: ReactNode;
  sort?: string | undefined;
  onSelectionChange(ids: string[]): void; onCommand(task: TaskListItem, command: string): Promise<void> | void;
  onPreview?(task: TaskListItem): void;
}) {
  if (loading) return <div role="status" className="grid h-full place-items-center text-sm text-[#5d6b83]">正在加载任务...</div>;
  if (error) return <div role="alert" className="m-4 rounded-md border border-[#f1aeb5] bg-[#fff5f5] px-4 py-3 text-sm text-[#cf222e]">{error}</div>;
  if (!tasks.length) return <div className="grid h-full place-items-center p-8 text-center"><div><div className="font-semibold text-[#17233a]">{archivedView ? "没有已归档任务" : "当前视图没有任务"}</div><p className="mt-1 text-sm text-[#5d6b83]">{archivedView ? "归档的任务会集中出现在这里，可随时恢复。" : "调整筛选条件或创建一个新任务。"}</p></div></div>;

  function toggle(taskId: string) {
    onSelectionChange(selectedTaskIds.includes(taskId) ? selectedTaskIds.filter((id) => id !== taskId) : [...selectedTaskIds, taskId]);
  }

  function previewTask(event: MouseEvent<HTMLElement>, task: TaskListItem) {
    if (!onPreview || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest("input, select, button")) return;
    event.preventDefault();
    onPreview(task);
  }

  return (
    <div className="min-w-0">
      {selectionBar}
      <div className="hidden min-w-[920px] md:block">
        <div className="dashboard-task-head">
          <span className="dashboard-task-head__check">
            <input
              type="checkbox"
              className="dashboard-check"
              aria-label="全选当前页任务"
              checked={tasks.length > 0 && tasks.every((task) => selectedTaskIds.includes(task.id))}
              onChange={(event) => onSelectionChange(event.target.checked ? tasks.map((task) => task.id) : [])}
            />
          </span>
          {TASK_LIST_COLUMNS.map((column) => {
            const sortTarget = TASK_LIST_SORT_COLUMNS[column];
            if (!sortTarget) return <span key={column}>{column}</span>;
            const active = sort === sortTarget.asc || sort === sortTarget.desc;
            const next = sort === sortTarget.asc ? sortTarget.desc : sortTarget.asc;
            const SortIcon = sort === sortTarget.desc ? ArrowDown : ArrowUp;
            return (
              <Link
                key={column}
                className={active ? "dashboard-task-head__sort is-active" : "dashboard-task-head__sort"}
                href={sortHref(queryString, next)}
                aria-label={`按${column}排序`}
                aria-sort={active ? (sort === sortTarget.asc ? "ascending" : "descending") : "none"}
              >
                {column}
                {active ? <SortIcon aria-hidden="true" /> : null}
              </Link>
            );
          })}
          <span />
        </div>
        {tasks.map((task) => (
          <div
            key={task.id}
            className={["dashboard-table-row", "dashboard-task-row", selectedTaskIds.includes(task.id) ? "is-selected" : "", task.overdue ? "is-overdue" : ""].filter(Boolean).join(" ")}
            {...(task.shortId ? { "data-task-key": task.shortId } : {})}
            tabIndex={0}
            role="button"
            aria-label={`打开任务 ${task.title}`}
            onClick={(event) => previewTask(event, task)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              onPreview?.(task);
            }}
          >
            {selectionMode ? <span className="dashboard-task-row__check">
              <input type="checkbox" className="dashboard-check" aria-label={`选择${task.title}`} checked={selectedTaskIds.includes(task.id)} onChange={() => toggle(task.id)} />
            </span> : null}
            <span className="dashboard-entity">
              <strong>
                <Link data-task-detail-trigger="" aria-current={currentTaskId === task.id ? "true" : undefined} href={buildTaskCenterHref(queryString, task.id)}>{task.title}</Link>
              </strong>
              {task.shortId ? <small>{task.shortId}</small> : null}
              {task.blocker ? <span className="dashboard-task-row__blocker"><AlertTriangle aria-hidden="true" />{task.blocker.reason}</span> : null}
              {task.labels.length ? <span className="dashboard-task-row__labels">{task.labels.map((label) => <span key={label.id} style={{ "--label-color": label.color } as CSSProperties}>{label.name}</span>)}</span> : null}
            </span>
            {archivedView
              ? <span className={statusPillClass(task.statusCategory)}>{task.status.name}</span>
              : <select
                  className={`${statusPillClass(task.statusCategory)} dashboard-task-row__status`}
                  aria-label={`${task.title}的状态`}
                  defaultValue=""
                  onChange={(event) => { if (event.target.value) void onCommand(task, event.target.value); event.currentTarget.value = ""; }}
                >
                  <option value="">{task.status.name}</option>
                  {statusCommands(task.statusCategory).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>}
            <span>{task.assignee?.name ?? "未指派"}</span>
            <span className={priorityPillClass(task.priority)}>{PRIORITIES[task.priority] ?? `P${task.priority}`}</span>
            <span className={task.overdue ? "dashboard-task-row__overdue" : undefined}>{formatDate(task.dueAt)}{task.overdue ? <span className="sr-only">已逾期</span> : null}</span>
            <span>{task.project?.name ?? "无项目"}</span>
            <span>{task.childCount ? `${task.childCount} 项` : "-"}</span>
            {archivedView ? <button className="dashboard-filter-button dashboard-filter-button--icon" aria-label={`恢复${task.title}`} title="恢复任务" onClick={(event) => { event.stopPropagation(); void onCommand(task, "restore"); }}><RotateCcw aria-hidden="true" /></button> : <ChevronRight aria-hidden="true" />}
          </div>
        ))}
      </div>
      <div data-mobile-task-list className="grid gap-2 p-3 md:hidden">
        {tasks.map((task) => <article key={task.id} className="rounded-md border border-[#ccd5e1] bg-white p-3" onClick={(event) => previewTask(event, task)}><div className="flex items-start gap-2">{selectionMode ? <input type="checkbox" aria-label={`移动端选择${task.title}`} checked={selectedTaskIds.includes(task.id)} onChange={() => toggle(task.id)} /> : null}<div className="min-w-0 flex-1">{task.shortId ? <div className="mb-0.5 font-mono text-[11px] text-[#5d6b83]">{task.shortId}</div> : null}<Link data-task-detail-trigger="" aria-current={currentTaskId === task.id ? "true" : undefined} href={buildTaskCenterHref(queryString, task.id)} className="break-words font-semibold text-[#0969da]">{task.title}</Link><div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#5d6b83]"><span>{task.status.name}</span><span>{task.assignee?.name ?? "未指派"}</span><span>{formatDate(task.dueAt)}</span>{task.overdue ? <span className="font-semibold text-[#9a6700]">已逾期</span> : null}{archivedView ? <button aria-label={`恢复${task.title}`} title="恢复任务" onClick={() => void onCommand(task, "restore")} className="inline-flex h-7 items-center gap-1 rounded-md border border-[#ccd5e1] bg-white px-2 font-semibold text-[#1f883d]"><RotateCcw size={12} />恢复</button> : null}</div></div></div></article>)}
      </div>
    </div>
  );
}
