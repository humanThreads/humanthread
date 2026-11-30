import { AlertTriangle } from "lucide-react";
import type { ProjectHubView } from "../../../lib/workbench/workbench-projects";
import { Callout } from "../workbench-ui";

export function ProjectHealthSummary({ view }: { view: ProjectHubView }) {
  return <>
    <p className="dashboard-project-objective">
      <span>项目目标</span>
      {view.project.objectiveExcerpt ?? "尚未填写项目目标。补充目标后，项目才能形成可追踪的交付判断。"}
      <span className={`dashboard-status ${view.project.health === "healthy" || view.project.health === "complete" ? "dashboard-status--positive" : view.project.health === "blocked" ? "dashboard-status--red" : "dashboard-status--amber"}`}>
        {view.project.health === "healthy" ? "健康" : view.project.health === "blocked" ? "受阻" : view.project.health === "at_risk" ? "有风险" : "已完成"}
      </span>
    </p>
    <section className="dashboard-detail-cards dashboard-detail-summary" aria-label="项目摘要">
      <article className="dashboard-stat"><span>阶段进度</span><strong>{view.project.stageProgress.percent}%</strong><small>{view.project.stageProgress.completed} / {view.project.stageProgress.total} 个阶段完成</small></article>
      <article className="dashboard-stat"><span>未完成任务</span><strong>{view.taskSummary.open}</strong><small>统一任务中心中的项目任务</small></article>
      <article className="dashboard-stat"><span>逾期 / 阻塞</span><strong>{view.health.overdueTasks} / {view.health.blockers}</strong><small>需要项目负责人处理的信号</small></article>
      <article className="dashboard-stat"><span>下一里程碑</span><strong>{view.project.nextMilestone?.name ?? "未设置"}</strong><small>{view.health.nextAction}</small></article>
    </section>
    {view.health.objectiveState === "missing" ? <Callout title="项目计划不完整"><span className="inline-flex items-center gap-1"><AlertTriangle size={14} />请补充项目目标，再继续拆分阶段和任务。</span></Callout> : null}
  </>;
}
