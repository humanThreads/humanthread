import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  publishRosterVersion,
  type ExpertTeamRosterDefinition,
} from "@humanthread/orchestration-core";
import { prisma } from "./prisma";

export type ExpertRosterStoreErrorCode =
  | "roster_invalid_input"
  | "roster_already_exists"
  | "roster_not_found"
  | "roster_revision_conflict"
  | "roster_invalid_definition"
  | "roster_project_not_found"
  | "roster_project_space_mismatch"
  | "roster_version_not_found";

export class ExpertRosterStoreError extends Error {
  readonly code: ExpertRosterStoreErrorCode;

  constructor(code: ExpertRosterStoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertRosterStoreError";
    this.code = code;
  }
}

const DOMAIN = "humanthread.roster";

export function rosterDigest(kind: string, value: string): string {
  return createHash("md5").update(`${DOMAIN}.${kind}\0${value}`).digest("hex");
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const isKey = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);

function text(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ExpertRosterStoreError("roster_invalid_input", `${field} 无效`);
  }
  return value.trim();
}

function spaceDigestOf(spaceId: string): string {
  return rosterDigest("space", spaceId);
}

function rosterIdOf(spaceId: string, key: string): string {
  return rosterDigest("roster", `${spaceId}\0${key}`);
}

function versionIdOf(rosterId: string, version: number): string {
  return rosterDigest("version", `${rosterId}\0${version}`);
}

export interface CreateExpertRosterDraftInput {
  spaceId: string;
  createdByUserId: string;
  key: string;
  name: string;
  definition: ExpertTeamRosterDefinition;
  sourceSmartTeamDigest?: string;
}

export async function createExpertRosterDraft(
  input: CreateExpertRosterDraftInput,
  db: PrismaClient = prisma,
): Promise<{ rosterId: string; revision: number }> {
  const spaceId = text(input.spaceId, "spaceId", 96);
  if (!isKey(input.key)) throw new ExpertRosterStoreError("roster_invalid_input", "名册 key 无效");
  const name = text(input.name, "name");
  if (!input.definition || typeof input.definition !== "object") {
    throw new ExpertRosterStoreError("roster_invalid_input", "名册定义无效");
  }
  if (input.sourceSmartTeamDigest !== undefined && !isDigest(input.sourceSmartTeamDigest)) {
    throw new ExpertRosterStoreError("roster_invalid_input", "旧智能团队摘要无效");
  }
  const rosterId = rosterIdOf(spaceId, input.key);
  return db.$transaction(async (tx) => {
    const existing = await tx.expertTeamRosterRecord.findUnique({ where: { id: rosterId } });
    if (existing) throw new ExpertRosterStoreError("roster_already_exists", "同一空间已存在该名册 key");
    await tx.expertTeamRosterRecord.create({
      data: {
        id: rosterId,
        spaceDigest: spaceDigestOf(spaceId),
        key: input.key,
        name,
        status: "draft",
        draftRevision: 1,
        publishedVersion: 0,
        draft: input.definition as unknown as Prisma.InputJsonValue,
        ...(input.sourceSmartTeamDigest ? { sourceSmartTeamDigest: input.sourceSmartTeamDigest } : {}),
        createdByDigest: rosterDigest("actor", input.createdByUserId),
      },
    });
    return { rosterId, revision: 1 };
  });
}

export interface SaveExpertRosterDraftInput {
  spaceId: string;
  rosterId: string;
  expectedRevision: number;
  name: string;
  definition: ExpertTeamRosterDefinition;
}

export async function saveExpertRosterDraft(
  input: SaveExpertRosterDraftInput,
  db: PrismaClient = prisma,
): Promise<{ revision: number } | null> {
  const spaceDigest = spaceDigestOf(text(input.spaceId, "spaceId", 96));
  const rosterId = text(input.rosterId, "rosterId", 32);
  if (!isDigest(rosterId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ExpertRosterStoreError("roster_revision_conflict", "名册修订号无效");
  }
  const name = text(input.name, "name");
  if (!input.definition || typeof input.definition !== "object") {
    throw new ExpertRosterStoreError("roster_invalid_input", "名册定义无效");
  }
  return db.$transaction(async (tx) => {
    const existing = await tx.expertTeamRosterRecord.findFirst({ where: { id: rosterId, spaceDigest } });
    if (!existing) throw new ExpertRosterStoreError("roster_not_found", "名册不存在");
    const updated = await tx.expertTeamRosterRecord.updateMany({
      where: { id: rosterId, spaceDigest, draftRevision: input.expectedRevision },
      data: { name, draft: input.definition as unknown as Prisma.InputJsonValue, draftRevision: input.expectedRevision + 1 },
    });
    return updated.count === 1 ? { revision: input.expectedRevision + 1 } : null;
  });
}

export interface PublishExpertRosterVersionInput {
  spaceId: string;
  rosterId: string;
  expectedRevision: number;
  expectedPublishedVersion: number;
  definition: ExpertTeamRosterDefinition;
  publishedAt: string;
  publishedByUserId?: string;
}

export async function publishExpertRosterVersion(
  input: PublishExpertRosterVersionInput,
  db: PrismaClient = prisma,
): Promise<{ version: number; checksum: string; versionId: string }> {
  const spaceDigest = spaceDigestOf(text(input.spaceId, "spaceId", 96));
  const rosterId = text(input.rosterId, "rosterId", 32);
  if (!isDigest(rosterId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1
    || !Number.isInteger(input.expectedPublishedVersion) || input.expectedPublishedVersion < 0) {
    throw new ExpertRosterStoreError("roster_revision_conflict", "名册发布版本号无效");
  }
  if (Number.isNaN(Date.parse(input.publishedAt))) throw new ExpertRosterStoreError("roster_invalid_input", "发布时间无效");
  return db.$transaction(async (tx) => {
    const existing = await tx.expertTeamRosterRecord.findFirst({ where: { id: rosterId, spaceDigest } });
    if (!existing) throw new ExpertRosterStoreError("roster_not_found", "名册不存在");
    if (existing.draftRevision !== input.expectedRevision || existing.publishedVersion !== input.expectedPublishedVersion) {
      throw new ExpertRosterStoreError("roster_revision_conflict", "名册已被更新，请重新加载");
    }
    const version = existing.publishedVersion + 1;
    let snapshot;
    try {
      snapshot = publishRosterVersion({ rosterId, version, definition: input.definition, publishedAt: input.publishedAt });
    } catch {
      throw new ExpertRosterStoreError("roster_invalid_definition", "名册定义未通过发布校验");
    }
    const versionId = versionIdOf(rosterId, version);
    await tx.expertTeamRosterVersionRecord.create({
      data: {
        id: versionId,
        rosterId,
        version,
        checksum: snapshot.checksum,
        snapshot: snapshot.definition as unknown as Prisma.InputJsonValue,
        publishedByDigest: rosterDigest("actor", input.publishedByUserId ?? existing.createdByDigest),
        publishedAt: new Date(input.publishedAt),
      },
    });
    const updated = await tx.expertTeamRosterRecord.updateMany({
      where: { id: rosterId, spaceDigest, draftRevision: input.expectedRevision, publishedVersion: input.expectedPublishedVersion },
      data: { status: "published", publishedVersion: version, draft: snapshot.definition as unknown as Prisma.InputJsonValue },
    });
    if (updated.count !== 1) throw new ExpertRosterStoreError("roster_revision_conflict", "名册发布写入冲突");
    return { version, checksum: snapshot.checksum, versionId };
  });
}

export async function readExpertRoster(
  input: { spaceId: string; rosterId: string },
  db: PrismaClient = prisma,
): Promise<{ id: string; key: string; name: string; status: string; draftRevision: number; publishedVersion: number; definition: ExpertTeamRosterDefinition } | null> {
  const row = await db.expertTeamRosterRecord.findFirst({
    where: { id: text(input.rosterId, "rosterId", 32), spaceDigest: spaceDigestOf(text(input.spaceId, "spaceId", 96)) },
  });
  return row ? {
    id: row.id,
    key: row.key,
    name: row.name,
    status: row.status,
    draftRevision: row.draftRevision,
    publishedVersion: row.publishedVersion,
    definition: row.draft as unknown as ExpertTeamRosterDefinition,
  } : null;
}

export async function listExpertRosters(
  input: { spaceId: string },
  db: PrismaClient = prisma,
): Promise<Array<{ id: string; key: string; name: string; status: string; draftRevision: number; publishedVersion: number }>> {
  const rows = await db.expertTeamRosterRecord.findMany({ where: { spaceDigest: spaceDigestOf(text(input.spaceId, "spaceId", 96)) } });
  return rows.map((row) => ({
    id: row.id, key: row.key, name: row.name, status: row.status,
    draftRevision: row.draftRevision, publishedVersion: row.publishedVersion,
  }));
}

const grantIdOf = (projectId: string, rosterId: string, rosterVersionId: string) =>
  rosterDigest("grant", `${projectId}\0${rosterId}\0${rosterVersionId}`);

export interface GrantExpertRosterToProjectInput {
  projectId: string;
  rosterId: string;
  rosterVersionId: string;
  actorUserId: string;
}

export async function grantExpertRosterToProject(
  input: GrantExpertRosterToProjectInput,
  db: PrismaClient = prisma,
): Promise<{ grantId: string; status: string; created: boolean }> {
  const projectId = text(input.projectId, "projectId", 64);
  const rosterId = text(input.rosterId, "rosterId", 32);
  const rosterVersionId = text(input.rosterVersionId, "rosterVersionId", 32);
  if (!isDigest(rosterId) || !isDigest(rosterVersionId)) throw new ExpertRosterStoreError("roster_invalid_input", "名册/版本标识无效");
  return db.$transaction(async (tx) => {
    const project = await tx.project.findUnique({ where: { id: projectId }, select: { spaceId: true } });
    if (!project?.spaceId) throw new ExpertRosterStoreError("roster_project_not_found", "项目不存在");
    const spaceDigest = spaceDigestOf(project.spaceId);
    const roster = await tx.expertTeamRosterRecord.findFirst({ where: { id: rosterId, spaceDigest } });
    if (!roster) throw new ExpertRosterStoreError("roster_project_space_mismatch", "名册不属于项目所在空间");
    const version = await tx.expertTeamRosterVersionRecord.findUnique({ where: { id: rosterVersionId } });
    if (!version || version.rosterId !== rosterId) throw new ExpertRosterStoreError("roster_version_not_found", "名册版本不存在");
    const grantId = grantIdOf(projectId, rosterId, rosterVersionId);
    const existing = await tx.expertTeamProjectGrantRecord.findUnique({ where: { id: grantId } });
    if (existing?.status === "active") return { grantId, status: "active", created: false };
    if (existing) {
      await tx.expertTeamProjectGrantRecord.updateMany({
        where: { id: grantId, status: "revoked" },
        data: { status: "active", grantedByDigest: rosterDigest("actor", input.actorUserId), revokedAt: null },
      });
      return { grantId, status: "active", created: true };
    }
    await tx.expertTeamProjectGrantRecord.create({
      data: {
        id: grantId,
        projectDigest: rosterDigest("project", projectId),
        rosterId,
        rosterVersionId,
        status: "active",
        grantedByDigest: rosterDigest("actor", input.actorUserId),
        revokedAt: null,
      },
    });
    return { grantId, status: "active", created: true };
  });
}

export async function readExpertRosterProjectGrant(
  input: { projectId: string; rosterId: string; rosterVersionId: string },
  db: PrismaClient = prisma,
): Promise<{ id: string; status: string } | null> {
  const grantId = grantIdOf(
    text(input.projectId, "projectId", 64),
    text(input.rosterId, "rosterId", 32),
    text(input.rosterVersionId, "rosterVersionId", 32),
  );
  const row = await db.expertTeamProjectGrantRecord.findUnique({ where: { id: grantId } });
  return row ? { id: row.id, status: row.status } : null;
}

export async function revokeExpertRosterProjectGrant(
  input: { projectId: string; rosterId: string; rosterVersionId: string; actorUserId: string },
  db: PrismaClient = prisma,
): Promise<boolean> {
  const grantId = grantIdOf(
    text(input.projectId, "projectId", 64),
    text(input.rosterId, "rosterId", 32),
    text(input.rosterVersionId, "rosterVersionId", 32),
  );
  const updated = await db.expertTeamProjectGrantRecord.updateMany({
    where: { id: grantId, status: "active" },
    data: { status: "revoked", revokedAt: new Date() },
  });
  return updated.count === 1;
}
