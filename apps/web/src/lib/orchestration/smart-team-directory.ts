import { prisma, smartTeamIdentityDigest } from "@humanthread/db";

export interface AccessibleSmartTeamRole {
  key: string;
  name: string;
  kind: "human" | "agent";
  duties: string[];
}

export interface AccessibleSmartTeamEntry {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  publishedVersion: number;
  revision: number;
  roles?: AccessibleSmartTeamRole[];
}

/**
 * First-level Team menu needs every team the user can already open, without a
 * project hop. Definitions are stored under a per-project digest, so the search
 * is scoped to the digests of the projects this user can read. Access is still
 * decided by the project permission check, never by the presence of a row.
 */
export async function listAccessibleSmartTeams(input: {
  projects: readonly { id: string; name: string }[];
  db?: { smartTeamDefinitionRecord: { findMany: typeof prisma.smartTeamDefinitionRecord.findMany } };
}): Promise<AccessibleSmartTeamEntry[]> {
  const db = input.db ?? prisma;
  if (!input.projects.length) return [];
  const digestToProject = new Map(input.projects.map((project) => [smartTeamIdentityDigest("project", project.id), project]));
  const rows = await db.smartTeamDefinitionRecord.findMany({
    where: { projectDigest: { in: [...digestToProject.keys()] } },
    select: { id: true, projectDigest: true, draft: true, draftRevision: true, publishedVersion: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  const entries: AccessibleSmartTeamEntry[] = [];
  for (const row of rows) {
    if (!row.projectDigest) continue;
    const project = digestToProject.get(row.projectDigest);
    if (!project) continue;
    const draft = row.draft as { name?: unknown; definition?: { roles?: unknown; steps?: unknown } } | null;
    const name = typeof draft?.name === "string" && draft.name.trim() ? draft.name.trim() : null;
    // A row without a readable name is not usable as a navigation target.
    if (!name) continue;
    const roles = Array.isArray(draft?.definition?.roles) ? draft.definition.roles : [];
    const steps = Array.isArray(draft?.definition?.steps) ? draft.definition.steps : [];
    const parsedRoles = roles.flatMap((role): AccessibleSmartTeamRole[] => {
      const record = role as { key?: unknown; name?: unknown; kind?: unknown };
      if (typeof record.key !== "string" || typeof record.name !== "string") return [];
      if (record.kind !== "human" && record.kind !== "agent") return [];
      const duties = steps.flatMap((step) => {
        const item = step as { roleKey?: unknown; name?: unknown };
        return item.roleKey === record.key && typeof item.name === "string" ? [item.name] : [];
      });
      return [{ key: record.key, name: record.name, kind: record.kind, duties }];
    });
    entries.push({
      id: row.id,
      name,
      projectId: project.id,
      projectName: project.name,
      publishedVersion: row.publishedVersion,
      revision: row.draftRevision,
      ...(parsedRoles.length ? { roles: parsedRoles } : {}),
    });
  }
  return entries;
}
