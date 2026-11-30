"use client";

import { ArrowRight, ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, CircleDashed, ListTodo, Pencil, Plus, Rocket } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { ProjectHubView } from "../../../lib/workbench/workbench-projects";
import { EmptyState, StatusPill } from "../workbench-ui";
import { MilestoneLoopButton } from "./milestone-loop-dialog";
import { MilestoneChatPanel } from "./milestone-chat-panel";
import { roadmapStatusClass, roadmapStatusLabel, roadmapStatusTone, taskHref, taskProgress, taskProgressTone, type ProjectRoadmap as ProjectRoadmapData, type ProjectRoadmapMilestone, type ProjectRoadmapStage, type ProjectTaskSummary, unassignedProjectTasks } from "./project-roadmap-model";

type ProjectRoadmapProps = { roadmap: ProjectHubView["roadmap"]; projectId?: string; projectTasks?: ProjectTaskSummary[]; editHref?: string | null; milestoneChatEnabled?: boolean };

function roadmapEditHref(base: string, params: Record<string, string>): string {
  return `${base}${base.includes("?") ? "&" : "?"}${new URLSearchParams(params).toString()}`;
}

export function ProjectRoadmap({ roadmap, projectId = "", projectTasks = [], editHref = null, milestoneChatEnabled = false }: ProjectRoadmapProps) {
  const [expandedStageId, setExpandedStageId] = useState<string | null>(null);
  const [expandedMilestoneId, setExpandedMilestoneId] = useState<string | null>(null);
  const unassigned = unassignedProjectTasks(roadmap, projectTasks);

  function toggleStage(stageId: string) {
    setExpandedStageId((current) => current === stageId ? null : stageId);
    setExpandedMilestoneId(null);
  }

  function toggleMilestone(milestoneId: string) {
    setExpandedMilestoneId((current) => current === milestoneId ? null : milestoneId);
  }

  const milestoneCount = roadmap.reduce((count, stage) => count + stage.totalMilestones, 0);
  return <section className="dashboard-detail-section">
    <header>
      <div><strong>交付路线图</strong><small>{roadmap.length} 个阶段 · {milestoneCount} 个里程碑</small></div>
      <div className="dashboard-roadmap__header-actions">
        {editHref ? <Link className="dashboard-icon-button" href={editHref} aria-label="编辑路线图" title="编辑路线图"><Pencil aria-hidden="true" /></Link> : null}
        <ReleasePlanButton projectId={projectId} roadmap={roadmap} compact />
      </div>
    </header>
    {roadmap.length === 0 ? <EmptyState title="尚未建立路线图" description="添加阶段和里程碑后，项目进度才会有可读的交付结构。" /> : <div className="dashboard-roadmap">{roadmap.map((stage) => <ReadOnlyStage key={stage.id} stage={stage} projectId={projectId} editHref={editHref} expanded={expandedStageId === stage.id} expandedMilestoneId={expandedMilestoneId} onToggle={() => toggleStage(stage.id)} onMilestoneToggle={toggleMilestone} milestoneChatEnabled={milestoneChatEnabled} />)}</div>}
    {unassigned.length > 0 ? <UnassignedTasks projectId={projectId} tasks={unassigned} expanded={expandedStageId === "unassigned"} onToggle={() => toggleStage("unassigned")} /> : null}
    <div className="dashboard-roadmap__footer">
      {editHref ? <Link className="dashboard-secondary-button" href={roadmapEditHref(editHref, { add: "stage" })}><Plus aria-hidden="true" />新增阶段</Link> : <span />}
      <Link href={`/tasks${projectId ? `?project=${encodeURIComponent(projectId)}` : ""}`}>在任务中心打开全部任务<ArrowRight aria-hidden="true" /></Link>
    </div>
  </section>;
}

export function ReleasePlanButton({ projectId, roadmap, compact = false }: { projectId: string; roadmap: ProjectRoadmapData; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("临时发布计划");
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [loopRunId, setLoopRunId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const tasks = roadmap.flatMap((stage) => stage.milestones.flatMap((milestone) => milestone.tasks.filter((task) => (task.statusCategory ?? task.status) === "completed" && task.publicationStatus !== "published").map((task) => ({ ...task, stageName: stage.name }))));
  async function create() {
    if (!selected.length || submitting) return;
    setSubmitting(true);
    setMessage(null);
    try {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/release-plans`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "create", commandId: `release-plan-${Date.now()}`, name, taskIds: selected }) });
    const body = await response.json() as { ok?: boolean; error?: string; plan?: { id?: string } };
    if (!body.ok || !body.plan?.id) {
      setMessage(body.error ?? "发布计划创建失败");
      return;
    }
    const startResponse = await fetch(`/api/projects/${encodeURIComponent(projectId)}/release-plans`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start", commandId: `release-plan-start-${Date.now()}`, planId: body.plan.id }) });
    const startBody = await startResponse.json() as { ok?: boolean; error?: string; loopRunId?: string };
    if (startBody.ok && startBody.loopRunId) {
      setLoopRunId(startBody.loopRunId);
      setMessage("发布计划已启动");
    } else {
      setMessage(startBody.error ?? "发布计划创建成功，但启动失败");
    }
    } catch {
      setMessage("发布计划请求失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }
  if (!projectId) return null;
  return <div className="relative"><button type="button" onClick={() => { setOpen((value) => !value); setMessage(null); setLoopRunId(null); }} className={compact ? "dashboard-icon-button" : "dashboard-secondary-button"} aria-label="发布计划" title="创建发布计划"><Rocket size={compact ? 15 : 14} />{compact ? null : "发布计划"}</button>{open ? <div className="absolute right-0 top-10 z-20 w-[min(360px,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] rounded-md border border-[#ccd5e1] bg-white p-3 shadow-lg"><h3 className="text-sm font-semibold">创建发布计划</h3><input value={name} onChange={(event) => setName(event.target.value)} className="mt-2 h-8 w-full rounded border border-[#ccd5e1] px-2 text-xs" aria-label="发布计划名称" />{tasks.length === 0 ? <p className="mt-3 text-xs text-[#5d6b83]">暂无可发布任务</p> : <><div className="mt-2 flex items-center justify-between text-xs text-[#5d6b83]"><span>已选择 {selected.length} / {tasks.length}</span><button type="button" onClick={() => setSelected([])} disabled={!selected.length || submitting} className="font-semibold text-[#0969da] disabled:text-[#97a5b7]">清空选择</button></div><div className="mt-1 max-h-48 overflow-y-auto divide-y divide-[#eaeff7]">{tasks.map((task) => <label key={task.id} className="flex items-center gap-2 py-2 text-xs"><input type="checkbox" checked={selected.includes(task.id)} onChange={(event) => setSelected((current) => event.target.checked ? [...current, task.id] : current.filter((id) => id !== task.id))} disabled={submitting} /> <span className="min-w-0 flex-1 break-words">{task.title}</span><span className="shrink-0 text-[#5d6b83]">{task.stageName}</span></label>)}</div></>}<div className="mt-3 flex flex-wrap justify-end gap-2"><button type="button" onClick={() => setOpen(false)} className="dashboard-secondary-button" disabled={submitting}>取消</button><button type="button" onClick={() => void create()} disabled={!selected.length || submitting} className="dashboard-primary-button disabled:opacity-40">{submitting ? "启动中…" : "创建"}</button></div>{message ? <p className="mt-2 text-xs text-[#5d6b83]">{message}</p> : null}{loopRunId ? <Link href={`/loop-runs/${encodeURIComponent(loopRunId)}`} className="mt-2 inline-flex max-w-full items-center gap-1 break-words text-xs font-semibold text-[#0969da] hover:underline">进入发布 Loop 运行工作区 <ArrowUpRight size={13} /></Link> : null}</div> : null}</div>;
}
function ReadOnlyStage({ stage, projectId, editHref, expanded, expandedMilestoneId, onToggle, onMilestoneToggle, milestoneChatEnabled }: { stage: ProjectRoadmapStage; projectId: string; editHref: string | null; expanded: boolean; expandedMilestoneId: string | null; onToggle(): void; onMilestoneToggle(milestoneId: string): void; milestoneChatEnabled: boolean }) {
  const stageTasks = stage.milestones.flatMap((milestone) => milestone.tasks).filter((task) => (task.statusCategory ?? task.status) !== "cancelled");
  const releasable = stage.publicationStatus !== "published" && stageTasks.length > 0 && stageTasks.every((task) => (task.statusCategory ?? task.status) === "completed") && stageTasks.some((task) => task.publicationStatus !== "published");
  return <div className="dashboard-roadmap__phase">
    <div className="dashboard-roadmap__head">
      <button type="button" className="dashboard-roadmap__toggle" aria-expanded={expanded} aria-controls={`roadmap-stage-${stage.id}`} aria-label={`${expanded ? "收起" : "展开"}${stage.name}`} onClick={onToggle}>
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
        {stage.status === "completed" ? <CheckCircle2 aria-hidden="true" /> : <CircleDashed aria-hidden="true" />}
        <strong>{stage.name}</strong>
      </button>
      <span className={`dashboard-status ${stage.publicationStatus === "published" ? "dashboard-status--positive" : roadmapStatusClass(roadmapStatusTone(releasable ? "at_risk" : stage.status))}`}>{stage.publicationStatus === "published" ? "已发布" : releasable ? "可发版" : roadmapStatusLabel(stage.status)}</span>
      <small>{stage.completedMilestones}/{stage.totalMilestones} 个里程碑</small>
      {editHref ? <Link className="dashboard-icon-button" href={roadmapEditHref(editHref, { stage: stage.id })} aria-label={`在${stage.name}新增里程碑`} title="新增里程碑"><Plus aria-hidden="true" /></Link> : null}
    </div>
    {expanded ? <div id={`roadmap-stage-${stage.id}`} className="dashboard-roadmap__milestones">
      {stage.milestones.length === 0 ? <p className="dashboard-footnote">该阶段暂无里程碑。</p> : stage.milestones.map((milestone) => <ReadOnlyMilestone key={milestone.id} milestone={milestone} projectId={projectId} expanded={expandedMilestoneId === milestone.id} onToggle={() => onMilestoneToggle(milestone.id)} milestoneChatEnabled={milestoneChatEnabled} />)}
    </div> : null}
  </div>;
}

function ReadOnlyMilestone({ milestone, projectId, expanded, onToggle, milestoneChatEnabled }: { milestone: ProjectRoadmapMilestone; projectId: string; expanded: boolean; onToggle(): void; milestoneChatEnabled: boolean }) {
  return <div className="dashboard-roadmap__milestone">
    <div className="dashboard-roadmap__milestone-row">
      <button type="button" className="dashboard-roadmap__toggle" aria-expanded={expanded} aria-controls={`roadmap-milestone-${milestone.id}`} aria-label={`${expanded ? "收起" : "展开"}${milestone.name}`} onClick={onToggle}>
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
        {milestone.status === "completed" ? <CheckCircle2 aria-hidden="true" /> : milestone.status === "at_risk" ? <CircleAlert aria-hidden="true" /> : <CircleDashed aria-hidden="true" />}
        <strong>{milestone.name}</strong>
        <small>{milestone.taskCount} 个任务</small>
        {milestone.targetAt ? <small>截止 {new Intl.DateTimeFormat("zh-CN").format(milestone.targetAt)}</small> : null}
      </button>
      <span className={`dashboard-status ${roadmapStatusClass(roadmapStatusTone(milestone.status))}`}>{roadmapStatusLabel(milestone.status)}</span>
      {milestone.tasks.length > 0 ? <MilestoneLoopButton milestoneId={milestone.id} milestoneName={milestone.name} iconSize={13} className="dashboard-icon-button" /> : null}
    </div>
    {expanded ? <div id={`roadmap-milestone-${milestone.id}`} className="dashboard-roadmap__tasks">{milestone.tasks.length === 0 ? <p className="dashboard-footnote">该里程碑暂无任务。</p> : milestone.tasks.map((task) => <TaskRow key={task.id} projectId={projectId} task={task} />)}{milestoneChatEnabled ? <MilestoneChatPanel milestoneId={milestone.id} /> : null}</div> : null}
  </div>;
}

type RoadmapTaskRowData = {
  id: string;
  title: string;
  status: string | { id: string | null; name: string; category: string; color: string };
  statusCategory?: string;
  publicationStatus?: string;
  assignee?: { name: string } | null;
  overdue?: boolean;
  blocker?: unknown;
};

function TaskRow({ projectId, task }: { projectId: string; task: RoadmapTaskRowData }) {
  const statusName = typeof task.status === "string" ? roadmapStatusLabel(task.status) : task.status.name;
  const statusCategory = task.statusCategory ?? (typeof task.status === "string" ? task.status : task.status.category);
  const done = task.publicationStatus === "published" || statusCategory === "completed";
  return <Link href={taskHref(projectId, task.id)} className="dashboard-roadmap__task">
    <span><strong>{task.title}</strong><small>{task.assignee?.name ?? task.id}{task.overdue ? " · 已逾期" : ""}{task.blocker ? " · 存在阻塞" : ""}</small></span>
    <span className={`dashboard-status ${done ? "dashboard-status--positive" : task.blocker ? "dashboard-status--red" : "dashboard-status--blue"}`}>{task.publicationStatus === "published" ? "已发布" : statusName}</span>
    <ArrowUpRight aria-hidden="true" />
  </Link>;
}

function UnassignedTasks({ projectId, tasks, expanded, onToggle }: { projectId: string; tasks: ProjectTaskSummary[]; expanded: boolean; onToggle(): void }) {
  const progress = taskProgress(tasks);
  const tone = taskProgressTone(tasks);
  const statusTone = roadmapStatusClass(tone);
  const statusLabel = tone === "danger" ? "存在阻塞" : tone === "warning" ? "有逾期" : tone === "success" ? "已完成" : tone === "neutral" ? "待规划" : "推进中";
  return <div className="dashboard-roadmap__phase dashboard-roadmap__phase--unassigned">
    <div className="dashboard-roadmap__head">
      <button type="button" className="dashboard-roadmap__toggle" aria-expanded={expanded} aria-controls="roadmap-unassigned" aria-label={`${expanded ? "收起" : "展开"}未分配任务`} onClick={onToggle}>
        {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
        {tone === "danger" ? <CircleAlert aria-hidden="true" /> : <ListTodo aria-hidden="true" />}
        <strong>未分配任务</strong>
      </button>
      <span className={`dashboard-status ${statusTone}`}>{statusLabel}</span>
      <small>{progress.completed}/{progress.total} 个任务</small>
    </div>
    {expanded ? <div id="roadmap-unassigned" className="dashboard-roadmap__tasks">
      {tasks.length === 0 ? <p className="dashboard-footnote">暂无未分配任务。</p> : tasks.map((task) => <TaskRow key={task.id} projectId={projectId} task={task} />)}
    </div> : null}
  </div>;
}
