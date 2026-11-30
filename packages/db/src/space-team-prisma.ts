import type { PrismaClient } from "@prisma/client";
import type { SpaceTeamRecord } from "./space-team-tree";
import type { SpaceTeamMembershipRecord, SpaceTeamMembershipStore } from "./space-team-membership";
import type { SpaceTeamStore } from "./space-team-tree";
import type { SpaceTeamSubjectType } from "./space-team";

/**
 * Prisma adapters for the space-team services. The rules stay in
 * space-team*.ts; only this file knows the table shape.
 */

const teamSelect = {
  id: true,
  spaceId: true,
  parentId: true,
  name: true,
  path: true,
  depth: true,
  status: true,
} as const;

const membershipSelect = {
  id: true,
  spaceId: true,
  teamId: true,
  subjectType: true,
  subjectKey: true,
  subjectId: true,
  role: true,
  status: true,
} as const;

type TeamRow = { id: string; spaceId: string; parentId: string | null; name: string; path: string; depth: number; status: string };

export function prismaSpaceTeamStore(db: PrismaClient): SpaceTeamStore {
  return {
    async listBySpace(spaceId) {
      const rows = await db.spaceTeam.findMany({ where: { spaceId }, select: teamSelect });
      return rows.map((row) => ({ ...row })) as SpaceTeamRecord[];
    },
    async findById(spaceId, id) {
      const row = await db.spaceTeam.findFirst({ where: { spaceId, id }, select: teamSelect });
      return row ? ({ ...row } as SpaceTeamRecord) : null;
    },
    async findByParentAndName(spaceId, parentId, name) {
      const row = await db.spaceTeam.findFirst({ where: { spaceId, parentId, name }, select: teamSelect });
      return row ? ({ ...row } as SpaceTeamRecord) : null;
    },
    async insert(row) {
      await db.spaceTeam.create({ data: row });
    },
    async updateSubtreePathPrefix(input) {
      // Rewrite every descendant with one prefix swap so the subtree cannot
      // drift from its parent while individual rows are updated.
      const rows = await db.spaceTeam.findMany({
        where: { spaceId: input.spaceId, path: { startsWith: input.fromPrefix } },
        select: { id: true, path: true },
      });
      for (const row of rows) {
        const nextPath = input.toPrefix + row.path.slice(input.fromPrefix.length);
        const depth = nextPath.split("/").filter(Boolean).length - 1;
        await db.spaceTeam.update({ where: { id: row.id }, data: { path: nextPath, depth } });
      }
    },
    async updateParent(input) {
      const depth = input.path.split("/").filter(Boolean).length - 1;
      await db.spaceTeam.update({
        where: { id: input.id },
        data: { parentId: input.parentId, path: input.path, depth },
      });
    },
  };
}

export function prismaSpaceTeamMembershipStore(db: PrismaClient): SpaceTeamMembershipStore {
  return {
    async listByTeam(spaceId, teamId) {
      const rows = await db.spaceTeamMembership.findMany({ where: { spaceId, teamId }, select: membershipSelect });
      return rows as SpaceTeamMembershipRecord[];
    },
    async listBySubject(spaceId, subjectType, subjectKey) {
      const rows = await db.spaceTeamMembership.findMany({
        where: { spaceId, subjectType, subjectKey },
        select: membershipSelect,
      });
      return rows as SpaceTeamMembershipRecord[];
    },
    async listBySpace(spaceId) {
      const rows = await db.spaceTeamMembership.findMany({ where: { spaceId }, select: membershipSelect });
      return rows as SpaceTeamMembershipRecord[];
    },
    async assertTeamInSpace(input) {
      const found = await db.spaceTeam.findFirst({
        where: { spaceId: input.spaceId, id: input.teamId },
        select: { id: true },
      });
      return Boolean(found);
    },
    async insert(row) {
      await db.spaceTeamMembership.create({
        data: { ...row, subjectType: row.subjectType, subjectKey: row.subjectKey },
      });
    },
    async remove(input) {
      const result = await db.spaceTeamMembership.deleteMany({
        where: { spaceId: input.spaceId, id: input.id, teamId: input.teamId },
      });
      return result.count > 0;
    },
  };
}

/** Subjects of one space with their display names, for the organisation view. */
export async function loadSpaceSubjects(
  db: PrismaClient,
  input: { spaceId: string; companyId: string | null; ownerUserId: string | null },
): Promise<{ humans: Array<{ id: string; name: string }>; agents: Array<{ id: string; name: string }> }> {
  const [humans, agents] = await Promise.all([
    input.companyId
      ? db.companyMember.findMany({
          where: { companyId: input.companyId, status: "active", user: { status: "active" } },
          select: { user: { select: { id: true, name: true } } },
          orderBy: { userId: "asc" },
        })
      : Promise.resolve([]),
    db.agentProfile.findMany({
      where: { spaceId: input.spaceId, status: "active" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const people = new Map<string, { id: string; name: string }>();
  for (const row of humans) people.set(row.user.id, { id: row.user.id, name: row.user.name });
  if (input.ownerUserId) {
    const owner = await db.user.findUnique({ where: { id: input.ownerUserId }, select: { id: true, name: true, status: true } });
    if (owner?.status === "active") people.set(owner.id, { id: owner.id, name: owner.name });
  }
  return { humans: [...people.values()], agents: agents.map((row) => ({ id: row.id, name: row.name })) };
}

export type { SpaceTeamSubjectType };
