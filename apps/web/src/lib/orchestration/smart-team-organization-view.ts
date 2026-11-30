import { readSmartTeamDraftDefinition } from "@humanthread/orchestration-core";
import { prisma, smartTeamIdentityDigest } from "@humanthread/db";
import {
  buildSpaceOrganizationView,
  type OrganizationMembershipRow,
  type OrganizationProjectRow,
  type OrganizationSubject,
  type OrganizationTeamRow,
} from "./space-organization-view";

/** Space → SmartTeam → agents. Project grants are read separately from the team. */
export async function loadSmartTeamOrganization(input: {
  spaceId: string | null;
  companyId: string | null;
  ownerUserId: string | null;
  ownerType: "company" | "personal" | null;
}): Promise<ReturnType<typeof buildSpaceOrganizationView>> {
  const empty = buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } });
  const spaceId = input.spaceId
    ?? (input.ownerType === "personal" && input.ownerUserId ? `space:personal:${input.ownerUserId}` : null)
    ?? (input.companyId ? `space:company:${input.companyId}` : null);
  if (!spaceId) return empty;
  const definitions = await prisma.smartTeamDefinitionRecord.findMany({
    where: { spaceId }, select: { id: true, draft: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  if (!definitions.length) return empty;
  const teams: OrganizationTeamRow[] = [];
  const memberships: OrganizationMembershipRow[] = [];
  const organizationProjects: OrganizationProjectRow[] = [];
  const [agents, people, grants] = await Promise.all([
    prisma.agentProfile.findMany({
      where: { spaceId, status: "active" },
      // 组织架构要展示并可编辑智能员工的默认模型，因此要读 provider/model/capabilities。
      select: { id: true, name: true, provider: true, model: true, capabilities: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
    prisma.user.findMany({
      where: { OR: [
        { companyMemberships: { some: { companyId: input.companyId ?? "__none__", status: "active" } } },
        ...(input.ownerUserId ? [{ id: input.ownerUserId }] : []),
      ] }, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
    prisma.smartTeamProjectGrant.findMany({ where: { spaceId, status: "active" }, select: { teamId: true, projectDigest: true } }),
  ]);
  const projectDigests = [...new Set(grants.map((grant) => grant.projectDigest))];
  const grantProjects = projectDigests.length
    ? await prisma.project.findMany({ where: { companyId: input.companyId ?? "__none__" }, select: { id: true, name: true } })
    : [];
  const projectByDigest = new Map(grantProjects.map((project) => [smartTeamIdentityDigest("project", project.id), project]));
  const agentsByDigest = new Map(agents.map((agent) => [smartTeamIdentityDigest("agent", agent.id), agent]));
  const peopleByDigest = new Map(people.map((person) => [smartTeamIdentityDigest("human", person.id), person]));
  for (const definition of definitions) {
    let parsed;
    try { parsed = readSmartTeamDraftDefinition(definition.draft); } catch { continue; }
    teams.push({ id: definition.id, parentId: null, name: parsed.name, path: parsed.name, depth: 0 });
    for (const role of parsed.roles) {
      for (const memberDigest of role.memberIds) {
        if (role.kind === "agent") {
          const agent = agentsByDigest.get(memberDigest);
          if (agent) memberships.push({ teamId: definition.id, subjectType: "agent", subjectKey: memberDigest, subjectId: agent.id });
        } else {
          const person = peopleByDigest.get(memberDigest);
          if (person) memberships.push({ teamId: definition.id, subjectType: "human", subjectKey: memberDigest, subjectId: person.id });
        }
      }
    }
    for (const grant of grants.filter((grant) => grant.teamId === definition.id)) {
      const project = projectByDigest.get(grant.projectDigest);
      if (project) organizationProjects.push({ id: project.id, name: project.name, spaceTeamId: definition.id });
    }
  }
  return buildSpaceOrganizationView({
    teams, memberships, projects: organizationProjects,
    subjects: {
      humans: people.map((person) => ({ id: person.id, name: person.name })),
      agents: agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        execution: {
          provider: agent.provider,
          model: agent.model ?? null,
          capabilities: Array.isArray(agent.capabilities)
            ? (agent.capabilities as unknown[]).filter((item): item is string => typeof item === "string")
            : [],
        },
      })),
    },
  });
}
