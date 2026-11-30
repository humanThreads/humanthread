import Link from "next/link";
import { ChevronRight, CircleAlert, ExternalLink } from "lucide-react";
import {
  formatLoopRunDuration,
  type LoopRunListItem,
} from "../../lib/orchestration/loop-run-list";

function formatLoopRunTimestamp(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai" }).format(date);
}

/**
 * One row of the Loop centre run list. A Run blocked on a Worker-hosted page
 * gets its own "打开页面" action, because the page interaction is the only part
 * of a waiting Run that needs the member to act right now.
 */
export function LoopRunRow({ run }: { run: LoopRunListItem }) {
  return (
    <li
      className={`dashboard-loop-run${run.waitingInteractionId ? " is-waiting-on-page" : ""}${run.waitingIntervention ? " is-waiting-on-intervention" : ""}`}
    >
      <Link className="dashboard-loop-run__main" href={`/loop-runs/${encodeURIComponent(run.id)}`} aria-label={`查看运行 ${run.id}`}>
        <span className="dashboard-loop-run__id">
          <strong>{run.definitionName}</strong>
          <small>{[run.id, run.definitionVersion, run.projectName].filter(Boolean).join(" · ")}</small>
        </span>
        <span className="dashboard-loop-run__task">
          <strong>{run.taskTitle ?? "未关联任务"}</strong>
          <small>{[run.taskShortId, run.triggerLabel].filter(Boolean).join(" · ")}</small>
        </span>
        <span className="dashboard-loop-run__target">
          <strong>{run.targetLabel}</strong>
          <small>{run.targetDetail ?? run.status}</small>
        </span>
        <span className="dashboard-loop-run__status">
          <span className={`dashboard-status ${run.statusTone}`}>{run.statusLabel}</span>
          {run.waitingInteractionId ? <small>等待页面提交</small> : run.waitingIntervention ? <small>等待人工介入</small> : null}
        </span>
        <span className="dashboard-loop-run__time">
          <strong>{formatLoopRunDuration(run.startedAt, run.finishedAt)}</strong>
          <small>{formatLoopRunTimestamp(run.startedAt ?? run.createdAt)}</small>
        </span>
        <ChevronRight aria-hidden="true" />
      </Link>
      {run.waitingInteractionId ? (
        <Link
          className="dashboard-loop-run__interaction"
          href={`/loop-interactions/${encodeURIComponent(run.waitingInteractionId)}`}
          aria-label={`打开运行 ${run.id} 等待的页面交互`}
        >
          <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />打开页面
        </Link>
      ) : run.waitingIntervention && run.taskId ? (
        <Link
          className="dashboard-loop-run__interaction"
          href={`/tasks/${encodeURIComponent(run.taskId)}?section=Loop`}
          aria-label={`去任务页处理运行 ${run.id} 等待的人工介入`}
        >
          <CircleAlert aria-hidden="true" className="h-3.5 w-3.5" />去任务页处理
        </Link>
      ) : null}
    </li>
  );
}
