import Link from "next/link";
import type { TaskListItem } from "../tasks/task-list";

const STATUS_TONES: Record<string, string> = {
  backlog: "dashboard-status--neutral",
  todo: "dashboard-status--neutral",
  in_progress: "dashboard-status--blue",
  in_review: "dashboard-status--amber",
  blocked: "dashboard-status--red",
  completed: "dashboard-status--positive",
  cancelled: "dashboard-status--neutral",
};

function formatDue(value: Date | string | null): string {
  if (!value) return "未设置";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "未设置";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" }).format(date);
}

/**
 * Project detail keeps a bounded task queue next to the roadmap so the page
 * answers "what is being delivered now" without leaving for the task center.
 */
export function ProjectTaskQueue({ tasks }: { tasks: readonly TaskListItem[] }) {
  const rows = tasks.slice(0, 5);
  return (
    <section className="dashboard-detail-section">
      <header>
        <strong>任务队列</strong>
        <small>{tasks.length} 项</small>
      </header>
      {rows.length === 0 ? (
        <p className="dashboard-footnote">当前项目暂无任务。</p>
      ) : (
        <div className="dashboard-table">
          <div className="dashboard-table-head" style={{ gridTemplateColumns: "minmax(200px,1.5fr) 90px 110px 80px 70px" }}>
            <span>任务</span><span>状态</span><span>负责人</span><span>截止</span><span />
          </div>
          {rows.map((task) => (
            <div key={task.id} className="dashboard-table-row" style={{ gridTemplateColumns: "minmax(200px,1.5fr) 90px 110px 80px 70px" }}>
              <span className="dashboard-entity"><strong>{task.title}</strong><small>{task.shortId ?? task.id}</small></span>
              <span className={`dashboard-status ${STATUS_TONES[task.statusCategory] ?? "dashboard-status--neutral"}`}>{task.status.name}</span>
              <span>{task.assignee?.name ?? "未指派"}</span>
              <span>{formatDue(task.dueAt)}</span>
              <Link href={`/tasks/${encodeURIComponent(task.id)}`}>详情</Link>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
