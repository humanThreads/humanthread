import Link from "next/link";
import { Building2, Clock3, ListChecks, Search, ShieldCheck } from "lucide-react";
import { getWorkbenchProjects } from "../../lib/workbench/workbench-projects";
import { getWorkbenchOverview } from "../../lib/workbench/workbench-overview";
import { getWorkbenchDashboardData } from "../../lib/workbench/workbench-dashboard";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { listSpaceProjectMembers } from "../../lib/workbench/workbench-project-members";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  buildWorkbenchSpaceHref,
  getPreferredWorkbenchSpaceKey,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  selectWorkbenchProjectSpaceFilter,
  WORKBENCH_SPACE_COOKIE,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { WorkbenchShell } from "../components/workbench-shell";
import { TeamSmartTeamNavigation } from "../components/team-smart-team-navigation";
import { SpaceOrganization } from "../components/space-organization";
import { listCompanyModelRefs } from "../../lib/orchestration/smart-team-models";
import { buildSpaceOrganizationView } from "../../lib/orchestration/space-organization-view";
import { loadSmartTeamOrganization } from "../../lib/orchestration/smart-team-organization-view";
import { loadSpaceSubjects, listSpaceTeamTree, prisma, prismaSpaceTeamMembershipStore, prismaSpaceTeamStore } from "@humanthread/db";

import { describeSmartTeamActions } from "../../lib/orchestration/smart-team-entry-actions";
import { resolveSpaceTeamPermission, smartTeamSpaceService } from "../../lib/orchestration/smart-team-space-project";
import {
  SelectedTaskContextPanel,
  formatWorkbenchDateTime,
  TeamSnapshotPanel,
  TimelinePanel,
} from "../components/workbench-sections";
import {
  EmptyState,
  KpiCard,
  Panel,
  StatusPill,
  WorkbenchButton,
} from "../components/workbench-ui";
import {
  TEAM_ALL_PROJECTS,
  resolveTeamProjectScope,
  spaceMemberManagementHref,
  teamMemberProjectRoles,
  teamProjectMemberIds,
  teamProjectOnlyMemberCount,
  teamProjectScopeOptions,
} from "./team-member-scope";

export const dynamic = "force-dynamic";

export const TEAM_PAGE_SECTION_TITLES = [
  "当前关注任务",
  "成员线程",
  "阻塞与中断",
  "团队概览",
] as const;

/** Keeps search, workload scope and project scope in one link so switching any
 *  one of them never drops the others. */
export function teamHref(input: { query?: string; scope?: string; project?: string | null; member?: string | null }): string {
  const params = new URLSearchParams({ view: "members" });
  if (input.query) params.set("q", input.query);
  if (input.scope && input.scope !== "all") params.set("scope", input.scope);
  if (input.project) params.set("project", input.project);
  if (input.member) params.set("member", input.member);
  const search = params.toString();
  return `/team${search ? `?${search}` : ""}`;
}

interface TeamPageProps {
  searchParams?: Promise<WorkbenchSearchParams>;
}

export default async function TeamPage({ searchParams }: TeamPageProps) {
  const resolvedSearchParams = await searchParams;
  const { session, cookieStore } = await requireWorkbenchIdentity("/team");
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
  const orgView = getSingleWorkbenchSearchParam(resolvedSearchParams, "view") === "organization";
  const membersView = getSingleWorkbenchSearchParam(resolvedSearchParams, "view") === "members" ||
    ["member", "project", "q", "scope", "taskId"].some((key) => Boolean(getSingleWorkbenchSearchParam(resolvedSearchParams, key)));
  const projectFilter = {
    userId: context.userId,
    ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
    ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
  };
  const teamTabs = <nav className="dashboard-tabs" aria-label="团队导航">
    <Link className="dashboard-tab-link" href="/team" aria-current={!membersView ? "page" : undefined}>智能团队</Link>
    <Link className="dashboard-tab-link" href="/team?view=organization" aria-current={orgView ? "page" : undefined}>组织架构</Link>
    <Link className="dashboard-tab-link" href="/team?view=members" aria-current={membersView ? "page" : undefined}>成员协作</Link>
  </nav>;
  if (orgView) {
    // The organisation tables land with a separate migration; until they exist
    // this view degrades to an explanatory empty state instead of a 500.
    const orgSpaceIds = selectedFilter.spaceId
      ? [selectedFilter.spaceId]
      : [...new Set(companyFilters.flatMap((filter) => filter.spaceId ? [filter.spaceId] : []))];
    const orgViews = await Promise.all((orgSpaceIds.length ? orgSpaceIds : [selectedFilter.companyId ? `space:company:${selectedFilter.companyId}` : null])
      .filter((spaceId): spaceId is string => Boolean(spaceId))
      .map((spaceId) => loadSmartTeamOrganization({ spaceId, companyId: selectedFilter.companyId ?? null,
        ownerUserId: selectedFilter.ownerType === "personal" ? context.userId : null, ownerType: selectedFilter.ownerType ?? null })));
    // 组织架构里编辑智能员工默认模型需要候选清单。
    const modelRefs = selectedFilter.companyId
      ? await listCompanyModelRefs({ companyId: selectedFilter.companyId }).catch(() => [] as string[])
      : [];
    const org = orgViews.length <= 1 ? orgViews[0] ?? buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } })
      : { tree: orgViews.flatMap((view) => view.tree), summary: orgViews.reduce((summary, view) => ({ teams: summary.teams + view.summary.teams, humans: summary.humans + view.summary.humans, agents: summary.agents + view.summary.agents, projects: summary.projects + view.summary.projects }), { teams: 0, humans: 0, agents: 0, projects: 0 }), free: { humans: orgViews.flatMap((view) => view.free.humans), agents: orgViews.flatMap((view) => view.free.agents) }, unassignedProjects: orgViews.flatMap((view) => view.unassignedProjects) };
    return <WorkbenchShell hidePageHeader
      activeKey="team" title="团队" loginEmail={loginEmail} spaceLabel={selectedSpaceFilter.label}
      selectedSpaceKey={selectedSpaceFilter.key} spaceFilters={companyFilters} {...getWorkbenchShellLoginProps(session)}>
      <div className="grid min-w-0 gap-3">
        {teamTabs}
        <SpaceOrganization view={org} projectBase="/projects" modelOptions={modelRefs} />
      </div>
    </WorkbenchShell>;
  }
  if (!membersView) {
    const projects = await getWorkbenchProjects(projectFilter);
    const fallbackSpaceId = selectedFilter.companyId ? `space:company:${selectedFilter.companyId}` : null;
    const spaceIds = selectedFilter.spaceId
      ? [selectedFilter.spaceId]
      : [...new Set(companyFilters.flatMap((filter) => filter.spaceId ? [filter.spaceId] : []))];
    const scopedSpaceIds = spaceIds.length ? spaceIds : fallbackSpaceId ? [fallbackSpaceId] : [];
    const permissions = await Promise.all(scopedSpaceIds.map((spaceId) => resolveSpaceTeamPermission({ spaceId, userId: context.userId })));
    const teams = (await Promise.all(scopedSpaceIds.flatMap((spaceId, index) => permissions[index]
      ? [smartTeamSpaceService.cards(spaceId, context.userId)]
      : []))).flat();
    const mayManageAnySpace = permissions.some((permission) => permission === "manage");
    const actions = describeSmartTeamActions({ teamCount: teams.length, mayManageAnyProject: mayManageAnySpace, createProjectId: mayManageAnySpace ? "space" : null });
    return <WorkbenchShell activeKey="team" title="团队" loginEmail={loginEmail} spaceLabel={selectedSpaceFilter.label}
      selectedSpaceKey={selectedSpaceFilter.key} spaceFilters={companyFilters} {...getWorkbenchShellLoginProps(session)}>
      <div className="grid min-w-0 gap-3">
        {teamTabs}
        <TeamSmartTeamNavigation projects={projects} teams={teams} actions={actions} />
      </div>
    </WorkbenchShell>;
  }
  const [data, projectMembers] = await Promise.all([
    getWorkbenchOverview({
      teamId: context.teamId,
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    }),
    listSpaceProjectMembers({
      userId: context.userId,
      ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
      ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
    }),
  ]);
  const projectScope = resolveTeamProjectScope(
    projectMembers,
    getSingleWorkbenchSearchParam(resolvedSearchParams, "project"),
  );
  const scopeMemberIds = teamProjectMemberIds(projectMembers, projectScope);
  const scopedProject = projectMembers.find((project) => project.id === projectScope) ?? null;
  const projectScopeOptions = teamProjectScopeOptions(projectMembers);
  const projectsWithDistinctMembers = teamProjectOnlyMemberCount(projectMembers);
  const spaceMemberHref = spaceMemberManagementHref({ companyId: selectedFilter.companyId, ownerType: selectedFilter.ownerType });
  const spaceMembers = scopeMemberIds
    ? data.members.filter((member) => scopeMemberIds.has(member.user.id))
    : data.members;
  const selectedTaskId =
    getSingleWorkbenchSearchParam(resolvedSearchParams, "taskId") ?? null;
  const taskContext = selectedTaskId
    ? await getWorkbenchDashboardData({
        teamId: context.teamId,
        userId: context.userId,
        selectedTaskId,
        ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
        ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
      })
    : null;
  const busyMembers = spaceMembers.filter((member) => member.currentTask);
  const queryValue = getSingleWorkbenchSearchParam(resolvedSearchParams, "q") ?? "";
  const query = queryValue;
  const scopeParam = getSingleWorkbenchSearchParam(resolvedSearchParams, "scope");
  const scope = scopeParam === "busy" || scopeParam === "idle" ? scopeParam : "all";
  const selectedMemberId = getSingleWorkbenchSearchParam(resolvedSearchParams, "member") ?? null;
  const idleMembers = spaceMembers.filter((member) => !member.currentTask);

  const selectedMember = spaceMembers.find((member) => member.user.id === selectedMemberId) ?? spaceMembers[0] ?? null;
  const scopedMembers = spaceMembers.filter((member) => {
    if (scope === "busy" && !member.currentTask) return false;
    if (scope === "idle" && member.currentTask) return false;
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [member.user.name, member.user.status, member.currentTask?.task.title ?? ""]
      .some((value) => value.toLowerCase().includes(needle));
  });
  const busyCount = busyMembers.length;
  const idleCount = idleMembers.length;
  const memberProjectRoles = selectedMember ? teamMemberProjectRoles(projectMembers, selectedMember.user.id) : [];

  return (
    <WorkbenchShell
      activeKey="team"
      title="团队"
      loginEmail={loginEmail}
      spaceLabel={selectedSpaceFilter.label}
      selectedSpaceKey={selectedSpaceFilter.key}
      spaceFilters={companyFilters}
      {...getWorkbenchShellLoginProps(session)}
    >
      {teamTabs}
      <section className="dashboard-view-panel dashboard-team-workspace" data-team-workspace="" aria-label="团队成员协作">
        <header className="dashboard-task-toolbar">
          <label className="dashboard-field dashboard-field--search">
            <Search aria-hidden="true" />
            <input
              type="search"
              name="q"
              defaultValue={query}
              placeholder="搜索成员、角色、当前任务"
              aria-label="搜索成员"
            />
          </label>
          <div className="dashboard-task-toolbar__actions">
            <div className="dashboard-filter-row" aria-label="成员范围">
              {([
                ["all", "全部", spaceMembers.length],
                ["busy", "处理中", busyCount],
                ["idle", "空闲", idleCount],
              ] as const).map(([key, label, count]) => (
                <Link
                  key={key}
                  href={teamHref({ query, scope: key, project: scopedProject?.id ?? null })}
                  className={scope === key ? "is-active" : undefined}
                  aria-current={scope === key ? "true" : undefined}
                >
                  {label} <em>{count}</em>
                </Link>
              ))}
            </div>
            {spaceMemberHref ? <Link className="dashboard-filter-button" href={spaceMemberHref} title="打开当前空间的成员与角色">
              <ShieldCheck aria-hidden="true" />角色权限
            </Link> : null}
          </div>
        </header>
        <nav className="dashboard-task-scopes" aria-label="项目成员范围">
          <span className="dashboard-team-scope__label">项目</span>
          <Link
            className={projectScope === TEAM_ALL_PROJECTS ? "dashboard-task-scope is-active" : "dashboard-task-scope"}
            aria-current={projectScope === TEAM_ALL_PROJECTS ? "true" : undefined}
            href={teamHref({ query, scope, project: null })}
          >全部项目 <em>{projectScopeOptions.length}</em></Link>
          {projectScopeOptions.map((option) => (
            <Link
              key={option.id}
              className={projectScope === option.id ? "dashboard-task-scope is-active" : "dashboard-task-scope"}
              aria-current={projectScope === option.id ? "true" : undefined}
              href={teamHref({ query, scope, project: option.id })}
            >{option.name} <em>{option.memberCount}</em></Link>
          ))}
          {projectsWithDistinctMembers > 0 ? <small className="dashboard-footnote">各项目成员独立维护，{projectsWithDistinctMembers} 人只在部分项目内。</small> : null}
        </nav>
        <div className="dashboard-team-workspace__body">
          <div className="dashboard-team-master" role="listbox" aria-label="成员列表">
            {scopedMembers.map((member) => (
              <Link
                key={member.user.id}
                role="option"
                aria-selected={selectedMember?.user.id === member.user.id}
                className={selectedMember?.user.id === member.user.id ? "dashboard-team-master__row is-active" : "dashboard-team-master__row"}
                href={teamHref({ query, scope, project: scopedProject?.id ?? null, member: member.user.id })}
              >
                <span className={`dashboard-avatar ${member.currentTask ? "dashboard-avatar--blue" : "dashboard-avatar--amber"}`}>
                  {member.user.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="dashboard-team-master__body">
                  <span className="dashboard-team-master__head">
                    <strong>{member.user.name}</strong>
                    <span className={member.currentTask ? "dashboard-status dashboard-status--blue" : "dashboard-status dashboard-status--neutral"}>
                      {member.currentTask ? "处理中" : "空闲"}
                    </span>
                  </span>
                  <small>{member.user.status} · 队列 {member.queueLength} · {teamMemberProjectRoles(projectMembers, member.user.id).length} 个项目</small>
                  <span className="dashboard-team-master__task">
                    {member.currentTask ? member.currentTask.task.title : "当前没有分配任务"}
                  </span>
                </span>
              </Link>
            ))}
            {scopedMembers.length === 0 ? <p className="dashboard-task-empty">没有符合条件的成员。</p> : null}
          </div>
          <article className="dashboard-team-detail" aria-live="polite">
            {selectedMember ? (
              <>
                <header>
                  <div>
                    <small>当前成员</small>
                    <h2>{selectedMember.user.name}</h2>
                    <p>{selectedMember.user.status}</p>
                  </div>
                  <span className={selectedMember.currentTask ? "dashboard-status dashboard-status--blue" : "dashboard-status dashboard-status--neutral"}>
                    {selectedMember.currentTask ? "处理中" : "空闲"}
                  </span>
                </header>
                <div className="dashboard-focus-meta">
                  <span className="dashboard-focus-meta__item">
                    <ShieldCheck aria-hidden="true" />
                    <span><small>状态</small><strong>{selectedMember.user.status}</strong></span>
                  </span>
                  <span className="dashboard-focus-meta__item">
                    <ListChecks aria-hidden="true" />
                    <span><small>队列</small><strong>{selectedMember.queueLength}</strong></span>
                  </span>
                  <span className="dashboard-focus-meta__item">
                    <Clock3 aria-hidden="true" />
                    <span><small>最近活跃</small><strong>{formatWorkbenchDateTime(selectedMember.user.lastSeenAt)}</strong></span>
                  </span>
                  <span className="dashboard-focus-meta__item">
                    <Building2 aria-hidden="true" />
                    <span><small>空间</small><strong>{selectedSpaceFilter.label}</strong></span>
                  </span>
                </div>
                <section className="dashboard-project-detail__section dashboard-team-queue">
                  <header>
                    <strong>当前线程</strong>
                    <small>{selectedMember.currentTask ? "正在执行" : "等待分配"}</small>
                  </header>
                  {selectedMember.currentTask ? (
                    <ul className="dashboard-team-queue__list">
                      <li>
                        <span>
                          <strong>{selectedMember.currentTask.task.title}</strong>
                          <small>{selectedMember.currentTask.workflow.title}</small>
                        </span>
                        <Link href={`/tasks/${encodeURIComponent(selectedMember.currentTask.task.id)}`}>打开任务</Link>
                      </li>
                    </ul>
                  ) : (
                    <p className="dashboard-footnote">该成员当前没有分配任务，可以从任务中心派发新的工作。</p>
                  )}
                </section>
                <section className="dashboard-project-detail__section">
                  <header>
                    <strong>成员与权限</strong>
                    <small>{projectMembers.length} 个项目 · {projectsWithDistinctMembers} 人只在部分项目内</small>
                  </header>
                  <p className="dashboard-footnote">{selectedSpaceFilter.label} 是空间，下面汇总 {projectMembers.length} 个项目；公司角色决定空间级成员管理，每个项目各自维护成员，成员可以不同。</p>
                  <div className="dashboard-team-access__projects" aria-label="该成员参与的项目">
                    {memberProjectRoles.length === 0 ? <small className="dashboard-footnote">该成员尚未加入当前空间的任何项目。</small> : memberProjectRoles.map((entry) => (
                      <Link key={entry.projectId} className="dashboard-team-access__project" href={`/projects/${encodeURIComponent(entry.projectId)}/members`}>
                        <span><strong>{entry.projectName}</strong><small>{entry.role}</small></span>
                      </Link>
                    ))}
                  </div>
                  <div className="dashboard-decision-actions">
                    {spaceMemberHref ? <Link className="dashboard-secondary-button" href={spaceMemberHref}>空间成员</Link> : null}
                    {scopedProject ? <Link className="dashboard-secondary-button" href={`/projects/${encodeURIComponent(scopedProject.id)}/members`}>项目成员</Link> : <Link className="dashboard-secondary-button" href="/projects">项目列表</Link>}
                  </div>
                  {spaceMemberHref ? null : <p className="dashboard-footnote">个人空间只有你自己，不需要空间级成员与角色；项目成员仍按项目分别维护。</p>}
                </section>
              </>
            ) : (
              <p className="dashboard-task-empty">当前空间还没有可展示的成员。</p>
            )}
          </article>
        </div>
      </section>
      <SelectedTaskContextPanel detail={taskContext?.detail ?? null} />
    </WorkbenchShell>
  );
}

/**
 * Load the space organisation aggregate. Space teams are introduced by a
 * reviewed migration; if the tables are not in place yet, return an empty view
 * so the page explains the state instead of failing.
 */
async function loadSpaceOrganization(input: { spaceId: string | null; companyId: string | null; ownerUserId: string | null; userId: string; spaceFilter: { companyId: string | null; ownerType: "company" | "personal" | null } }) {
  const empty = buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } });
  // The default filter is "全部" with no spaceId. Aggregate every space the user
  // can reach instead of returning an empty view, which read as "no teams".
  if (!input.spaceId) return loadOrganizationAcrossSpaces(input);
  try {
    const tree = await listSpaceTeamTree({ spaceId: input.spaceId }, prismaSpaceTeamStore(prisma));
    const flat = tree.flatMap((node) => flattenTeam(node));
    const [memberships, projects, subjects] = await Promise.all([
      prismaSpaceTeamMembershipStore(prisma).listBySpace(input.spaceId),
      prisma.project.findMany({ where: { spaceId: input.spaceId }, select: { id: true, name: true, spaceTeamId: true } }),
      loadSpaceSubjects(prisma, { spaceId: input.spaceId, companyId: input.companyId, ownerUserId: input.ownerUserId }),
    ]);
    return buildSpaceOrganizationView({ teams: flat, memberships, projects, subjects });
  } catch (error) {
    // Surface the reason in server logs; the page still renders an empty state
    // instead of failing while the organisation tables roll out.
    console.error("space_organization_load_failed", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return empty;
  }
}

function flattenTeam(node: Awaited<ReturnType<typeof listSpaceTeamTree>>[number]): { id: string; parentId: string | null; name: string; path: string; depth: number }[] {
  return [{ id: node.id, parentId: node.parentId, name: node.name, path: node.path, depth: node.depth }, ...node.children.flatMap((child) => flattenTeam(child))];
}

/** Aggregate the organisation of every space the user can reach (the "全部" filter). */
async function loadOrganizationAcrossSpaces(input: { userId: string; spaceFilter: { companyId: string | null; ownerType: "company" | "personal" | null } }) {
  try {
    const spaces = await prisma.space.findMany({
      where: {
        status: "active",
        ...(input.spaceFilter.companyId ? { companyId: input.spaceFilter.companyId } : {}),
        ...(input.spaceFilter.ownerType === "personal"
          ? { type: "personal", ownerUserId: input.userId }
          : input.spaceFilter.ownerType === "company" ? { type: "company" } : {}),
      },
      select: { id: true, companyId: true, ownerUserId: true, type: true },
    });
    const teamStore = prismaSpaceTeamStore(prisma);
    const membershipStore = prismaSpaceTeamMembershipStore(prisma);
    const teams: { id: string; parentId: string | null; name: string; path: string; depth: number }[] = [];
    const memberships: Awaited<ReturnType<typeof membershipStore.listBySpace>> = [];
    const projects: { id: string; name: string; spaceTeamId: string | null }[] = [];
    const humans = new Map<string, { id: string; name: string }>();
    const agents = new Map<string, { id: string; name: string }>();
    for (const space of spaces) {
      const tree = await listSpaceTeamTree({ spaceId: space.id }, teamStore);
      const walk = (nodes: typeof tree) => {
        for (const node of nodes) {
          teams.push({ id: node.id, parentId: node.parentId, name: node.name, path: node.path, depth: node.depth });
          walk(node.children);
        }
      };
      walk(tree);
      memberships.push(...await membershipStore.listBySpace(space.id));
      projects.push(...await prisma.project.findMany({ where: { spaceId: space.id }, select: { id: true, name: true, spaceTeamId: true } }));
      const subjects = await loadSpaceSubjects(prisma, { spaceId: space.id, companyId: space.companyId ?? null, ownerUserId: space.ownerUserId ?? null });
      for (const human of subjects.humans) humans.set(human.id, human);
      for (const agent of subjects.agents) agents.set(agent.id, agent);
    }
    return buildSpaceOrganizationView({ teams, memberships, projects, subjects: { humans: [...humans.values()], agents: [...agents.values()] } });
  } catch (error) {
    console.error("space_organization_across_spaces_failed", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } });
  }
}
