import type { Prisma } from "@prisma/client";
import { buildAccessibleProjectWhere, prisma } from "../../../../../packages/db/src/index";

export interface ProjectMemberView {
  project: {
    id: string;
    name: string;
    companyId: string | null;
    ownerType: "company" | "personal" | null;
  };
  members: Array<{
    id: string;
    role: string;
    joinedAt: Date;
    user: { id: string; name: string; email: string | null; lastSeenAt: Date | null };
  }>;
}

export interface SpaceProjectMember {
  userId: string;
  name: string;
  role: string;
}

export interface SpaceProjectMembers {
  id: string;
  name: string;
  members: SpaceProjectMember[];
}

/** A space aggregates several projects, and each project keeps its own member
 *  list. This read model exposes that per-project membership so the team view
 *  never treats space membership as project membership. */
export async function listSpaceProjectMembers(input: {
  userId: string;
  companyId?: string;
  ownerType?: "company" | "personal";
  db?: { project: { findMany: typeof prisma.project.findMany } };
}): Promise<SpaceProjectMembers[]> {
  const db = input.db ?? prisma;
  const where = buildAccessibleProjectWhere({ userId: input.userId }) as Prisma.ProjectWhereInput;
  const spaceWhere: Prisma.ProjectWhereInput = {
    ...(input.companyId ? { companyId: input.companyId } : {}),
    ...(input.ownerType
      ? { ownerType: input.ownerType }
      : input.companyId
        ? { ownerType: "company" }
        : {}),
  };
  const rows = await db.project.findMany({
    where: Object.keys(spaceWhere).length > 0 ? { AND: [where, spaceWhere] } : where,
    orderBy: [{ updatedAt: "desc" }, { name: "asc" }],
    select: {
      id: true,
      name: true,
      companyId: true,
      ownerType: true,
      members: {
        where: { status: "active" },
        orderBy: [{ role: "asc" }, { createdAt: "asc" }],
        select: {
          role: true,
          user: { select: { id: true, name: true } },
        },
      },
    },
  });
  return rows.map((project) => ({
    id: project.id,
    name: project.name,
    members: project.members.map((member) => ({
      userId: member.user.id,
      name: member.user.name,
      role: member.role,
    })),
  }));
}

export async function getProjectMemberView(input: {
  projectId: string;
  userId: string;
  db?: { project: { findFirst: typeof prisma.project.findFirst } };
}): Promise<ProjectMemberView | null> {
  const db = input.db ?? prisma;
  const project = await db.project.findFirst({
    where: {
      id: input.projectId,
      AND: [buildAccessibleProjectWhere({ userId: input.userId }) as Prisma.ProjectWhereInput],
    },
    select: {
      id: true,
      name: true,
      companyId: true,
      ownerType: true,
      members: {
        where: { status: "active" },
        orderBy: [{ role: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          role: true,
          status: true,
          createdAt: true,
          user: { select: { id: true, name: true, email: true, lastSeenAt: true } },
        },
      },
    },
  });
  if (!project) return null;
  return {
    project: {
      id: project.id,
      name: project.name,
      companyId: project.companyId ?? null,
      ownerType: project.ownerType === "company" || project.ownerType === "personal" ? project.ownerType : null,
    },
    members: project.members.map((member) => ({
      id: member.id,
      role: member.role,
      joinedAt: member.createdAt,
      user: member.user,
    })),
  };
}
