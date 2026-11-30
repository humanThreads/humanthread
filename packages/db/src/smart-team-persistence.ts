import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  readSmartTeamDraftDefinition,
  type SmartTeamDefinition,
  type SmartTeamDraft,
  type SmartTeamRepository,
} from "@humanthread/orchestration-core";

const definitionSelect = { id: true, draftRevision: true, publishedVersion: true, draft: true } as const;
const digestPattern = /^[a-f0-9]{32}$/;
type SmartTeamIdentityKind = "project" | "definition" | "version" | "human" | "agent" | "run" | "task";

export function smartTeamIdentityDigest(kind: SmartTeamIdentityKind, identifier: string): string {
  return createHash("md5").update(`humanthread.smart-team.${kind}\0${identifier}`).digest("hex");
}

function decode(row: { id: string; draftRevision: number; publishedVersion: number; draft: unknown }): SmartTeamDraft {
  return {
    id: row.id,
    revision: row.draftRevision,
    publishedVersion: row.publishedVersion,
    definition: readSmartTeamDraftDefinition(row.draft),
  };
}

function encode(definition: Parameters<SmartTeamRepository["publish"]>[2]["definition"]): Prisma.InputJsonObject {
  return {
    name: definition.name,
    roles: definition.roles.map(({ key, name, kind, memberIds }) => ({ key, name, kind, memberIds })),
    steps: definition.steps.map(({ key, name, kind, roleKey, finalAcceptance, dependsOn, inputs, outputs }) => ({
      key, name, kind, ...(roleKey && { roleKey }), ...(finalAcceptance && { finalAcceptance }), dependsOn, inputs, outputs,
    })),
  };
}

/** Authorization remains in the service. Every query also binds the project to the requested team. */
export function smartTeamPersistence(db: PrismaClient) {
  const projectScope = (projectId: string) => ({ projectDigest: smartTeamIdentityDigest("project", projectId) });
  const teamScope = (projectId: string, teamId: string) => ({ ...projectScope(projectId), id: teamId });
  return {
    async list(projectId: string): Promise<SmartTeamDraft[]> {
      const rows = await db.smartTeamDefinitionRecord.findMany({
        where: projectScope(projectId), select: definitionSelect, orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      return rows.map(decode);
    },
    async find(projectId: string, teamId: string): Promise<SmartTeamDraft | null> {
      if (!digestPattern.test(teamId)) return null;
      const row = await db.smartTeamDefinitionRecord.findFirst({ where: teamScope(projectId, teamId), select: definitionSelect });
      return row ? decode(row) : null;
    },
    async create(projectId: string, definition: SmartTeamDefinition): Promise<SmartTeamDraft> {
      const row = await db.smartTeamDefinitionRecord.create({
        data: { id: smartTeamIdentityDigest("definition", randomUUID()), ...projectScope(projectId), draft: encode(definition) },
        select: definitionSelect,
      });
      return decode(row);
    },
    async save(projectId: string, teamId: string, expectedRevision: number, definition: SmartTeamDefinition): Promise<SmartTeamDraft | null> {
      if (!digestPattern.test(teamId)) return null;
      const where = teamScope(projectId, teamId);
      return db.$transaction(async (tx) => {
        const change = await tx.smartTeamDefinitionRecord.updateMany({ where: { ...where, draftRevision: expectedRevision },
          data: { draft: encode(definition), draftRevision: { increment: 1 } } });
        if (change.count !== 1) return null;
        const row = await tx.smartTeamDefinitionRecord.findFirst({ where, select: definitionSelect });
        if (!row) throw new Error("Updated smart-team draft could not be read");
        return decode(row);
      });
    },
    async delete(projectId: string, teamId: string): Promise<"deleted" | "not_found" | "has_runs"> {
      if (!digestPattern.test(teamId)) return "not_found";
      return db.$transaction(async (tx) => {
        const runs = await tx.smartTeamRunRecord.count({ where: { definitionId: teamId } });
        if (runs > 0) return "has_runs" as const;
        await tx.smartTeamVersionRecord.deleteMany({ where: { definitionId: teamId } });
        const deleted = await tx.smartTeamDefinitionRecord.deleteMany({ where: teamScope(projectId, teamId) });
        return deleted.count === 1 ? "deleted" as const : "not_found" as const;
      });
    },
    async publish(projectId: string, teamId: string, snapshot: Parameters<SmartTeamRepository["publish"]>[2]): Promise<boolean> {
      if (!digestPattern.test(teamId)) return false;
      return db.$transaction(async (tx) => {
        const change = await tx.smartTeamDefinitionRecord.updateMany({
          where: { ...teamScope(projectId, teamId), draftRevision: snapshot.sourceRevision, publishedVersion: snapshot.version - 1 },
          data: { publishedVersion: snapshot.version },
        });
        if (change.count !== 1) return false;
        await tx.smartTeamVersionRecord.create({ data: { id: smartTeamIdentityDigest("version", `${teamId}:${snapshot.version}`),
          definitionId: teamId, version: snapshot.version, sourceRevision: snapshot.sourceRevision, snapshot: encode(snapshot.definition) } });
        return true;
      });
    },
    async getPublished(projectId: string, teamId: string, version: number) {
      if (!digestPattern.test(teamId) || !Number.isSafeInteger(version) || version < 1) return null;
      const row = await db.smartTeamVersionRecord.findFirst({
        where: { definitionId: teamId, version, definition: projectScope(projectId) },
        select: { version: true, sourceRevision: true, snapshot: true },
      });
      return row && { version: row.version, sourceRevision: row.sourceRevision, definition: readSmartTeamDraftDefinition(row.snapshot) };
    },
  } satisfies Pick<SmartTeamRepository, "list" | "find" | "create" | "save" | "publish" | "delete"> & { getPublished: (...args: [string, string, number]) => Promise<unknown> };
}
