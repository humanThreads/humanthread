import { withDatabaseRoute } from "@humanthread/db";
import {
  DEFAULT_HIDDEN_PROJECT_STATUSES,
  getWorkbenchProjects,
  getProjectListPage,
  type ProjectHealth,
} from "../../lib/workbench/workbench-projects";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { getProjectCreateCompanyManagers } from "../../lib/workbench/project-create-options";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  getPreferredWorkbenchSpaceKey,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  selectWorkbenchProjectSpaceFilter,
  WORKBENCH_SPACE_COOKIE,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { WorkbenchShell } from "../components/workbench-shell";
import { WorkbenchButton, getWorkbenchButtonClassName } from "../components/workbench-ui";
import { ProjectCenter } from "../components/projects/project-center";
import { Plus, SlidersHorizontal } from "lucide-react";
import Link from "next/link";

export const dynamic = "force-dynamic";
export const PROJECTS_CONTENT_MODE = "workspace" as const;

export const PROJECTS_PAGE_SECTION_TITLES = [
  "项目列表",
  "项目概览",
  "项目入口",
] as const;

interface ProjectsPageProps {
  searchParams?: Promise<WorkbenchSearchParams>;
}

export default async function ProjectsPage({ searchParams }: ProjectsPageProps) {
  return withDatabaseRoute("page:/projects", async () => {
    const resolvedSearchParams = await searchParams;
    const { session, cookieStore } = await requireWorkbenchIdentity("/projects");
    const { context, loginEmail } = session;
    const companyFilters = await getWorkbenchCompanyFilters({
      userId: context.userId,
    });
    const selectedFilter = selectWorkbenchProjectSpaceFilter(
      companyFilters,
      getPreferredWorkbenchSpaceKey({
        searchParamValue: getSingleWorkbenchSearchParam(
          resolvedSearchParams,
          PROJECT_SPACE_SEARCH_PARAM,
        ),
        cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
      }),
    );
    const selectedSpaceFilter = getWorkbenchSelectedSpaceFilter({
      filters: companyFilters,
      searchParamValue: getSingleWorkbenchSearchParam(
        resolvedSearchParams,
        PROJECT_SPACE_SEARCH_PARAM,
      ),
      cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
    });
    const rawSearch = getSingleWorkbenchSearchParam(resolvedSearchParams, "search") ?? "";
    const status = getSingleWorkbenchSearchParam(resolvedSearchParams, "status") ?? "";
    const statusFilter = status.trim() || undefined;
    const health = getSingleWorkbenchSearchParam(resolvedSearchParams, "health") ?? "";
    const filtersOpen = getSingleWorkbenchSearchParam(resolvedSearchParams, "filters") === "1";
    const createOpen = getSingleWorkbenchSearchParam(resolvedSearchParams, "create") === "1";
    const writableSpaces = companyFilters.filter((filter) => filter.spaceId && filter.ownerType && filter.role !== "viewer");
    const page = Number(getSingleWorkbenchSearchParam(resolvedSearchParams, "page") ?? "1");
    const [projectPage, quickCreateProjects, companyManagers] = await Promise.all([
      getProjectListPage({
        page,
        pageSize: 24,
        ...(selectedFilter.spaceId ? { spaceId: selectedFilter.spaceId } : {}),
        userId: context.userId,
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
        search: rawSearch,
        ...(statusFilter ? { status: statusFilter } : { excludeStatuses: DEFAULT_HIDDEN_PROJECT_STATUSES }),
        health: health as ProjectHealth,
      }),
      getWorkbenchProjects({
        userId: context.userId,
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
      }),
      getProjectCreateCompanyManagers({ userId: context.userId, spaces: writableSpaces.flatMap((space) => space.companyId ? [{ companyId: space.companyId, spaceId: space.spaceId! }] : []) }),
    ]);
    const projectSpaces = writableSpaces.map((space) => ({ id: space.spaceId!, name: space.label, type: space.ownerType! }));
    const personalManagers = writableSpaces.flatMap((space) => space.ownerType === "personal" ? [{ id: context.userId, name: session.account.name, spaceId: space.spaceId! }] : []);

    return (
      <WorkbenchShell
hidePageHeader
              activeKey="projects"
        title="项目空间"
        contentMode={PROJECTS_CONTENT_MODE}
        loginEmail={loginEmail}
        spaceLabel={selectedSpaceFilter.label}
        selectedSpaceKey={selectedSpaceFilter.key}
        spaceFilters={companyFilters}
        quickCreateProjects={quickCreateProjects}
        actions={<>
          <Link
            href={projectsFiltersHref({ search: rawSearch, status, health, space: selectedSpaceFilter.key, page: projectPage.page, open: !filtersOpen })}
            className={getWorkbenchButtonClassName({ size: "small", className: filtersOpen ? "is-active" : undefined })}
            aria-expanded={filtersOpen}
            aria-controls="project-filters"
          ><SlidersHorizontal size={14} aria-hidden="true" />筛选</Link>
          <WorkbenchButton href="/projects?create=1" size="small" variant="primary"><Plus size={14} aria-hidden="true" />新建项目</WorkbenchButton>
        </>}
        {...getWorkbenchShellLoginProps(session)}
      >
        <ProjectCenter projects={projectPage.items} pagination={projectPage} spaceKey={selectedSpaceFilter.key} spaceLabel={selectedFilter.label} search={rawSearch} status={status} health={health} filtersOpen={filtersOpen} spaces={projectSpaces} managers={[...personalManagers, ...companyManagers]} {...(selectedSpaceFilter.spaceId ? { initialSpaceId: selectedSpaceFilter.spaceId } : {})} initialCreateOpen={createOpen} />
      </WorkbenchShell>
    );
  });
}

export function projectsFiltersHref(input: { search?: string | undefined; status?: string | undefined; health?: string | undefined; space?: string; page?: number; open: boolean }): string {
  const params = new URLSearchParams();
  if (input.search) params.set("search", input.search);
  if (input.status) params.set("status", input.status);
  if (input.health) params.set("health", input.health);
  if (input.open) params.set("filters", "1");
  if (input.space) params.set("space", input.space);
  if (input.page && input.page > 1) params.set("page", String(input.page));
  const query = params.toString();
  return `/projects${query ? `?${query}` : ""}`;
}
