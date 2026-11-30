import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  readSmartTeamDraftDefinition,
  type SmartTeamDefinition,
  type SmartTeamDraft,
  type SmartTeamRepository,
} from "@humanthread/orchestration-core";
import { smartTeamIdentityDigest } from "./smart-team-persistence";

const definitionSelect = { id: true, draftRevision: true, publishedVersion: true, draft: true } as const;
const digestPattern = /^[a-f0-9]{32}$/u;

function decode(row: { id: string; draftRevision: number; publishedVersion: number; draft: unknown }): SmartTeamDraft {
  return { id: row.id, revision: row.draftRevision, publishedVersion: row.publishedVersion, definition: readSmartTeamDraftDefinition(row.draft) };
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

/** Space-scoped smart-team definitions; project grants are a separate relation. */
export function smartTeamSpacePersistence(db: PrismaClient) {
  const scope = (spaceId: string) => ({ spaceId });
  return {
    async list(spaceId: string): Promise<SmartTeamDraft[]> {
      const rows = await db.smartTeamDefinitionRecord.findMany({
        where: scope(spaceId), select: definitionSelect, orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      });
      return rows.map(decode);
    },
    async find(spaceId: string, teamId: string): Promise<SmartTeamDraft | null> {
      if (!digestPattern.test(teamId)) return null;
      const row = await db.smartTeamDefinitionRecord.findFirst({ where: { ...scope(spaceId), id: teamId }, select: definitionSelect });
      return row ? decode(row) : null;
    },
    async create(spaceId: string, definition: SmartTeamDefinition): Promise<SmartTeamDraft> {
      const row = await db.smartTeamDefinitionRecord.create({
        data: { id: smartTeamIdentityDigest("definition", randomUUID()), spaceId, projectDigest: null, draft: encode(definition) },
        select: definitionSelect,
      });
      return decode(row);
    },
    async save(spaceId: string, teamId: string, expectedRevision: number, definition: SmartTeamDefinition): Promise<SmartTeamDraft | null> {
      if (!digestPattern.test(teamId)) return null;
      return db.$transaction(async (tx) => {
        const change = await tx.smartTeamDefinitionRecord.updateMany({
          where: { ...scope(spaceId), id: teamId, draftRevision: expectedRevision },
          data: { draft: encode(definition), draftRevision: { increment: 1 } },
        });
        if (change.count !== 1) return null;
        const row = await tx.smartTeamDefinitionRecord.findFirst({ where: { ...scope(spaceId), id: teamId }, select: definitionSelect });
        return row ? decode(row) : null;
      });
    },
    async publish(spaceId: string, teamId: string, snapshot: Parameters<SmartTeamRepository["publish"]>[2]): Promise<boolean> {
      if (!digestPattern.test(teamId)) return false;
      return db.$transaction(async (tx) => {
        const change = await tx.smartTeamDefinitionRecord.updateMany({
          where: { ...scope(spaceId), id: teamId, draftRevision: snapshot.sourceRevision, publishedVersion: snapshot.version - 1 },
          data: { publishedVersion: snapshot.version },
        });
        if (change.count !== 1) return false;
        await tx.smartTeamVersionRecord.create({ data: { id: smartTeamIdentityDigest("version", `${teamId}:${snapshot.version}`),
          definitionId: teamId, version: snapshot.version, sourceRevision: snapshot.sourceRevision, snapshot: encode(snapshot.definition) } });
        return true;
      });
    },
    async delete(spaceId: string, teamId: string): Promise<"deleted" | "not_found" | "has_runs"> {
      if (!digestPattern.test(teamId)) return "not_found";
      return db.$transaction(async (tx) => {
        const runs = await tx.smartTeamRunRecord.count({ where: { definitionId: teamId } });
        if (runs > 0) return "has_runs" as const;
        await tx.smartTeamProjectGrant.deleteMany({ where: { teamId, spaceId } });
        await tx.smartTeamVersionRecord.deleteMany({ where: { definitionId: teamId } });
        const deleted = await tx.smartTeamDefinitionRecord.deleteMany({ where: { ...scope(spaceId), id: teamId } });
        return deleted.count === 1 ? "deleted" as const : "not_found" as const;
      });
    },
    async grantProject(input: { spaceId: string; teamId: string; projectId: string; actorUserId: string; now: Date }): Promise<{ granted: boolean }> {
      const projectDigest = smartTeamIdentityDigest("project", input.projectId);
      const team = await db.smartTeamDefinitionRecord.findFirst({ where: { id: input.teamId, spaceId: input.spaceId }, select: { id: true } });
      if (!team) return { granted: false };
      await db.smartTeamProjectGrant.upsert({
        where: { teamId_projectDigest: { teamId: input.teamId, projectDigest } },
        create: { id: createHash("md5").update(`humanthread.smart-team.project-grant\0${input.teamId}\0${input.projectId}`).digest("hex"), spaceId: input.spaceId,
          teamId: input.teamId, projectDigest, status: "active", createdByDigest: smartTeamIdentityDigest("human", input.actorUserId) },
        update: { status: "active", updatedAt: input.now },
      });
      return { granted: true };
    },
  } satisfies Pick<SmartTeamRepository, "list" | "find" | "create" | "save" | "publish" | "delete"> & {
    grantProject: (input: { spaceId: string; teamId: string; projectId: string; actorUserId: string; now: Date }) => Promise<{ granted: boolean }>;
  };
}
