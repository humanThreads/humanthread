import Link from "next/link";
import type { ProjectListItem } from "../../lib/workbench/workbench-projects";
import { DELIVERY_HEALTH_RANGES, type DeliveryHealthRange } from "../../lib/workbench/workbench-delivery-health-report";

export function buildReportHref(input: { spaceKey: string; projectId?: string; range: DeliveryHealthRange }) {
  const params = new URLSearchParams({ range: input.range });
  if (input.spaceKey !== "all") params.set("space", input.spaceKey);
  if (input.projectId) params.set("project", input.projectId);
  return `/reports?${params.toString()}`;
}

export function ReportFilters({ projects, selectedSpaceKey, selectedProjectId, range, scopeLabel }: {
  projects: ProjectListItem[];
  selectedSpaceKey: string;
  selectedProjectId?: string | undefined;
  range: DeliveryHealthRange;
  scopeLabel: string;
}) {
  return <header className="dashboard-report-controls" aria-label="报表筛选">
    <div className="dashboard-report-range" role="group" aria-label="统计范围">
      {(["30d", "90d", "quarter"] as const).map((item) => (
        <Link
          key={item}
          href={buildReportHref({ spaceKey: selectedSpaceKey, ...(selectedProjectId ? { projectId: selectedProjectId } : {}), range: item })}
          className={item === range ? "is-active" : undefined}
          aria-pressed={item === range}
        >
          {item === "30d" ? "30 天" : item === "90d" ? "90 天" : "本季度"}
        </Link>
      ))}
    </div>
    <p className="dashboard-report-controls__scope">{scopeLabel}</p>
    <form action="/reports" method="get" className="dashboard-report-controls__project">
      <input type="hidden" name="range" value={range} />
      {selectedSpaceKey !== "all" ? <input type="hidden" name="space" value={selectedSpaceKey} /> : null}
      <label className="dashboard-field dashboard-field--compact">
        <span>项目</span>
        <select name="project" aria-label="项目筛选" defaultValue={selectedProjectId ?? ""}>
          <option value="">全部项目</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <button type="submit" className="dashboard-secondary-button">应用</button>
    </form>
  </header>;
}
