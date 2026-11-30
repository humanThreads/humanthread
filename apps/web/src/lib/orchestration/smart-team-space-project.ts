import { createSpaceAgentProfile } from "./agent-profile-commands";
import { prisma, smartTeamIdentityDigest, smartTeamSpacePersistence } from "@humanthread/db";
import { createSmartTeamTemplateDraft, smartTeamManagement, type SmartTeamMemberOption, type SmartTeamRepository } from "@humanthread/orchestration-core";

export type SpaceTeamPermission = "manage" | "read" | null;

export async function resolveSpaceTeamPermission(input: { spaceId: string; userId: string }): Promise<SpaceTeamPermission> {
  const space = await prisma.space.findUnique({ where: { id: input.spaceId }, select: { type: true, ownerUserId: true, companyId: true, status: true } });
  if (!space || space.status !== "active") return null;
  if (space.type === "personal") return space.ownerUserId === input.userId ? "manage" : null;
  if (!space.companyId) return null;
  const member = await prisma.companyMember.findFirst({ where: { companyId: space.companyId, userId: input.userId, status: "active" }, select: { role: true } });
  if (!member) return null;
  return member.role === "owner" || member.role === "admin" ? "manage" : "read";
}

async function listSpaceMembers(spaceId: string): Promise<SmartTeamMemberOption[]> {
  const space = await prisma.space.findUnique({ where: { id: spaceId }, select: { type: true, ownerUserId: true, companyId: true } });
  if (!space) return [];
  const humans = space.type === "personal"
    ? space.ownerUserId ? await prisma.user.findMany({ where: { id: space.ownerUserId, status: "active" }, select: { id: true, name: true } }) : []
    : space.companyId ? await prisma.companyMember.findMany({
        where: { companyId: space.companyId, status: "active", user: { status: "active" } },
        select: { role: true, user: { select: { id: true, name: true } } }, orderBy: { userId: "asc" },
      }) : [];
  const agents = await prisma.agentProfile.findMany({
    where: { spaceId, status: "active" }, select: { id: true, name: true, providerConfig: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return [
    ...(space.type === "personal"
      ? (humans as Array<{ id: string; name: string }>).map((user) => ({ id: smartTeamIdentityDigest("human", user.id), name: user.name, kind: "human" as const, ready: true }))
      : (humans as Array<{ role: string; user: { id: string; name: string } }>).map((row) => ({
          id: smartTeamIdentityDigest("human", row.user.id), name: row.user.name, kind: "human" as const,
          ready: ["owner", "admin", "contributor"].includes(row.role),
        }))),
    ...agents.map((agent) => {
      const config = agent.providerConfig && typeof agent.providerConfig === "object" && !Array.isArray(agent.providerConfig)
        ? agent.providerConfig as Record<string, unknown> : null;
      return { id: smartTeamIdentityDigest("agent", agent.id), name: agent.name, kind: "agent" as const, ready: config?.smartTeamSpaceId === spaceId };
    }),
  ];
}

const spacePersistence = typeof smartTeamSpacePersistence === "function" ? smartTeamSpacePersistence(prisma) : null;
const repository = {
  ...(spacePersistence ?? {}),
  projectPermission: async (input: { projectId: string; userId: string }) => resolveSpaceTeamPermission({ spaceId: input.projectId, userId: input.userId }),
  members: (spaceId: string) => listSpaceMembers(spaceId),
} as unknown as SmartTeamRepository;
const baseService = smartTeamManagement(repository, createSmartTeamTemplateDraft);

async function createTemplateTeam(spaceId: string, actorUserId: string, request: { name?: string; templateId?: string }) {
  const draft = await baseService.create({ projectId: spaceId, userId: actorUserId }, request);
  if (!request.templateId) return draft;
  const humanId = smartTeamIdentityDigest("human", actorUserId);
  const roles = await Promise.all(draft.definition.roles.map(async (role) => {
    if (role.kind === "human") return { ...role, memberIds: [humanId] };
    try {
      const profile = await createSpaceAgentProfile({
        actorUserId, commandId: `smart-team-space-template:${draft.id}:${role.key}`, spaceId,
        name: `${role.name}智能体`, provider: "codex", providerConfig: { smartTeamSpaceId: spaceId, templateId: request.templateId },
      });
      return { ...role, memberIds: [...role.memberIds, smartTeamIdentityDigest("agent", profile.id)] };
    } catch {
      return role;
    }
  }));
  if (roles.every((role, index) => role.memberIds.length === draft.definition.roles[index]?.memberIds.length)) return draft;
  return baseService.save({ projectId: spaceId, userId: actorUserId }, draft.id, draft.revision, { ...draft.definition, roles });
}

export const smartTeamSpaceService = {
  ...baseService,
  list: (spaceId: string, userId: string) => baseService.list({ projectId: spaceId, userId }),
  get: (spaceId: string, userId: string, teamId: string) => baseService.get({ projectId: spaceId, userId }, teamId),
  memberOptions: (spaceId: string, userId: string) => baseService.memberOptions({ projectId: spaceId, userId }),
  save: (spaceId: string, userId: string, teamId: string, expectedRevision: number, definition: unknown) => baseService.save({ projectId: spaceId, userId }, teamId, expectedRevision, definition),
  preview: (spaceId: string, userId: string, teamId: string) => baseService.preview({ projectId: spaceId, userId }, teamId),
  publish: (spaceId: string, userId: string, teamId: string, expectedRevision: number) => baseService.publish({ projectId: spaceId, userId }, teamId, expectedRevision),
  delete: (spaceId: string, userId: string, teamId: string, expectedRevision: number) => baseService.delete({ projectId: spaceId, userId }, teamId, expectedRevision),
  create: (spaceId: string, userId: string, request: { name?: string; templateId?: string }) => createTemplateTeam(spaceId, userId, request),
  grantProject: async (spaceId: string, userId: string, teamId: string, projectId: string) => {
    const permission = await resolveSpaceTeamPermission({ spaceId, userId });
    if (permission !== "manage") throw new Error("forbidden");
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { companyId: true, spaceId: true } });
    if (!project || (project.companyId && project.companyId !== spaceId.replace(/^space:company:/u, ""))) throw new Error("project_not_found");
    if (!spacePersistence || typeof spacePersistence.grantProject !== "function") throw new Error("project_grant_unavailable");
    return spacePersistence.grantProject({ spaceId, teamId, projectId, actorUserId: userId, now: new Date() });
  },
  cards: async (spaceId: string, userId: string) => {
    const teams = await baseService.list({ projectId: spaceId, userId });
    return teams.map((team) => ({
      id: team.id, name: team.definition.name, publishedVersion: team.publishedVersion, revision: team.revision,
      roles: team.definition.roles.map((role) => ({ key: role.key, name: role.name, kind: role.kind })),
      spaceId, projectName: "公司空间", href: `/teams/${team.id}?spaceId=${encodeURIComponent(spaceId)}`,
    }));
  },
};

export { listSpaceMembers };
