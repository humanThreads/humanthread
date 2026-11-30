import { notFound, redirect } from "next/navigation";
import { getTaskCollection } from "../../../lib/tasks/task-read-model";
import { parseTaskQuery } from "../../../lib/tasks/task-query";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { listProjectDocuments } from "../../../lib/workbench/workbench-documents";
import { countProjectActivityFacts } from "../../../lib/workbench/workbench-project-activity";
import { getProjectHubView, getWorkbenchProjects } from "../../../lib/workbench/workbench-projects";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { PROJECT_SPACE_SEARCH_PARAM, getSingleWorkbenchSearchParam, getWorkbenchSelectedSpaceFilter, WORKBENCH_SPACE_COOKIE, type WorkbenchSearchParams } from "../../../lib/workbench/workbench-space-filters";
import { ProjectHealthSummary } from "../../components/projects/project-health-summary";
import { ProjectResourcePanel } from "../../components/projects/project-resource-panel";
import { ProjectRoadmap } from "../../components/projects/project-roadmap";
import { ProjectRoadmapEditor } from "../../components/projects/project-roadmap-editor";
import { ProjectTaskQueue } from "../../components/projects/project-task-queue";
import { WorkbenchButton } from "../../components/workbench-ui";
import { WorkbenchShell } from "../../components/workbench-shell";
import { CalendarClock, HeartPulse, Images, ListChecks, Settings } from "lucide-react";

export const dynamic = "force-dynamic";
export const PROJECT_DETAIL_CONTENT_MODE = "workspace" as const;
export const PROJECT_DETAIL_SECTION_TITLES = ["项目目标", "交付路线图", "任务队列", "项目资源"] as const;
export function resolveLegacyProjectSettingsHref(projectId: string, searchParams: Record<string, string | string[] | undefined>): string | null {
  const tab = typeof searchParams.tab === "string" ? searchParams.tab : undefined;
  if (tab === "loops") return `/projects/${encodeURIComponent(projectId)}/settings?tab=loops`;
  if (tab === "settings" || searchParams.settings === "1") return `/projects/${encodeURIComponent(projectId)}/settings?tab=overview`;
  return null;
}

export default async function ProjectDetailPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams?: Promise<WorkbenchSearchParams> }) {
  const raw = await searchParams ?? {};
  const { projectId } = await params;
  const legacySettingsHref = resolveLegacyProjectSettingsHref(projectId, raw);
  if (legacySettingsHref) redirect(legacySettingsHref);
  const editingRoadmap = raw.roadmap === "edit";
  const { session, cookieStore } = await requireWorkbenchSession(`/projects/${projectId}`);
  const filters = await getWorkbenchCompanyFilters({ userId: session.context.userId });
  const selected = getWorkbenchSelectedSpaceFilter({ filters, searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM), cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value });
  const view = await getProjectHubView({ projectId, userId: session.context.userId });
  if (!view) notFound();
  const query = parseTaskQuery({ ...raw, project: [projectId], view: "list" });
  const [collection, documents, quickCreateProjects, activityCount] = await Promise.all([
    getTaskCollection({ userId: session.context.userId, ...(view.project.spaceId ? { spaceId: view.project.spaceId } : {}), query, timeZone: "Asia/Shanghai" }),
    listProjectDocuments({ projectId, userId: session.context.userId }),
    getWorkbenchProjects({ userId: session.context.userId }),
    countProjectActivityFacts(projectId),
  ]);
  const resourceView = { ...view, resources: { ...view.resources, documents: documents.length, activities: activityCount } };

  return <WorkbenchShell
    activeKey="projects"
    title={view.project.name}
    subtitle={`项目空间 · ${view.project.spaceLabel}`}
    contentMode={PROJECT_DETAIL_CONTENT_MODE}
    loginEmail={session.loginEmail}
    spaceLabel={selected.label}
    selectedSpaceKey={selected.key}
    spaceFilters={filters}
    quickCreateProjects={quickCreateProjects}
    actions={<>
      <WorkbenchButton href={`/tasks?project=${encodeURIComponent(projectId)}`} size="small"><ListChecks size={14} aria-hidden="true" />查看任务</WorkbenchButton>
      <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}/scheduled-tasks`} size="small"><CalendarClock size={14} aria-hidden="true" />定时任务</WorkbenchButton>
      <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}/assets`} size="small"><Images size={14} aria-hidden="true" />资产库</WorkbenchButton>
      <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}/smart-teams`} size="small">智能团队</WorkbenchButton>
      <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}/recovery`} size="small"><HeartPulse size={14} aria-hidden="true" />Loop 恢复</WorkbenchButton>
      <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}/settings`} size="small" variant="primary"><Settings size={14} aria-hidden="true" />项目设置</WorkbenchButton>
      {editingRoadmap && view.project.capabilities.manageRoadmap ? <WorkbenchButton href={`/projects/${encodeURIComponent(projectId)}`} size="small">完成编辑</WorkbenchButton> : null}
    </>}
    {...getWorkbenchShellLoginProps(session)}
  >
    <section className="dashboard-project-detail-page h-full min-h-0 overflow-y-auto">
      <ProjectHealthSummary view={resourceView} />
      {editingRoadmap && view.project.capabilities.manageRoadmap
        ? <ProjectRoadmapEditor projectId={projectId} projectVersion={view.project.version} roadmap={view.roadmap} projectTasks={collection.listRows} initialStageId={typeof raw.stage === "string" ? raw.stage : null} addStageRequested={raw.add === "stage"} />
        : <ProjectRoadmap projectId={projectId} roadmap={view.roadmap} projectTasks={collection.listRows} editHref={view.project.capabilities.manageRoadmap ? `/projects/${encodeURIComponent(projectId)}?roadmap=edit` : null} milestoneChatEnabled />}
      <ProjectTaskQueue tasks={collection.listRows} />
      <ProjectResourcePanel projectId={projectId} resources={resourceView.resources} />
    </section>
  </WorkbenchShell>;
}
