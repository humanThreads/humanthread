import type { SpaceProjectMembers } from "../../lib/workbench/workbench-project-members";

export const TEAM_ALL_PROJECTS = "all";

export interface TeamProjectScopeOption {
  id: string;
  name: string;
  memberCount: number;
}

export interface TeamMemberProjectRole {
  projectId: string;
  projectName: string;
  role: string;
}

/** A space aggregates several projects; `all` is the union view, any other
 *  value narrows the member list to that project's own membership. */
export function resolveTeamProjectScope(projects: readonly SpaceProjectMembers[], requested: string | null | undefined): string {
  if (!requested || requested === TEAM_ALL_PROJECTS) return TEAM_ALL_PROJECTS;
  return projects.some((project) => project.id === requested) ? requested : TEAM_ALL_PROJECTS;
}

export function teamProjectScopeOptions(projects: readonly SpaceProjectMembers[]): TeamProjectScopeOption[] {
  return projects.map((project) => ({ id: project.id, name: project.name, memberCount: project.members.length }));
}

/** Returns the project ids a member belongs to, or null for the union view. */
export function teamProjectMemberIds(projects: readonly SpaceProjectMembers[], scope: string): Set<string> | null {
  if (scope === TEAM_ALL_PROJECTS) return null;
  const project = projects.find((candidate) => candidate.id === scope);
  if (!project) return null;
  return new Set(project.members.map((member) => member.userId));
}

export function teamMemberProjectRoles(projects: readonly SpaceProjectMembers[], userId: string): TeamMemberProjectRole[] {
  return projects.flatMap((project) => {
    const membership = project.members.find((member) => member.userId === userId);
    return membership ? [{ projectId: project.id, projectName: project.name, role: membership.role }] : [];
  });
}

/** People who only appear in some of the space's projects. This is the fact the
 *  team view must state explicitly: space membership is not project membership. */
export function teamProjectOnlyMemberCount(projects: readonly SpaceProjectMembers[]): number {
  if (projects.length <= 1) return 0;
  const perUser = new Map<string, number>();
  for (const project of projects) {
    for (const member of new Set(project.members.map((candidate) => candidate.userId))) {
      perUser.set(member, (perUser.get(member) ?? 0) + 1);
    }
  }
  return [...perUser.values()].filter((count) => count < projects.length).length;
}

/** `null` means the current space has no member management surface of its own:
 *  a personal space only ever contains its owner. The union view falls back to
 *  the company chooser because one button cannot represent several companies. */
export function spaceMemberManagementHref(space: { companyId: string | null | undefined; ownerType: "company" | "personal" | null | undefined }): string | null {
  if (space.companyId) return `/companies/${encodeURIComponent(space.companyId)}/members`;
  if (space.ownerType === "personal") return null;
  return "/settings/companies?intent=members";
}
