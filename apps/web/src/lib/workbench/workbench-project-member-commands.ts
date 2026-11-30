import { createHash } from "node:crypto";
import {
  assertCanReadProject,
  assertCanWriteProject,
  prisma,
  type ProjectAccess,
} from "../../../../../packages/db/src/index";
import { ASSIGNABLE_PROJECT_MEMBER_ROLES, isAssignableProjectMemberRole } from "../../app/projects/[projectId]/members/project-member-model";

const PROJECT_MEMBER_MANAGER_ROLES = new Set(["owner", "maintainer"]);

type Authorize = (input: { userId: string; projectId: string }) => Promise<ProjectAccess>;

interface ProjectMemberRow {
  id: string;
  status: string;
  role: string;
  userId: string;
}

export interface ProjectMemberCommandDb {
  project: {
    findFirst(args: unknown): Promise<{ id: string; name: string; companyId: string | null; ownerUserId: string | null } | null>;
  };
  companyMember: {
    findFirst(args: unknown): Promise<{ id: string; role: string; status: string } | null>;
  };
  projectMember: {
    findFirst(args: unknown): Promise<ProjectMemberRow | null>;
    create(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
}

export interface ProjectMemberCandidateDb {
  project: ProjectMemberCommandDb["project"];
  companyMember: ProjectMemberCommandDb["companyMember"] & {
    findMany(args: unknown): Promise<Array<{ user: { id: string; name: string; email: string | null } }>>;
  };
  projectMember: ProjectMemberCommandDb["projectMember"] & {
    findMany(args: unknown): Promise<Array<{ userId: string }>>;
  };
}

function commandError(code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { code });
  return error;
}

/** Deterministic 32-char lowercase hex id: re-adding the same person reuses the
 *  same row instead of creating a second membership. */
export function projectMemberId(projectId: string, userId: string): string {
  return createHash("md5").update(`project-member:${projectId}:${userId}`).digest("hex");
}

async function assertManageAccess(input: { projectId: string; userId: string; authorize: Authorize }): Promise<ProjectAccess> {
  const access = await input.authorize({ userId: input.userId, projectId: input.projectId });
  if (!PROJECT_MEMBER_MANAGER_ROLES.has(access.role)) {
    throw commandError("authorization_denied", "Project member management denied");
  }
  return access;
}

async function loadCompanyProject(input: { projectId: string; db: ProjectMemberCommandDb }): Promise<{ id: string; name: string; companyId: string }> {
  const project = await input.db.project.findFirst({
    where: { id: input.projectId },
    select: { id: true, name: true, companyId: true, ownerUserId: true },
  });
  if (!project) throw commandError("not_found", "Project not found");
  if (!project.companyId) throw commandError("validation_failed", "Personal-space projects do not support project members");
  return { id: project.id, name: project.name, companyId: project.companyId };
}

export async function addProjectMember(input: {
  projectId: string;
  actorUserId: string;
  userId: string;
  role: string;
  db?: ProjectMemberCommandDb;
  authorize?: Authorize;
}): Promise<{ membershipId: string; userId: string; role: string }> {
  const db = input.db ?? (prisma as unknown as ProjectMemberCommandDb);
  const authorize = input.authorize ?? assertCanWriteProject;
  if (!isAssignableProjectMemberRole(input.role)) throw commandError("validation_failed", "Unsupported project member role");

  await assertManageAccess({ projectId: input.projectId, userId: input.actorUserId, authorize });
  const project = await loadCompanyProject({ projectId: input.projectId, db });

  const companyMember = await db.companyMember.findFirst({
    where: { companyId: project.companyId, userId: input.userId, status: "active" },
    select: { id: true, role: true, status: true },
  });
  if (!companyMember) throw commandError("validation_failed", "Target user is not an active company member");

  const existing = await db.projectMember.findFirst({
    where: { projectId: input.projectId, userId: input.userId },
    select: { id: true, status: true, role: true, userId: true },
  });
  if (existing?.status === "active") {
    return { membershipId: existing.id, userId: existing.userId, role: existing.role };
  }
  if (existing) {
    await db.projectMember.update({
      where: { id: existing.id },
      data: { role: input.role, status: "active" },
    });
    return { membershipId: existing.id, userId: input.userId, role: input.role };
  }

  const membershipId = projectMemberId(input.projectId, input.userId);
  await db.projectMember.create({
    data: {
      id: membershipId,
      projectId: input.projectId,
      userId: input.userId,
      role: input.role,
      status: "active",
    },
  });
  return { membershipId, userId: input.userId, role: input.role };
}

export async function removeProjectMember(input: {
  projectId: string;
  actorUserId: string;
  membershipId: string;
  db?: ProjectMemberCommandDb;
  authorize?: Authorize;
}): Promise<{ membershipId: string; userId: string }> {
  const db = input.db ?? (prisma as unknown as ProjectMemberCommandDb);
  const authorize = input.authorize ?? assertCanWriteProject;

  await assertManageAccess({ projectId: input.projectId, userId: input.actorUserId, authorize });
  const membership = await db.projectMember.findFirst({
    where: { id: input.membershipId, projectId: input.projectId },
    select: { id: true, status: true, role: true, userId: true },
  });
  if (!membership) throw commandError("not_found", "Project member not found");
  if (membership.role === "owner") throw commandError("validation_failed", "Project owner cannot be removed");
  if (membership.status === "active") {
    await db.projectMember.update({ where: { id: membership.id }, data: { status: "revoked" } });
  }
  return { membershipId: membership.id, userId: membership.userId };
}

export async function resolveProjectMemberManagementAccess(input: {
  projectId: string;
  userId: string;
  authorize?: Authorize;
}): Promise<{ canManage: boolean; role: string | null }> {
  const authorize = input.authorize ?? assertCanReadProject;
  try {
    const access = await authorize({ userId: input.userId, projectId: input.projectId });
    return { canManage: PROJECT_MEMBER_MANAGER_ROLES.has(access.role), role: access.role };
  } catch {
    return { canManage: false, role: null };
  }
}

export interface ProjectMemberCandidateTeam {
  teamId: string;
  teamPath: string;
}

export async function listProjectMemberCandidates(input: {
  projectId: string;
  actorUserId: string;
  query?: string;
  db?: ProjectMemberCandidateDb;
  authorize?: Authorize;
  /** Optional organisation lookup; when absent or failing, candidates still work with empty teams. */
  subjectTeams?: (input: { subjectId: string }) => Promise<ProjectMemberCandidateTeam[]>;
}): Promise<Array<{ id: string; name: string; email: string | null; teams: ProjectMemberCandidateTeam[] }>> {
  const db = input.db ?? (prisma as unknown as ProjectMemberCandidateDb);
  const authorize = input.authorize ?? assertCanWriteProject;
  await assertManageAccess({ projectId: input.projectId, userId: input.actorUserId, authorize });
  const project = await loadCompanyProject({ projectId: input.projectId, db });
  const active = await db.projectMember.findMany({
    where: { projectId: input.projectId, status: "active" },
    select: { userId: true },
  });
  const excludedUserIds = active.map((member) => member.userId);
  const query = input.query?.trim() ?? "";
  const members = await db.companyMember.findMany({
    where: {
      companyId: project.companyId,
      status: "active",
      ...(excludedUserIds.length > 0 ? { userId: { notIn: excludedUserIds } } : {}),
      ...(query
        ? { user: { OR: [{ name: { contains: query } }, { email: { contains: query } }] } }
        : {}),
    },
    select: { user: { select: { id: true, name: true, email: true } } },
    orderBy: { user: { name: "asc" } },
    take: 50,
  });
  // Team membership is optional and must never block member management.
  const rows = await Promise.all(members.map(async ({ user }) => {
    let teams: ProjectMemberCandidateTeam[] = [];
    if (input.subjectTeams) {
      try {
        teams = await input.subjectTeams({ subjectId: user.id });
      } catch {
        teams = [];
      }
    }
    return { id: user.id, name: user.name, email: user.email, teams };
  }));
  return rows;
}

export const PROJECT_MEMBER_GRANTABLE_ROLES = ASSIGNABLE_PROJECT_MEMBER_ROLES;

/**
 * Default organisation lookup for the candidate list. Paths are rebuilt from the
 * materialised team path so the picker can group by "研发中心 / 前端组".
 */
export async function loadCandidateTeamPaths(db: {
  spaceTeamMembership: { findMany: (args: unknown) => Promise<Array<{ teamId: string }>> };
  spaceTeam: { findMany: (args: unknown) => Promise<Array<{ id: string; name: string; path: string }>> };
}, input: { spaceId: string }) {
  return async ({ subjectId }: { subjectId: string }): Promise<ProjectMemberCandidateTeam[]> => {
    const key = createHash("md5").update(`humanthread.smart-team.human\0${subjectId}`).digest("hex");
    const memberships = await db.spaceTeamMembership.findMany({ where: { spaceId: input.spaceId, subjectType: "human", subjectKey: key }, select: { teamId: true } });
    if (!memberships.length) return [];
    const teams = await db.spaceTeam.findMany({ where: { spaceId: input.spaceId, id: { in: memberships.map((row) => row.teamId) } }, select: { id: true, name: true, path: true } });
    const byId = new Map(teams.map((team) => [team.id, team]));
    return memberships.flatMap(({ teamId }) => {
      const team = byId.get(teamId);
      if (!team) return [];
      const names = team.path.split("/").filter(Boolean).flatMap((id) => {
        const node = byId.get(id);
        return node ? [node.name] : [];
      });
      return [{ teamId: team.id, teamPath: names.length ? names.join(" / ") : team.name }];
    });
  };
}
