import { assertCanReadProject, prisma, smartTeamIdentityDigest, smartTeamPersistence } from "@humanthread/db";
import { createSmartTeamTemplateDraft, smartTeamManagement, type SmartTeamMemberOption } from "@humanthread/orchestration-core";
import { createManualSmartTeamTrial, manualSmartTeamTrialId, smartTeamManualTrialEnabled } from "./smart-team-manual-template";
import { createSpaceAgentProfile } from "./agent-profile-commands";

interface ProjectActor { projectId: string; userId: string }
interface DirectoryEntry { id: string; name: string; ready?: boolean }
export interface SmartTeamProjectDirectory {
  authorize(input: ProjectActor): Promise<{ projectId: string; role: string }>;
  humans(projectId: string): Promise<DirectoryEntry[]>;
  agentCandidates(projectId: string): Promise<DirectoryEntry[]>;
}

const denied = new Set(["Project not found", "Invalid project space", "Invalid space ownership", "Project access denied"]);
const managers = new Set(["owner", "maintainer"]);
const humanExecutors = new Set(["owner", "maintainer", "contributor"]);

const defaultDirectory: SmartTeamProjectDirectory = {
  authorize: (input) => assertCanReadProject(input),
  async humans(projectId) {
    const [project, membership] = await Promise.all([
      prisma.project.findUnique({ where: { id: projectId }, select: { ownerUser: { select: { id: true, name: true, status: true } } } }),
      prisma.projectMember.findMany({ where: { projectId, status: "active", user: { status: "active" } },
        select: { user: { select: { id: true, name: true } } }, orderBy: { userId: "asc" } }),
    ]);
    const result = new Map(membership.map(({ user }) => [user.id, user]));
    const owner = project?.ownerUser;
    if (owner?.status === "active") result.set(owner.id, { id: owner.id, name: owner.name });
    return [...result.values()];
  },
  async agentCandidates(projectId) {
    const bindings = await prisma.projectLoopBinding.findMany({ where: { projectId, status: "enabled" },
      select: { allowedAgentProfileIds: true, project: { select: { spaceId: true } } } });
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { spaceId: true } });
    const spaceId = project?.spaceId ?? bindings[0]?.project.spaceId;
    if (!spaceId) return [];
    // Loop bindings authorize their allowlist; template-created smart-team agents
    // carry an explicit project marker and do not need a retired Loop binding.
    const ids = new Set(bindings.flatMap(({ allowedAgentProfileIds }) =>
      Array.isArray(allowedAgentProfileIds) ? allowedAgentProfileIds.filter((id): id is string => typeof id === "string") : []));
    const profiles = await prisma.agentProfile.findMany({ where: { spaceId, status: "active" },
      select: { id: true, name: true, providerConfig: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
    return profiles.filter((profile) => {
      const config = profile.providerConfig && typeof profile.providerConfig === "object" && !Array.isArray(profile.providerConfig)
        ? profile.providerConfig as Record<string, unknown> : null;
      return ids.has(profile.id) || config?.smartTeamProjectId === projectId;
    }).map((profile) => ({ id: profile.id, name: profile.name, ready: Boolean(profile.providerConfig && typeof profile.providerConfig === "object" && !Array.isArray(profile.providerConfig) && (profile.providerConfig as Record<string, unknown>).smartTeamProjectId === projectId) }));
  },
};

async function roleFor(input: ProjectActor, directory: SmartTeamProjectDirectory): Promise<string | null> {
  try {
    const access = await directory.authorize(input);
    return access.projectId === input.projectId ? access.role : null;
  } catch (error) {
    if (error instanceof Error && denied.has(error.message)) return null;
    throw error;
  }
}

export async function resolveSmartTeamPermission(input: ProjectActor, directory: SmartTeamProjectDirectory = defaultDirectory) {
  const role = await roleFor(input, directory);
  return role ? managers.has(role) ? "manage" as const : "read" as const : null;
}

export async function listSmartTeamProjectMembers(projectId: string, directory: SmartTeamProjectDirectory = defaultDirectory): Promise<SmartTeamMemberOption[]> {
  const [humans, agents] = await Promise.all([directory.humans(projectId), directory.agentCandidates(projectId)]);
  const options: SmartTeamMemberOption[] = [];
  // Check candidates in bounded batches against the same effective permissions as the project itself.
  for (let start = 0; start < humans.length; start += 16) {
    const batch = await Promise.all(humans.slice(start, start + 16).map(async (person) => {
      const role = await roleFor({ projectId, userId: person.id }, directory);
      return role ? { id: smartTeamIdentityDigest("human", person.id), name: person.name, kind: "human" as const, ready: humanExecutors.has(role) } : null;
    }));
    for (const option of batch) if (option) options.push(option);
  }
  for (const agent of agents) {
    // Template-created smart-team agents are marked ready for the gateway CLI path;
    // Loop-only profiles still require an explicit ready executor.
    options.push({ id: smartTeamIdentityDigest("agent", agent.id), name: agent.name, kind: "agent", ready: agent.ready === true });
  }
  return options;
}

const repository = { ...smartTeamPersistence(prisma), projectPermission: resolveSmartTeamPermission, members: listSmartTeamProjectMembers };
const standardService = smartTeamManagement(repository, createSmartTeamTemplateDraft);
async function createWithTemplateAgents(actor: ProjectActor, request: { name?: string; templateId?: string }) {
  const service = smartTeamManagement(repository,
    (id) => id === manualSmartTeamTrialId && smartTeamManualTrialEnabled(actor.projectId) ? createManualSmartTeamTrial() : createSmartTeamTemplateDraft(id));
  const draft = await service.create(actor, request);
  if (!request.templateId) return draft;
  const project = await prisma.project.findUnique({ where: { id: actor.projectId }, select: { spaceId: true } });
  if (!project?.spaceId) return draft;
  const spaceId = project.spaceId;
  const humanMemberId = smartTeamIdentityDigest("human", actor.userId);
  const roles = await Promise.all(draft.definition.roles.map(async (role) => {
    if (role.kind === "human") return { ...role, memberIds: [humanMemberId] };
    try {
      const profile = await createSpaceAgentProfile({
        actorUserId: actor.userId,
        commandId: `smart-team-template:${draft.id}:${role.key}`,
        spaceId,
        name: `${role.name}智能体`,
        provider: "codex",
        providerConfig: { smartTeamProjectId: actor.projectId, templateId: request.templateId },
      });
      return { ...role, memberIds: [...role.memberIds, smartTeamIdentityDigest("agent", profile.id)] };
    } catch {
      // The project may not grant Space profile management; leave this role for manual binding.
      return role;
    }
  }));
  if (roles.every((role, index) => role.memberIds.length === draft.definition.roles[index]?.memberIds.length)) return draft;
  return service.save(actor, draft.id, draft.revision, { ...draft.definition, roles });
}
export const smartTeamProjectService = {
  ...standardService,
  create: (actor: ProjectActor, request: { name?: string; templateId?: string }) => createWithTemplateAgents(actor, request),
};

export async function resolveSmartTeamHumanUserIds(projectId: string, digests: ReadonlySet<string>): Promise<string[]> {
  const ids: string[] = [];
  for (const { id } of await defaultDirectory.humans(projectId)) {
    if (digests.has(smartTeamIdentityDigest("human", id)) && humanExecutors.has(await roleFor({ projectId, userId: id }, defaultDirectory) ?? "")) ids.push(id);
  }
  return ids;
}
