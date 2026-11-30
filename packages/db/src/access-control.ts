import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "./prisma";
import {
  assertCanReadSpace,
  assertCanWriteSpace,
  assertValidSpaceOwner,
  type SpaceAccess,
  type SpaceRow,
} from "./spaces";
import { effectiveDocumentPermission, permissionRank, type DocumentPermission } from "./document-permissions";

type ProjectRow = {
  id: string;
  visibility: string;
  spaceId: string | null;
  ownerType: string;
  companyId: string | null;
  ownerUserId: string | null;
  space: SpaceRow | null;
};

type RoleRow = {
  role: string;
  status: string;
};

type AccessControlDb = {
  project: {
    findUnique(input: unknown): Promise<ProjectRow | null>;
    findMany(input: unknown): Promise<unknown[]>;
  };
  projectMember: {
    findFirst(input: unknown): Promise<RoleRow | null>;
  };
  companyMember: {
    findFirst(input: unknown): Promise<RoleRow | null>;
  };
};

type ProjectListDb = {
  project: {
    findMany(input: unknown): Promise<unknown[]>;
  };
};

const COMPANY_ADMIN_ROLES = new Set(["owner", "admin"]);
const PROJECT_WRITE_ROLES = new Set(["owner", "maintainer", "contributor"]);

export interface ProjectAccess {
  projectId: string;
  role: string;
}

export interface DocumentAccess {
  documentId: string;
  role: string;
}

type DocumentAccessDb = {
  document: {
    findUnique(input: unknown): Promise<{
      id: string;
      spaceId: string | null;
      projectId: string | null;
      directoryId?: string | null;
      project?: { id: string; spaceId: string | null } | null;
    } | null>;
  };
  documentPermission?: { findMany(input: unknown): Promise<Array<{ permission: string; userDigest: string; revokedAt: Date | null }>> };
  documentDirectory?: { findUnique(input: unknown): Promise<{ id: string; parentId: string | null; spaceId: string } | null> };
};

type DocumentAccessDependencies = {
  assertCanReadSpace: typeof assertCanReadSpace;
  assertCanWriteSpace: typeof assertCanWriteSpace;
  assertCanReadProject: typeof assertCanReadProject;
  assertCanWriteProject: typeof assertCanWriteProject;
};

type BulkDocumentAccessDb = {
  project: {
    findMany(input: unknown): Promise<Array<{ id: string }>>;
  };
  documentPermission?: {
    findMany(input: unknown): Promise<Array<{
      permission: string;
      documentDigest: string | null;
      directoryDigest: string | null;
    }>>;
  };
  documentDirectory?: {
    findMany(input: unknown): Promise<Array<{ id: string; parentId: string | null }>>;
  };
};

/** Resolves read access for many documents at once.
 *
 * `assertCanReadDocument` costs three or more queries per document (target
 * lookup, project/space role, grant lookup, plus one query per ancestor
 * directory). A space with a few hundred documents therefore issued roughly a
 * thousand queries every time the document tree rendered. This helper keeps the
 * same rule — a document is readable when the containing project/space is
 * readable, or when the user holds any non-revoked grant on the document or one
 * of its ancestor folders — but resolves it with four queries total.
 */
export async function listReadableDocumentIds(input: {
  userId: string;
  spaceId: string;
  documents: ReadonlyArray<{ id: string; projectId: string | null; directoryId?: string | null }>;
  /** Values the caller already loaded for this space. Supplying them removes
      three redundant queries when the tree has just fetched the same rows. */
  spaceAccess?: SpaceAccess | null;
  readableProjectIds?: readonly string[];
  directories?: ReadonlyArray<{ id: string; parentId: string | null }>;
  db?: BulkDocumentAccessDb;
  dependencies?: Partial<DocumentAccessDependencies>;
}): Promise<Set<string>> {
  if (input.documents.length === 0) return new Set();

  const dependencies = {
    assertCanReadSpace,
    ...input.dependencies,
  };
  const db = input.db ?? (prisma as unknown as BulkDocumentAccessDb);
  const userDigest = createMd5(input.userId);
  const spaceDigest = createMd5(input.spaceId);

  const needsDirectories = input.directories === undefined
    && input.documents.some((document) => document.directoryId);
  const [spaceAccess, readableProjects, grants, directories] = await Promise.all([
    input.spaceAccess !== undefined
      ? Promise.resolve(input.spaceAccess)
      : dependencies.assertCanReadSpace({ userId: input.userId, spaceId: input.spaceId })
        .catch(() => null),
    input.readableProjectIds !== undefined
      ? Promise.resolve(input.readableProjectIds.map((id) => ({ id })))
      : db.project.findMany({
          where: {
            AND: [{ spaceId: input.spaceId }, buildAccessibleProjectWhere({ userId: input.userId })],
          },
          select: { id: true },
        }),
    db.documentPermission?.findMany({
      where: { spaceDigest, userDigest, revokedAt: null },
      select: { permission: true, documentDigest: true, directoryDigest: true },
    }) ?? Promise.resolve([]),
    needsDirectories
      ? db.documentDirectory?.findMany({
          where: { spaceId: input.spaceId },
          select: { id: true, parentId: true },
        }) ?? Promise.resolve([])
      : Promise.resolve(input.directories ?? []),
  ]);

  const readableProjectIds = new Set(readableProjects.map((project) => project.id));
  const parentByDirectoryId = new Map(directories.map((directory) => [directory.id, directory.parentId]));
  const grantedDigests = new Set<string>();
  for (const grant of grants) {
    if (!isPermissionValue(grant.permission)) continue;
    if (grant.documentDigest) grantedDigests.add(grant.documentDigest);
    if (grant.directoryDigest) grantedDigests.add(grant.directoryDigest);
  }

  const readable = new Set<string>();
  for (const document of input.documents) {
    const baseAccess = document.projectId
      ? readableProjectIds.has(document.projectId)
      : Boolean(spaceAccess);
    if (baseAccess) {
      readable.add(document.id);
      continue;
    }
    if (grantedDigests.size === 0) continue;
    if (grantedDigests.has(createMd5(document.id))) {
      readable.add(document.id);
      continue;
    }
    let directoryId = document.directoryId ?? null;
    while (directoryId) {
      if (grantedDigests.has(createMd5(directoryId))) {
        readable.add(document.id);
        break;
      }
      directoryId = parentByDirectoryId.get(directoryId) ?? null;
    }
  }

  return readable;
}

export function buildAccessibleProjectWhere(input: {
  userId: string;
  companyId?: string;
  ownerType?: "company" | "personal";
}): Prisma.ProjectWhereInput {
  const accessWhere: Prisma.ProjectWhereInput = {
    OR: [
      {
        space: {
          type: "personal",
          status: "active",
          ownerUserId: input.userId,
        },
      },
      {
        AND: [
          {
            space: {
              type: "personal",
              status: "active",
            },
          },
          {
            members: {
              some: {
                userId: input.userId,
                status: "active",
              },
            },
          },
        ],
      },
      {
        space: {
          type: "company",
          status: "active",
          company: {
            members: {
              some: {
                userId: input.userId,
                status: "active",
                role: {
                  in: ["owner", "admin"],
                },
              },
            },
          },
        },
      },
      {
        AND: [
          {
            space: {
              type: "company",
              status: "active",
              company: {
                members: {
                  some: {
                    userId: input.userId,
                    status: "active",
                    role: {
                      in: ["member", "viewer"],
                    },
                  },
                },
              },
            },
          },
          {
            members: {
              some: {
                userId: input.userId,
                status: "active",
              },
            },
          },
        ],
      },
      {
        space: {
          type: "company",
          status: "active",
          company: {
            members: {
              some: {
                userId: input.userId,
                status: "active",
                role: "viewer",
              },
            },
          },
        },
        visibility: "space",
      },
      {
        spaceId: null,
        ownerType: "personal",
        ownerUserId: input.userId,
      },
      {
        spaceId: null,
        members: {
          some: {
            userId: input.userId,
            status: "active",
          },
        },
      },
      {
        spaceId: null,
        company: {
          members: {
            some: {
              userId: input.userId,
              status: "active",
              role: {
                in: ["owner", "admin"],
              },
            },
          },
        },
      },
    ],
  };
  const filters: Prisma.ProjectWhereInput[] = [];

  if (input.companyId) {
    filters.push({
      OR: [
        { space: { companyId: input.companyId } },
        { spaceId: null, companyId: input.companyId },
      ],
    });
  }

  if (input.ownerType === "personal") {
    filters.push({
      OR: [
        { space: { type: "personal" } },
        { spaceId: null, ownerType: "personal" },
      ],
    });
  } else if (input.ownerType === "company") {
    filters.push({
      OR: [
        { space: { type: "company" } },
        { spaceId: null, ownerType: "company" },
      ],
    });
  }

  return filters.length > 0
    ? {
        AND: [...filters, accessWhere],
      }
    : accessWhere;
}

function resolveAccessControlDb(db?: Partial<AccessControlDb>): AccessControlDb {
  return (db ?? prisma) as AccessControlDb;
}

function resolveProjectListDb(db?: ProjectListDb): ProjectListDb {
  return (db ?? prisma) as ProjectListDb;
}

export async function assertCanReadProject(input: {
  userId: string;
  projectId: string;
  db?: Partial<AccessControlDb>;
}): Promise<ProjectAccess> {
  const db = resolveAccessControlDb(input.db);
  const project = await db.project.findUnique({
    where: {
      id: input.projectId,
    },
    select: {
      id: true,
      visibility: true,
      spaceId: true,
      ownerType: true,
      companyId: true,
      ownerUserId: true,
      space: {
        select: {
          id: true,
          type: true,
          ownerUserId: true,
          companyId: true,
          name: true,
          status: true,
        },
      },
    },
  });

  if (!project) {
    throw new Error("Project not found");
  }

  if (project.spaceId) {
    if (!project.space || project.space.id !== project.spaceId) {
      throw new Error("Invalid project space");
    }

    assertValidSpaceOwner(project.space);

    if (project.space.status !== "active") {
      throw new Error("Project access denied");
    }

    if (project.space.type === "personal") {
      if (project.space.ownerUserId === input.userId) {
        return {
          projectId: project.id,
          role: "owner",
        };
      }

      const projectMembership = await db.projectMember.findFirst({
        where: {
          projectId: project.id,
          userId: input.userId,
          status: "active",
        },
        select: {
          role: true,
          status: true,
        },
      });

      if (!projectMembership) {
        throw new Error("Project access denied");
      }

      return {
        projectId: project.id,
        role: projectMembership.role,
      };
    }

    const companyMembership = await db.companyMember.findFirst({
      where: {
        companyId: project.space.companyId,
        userId: input.userId,
        status: "active",
      },
      select: {
        role: true,
        status: true,
      },
    });

    if (!companyMembership || companyMembership.status !== "active") {
      throw new Error("Project access denied");
    }

    if (COMPANY_ADMIN_ROLES.has(companyMembership.role)) {
      return {
        projectId: project.id,
        role: "maintainer",
      };
    }

    const projectMembership = await db.projectMember.findFirst({
      where: {
        projectId: project.id,
        userId: input.userId,
        status: "active",
      },
      select: {
        role: true,
        status: true,
      },
    });

    if (companyMembership.role === "viewer") {
      if (!projectMembership && project.visibility !== "space") {
        throw new Error("Project access denied");
      }

      return {
        projectId: project.id,
        role: "viewer",
      };
    }

    if (companyMembership.role === "member" && projectMembership) {
      return {
        projectId: project.id,
        role: projectMembership.role,
      };
    }

    throw new Error("Project access denied");
  }

  if (project.ownerType === "personal" && project.ownerUserId === input.userId) {
    return {
      projectId: project.id,
      role: "owner",
    };
  }

  const projectMembership = await db.projectMember.findFirst({
    where: {
      projectId: project.id,
      userId: input.userId,
      status: "active",
    },
    select: {
      role: true,
      status: true,
    },
  });

  if (projectMembership) {
    return {
      projectId: project.id,
      role: projectMembership.role,
    };
  }

  if (project.companyId) {
    const companyMembership = await db.companyMember.findFirst({
      where: {
        companyId: project.companyId,
        userId: input.userId,
        status: "active",
      },
      select: {
        role: true,
        status: true,
      },
    });

    if (companyMembership && COMPANY_ADMIN_ROLES.has(companyMembership.role)) {
      return {
        projectId: project.id,
        role: "maintainer",
      };
    }
  }

  throw new Error("Project access denied");
}

type BulkProjectAccessDb = {
  project: { findMany(input: unknown): Promise<ProjectRow[]> };
  projectMember: { findMany(input: unknown): Promise<Array<RoleRow & { projectId: string }>> };
  companyMember: { findMany(input: unknown): Promise<Array<RoleRow & { companyId: string }>> };
};

/** 三次集合查询后复用原鉴权规则；循环内仅访问内存，不产生逐项目数据库查询。 */
export async function listWritableProjectAccess(input: {
  userId: string;
  projectIds: readonly string[];
  db?: BulkProjectAccessDb;
}): Promise<Map<string, ProjectAccess>> {
  const result = new Map<string, ProjectAccess>();
  const projectIds = [...new Set(input.projectIds)];
  if (projectIds.length === 0) return result;
  const db = input.db ?? (prisma as unknown as BulkProjectAccessDb);
  const projects = await db.project.findMany({
    where: { id: { in: projectIds } },
    select: {
      id: true, visibility: true, spaceId: true, ownerType: true,
      companyId: true, ownerUserId: true,
      space: { select: { id: true, type: true, ownerUserId: true, companyId: true, name: true, status: true } },
    },
  });
  const companyIds = [...new Set(projects.flatMap((project) =>
    [project.companyId, project.space?.companyId].filter((id): id is string => Boolean(id))))];
  const [projectMemberships, companyMemberships] = await Promise.all([
    db.projectMember.findMany({
      where: { projectId: { in: projectIds }, userId: input.userId, status: "active" },
      select: { projectId: true, role: true, status: true },
    }),
    db.companyMember.findMany({
      where: { companyId: { in: companyIds }, userId: input.userId, status: "active" },
      select: { companyId: true, role: true, status: true },
    }),
  ]);
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const projectMemberById = new Map(projectMemberships.map((member) => [member.projectId, member]));
  const companyMemberById = new Map(companyMemberships.map((member) => [member.companyId, member]));
  // 适配现有单项目鉴权的数据接口，避免复制并逐渐偏离个人/公司/旧项目权限语义。
  const cachedDb: AccessControlDb = {
    project: {
      findUnique: async (query) => projectById.get((query as { where: { id: string } }).where.id) ?? null,
      findMany: async () => projects,
    },
    projectMember: { findFirst: async (query) => projectMemberById.get((query as { where: { projectId: string } }).where.projectId) ?? null },
    companyMember: { findFirst: async (query) => companyMemberById.get((query as { where: { companyId: string } }).where.companyId) ?? null },
  };
  const deniedMessages = new Set([
    "Project not found", "Invalid project space", "Invalid space ownership",
    "Project access denied", "Project write access denied",
  ]);
  for (const projectId of projectIds) {
    try {
      result.set(projectId, await assertCanWriteProject({ userId: input.userId, projectId, db: cachedDb }));
    } catch (error) {
      if (!(error instanceof Error) || !deniedMessages.has(error.message)) throw error;
    }
  }
  return result;
}

export async function assertCanWriteProject(input: {
  userId: string;
  projectId: string;
  db?: Partial<AccessControlDb>;
}): Promise<ProjectAccess> {
  const access = await assertCanReadProject(input);

  if (!PROJECT_WRITE_ROLES.has(access.role)) {
    throw new Error("Project write access denied");
  }

  return access;
}

async function resolveDocumentTarget(input: {
  documentId: string;
  db?: DocumentAccessDb;
}) {
  const db = input.db ?? (prisma as unknown as DocumentAccessDb);
  const document = await db.document.findUnique({
    where: { id: input.documentId },
    select: {
      id: true,
      spaceId: true,
      projectId: true,
      directoryId: true,
      project: {
        select: { id: true, spaceId: true },
      },
    },
  });

  if (!document) {
    throw new Error("Document not found");
  }

  if (!document.spaceId) {
    throw new Error("Document has no space");
  }

  if (document.projectId) {
    if (!document.project || document.project.spaceId !== document.spaceId) {
      throw new Error("Document project belongs to another space");
    }
  }

  return {
    ...document,
    spaceId: document.spaceId,
  } as typeof document & { spaceId: string };
}

async function applyDocumentGrant(input: { userId: string; document: { id: string; spaceId: string; projectId: string | null; directoryId?: string | null }; base: DocumentPermission; db: DocumentAccessDb }) {
  const db = input.db;
  if (!db.documentPermission) return { permission: input.base, hasGrant: false };
  const userDigest = createMd5(input.userId);
  const targetDigests = [createMd5(input.document.id)];
  if (input.document.directoryId && db.documentDirectory) {
    let current: { id: string; parentId: string | null; spaceId: string } | null = await db.documentDirectory.findUnique({ where: { id: input.document.directoryId }, select: { id: true, parentId: true, spaceId: true } });
    while (current) {
      targetDigests.push(createMd5(current.id));
      current = current.parentId ? await db.documentDirectory.findUnique({ where: { id: current.parentId }, select: { id: true, parentId: true, spaceId: true } }) : null;
    }
  }
  const grants = await db.documentPermission.findMany({ where: { spaceDigest: createMd5(input.document.spaceId), userDigest, revokedAt: null, OR: [{ documentDigest: { in: targetDigests } }, { directoryDigest: { in: targetDigests } }] } });
  const relevant = grants.filter((grant) => grant.permission && isPermissionValue(grant.permission));
  return { permission: effectiveDocumentPermission({ base: input.base, inherited: relevant.map((grant) => grant.permission as DocumentPermission) }), hasGrant: relevant.length > 0 };
}

function createMd5(value: string) {
  return createHash("md5").update(value).digest("hex");
}

function isPermissionValue(value: string): value is DocumentPermission {
  return value === "read" || value === "edit" || value === "manage";
}

export async function assertCanReadDocument(input: {
  userId: string;
  documentId: string;
  db?: DocumentAccessDb;
  dependencies?: Partial<DocumentAccessDependencies>;
}): Promise<DocumentAccess> {
  const dependencies = {
    assertCanReadSpace,
    assertCanWriteSpace,
    assertCanReadProject,
    assertCanWriteProject,
    ...input.dependencies,
  };
  const document = await resolveDocumentTarget(input);
  const db = (input.db ?? prisma) as DocumentAccessDb;
  // A document or one of its parent folders may grant access even when the
  // user is not a member of the containing project. Check that grant first.
  const access = document.projectId
    ? await dependencies.assertCanReadProject({ userId: input.userId, projectId: document.projectId }).catch(() => null)
    : await dependencies.assertCanReadSpace({ userId: input.userId, spaceId: document.spaceId }).catch(() => null);
  const grant = await applyDocumentGrant({ userId: input.userId, document, base: access ? (access.role === "viewer" ? "read" : "edit") : "read", db });
  if (!access && !grant.hasGrant) throw new Error("Document access denied");
  if (!access) return { documentId: document.id, role: grant.permission === "read" ? "viewer" : "maintainer" };

  return { documentId: document.id, role: access.role };
}

export async function assertCanWriteDocument(input: {
  userId: string;
  documentId: string;
  db?: DocumentAccessDb;
  dependencies?: Partial<DocumentAccessDependencies>;
}): Promise<DocumentAccess> {
  const dependencies = {
    assertCanReadSpace,
    assertCanWriteSpace,
    assertCanReadProject,
    assertCanWriteProject,
    ...input.dependencies,
  };
  const document = await resolveDocumentTarget(input);
  const db = (input.db ?? prisma) as DocumentAccessDb;
  const access = document.projectId
    ? await dependencies.assertCanWriteProject({ userId: input.userId, projectId: document.projectId }).catch(() => null)
    : await dependencies.assertCanWriteSpace({ userId: input.userId, spaceId: document.spaceId }).catch(() => null);
  const grant = await applyDocumentGrant({ userId: input.userId, document, base: access ? (access.role === "viewer" ? "read" : "edit") : "read", db });
  if (!access && grant.permission === "read") throw new Error("Document write access denied");
  if (!access) return { documentId: document.id, role: grant.permission === "manage" ? "owner" : "maintainer" };

  const permission = await applyDocumentGrant({ userId: input.userId, document, base: access.role === "viewer" ? "read" : "edit", db });
  if (permission.permission === "read") throw new Error("Document write access denied");
  return { documentId: document.id, role: access.role };
}

export async function listAccessibleProjects(input: {
  userId: string;
  companyId?: string;
  db?: ProjectListDb;
}): Promise<unknown[]> {
  const db = resolveProjectListDb(input.db);
  const where = buildAccessibleProjectWhere(input);

  return db.project.findMany({
    where,
    orderBy: [
      {
        updatedAt: "desc",
      },
      {
        name: "asc",
      },
    ],
  });
}
