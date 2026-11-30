/**
 * Server-side aggregate for the organisation page. Types and the client-safe
 * member profile index live in space-organization-model.ts; this file only
 * builds the view from database-shaped rows.
 */
import { createHash } from "node:crypto";
import type {
  OrganizationMemberView,
  OrganizationProjectRow,
  OrganizationSubject,
  OrganizationTeamNode,
  OrganizationTeamRow,
  SpaceOrganizationView,
} from "./space-organization-model";

export * from "./space-organization-model";

export interface OrganizationMembershipRow {
  teamId: string;
  subjectType: "human" | "agent";
  subjectKey: string;
  subjectId: string;
}

/** Mirrors smartTeamIdentityDigest; local so this module stays side-effect free. */
function subjectKey(type: "human" | "agent", id: string): string {
  return createHash("md5").update(`humanthread.smart-team.${type}\0${id}`).digest("hex");
}

export function buildSpaceOrganizationView(input: {
  teams: readonly OrganizationTeamRow[];
  memberships: readonly OrganizationMembershipRow[];
  projects: readonly OrganizationProjectRow[];
  subjects: {
    humans: readonly OrganizationSubject[];
    /** 智能员工可携带执行配置，供组织架构右面板展示与编辑。 */
    agents: readonly (OrganizationSubject & { execution?: {
      provider: string;
      model: string | null;
      capabilities: string[];
    } })[];
  };
}): SpaceOrganizationView {
  const humanNames = new Map(input.subjects.humans.map((human) => [human.id, human.name]));
  const agentNames = new Map(input.subjects.agents.map((agent) => [agent.id, agent.name]));

  const nodes = new Map<string, OrganizationTeamNode>();
  for (const team of input.teams) {
    nodes.set(team.id, { ...team, humanCount: 0, agentCount: 0, projectCount: 0, projectNames: [], projectIds: [], members: [], children: [] });
  }

  const joinedHumans = new Set<string>();
  const joinedAgents = new Set<string>();
  for (const membership of input.memberships) {
    const node = nodes.get(membership.teamId);
    // A membership pointing at a team from another space must not be re-rooted.
    if (!node) continue;
    const name = membership.subjectType === "human" ? humanNames.get(membership.subjectId) : agentNames.get(membership.subjectId);
    node.members.push({ type: membership.subjectType, id: membership.subjectId, name: name ?? "未知成员" });
    if (membership.subjectType === "human") {
      node.humanCount += 1;
      joinedHumans.add(subjectKey("human", membership.subjectId));
    } else {
      node.agentCount += 1;
      joinedAgents.add(subjectKey("agent", membership.subjectId));
    }
  }

  const unassignedProjects: OrganizationProjectRow[] = [];
  for (const project of input.projects) {
    const node = project.spaceTeamId ? nodes.get(project.spaceTeamId) : undefined;
    if (!node) { unassignedProjects.push(project); continue; }
    node.projectCount += 1;
    node.projectNames.push(project.name);
    node.projectIds.push(project.id);
  }

  const roots: OrganizationTeamNode[] = [];
  for (const node of nodes.values()) {
    node.members.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name, "zh-CN"));
    node.projectNames.sort((a, b) => a.localeCompare(b, "zh-CN"));
    if (node.parentId === null) { roots.push(node); continue; }
    const parent = nodes.get(node.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortTree = (list: OrganizationTeamNode[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    for (const node of list) sortTree(node.children);
  };
  sortTree(roots);

  // 同名智能员工只保留一个：历史数据里存在重复 Profile，
  // 全部列出会把「未分组」塞满，掩盖真正未安排的成员。
  const seenAgentNames = new Set<string>();
  const uniqueAgents = input.subjects.agents.filter((agent) => {
    const name = agent.name.trim();
    if (seenAgentNames.has(name)) return false;
    seenAgentNames.add(name);
    return true;
  });
  const freeHumans = input.subjects.humans.filter((human) => !joinedHumans.has(subjectKey("human", human.id)));
  const freeAgents = uniqueAgents.filter((agent) => !joinedAgents.has(subjectKey("agent", agent.id)));

  const agentExecution = new Map(
    input.subjects.agents
      .filter((agent) => agent.execution !== undefined)
      .map((agent) => [agent.id, agent.execution!] as const),
  );

  return {
    tree: roots,
    ...(agentExecution.size > 0 ? { agentExecution } : {}),
    summary: {
      teams: input.teams.length,
      humans: input.subjects.humans.length,
      agents: input.subjects.agents.length,
      projects: input.projects.length,
    },
    free: { humans: freeHumans, agents: freeAgents },
    unassignedProjects,
  };
}

