import Link from "next/link";
import { ArrowLeft, BookOpen, CalendarClock, Settings } from "lucide-react";
import type { ProjectHubView } from "../../../lib/workbench/workbench-projects";
import { StatusPill, WorkbenchButton } from "../workbench-ui";

export function ProjectHubHeader({ project }: { project: ProjectHubView["project"] }) {
  const tone = project.health === "healthy" ? "success" : project.health === "blocked" ? "danger" : project.health === "at_risk" ? "warning" : "blue";
  return <header className="dashboard-detail-header">
    <div className="dashboard-detail-header__main">
      <Link href="/projects" className="dashboard-detail-header__back"><ArrowLeft size={14} />项目中心</Link>
      <div className="flex flex-wrap items-center gap-2"><h1>{project.name}</h1><StatusPill tone={tone}>{project.health === "healthy" ? "健康" : project.health === "blocked" ? "受阻" : project.health === "at_risk" ? "有风险" : "已完成"}</StatusPill><StatusPill tone="default">{project.status}</StatusPill></div>
      <p>{project.spaceLabel} · 负责人：{project.owner?.name ?? "未设置"}</p>
    </div>
      <div className="dashboard-decision-actions">
        <WorkbenchButton href={`/tasks?project=${encodeURIComponent(project.id)}`} size="small" variant="primary">查看任务</WorkbenchButton>
        <WorkbenchButton href={`/projects/${encodeURIComponent(project.id)}/knowledge`} size="small"><BookOpen size={14} />项目知识库</WorkbenchButton>
        <WorkbenchButton href={`/projects/${encodeURIComponent(project.id)}/scheduled-tasks`} size="small"><CalendarClock size={14} />定时任务</WorkbenchButton>
        <WorkbenchButton href={`/projects/${encodeURIComponent(project.id)}/settings`} size="small"><Settings size={14} />项目设置</WorkbenchButton>
      </div>
  </header>;
}
