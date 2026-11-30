"use client";

import { ArrowUpRight, CalendarClock, Check, CheckSquare2, Pencil, PanelRightClose, RotateCcw, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { TaskAcceptanceEvidence } from "./task-acceptance-evidence";
import { TaskCollaboration } from "./task-collaboration";
import { TaskTeamConversation } from "./task-team-conversation";
import type { CollaborationCandidateView, ExpertCollaborationView } from "../../../lib/orchestration/expert-collaboration-view";
import { buildTaskCenterHref } from "./task-detail-navigation";
import { TaskEditor } from "./task-editor";
import { TaskRelations } from "./task-relations";
import { DocumentMarkdownRenderer } from "../document-markdown-renderer";
import { createTaskCommandId } from "../../../lib/tasks/task-command-id";

export interface TaskDetailView {
  collections?: import("../../../lib/tasks/task-detail-pagination").TaskDetailCollections;
  includeArchived?: boolean;
  task: {
    id: string; shortId: string | null; title: string; contentMarkdown: string | null; version: number; statusCategory: string | null;
    statusDefinition: { id: string; name: string; category: string; color: string } | null;
    priority: number; visibility: string | null; startAt: Date | string | null; dueAt: Date | string | null; archivedAt: Date | string | null;
    recurrenceRule?: string | null; recurringLoopBinding?: { bindingId: string; bindingType: "task" | "project" } | null;
    assigneeUserId: string | null; assignee: { id: string; name: string; avatarUrl: string | null } | null;
    createdById: string | null; createdBy: { id: string; name: string; avatarUrl: string | null } | null;
    acceptanceMode: string | null; acceptanceReviewer: { id: string; name: string; avatarUrl: string | null } | null;
    acceptanceReadiness: import("@humanthread/orchestration-core").TaskAcceptanceReadiness | null;
    project: { id: string; name: string } | null;
    members: Array<{ userId: string; role: string; user?: { id: string; name: string; avatarUrl: string | null } }>;
    blockers: Array<{ id: string; reason: string; ownerUserId?: string | null; createdAt?: Date | string }>;
    labelAssignments: Array<{ label: { id: string; name: string; color: string } }>;
    childTasks: Array<{ id: string; title: string; statusCategory: string | null }>;
    predecessorDependencies: Array<{ id: string; type: string; successorTask: { id: string; title: string; statusCategory: string | null } }>;
    successorDependencies: Array<{ id: string; type: string; predecessorTask: { id: string; title: string; statusCategory: string | null } }>;
    documentLinks: Array<{ id?: string; createdAt?: Date | string; document: { id: string; title: string; path: string; version: number } }>;
    attachments: Array<{ id: string; originalName: string; mimeType: string; byteSize: number | bigint; createdAt: Date | string }>;
    comments: Array<{ id: string; contentMarkdown: string; createdAt: Date | string; updatedAt: Date | string; author: { id: string; name: string; avatarUrl: string | null } }>;
    activities: Array<{ id: string; type: string; actorType: string; message: string; payload: unknown; createdAt: Date | string }>;
    reminders: Array<{ id: string; remindAt: Date | string; channel: string; status: string }>;
    agentRuns: Array<{ id: string; status: string; createdAt: Date | string; agentProfile: { id: string; name: string; provider: string } }>;
    loopRuns: Array<{ id: string; status: string; statusReason?: string | null; currentIteration: number; stopReason: string | null; version: number; progress: { completed: number; total: number; percent: number }; workflowInteractions?: Array<{ id: string; kind: string; status: string }> }>;
  };
  capabilities: { read: boolean; comment: boolean; edit: boolean; changeStatus: boolean; manageMembers: boolean; manageVisibility: boolean; dispatchAgent: boolean; govern: boolean };
}

export type TaskDetailTab = "content" | "collaboration" | "relations";

const TASK_DETAIL_TAB_LABELS: Record<string, TaskDetailTab> = {
  content: "content",
  正文: "content",
  collaboration: "collaboration",
  协作: "collaboration",
  relations: "relations",
  关联: "relations",
};

/** Resolves the `section` query parameter to the tab it names. */
export function initialTaskTab(queryString: string): TaskDetailTab {
  const section = new URLSearchParams(queryString).get("section")?.trim();
  return (section && TASK_DETAIL_TAB_LABELS[section]) || "content";
}

const PRIORITIES = [[0, "普通"], [1, "较高"], [2, "高"], [3, "紧急"]] as const;
function statusActions(status: string | null) {
  if (status === "backlog") return [["move_to_todo", "移到待处理"], ["cancel", "取消"]] as const;
  if (status === "todo") return [["start", "开始"], ["cancel", "取消"]] as const;
  if (status === "in_progress") return [["submit_for_review", "提交验收"], ["complete", "完成"], ["cancel", "取消"]] as const;
  if (status === "in_review") return [["accept", "通过验收"], ["reject", "驳回"], ["cancel", "取消"]] as const;
  return [["reopen", "重新打开"]] as const;
}

export function TaskDetail({ detail, layout, queryString, members, projects, labels, agentProfiles, expertCollaboration, showTeamConversation = false, onDismissIntent }: {
  detail: TaskDetailView; layout: "panel" | "page"; queryString: string; expertCollaboration?: ExpertCollaborationView; showTeamConversation?: boolean;
  members: Array<{ id: string; name: string }>; projects: Array<{ id: string; name: string }>;
  labels: Array<{ id: string; name: string; color: string }>; agentProfiles: Array<{ id: string; name: string; provider: string; status: string }>;
  onDismissIntent?(): void;
}) {
  const { task, capabilities } = detail;
  const [version, setVersion] = useState(task.version);
  useEffect(() => {
    // A new server projection replaces the command version; local version echoes
    // preserve the task object and therefore do not reset collection lifetimes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setVersion(task.version);
  }, [task]);
  const [tab, setTab] = useState<TaskDetailTab>(() => initialTaskTab(queryString));
  const [contentEditing, setContentEditing] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [title, setTitle] = useState(task.title);
  const [rejecting, setRejecting] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [recurrenceRule, setRecurrenceRule] = useState(task.recurrenceRule ?? "");
  const [loopBinding, setLoopBinding] = useState(task.recurringLoopBinding ?? null);
  const [loopOptions, setLoopOptions] = useState<Array<{ id: string; label: string; type: "task" | "project" }>>([]);
  async function loadLoopOptions() {
    if (!task.project?.id || loopOptions.length > 0) return;
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(task.project.id)}/loop-bindings`, { headers: { accept: "application/json" } });
      if (!response.ok) return;
      const body = await response.json() as { result?: Array<{ id?: string; bindingRole?: string; loopDefinition?: { name?: string } }> };
      const bindings = Array.isArray(body.result) ? body.result : [];
      setLoopOptions(bindings.flatMap((binding) => {
        if (!binding.id || (binding.bindingRole !== "task_development" && binding.bindingRole !== "milestone_release")) return [];
        return [{ id: binding.id, type: binding.bindingRole === "task_development" ? "task" as const : "project" as const, label: binding.loopDefinition?.name ?? binding.bindingRole }];
      }));
    } catch { setLoopOptions([]); }
  }
  const evidenceGated = task.acceptanceMode === "automated" || task.acceptanceMode === "hybrid";
  const readOnlyContent = withoutDuplicateTitle(task.contentMarkdown ?? "", task.title);
  async function inviteExpert(candidate: CollaborationCandidateView) {
    setPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/expert-invitations`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          capabilityId: candidate.capabilityId, capabilityVersionId: candidate.capabilityVersionId,
          objective: `邀请${candidate.name}协作：${task.title}`, clientCommandId: createTaskCommandId(),
        }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || body.ok !== true) throw new Error(body.error ?? "邀请专家失败");
      window.location.reload();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "邀请专家失败");
    } finally { setPending(false); }
  }
  async function command(commandName: string, payload: Record<string, unknown> = {}) {
    setPending(true); setMessage(null);
    try {
      const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}/commands/${commandName}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: createTaskCommandId(), expectedVersion: version, ...payload }) });
      const body = await response.json() as { ok: boolean; result?: { version: number }; error?: string };
      if (!response.ok || !body.ok || !body.result) throw new Error(body.error ?? "任务更新失败");
      setVersion(body.result.version); window.location.reload(); return true;
    } catch (error) { setMessage(error instanceof Error ? error.message : "任务更新失败"); return false; }
    finally { setPending(false); }
  }

  return <article className={layout === "page"
    ? "dashboard-task-detail grid h-full min-h-0 min-w-0 overflow-hidden"
    : "dashboard-task-detail dashboard-task-detail--panel flex h-full min-h-0 min-w-0 flex-col overflow-hidden"} aria-label="任务详情">
    <div className={layout === "page" ? "dashboard-task-detail__page-body min-h-0 min-w-0 overflow-hidden" : "contents"}>
    <header className="dashboard-detail-header shrink-0">
      {layout === "panel" ? <div className="flex items-start gap-3"><div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-xs text-[#5d6b83]"><CheckSquare2 size={13} />{task.project?.name ?? "个人任务"}{task.shortId ? <span className="font-mono text-[11px] text-[#5d6b83]">{task.shortId}</span> : null}{task.archivedAt ? <span className="rounded bg-[#5d6b83] px-1.5 py-0.5 text-[11px] font-semibold text-white">已归档</span> : null}</div>{editingTitle ? <div className="mt-1 flex items-center gap-1"><input aria-label="任务标题" value={title} onChange={(event) => setTitle(event.target.value)} className="h-9 min-w-0 flex-1 rounded-md border border-[#97a5b7] px-2 text-sm font-semibold" /><button aria-label="保存任务标题" title="保存任务标题" onClick={() => void command("update_fields", { title }).then((saved) => { if (saved) setEditingTitle(false); })} className="grid h-9 w-9 place-items-center text-[#1f883d]"><Check size={15} /></button><button aria-label="取消编辑标题" title="取消编辑标题" onClick={() => { setTitle(task.title); setEditingTitle(false); }} className="grid h-9 w-9 place-items-center text-[#5d6b83]"><X size={15} /></button></div> : <div className="mt-1 flex items-start gap-1"><h2 className="min-w-0 break-words text-lg font-semibold leading-6 text-[#17233a]">{title}</h2>{capabilities.edit ? <button aria-label="编辑任务标题" title="编辑任务标题" onClick={() => setEditingTitle(true)} className="grid h-7 w-7 shrink-0 place-items-center text-[#5d6b83]"><Pencil size={13} /></button> : null}</div>}</div><Link aria-label="全屏打开" title="全屏打开" href={`/tasks/${task.id}`} className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-[#ccd5e1]"><ArrowUpRight size={15} /></Link><Link aria-label="关闭详情" title="关闭详情" href={buildTaskCenterHref(queryString)} {...(onDismissIntent ? { onClick: onDismissIntent } : {})} className="grid h-8 w-8 shrink-0 place-items-center rounded-md border border-[#ccd5e1]"><PanelRightClose size={15} /></Link></div> : null}
      <div className="dashboard-detail-fields">
        <label className="dashboard-detail-field"><small>状态</small>{capabilities.changeStatus ? <select disabled={pending} aria-label="任务状态" defaultValue="" onChange={(event) => { if (event.target.value === "reject") setRejecting(true); else if (event.target.value) void command(event.target.value); }}><option value="">{task.statusDefinition?.name ?? task.statusCategory ?? "待处理"}</option>{statusActions(task.statusCategory).map(([value, label]) => <option key={value} value={value} disabled={evidenceGated && value === "accept"}>{label}</option>)}</select> : <div className="dashboard-detail-readonly-field">{task.statusDefinition?.name ?? task.statusCategory ?? "待处理"}</div>}</label>
        <label className="dashboard-detail-field"><small>负责人</small>{capabilities.manageMembers ? <select disabled={pending} aria-label="任务负责人" defaultValue={task.assignee?.id ?? ""} onChange={(event) => { if (event.target.value) void command("assign", { assigneeUserId: event.target.value }); }}><option value="">未指派</option>{members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select> : <div className="dashboard-detail-readonly-field">{task.assignee?.name ?? "未指派"}</div>}</label>
        <label className="dashboard-detail-field"><small>优先级</small>{capabilities.govern ? <select disabled={pending} aria-label="任务优先级" defaultValue={String(task.priority)} onChange={(event) => void command("update_fields", { priority: Number(event.target.value) })}>{PRIORITIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select> : <div className="dashboard-detail-readonly-field">{PRIORITIES.find(([value]) => value === task.priority)?.[1]}</div>}</label>
        <label className="dashboard-detail-field"><small>项目</small>{capabilities.govern ? <select disabled={pending} aria-label="任务项目" defaultValue={task.project?.id ?? ""} onChange={(event) => void command("update_fields", { projectId: event.target.value || null })}><option value="">无项目</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select> : <div className="dashboard-detail-readonly-field">{task.project?.name ?? "无项目"}</div>}</label>
        <label className="dashboard-detail-field"><small>截止时间</small>{capabilities.edit ? <span className="dashboard-detail-control-with-icon"><CalendarClock aria-hidden="true" /><input aria-label="任务截止时间" type="datetime-local" defaultValue={task.dueAt ? new Date(task.dueAt).toISOString().slice(0, 16) : ""} onBlur={(event) => { if (event.target.value) void command("update_schedule", { dueAt: new Date(event.target.value).toISOString() }); }} /></span> : <div className="dashboard-detail-readonly-field">{task.dueAt ? new Date(task.dueAt).toLocaleString("zh-CN") : "未设置"}</div>}</label>
        <label className="dashboard-detail-field dashboard-detail-field--schedule"><small>定时规则</small>{capabilities.govern && task.project ? <span className="dashboard-detail-schedule"><input aria-label="定时规则" value={recurrenceRule} onChange={(event) => setRecurrenceRule(event.target.value)} onBlur={() => void command("update_schedule", { recurrenceRule: recurrenceRule || null })} placeholder="例如 0 9 * * 1" /></span> : <div className="dashboard-detail-readonly-field">未配置</div>}</label>
      </div>
      <div className="dashboard-detail-meta">
        <span>创建人 {task.createdBy?.name ?? "未知"}</span>
        <span>验收 {task.acceptanceMode ?? "none"}</span>
        <span>子任务 {detail.collections?.childTasks.total ?? task.childTasks.length}</span>
        <span>版本 v{version}</span>
        {task.archivedAt ? <span>已归档</span> : null}
        {layout === "page" && capabilities.edit && !editingTitle ? <button type="button" aria-label="编辑任务标题" title="编辑任务标题" className="dashboard-detail-title-edit" onClick={() => setEditingTitle(true)}><Pencil aria-hidden="true" /></button> : null}
      </div>
      {layout === "page" && editingTitle ? <div className="dashboard-task-detail__title-editor"><input aria-label="任务标题" value={title} onChange={(event) => setTitle(event.target.value)} /><button aria-label="保存任务标题" title="保存任务标题" onClick={() => void command("update_fields", { title }).then((saved) => { if (saved) setEditingTitle(false); })}><Check aria-hidden="true" /></button><button aria-label="取消编辑标题" title="取消编辑标题" onClick={() => { setTitle(task.title); setEditingTitle(false); }}><X aria-hidden="true" /></button></div> : null}
      {task.archivedAt ? <div className="dashboard-detail-meta">{capabilities.govern ? <button disabled={pending} aria-label="恢复任务" title="恢复任务" onClick={() => void command("restore")} className="dashboard-secondary-button"><RotateCcw size={15} />恢复任务</button> : null}<span>归档任务已冻结，恢复后可继续编辑和管理。</span></div> : null}
      {message ? <div role="alert" className="dashboard-detail-message">{message}</div> : null}
      {rejecting ? <div className="dashboard-detail-reject"><input aria-label="驳回理由" value={rejectionReason} onChange={(event) => setRejectionReason(event.target.value)} /><button disabled={!rejectionReason.trim() || pending} onClick={() => void command("reject", { reason: rejectionReason }).then((saved) => { if (saved) setRejecting(false); })}>确认驳回</button></div> : null}
    </header>
    <nav role="tablist" className="dashboard-detail-tabs shrink-0" aria-label="任务详情标签">{[["content", "正文"], ["collaboration", "协作"], ["relations", "关联"]].map(([key, label]) => <button role="tab" key={key} aria-selected={tab === key} onClick={() => setTab(key as typeof tab)} className={tab === key ? "is-active" : undefined}>{label}</button>)}</nav>
    {/* The page layout scrolls with the document, exactly like the reviewed
        sample. Keeping `overflow-y-auto overscroll-contain` here made the
        non-scrolling panel swallow wheel input so the page could not move. */}
    <div
      data-task-detail-scroll
      className={layout === "panel"
        ? "dashboard-detail-panel grid min-h-0 flex-1 overflow-y-auto overscroll-contain"
        : "dashboard-detail-panel grid min-h-0"}
    >
      {tab === "content" ? <div className={layout === "page" ? "min-h-[334px]" : "min-h-[320px]"}>
        {contentEditing && capabilities.edit ? <TaskEditor
          key={task.id}
          layout={layout}
          taskId={task.id}
          title={task.title}
          contentMarkdown={task.contentMarkdown ?? ""}
          version={version}
          canEdit={capabilities.edit}
          onSaved={(result) => { setVersion(result.version); setContentEditing(false); }}
        /> : <div className="dashboard-task-content-read">
          <article className="dashboard-detail-readonly"><DocumentMarkdownRenderer markdown={readOnlyContent} /></article>
          {capabilities.edit ? <div className="dashboard-decision-actions"><button type="button" className="dashboard-secondary-button" onClick={() => setContentEditing(true)}><Pencil aria-hidden="true" />编辑正文</button></div> : null}
        </div>}
      </div> : null}
      {tab === "collaboration" && showTeamConversation ? <TaskTeamConversation taskId={detail.task.id} /> : null}
      {tab === "collaboration" ? <TaskCollaboration
        taskId={task.id}
        version={version}
        canComment={capabilities.comment}
        canEdit={capabilities.edit}
        canManageMembers={capabilities.manageMembers}
        canChangeStatus={capabilities.changeStatus}
        key={task.id}
        collections={detail.collections}
        reminderPage={detail.collections?.reminders}
        includeArchived={detail.includeArchived}
        comments={task.comments}
        activities={task.activities}
        members={task.members}
        availableMembers={members}
        blocker={task.blockers[0] ?? null}
        assignedLabels={task.labelAssignments.map((item) => item.label)}
        availableLabels={labels}
        reminders={task.reminders}
        onVersionChange={setVersion}
        expertCollaboration={expertCollaboration}
        onInviteCandidate={(candidate) => void inviteExpert(candidate)}
        evidence={evidenceGated && task.acceptanceReadiness ? <TaskAcceptanceEvidence
          taskId={task.id}
          version={version}
          statusCategory={task.statusCategory}
          readiness={task.acceptanceReadiness}
          canGovern={capabilities.govern}
          canAccept={capabilities.changeStatus}
          onVersionChange={setVersion}
          onAccepted={() => window.location.reload()}
        /> : null}
      /> : null}
      {tab === "relations" ? <TaskRelations key={task.id} taskId={task.id} canEdit={capabilities.edit} collectionPages={detail.collections} childPage={detail.collections?.childTasks} includeArchived={detail.includeArchived} childTasks={task.childTasks} outgoingDependencies={task.predecessorDependencies} incomingDependencies={task.successorDependencies} members={members} documents={task.documentLinks} attachments={task.attachments} /> : null}
    </div>
    </div>
  </article>;
}

function withoutDuplicateTitle(markdown: string, title: string): string {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const firstContent = lines.findIndex((line) => line.trim());
  if (firstContent < 0) return markdown;
  const heading = lines[firstContent]?.match(/^\s*#\s+(.*)$/u);
  if (!heading || heading[1]?.trim() !== title.trim()) return markdown;
  lines.splice(firstContent, 1);
  return lines.join("\n").replace(/^\n+/u, "");
}
