import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Users } from "lucide-react";
import { getWorkbenchShellLoginProps } from "../../../../lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import { getProjectMemberView, listSpaceProjectMembers } from "../../../../lib/workbench/workbench-project-members";
import { resolveProjectMemberManagementAccess } from "../../../../lib/workbench/workbench-project-member-commands";
import { requireWorkbenchSession } from "../../../../lib/workbench/workbench-route-auth";
import { getSingleWorkbenchSearchParam, getWorkbenchSelectedSpaceFilter, PROJECT_SPACE_SEARCH_PARAM, WORKBENCH_SPACE_COOKIE, type WorkbenchSearchParams } from "../../../../lib/workbench/workbench-space-filters";
import { WorkbenchShell } from "../../../components/workbench-shell";
import { formatWorkbenchDateTime } from "../../../components/workbench-sections";
import { spaceMemberManagementHref } from "../../../team/team-member-scope";
import { ProjectMemberActions } from "./project-member-actions";
import { ProjectMemberRoster } from "./project-member-manager";

export const dynamic = "force-dynamic";
export const PROJECT_MEMBER_PAGE_TITLE = "项目成员";

/** The page must name the project's own space, not whichever space the global
 *  switcher happens to hold. */
export function resolveProjectSpaceLabel(input: {
  companyId: string | null;
  ownerType: "company" | "personal" | null;
  spaceFilters: ReadonlyArray<{ companyId: string | null; label: string }>;
}): string {
  if (input.companyId) {
    return input.spaceFilters.find((filter) => filter.companyId === input.companyId)?.label ?? "所属空间";
  }
  if (input.ownerType === "personal") return "个人空间";
  return "所属空间";
}

/** Space members and project members are different scopes: one space aggregates
 *  several projects, and each project keeps its own member list. */
export function spaceMembersOutsideProject(
  spaceProjects: Awaited<ReturnType<typeof listSpaceProjectMembers>>,
  projectId: string,
  projectMemberIds: readonly string[],
): Array<{ userId: string; name: string; projects: string[] }> {
  const assigned = new Set(projectMemberIds);
  const people = new Map<string, { userId: string; name: string; projects: string[] }>();
  for (const project of spaceProjects) {
    for (const member of project.members) {
      if (member.userId === undefined) continue;
      if (project.id === projectId) continue;
      if (assigned.has(member.userId)) continue;
      const existing = people.get(member.userId);
      if (existing) {
        if (!existing.projects.includes(project.name)) existing.projects.push(project.name);
      } else {
        people.set(member.userId, { userId: member.userId, name: member.name, projects: [project.name] });
      }
    }
  }
  return [...people.values()].sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
}

export default async function ProjectMemberPage({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams?: Promise<WorkbenchSearchParams> }) {
  const [{ projectId }, raw] = await Promise.all([params, searchParams ?? Promise.resolve({})]);
  const { session, cookieStore } = await requireWorkbenchSession(`/projects/${projectId}/members`);
  const [view, filters] = await Promise.all([
    getProjectMemberView({ projectId, userId: session.context.userId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  if (!view) notFound();
  const access = await resolveProjectMemberManagementAccess({ projectId, userId: session.context.userId });
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM),
    cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
  });
  const spaceProjects = await listSpaceProjectMembers({
    userId: session.context.userId,
    ...(view.project.companyId ? { companyId: view.project.companyId } : {}),
    ...(view.project.ownerType ? { ownerType: view.project.ownerType } : {}),
  });
  const projectMemberIds = view.members.map((member) => member.user.id);
  const otherSpaceMembers = spaceMembersOutsideProject(spaceProjects, projectId, projectMemberIds);
  const spaceMemberHref = spaceMemberManagementHref({ companyId: view.project.companyId, ownerType: view.project.ownerType });
  const projectSpaceLabel = resolveProjectSpaceLabel({ companyId: view.project.companyId, ownerType: view.project.ownerType, spaceFilters: filters });

  return <WorkbenchShell
    activeKey="projects"
    title={`${view.project.name} · ${PROJECT_MEMBER_PAGE_TITLE}`}
    subtitle="项目成员与空间成员是两个独立范围"
    loginEmail={session.loginEmail}
    spaceLabel={selected.label}
    selectedSpaceKey={selected.key}
    spaceFilters={filters}
    actions={<ProjectMemberActions
      projectId={projectId}
      projectName={view.project.name}
      companyId={view.project.companyId}
      canManage={access.canManage}
      spaceMemberHref={spaceMemberHref}
      existingMemberIds={view.members.map((member) => member.user.id)}
    />}
    {...getWorkbenchShellLoginProps(session)}
  >
    <section className="dashboard-project-detail-page h-full min-h-0 overflow-y-auto">
      <Link className="dashboard-detail-header__back" href={`/projects/${encodeURIComponent(projectId)}`}><ArrowLeft size={14} aria-hidden="true" />返回项目</Link>

      <section className="dashboard-detail-section">
        <ProjectMemberRoster
          projectId={projectId}
          projectName={view.project.name}
          companyId={view.project.companyId}
          canManage={access.canManage}
          spaceLabel={projectSpaceLabel}
          members={view.members.map((member) => ({
            membershipId: member.id,
            userId: member.user.id,
            name: member.user.name,
            email: member.user.email,
            role: member.role,
            joinedLabel: formatWorkbenchDateTime(member.joinedAt),
            lastSeenLabel: formatWorkbenchDateTime(member.user.lastSeenAt),
          }))}
        />
      </section>

      {otherSpaceMembers.length > 0 ? <section className="dashboard-detail-section">
        <header>
          <div><strong>空间内其他项目成员</strong><small>空间成员不等于项目成员</small></div>
        </header>
        <p className="dashboard-detail-lead">下面的人属于 {projectSpaceLabel} 的其他项目，但不在 {view.project.name}。项目成员由项目负责人或维护者在本页增删；公司成员关系与项目成员关系相互独立。</p>
        <div className="dashboard-detail-list">
          {otherSpaceMembers.map((member) => <div key={member.userId} className="has-icon">
            <Users aria-hidden="true" />
            <span><strong>{member.name}</strong><small>仅在 {member.projects.join("、")}</small></span>
            <Link className="dashboard-settings-link" href={`/team?member=${encodeURIComponent(member.userId)}`}>在团队协作打开</Link>
          </div>)}
        </div>
      </section> : null}
    </section>
  </WorkbenchShell>;
}
