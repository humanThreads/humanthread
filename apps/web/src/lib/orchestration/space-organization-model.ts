/**
 * Client-safe organisation types and the member profile index.
 *
 * This module deliberately has no Node or database imports: the organisation
 * page is a client component, and pulling `@humanthread/db` in would drag
 * mariadb (which needs `fs`) into the browser bundle and break the build.
 */

export interface OrganizationTeamRow {
  id: string;
  parentId: string | null;
  name: string;
  path: string;
  depth: number;
}

export interface OrganizationProjectRow {
  id: string;
  name: string;
  spaceTeamId: string | null;
}

export interface OrganizationSubject {
  id: string;
  name: string;
}

export interface OrganizationMemberView {
  type: "human" | "agent";
  id: string;
  name: string;
}

export interface OrganizationTeamNode extends OrganizationTeamRow {
  humanCount: number;
  agentCount: number;
  projectCount: number;
  projectNames: string[];
  /** Project ids parallel to projectNames, so member profiles can link to them. */
  projectIds: string[];
  members: OrganizationMemberView[];
  children: OrganizationTeamNode[];
}

export interface SpaceOrganizationView {
  tree: OrganizationTeamNode[];
  /** 智能员工执行配置，按 agent id 索引；组织架构右面板用它展示与编辑。 */
  agentExecution?: ReadonlyMap<string, { provider: string; model: string | null; capabilities: string[] }>;
  /** Distinct subjects, not membership rows, so multi-membership is not double counted. */
  summary: { teams: number; humans: number; agents: number; projects: number };
  free: { humans: OrganizationSubject[]; agents: OrganizationSubject[] };
  unassignedProjects: OrganizationProjectRow[];
}

export interface MemberProfileTeam {
  id: string;
  name: string;
  path: string;
  depth: number;
}

export interface MemberProfileProject {
  id: string;
  name: string;
  teamName: string;
}

/** 智能员工的执行配置；人类成员没有这段。 */
export interface AgentExecutionConfig {
  provider: string;
  /** 默认模型；为空表示回退团队默认模型。 */
  model: string | null;
  capabilities: string[];
}

export interface MemberProfile {
  type: "human" | "agent";
  id: string;
  name: string;
  teams: MemberProfileTeam[];
  projects: MemberProfileProject[];
  /** 仅智能员工有：执行配置。 */
  agentConfig?: AgentExecutionConfig;
}

/**
 * Reverse lookup for "click a member to see where they sit": the same person can
 * belong to several teams, and the projects shown are those owned by those teams.
 * Without this the organisation page could only show members inside one team.
 */
export function buildMemberProfileIndex(
  view: SpaceOrganizationView,
  agentExecution?: ReadonlyMap<string, { provider: string; model: string | null; capabilities: string[] }>,
): Map<string, MemberProfile> {
  const teamById = new Map<string, MemberProfileTeam>();
  const pathNames = new Map<string, string>();
  const projectsByTeam = new Map<string, OrganizationProjectRow[]>();

  const walk = (nodes: readonly OrganizationTeamNode[], parents: string[]) => {
    for (const node of nodes) {
      const trail = [...parents, node.name];
      teamById.set(node.id, { id: node.id, name: node.name, path: trail.join(" / "), depth: node.depth });
      pathNames.set(node.id, trail.join(" / "));
      walk(node.children, trail);
    }
  };
  walk(view.tree, []);

  for (const node of view.tree) collectProjects(node, projectsByTeam);

  const index = new Map<string, MemberProfile>();
  const register = (type: "human" | "agent", id: string, name: string) => {
    const key = `${type}:${id}`;
    if (!index.has(key)) {
      const execution = type === "agent" ? agentExecution?.get(id) : undefined;
      index.set(key, {
        type, id, name, teams: [], projects: [],
        ...(execution ? { agentConfig: execution } : {}),
      });
    }
    return index.get(key)!;
  };

  const visit = (node: OrganizationTeamNode) => {
    for (const member of node.members) {
      const profile = register(member.type, member.id, member.name);
      const team = teamById.get(node.id);
      if (team && !profile.teams.some((item) => item.id === team.id)) profile.teams.push(team);
    }
    for (const child of node.children) visit(child);
  };
  for (const node of view.tree) visit(node);

  for (const profile of index.values()) {
    const seen = new Set<string>();
    for (const team of profile.teams) {
      for (const project of projectsByTeam.get(team.id) ?? []) {
        if (seen.has(project.id)) continue;
        seen.add(project.id);
        profile.projects.push({ id: project.id, name: project.name, teamName: team.name });
      }
    }
    // Keep each person's view order stable and readable.
    profile.teams.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    profile.projects.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }
  return index;
}

function collectProjects(node: OrganizationTeamNode, into: Map<string, OrganizationProjectRow[]>) {
  const list = into.get(node.id) ?? [];
  node.projectNames.forEach((name, position) => {
    list.push({ id: node.projectIds[position] ?? `${node.id}:${name}`, name, spaceTeamId: node.id });
  });
  into.set(node.id, list);
  for (const child of node.children) collectProjects(child, into);
}
