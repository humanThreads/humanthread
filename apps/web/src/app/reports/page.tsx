import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import {
  getDeliveryHealthReport,
  normalizeDeliveryHealthRange,
} from "../../lib/workbench/workbench-delivery-health-report";
import { DeliveryHealthReport } from "../components/delivery-health-report";
import { ReportFilters } from "../components/report-filters";
import { WorkbenchShell } from "../components/workbench-shell";

export const dynamic = "force-dynamic";

export default async function ReportsPage({ searchParams }: { searchParams?: Promise<WorkbenchSearchParams> } = {}) {
  const raw = await searchParams;
  const { session, cookieStore } = await requireWorkbenchIdentity("/reports");
  const filters = await getWorkbenchCompanyFilters({ userId: session.context.userId });
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM),
    cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
  });
  const range = normalizeDeliveryHealthRange(getSingleWorkbenchSearchParam(raw, "range"));
  const projectId = getSingleWorkbenchSearchParam(raw, "project");
  const report = await getDeliveryHealthReport({
    userId: session.context.userId,
    spaceKey: selected.key,
    ...(selected.spaceId ? { spaceId: selected.spaceId } : {}),
    ...(selected.companyId ? { companyId: selected.companyId } : {}),
    ...(selected.ownerType ? { ownerType: selected.ownerType } : {}),
    ...(projectId ? { projectId } : {}),
    range,
  });
  const selectedProjectId = report.availableProjects.some((project) => project.id === projectId) ? projectId : undefined;
  return <WorkbenchShell activeKey="reports" title="交付健康" loginEmail={session.loginEmail} spaceLabel={selected.label} selectedSpaceKey={selected.key} spaceFilters={filters} {...getWorkbenchShellLoginProps(session)}>
    <DeliveryHealthReport
      report={report}
      selectedSpaceKey={selected.key}
      {...(selectedProjectId ? { selectedProjectId } : {})}
      controls={
        <ReportFilters
          projects={report.availableProjects}
          selectedSpaceKey={selected.key}
          selectedProjectId={selectedProjectId}
          range={range}
          scopeLabel={`${selected.label} · ${report.projects.length} 个项目 · ${report.metrics.taskTotal} 个任务`}
        />
      }
    />
  </WorkbenchShell>;
}
