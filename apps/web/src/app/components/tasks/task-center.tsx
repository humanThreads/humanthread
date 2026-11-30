"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Archive, ArrowUpRight, BookmarkPlus, CheckSquare, ListChecks, Pencil, Plus, Settings2, Tags, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ParsedTaskQuery } from "../../../lib/tasks/task-query";
import { createTaskCommandId } from "../../../lib/tasks/task-command-id";
import { TaskBoard } from "./task-board";
import { TaskCalendar } from "./task-calendar";
import { TaskDetailPanel } from "./task-detail-panel";
import { buildTaskCenterHref } from "./task-detail-navigation";
import type { TaskDetailView } from "./task-detail";
import { TaskLabelSettingsDialog, type TaskLabelOption } from "./task-label-settings-dialog";
import { TaskList, type TaskListItem } from "./task-list";
import { TaskStatusSettingsDialog, type TaskStatusDefinitionOption } from "./task-status-settings-dialog";
import { TaskToolbar } from "./task-toolbar";

interface TaskCollectionView {
  listRows: readonly TaskListItem[];
  boardGroups: ReadonlyArray<{ key: string; tasks: readonly TaskListItem[] }>;
  calendar: {
    entries: ReadonlyArray<{ taskId: string; title: string; kind: "start" | "due"; at: Date | string; dateKey: string; overdue: boolean }>;
    unscheduled: readonly TaskListItem[];
  };
  relationCounts: Record<string, number>;
  total: number;
  page?: number;
  pageSize?: number;
  hasNextPage?: boolean;
  hasPreviousPage?: boolean;
}

interface SavedView { id: string; name: string; filters?: unknown }

export interface TaskCenterProps {
  collection: TaskCollectionView; query: ParsedTaskQuery; queryString: string; spaceId?: string; canManageSettings: boolean;
  savedViews: readonly SavedView[]; statusDefinitions: readonly TaskStatusDefinitionOption[]; labels: readonly TaskLabelOption[];
  projects: ReadonlyArray<{ id: string; name: string }>; members?: ReadonlyArray<{ id: string; name: string }>;
  selectedDetail?: TaskDetailView | null;
  detailMembers?: Array<{ id: string; name: string }>;
  detailProjects?: Array<{ id: string; name: string }>;
  detailLabels?: Array<{ id: string; name: string; color: string }>;
  agentProfiles?: Array<{ id: string; name: string; provider: string; status: string }>;
  initialSelectedTaskIds?: string[];
}

export function TaskCenter({ collection, query, queryString, spaceId, canManageSettings, savedViews: initialSavedViews, statusDefinitions, labels, projects, members = [], selectedDetail = null, detailMembers = [], detailProjects = [], detailLabels = [], agentProfiles = [], initialSelectedTaskIds = [] }: TaskCenterProps) {
  const router = useRouter();
  const queryTaskId = new URLSearchParams(queryString).get("taskId");
  const [selectedTaskIds, setSelectedTaskIds] = useState(initialSelectedTaskIds);
  const [selectionMode, setSelectionMode] = useState(initialSelectedTaskIds.length > 0);
  const [savedViews, setSavedViews] = useState(initialSavedViews);
  const [saveOpen, setSaveOpen] = useState(false);
  const [renamingView, setRenamingView] = useState<SavedView | null>(null);
  const [viewName, setViewName] = useState("");
  const [statusOpen, setStatusOpen] = useState(false);
  const [labelOpen, setLabelOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewTask, setPreviewTask] = useState<TaskListItem | null>(null);
  const [detailNavigation, setDetailNavigation] = useState<{ target: string | null; pending: boolean }>(() => ({ target: queryTaskId, pending: false }));
  const previousQueryTaskId = useRef(queryTaskId);
  const previousQueryScope = useRef(`${query.relation}|${query.view}`);

  useEffect(() => {
    if (previousQueryTaskId.current === queryTaskId) return;
    previousQueryTaskId.current = queryTaskId;
    setDetailNavigation((current) => {
      if (current.pending) return current.target === queryTaskId ? { ...current, pending: false } : current;
      return { target: queryTaskId, pending: false };
    });
  }, [queryTaskId]);

  useEffect(() => {
    const nextScope = `${query.relation}|${query.view}`;
    if (previousQueryScope.current === nextScope) return;
    previousQueryScope.current = nextScope;
    setSelectionMode(false);
    setSelectedTaskIds([]);
  }, [query.relation, query.view]);

  function dismissDetail() { setDetailNavigation({ target: null, pending: true }); }

  useEffect(() => {
    if (detailNavigation.target === null) return;

    function dismissAndNavigate() {
      dismissDetail();
      router.push(buildTaskCenterHref(queryString));
    }

    function handleClick(event: MouseEvent) {
      if (event.target instanceof Element && event.target.closest("[data-task-detail-panel], [data-task-detail-trigger]")) return;
      dismissAndNavigate();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      dismissAndNavigate();
    }

    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [detailNavigation.target, queryString, router]);

  async function saveView() {
    if (!viewName.trim()) return;
    setBusy(true); setMessage(null);
    const id = `task-view:${Date.now()}`;
    const response = await fetch("/api/task-saved-views", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name: viewName, ...query }) });
    const body = await response.json() as { ok: boolean; view?: SavedView; error?: string };
    if (response.ok && body.ok) { setSavedViews((current) => [...current, body.view ?? { id, name: viewName }]); setViewName(""); setSaveOpen(false); }
    else setMessage(body.error ?? "保存视图失败");
    setBusy(false);
  }
  async function renameView() {
    if (!renamingView || !viewName.trim()) return;
    setBusy(true); setMessage(null);
    const filters = renamingView.filters && typeof renamingView.filters === "object"
      ? renamingView.filters as Record<string, unknown>
      : {};
    const response = await fetch("/api/task-saved-views", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ viewId: renamingView.id, name: viewName.trim(), ...filters }),
    });
    const body = await response.json() as { ok: boolean; error?: string };
    if (response.ok && body.ok) {
      setSavedViews((current) => current.map((view) => view.id === renamingView.id ? { ...view, name: viewName.trim() } : view));
      setRenamingView(null); setViewName("");
    } else setMessage(body.error ?? "重命名视图失败");
    setBusy(false);
  }
  async function deleteView(viewId: string) {
    setBusy(true); setMessage(null);
    const response = await fetch("/api/task-saved-views", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ viewId }) });
    const body = await response.json() as { ok: boolean; error?: string };
    if (response.ok && body.ok) setSavedViews((current) => current.filter((view) => view.id !== viewId)); else setMessage(body.error ?? "删除视图失败");
    setBusy(false);
  }
  async function sendTaskCommand(task: TaskListItem, command: string, payload: Record<string, unknown> = {}) {
    const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/commands/${command}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: createTaskCommandId(), expectedVersion: task.version, ...payload }) });
    const body = await response.json() as { ok: boolean; error?: string };
    if (!response.ok || !body.ok) throw new Error(body.error ?? "任务操作失败");
  }
  async function taskCommand(task: TaskListItem, command: string) {
    setBusy(true); setMessage(null);
    try { await sendTaskCommand(task, command); window.location.reload(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "任务操作失败"); }
    finally { setBusy(false); }
  }
  async function moveTask(task: TaskListItem, command: string, payload: Record<string, unknown>) {
    await sendTaskCommand(task, command, payload);
    window.location.reload();
  }
  async function runBulkCommand(command: string, payload: Record<string, unknown> = {}) {
    setBusy(true); setMessage(null);
    try {
      for (const task of collection.listRows.filter((item) => selectedTaskIds.includes(item.id))) {
        await sendTaskCommand(task, command, payload);
      }
      window.location.reload();
    } catch (error) {
      setMessage(error instanceof Error ? `${error.message}，批量操作已停止` : "批量操作失败，已停止");
    } finally { setBusy(false); }
  }
  function savedViewHref(view: SavedView) {
    const filters = view.filters && typeof view.filters === "object" ? view.filters as Record<string, unknown> : {};
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (typeof value === "string") params.set(key, value);
      else if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) params.set(key, value.join(","));
    }
    return `/tasks?${params.toString()}`;
  }
  const pageHref = (page: number) => { const params = new URLSearchParams(queryString); params.set("page", String(page)); return `/tasks?${params.toString()}`; };

  const detailMatchesTarget = detailNavigation.target !== null
    && queryTaskId === detailNavigation.target
    && selectedDetail?.task.id === detailNavigation.target;
  const showPendingDetail = detailNavigation.target !== null && detailNavigation.pending && !detailMatchesTarget;

  const selectionBar = selectedTaskIds.length ? (
    <div className="dashboard-selection-bar" data-selection-bar="">
      <span className="dashboard-selection-bar__count"><CheckSquare aria-hidden="true" />已选 <strong data-selection-count="">{selectedTaskIds.length}</strong> 项</span>
      <div className="dashboard-selection-bar__actions">
        {query.relation === "archived"
          ? <button disabled={busy} className="dashboard-secondary-button" aria-label="批量恢复" onClick={() => void runBulkCommand("restore")}><Archive aria-hidden="true" />恢复</button>
          : <>
              <select disabled={busy} className="dashboard-filter-button" aria-label="批量负责人" defaultValue="" onChange={(event) => { if (event.target.value) void runBulkCommand("assign", { assigneeUserId: event.target.value }); }}><option value="">更改负责人</option>{members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select>
              <select disabled={busy} className="dashboard-filter-button" aria-label="批量状态" defaultValue="" onChange={(event) => { if (event.target.value) void runBulkCommand(event.target.value); }}><option value="">更改状态</option><option value="move_to_todo">移到待处理</option><option value="start">开始</option><option value="submit_for_review">提交验收</option><option value="complete">完成</option><option value="accept">通过验收</option><option value="cancel">取消</option><option value="reopen">重新打开</option></select>
              <select disabled={busy} className="dashboard-filter-button" aria-label="批量优先级" defaultValue="" onChange={(event) => { if (event.target.value) void runBulkCommand("update_fields", { priority: Number(event.target.value) }); }}><option value="">更改优先级</option><option value="0">普通</option><option value="1">较高</option><option value="2">高</option><option value="3">紧急</option></select>
              <select disabled={busy} className="dashboard-filter-button" aria-label="批量项目" defaultValue="" onChange={(event) => { if (event.target.value) void runBulkCommand("update_fields", { projectId: event.target.value === "__none__" ? null : event.target.value }); }}><option value="">移动项目</option><option value="__none__">移出项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
              <button disabled={busy} className="dashboard-secondary-button dashboard-secondary-button--danger" aria-label="批量归档" onClick={() => void runBulkCommand("archive")}><Archive aria-hidden="true" />归档</button>
            </>}
      </div>
      <button className="dashboard-selection-bar__clear" type="button" onClick={() => setSelectedTaskIds([])}>取消选择</button>
    </div>
  ) : null;

  const toolbarActions = (
    <>
      <button
        className={`dashboard-filter-button dashboard-task-selection-toggle${selectionMode ? " is-active" : ""}`}
        type="button"
        aria-label={selectionMode ? "退出多选" : "批量操作"}
        aria-pressed={selectionMode}
        onClick={() => {
          setSelectionMode((current) => !current);
          setSelectedTaskIds([]);
        }}
      >
        <ListChecks aria-hidden="true" />
        {selectionMode ? "退出多选" : "批量操作"}
      </button>
      <span className="dashboard-task-toolbar__count">{collection.total} 个任务</span>
      <details className="dashboard-task-toolbar__menu">
        <summary className="dashboard-filter-button" title="保存视图"><BookmarkPlus aria-hidden="true" /><span>视图</span></summary>
        <div className="dashboard-task-toolbar__menu-popover">
          {savedViews.map((view) => (
            <span key={view.id} className="dashboard-task-toolbar__saved-view">
              <Link href={savedViewHref(view)}>{view.name}</Link>
              <button type="button" disabled={busy} aria-label={`重命名${view.name}`} title={`重命名${view.name}`} onClick={() => { setRenamingView(view); setViewName(view.name); }}><Pencil aria-hidden="true" /></button>
              <button type="button" disabled={busy} aria-label={`删除${view.name}`} title={`删除${view.name}`} onClick={() => void deleteView(view.id)}><Trash2 aria-hidden="true" /></button>
            </span>
          ))}
          <button type="button" aria-label="保存当前视图" title="保存当前视图" onClick={() => { setViewName(""); setSaveOpen(true); }}><BookmarkPlus aria-hidden="true" />保存当前视图</button>
        </div>
      </details>
      {canManageSettings && spaceId ? <>
        <button type="button" className="dashboard-filter-button" aria-label="状态设置" title="状态设置" onClick={() => setStatusOpen(true)}><Settings2 aria-hidden="true" />状态</button>
        <button type="button" className="dashboard-filter-button" aria-label="标签设置" title="标签设置" onClick={() => setLabelOpen(true)}><Tags aria-hidden="true" />标签</button>
      </> : null}
      <button type="button" className="dashboard-primary-button" aria-label="新建任务" title="新建任务" onClick={() => document.querySelector<HTMLButtonElement>("[data-quick-create]")?.click()}><Plus aria-hidden="true" />新建</button>
    </>
  );

  return (
    <section className="relative flex min-w-0 flex-col">
      <section className="dashboard-view-panel dashboard-task-workspace" data-task-workspace="">
        <TaskToolbar relation={query.relation} view={query.view} queryString={queryString} relationCounts={collection.relationCounts} projects={projects} members={members} actions={toolbarActions} />
        {message ? <div role="alert" className="dashboard-task-workspace__message">{message}</div> : null}
        <div className={`dashboard-table dashboard-table--tasks${selectionMode ? " is-selection-mode" : ""}`} data-task-table="">
          <div className="relative min-w-0">
            {query.view === "board" ? <TaskBoard tasks={collection.listRows} group={query.group} queryString={queryString} currentTaskId={detailNavigation.target ?? undefined} members={members} projects={projects} onMove={moveTask} /> : query.view === "calendar" ? <TaskCalendar tasks={collection.listRows} timeZone="Asia/Shanghai" initialMonth={query.dateFrom?.slice(0, 7) ?? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).format(new Date())} queryString={queryString} currentTaskId={detailNavigation.target ?? undefined} onMoveDate={(task, payload) => moveTask(task, "update_schedule", payload)} /> : <TaskList tasks={collection.listRows} selectedTaskIds={selectedTaskIds} selectionMode={selectionMode} currentTaskId={detailNavigation.target ?? undefined} queryString={queryString} selectionBar={selectionMode ? selectionBar : null} sort={query.sort} onSelectionChange={setSelectedTaskIds} onCommand={taskCommand} onPreview={setPreviewTask} />}
          </div>
          <div className="dashboard-task-table__foot"><span>第 {collection.page ?? 1} 页 · 每页 {collection.pageSize ?? 50} 条 · 共 {collection.total} 条</span><div><Link href={pageHref(Math.max((collection.page ?? 1) - 1, 1))} aria-disabled={!collection.hasPreviousPage} className={!collection.hasPreviousPage ? "is-disabled" : undefined}>上一页</Link><Link href={pageHref((collection.page ?? 1) + 1)} aria-disabled={!collection.hasNextPage} className={!collection.hasNextPage ? "is-disabled" : undefined}>下一页</Link></div></div>
        </div>
      </section>
      {detailMatchesTarget && selectedDetail ? <TaskDetailPanel detail={selectedDetail} queryString={queryString} members={detailMembers} projects={detailProjects} labels={detailLabels} agentProfiles={agentProfiles} onDismissIntent={dismissDetail} /> : showPendingDetail ? <TaskDetailPanel loading queryString={queryString} members={detailMembers} projects={detailProjects} labels={detailLabels} agentProfiles={agentProfiles} /> : null}
      {previewTask ? <TaskQuickModal task={previewTask} queryString={queryString} busy={busy} onClose={() => setPreviewTask(null)} onCommand={(task, command) => { setPreviewTask(null); void taskCommand(task, command); }} /> : null}
      {saveOpen ? <div className="fixed inset-0 z-[60] grid place-items-center bg-[#17233a]/45 p-4"><div role="dialog" aria-label="保存当前视图" className="w-full max-w-sm rounded-lg bg-white p-5"><div className="font-semibold">保存当前视图</div><label className="mt-4 grid gap-1 text-sm font-semibold">视图名称<input aria-label="视图名称" value={viewName} onChange={(e) => setViewName(e.target.value)} className="h-10 rounded-md border border-[#97a5b7] px-3 font-normal" /></label><div className="mt-4 flex justify-end gap-2"><button onClick={() => setSaveOpen(false)} className="h-9 rounded-md border border-[#ccd5e1] px-3 text-sm">取消</button><button aria-label="确认保存视图" onClick={() => void saveView()} className="h-9 rounded-md bg-[#1f883d] px-3 text-sm font-semibold text-white">保存</button></div></div></div> : null}
      {renamingView ? <div className="fixed inset-0 z-[60] grid place-items-center bg-[#17233a]/45 p-4"><div role="dialog" aria-label="重命名保存视图" className="w-full max-w-sm rounded-lg bg-white p-5"><div className="font-semibold">重命名保存视图</div><label className="mt-4 grid gap-1 text-sm font-semibold">视图名称<input aria-label="视图名称" value={viewName} onChange={(e) => setViewName(e.target.value)} className="h-10 rounded-md border border-[#97a5b7] px-3 font-normal" /></label><div className="mt-4 flex justify-end gap-2"><button disabled={busy} onClick={() => { setRenamingView(null); setViewName(""); }} className="h-9 rounded-md border border-[#ccd5e1] px-3 text-sm">取消</button><button disabled={busy} aria-label="确认重命名视图" onClick={() => void renameView()} className="h-9 rounded-md bg-[#1f883d] px-3 text-sm font-semibold text-white">保存</button></div></div></div> : null}
      {spaceId ? <><TaskStatusSettingsDialog open={statusOpen} spaceId={spaceId} definitions={statusDefinitions} onOpenChange={setStatusOpen} /><TaskLabelSettingsDialog open={labelOpen} spaceId={spaceId} labels={labels} onOpenChange={setLabelOpen} /></> : null}
    </section>
  );
}

function TaskQuickModal({ task, queryString, busy, onClose, onCommand }: {
  task: TaskListItem;
  queryString: string;
  busy: boolean;
  onClose(): void;
  onCommand(task: TaskListItem, command: string): void;
}) {
  const nextAction = task.statusCategory === "in_review"
    ? { label: "通过验收", command: "accept", note: "通过后任务标记为已完成，并归档验收证据。" }
    : task.statusCategory === "in_progress"
      ? { label: "提交验收", command: "submit_for_review", note: "进入待验收后，验收人会收到处理提醒。" }
      : task.statusCategory === "todo"
        ? { label: "开始任务", command: "start", note: "任务进入进行中，并同步到项目任务队列。" }
        : { label: "重新打开", command: "reopen", note: "任务会重新进入待处理状态，便于继续推进。" };
  const due = task.dueAt ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium" }).format(new Date(task.dueAt)) : "未安排";
  return createPortal(
    <div className="ht-dashboard dashboard-modal-layer">
      <div className="dashboard-modal" data-task-modal="">
        <button type="button" className="dashboard-modal__backdrop" data-modal-close="" aria-label="关闭任务快速查看" onClick={onClose} />
        <section className="dashboard-modal__panel" role="dialog" aria-modal="true" aria-labelledby="dashboard-task-modal-title">
          <header>
            <div>
              <small>{task.shortId ?? task.id} · {task.status.name}</small>
              <h2 id="dashboard-task-modal-title">{task.title}</h2>
            </div>
            <button type="button" className="dashboard-icon-button" data-modal-close="" aria-label="关闭" onClick={onClose}><X aria-hidden="true" /></button>
          </header>
          <div className="dashboard-modal__body">
            <div className="dashboard-focus-meta">
              <span className="dashboard-focus-meta__item"><span><small>负责人</small><strong>{task.assignee?.name ?? "未指派"}</strong></span></span>
              <span className="dashboard-focus-meta__item"><span><small>优先级</small><strong>{PRIORITY_LABELS[task.priority] ?? `P${task.priority}`}</strong></span></span>
              <span className="dashboard-focus-meta__item"><span><small>截止时间</small><strong>{due}</strong></span></span>
              <span className="dashboard-focus-meta__item"><span><small>项目</small><strong>{task.project?.name ?? "无项目"}</strong></span></span>
              <span className="dashboard-focus-meta__item"><span><small>子任务</small><strong>{task.childCount}</strong></span></span>
            </div>
            <section className="dashboard-modal__section">
              <small>下一步</small>
              <strong>{nextAction.label}</strong>
              <p>{nextAction.note}</p>
            </section>
            <section className="dashboard-modal__section">
              <small>最近动态</small>
              <ul className="dashboard-modal__timeline">
                <li><span>最近更新</span>{new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(task.updatedAt))}</li>
                <li><span>创建记录</span>{task.shortId ?? task.id} 已进入当前任务空间。</li>
                <li><span>当前状态</span>{task.blocker ? `存在阻塞：${task.blocker.reason}` : `任务处于${task.status.name}，可继续推进。`}</li>
              </ul>
            </section>
          </div>
          <footer className="dashboard-modal__footer">
            <button className="dashboard-secondary-button" type="button" data-modal-close="" onClick={onClose}>关闭</button>
            <Link className="dashboard-secondary-button" href={buildTaskCenterHref(queryString, task.id)} data-task-open-page={task.id}><ArrowUpRight aria-hidden="true" />打开任务</Link>
            <button className="dashboard-primary-button" type="button" disabled={busy} onClick={() => onCommand(task, nextAction.command)}>{busy ? "处理中" : nextAction.label}</button>
          </footer>
        </section>
      </div>
    </div>,
    document.body,
  );
}

const PRIORITY_LABELS: Record<number, string> = { 0: "普通", 1: "较高", 2: "高", 3: "紧急" };
