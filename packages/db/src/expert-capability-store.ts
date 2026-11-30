import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  publishCapabilityVersion,
  type CapabilityDefinition,
} from "@humanthread/orchestration-core";
import { prisma } from "./prisma";

export type ExpertCapabilityStoreErrorCode =
  | "capability_invalid_input"
  | "capability_already_exists"
  | "capability_not_found"
  | "capability_revision_conflict"
  | "capability_invalid_definition"
  | "capability_project_not_found"
  | "capability_project_space_mismatch"
  | "capability_version_not_found"
  | "capability_invalid_plugin_grant";

export class ExpertCapabilityStoreError extends Error {
  readonly code: ExpertCapabilityStoreErrorCode;

  constructor(code: ExpertCapabilityStoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertCapabilityStoreError";
    this.code = code;
  }
}

const DOMAIN = "humanthread.capability";

export function capabilityDigest(kind: string, value: string): string {
  return createHash("md5").update(`${DOMAIN}.${kind}\0${value}`).digest("hex");
}

function requireText(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ExpertCapabilityStoreError("capability_invalid_input", `${field} 无效`);
  }
  return value.trim();
}

function requireKey(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    throw new ExpertCapabilityStoreError("capability_invalid_input", "能力 key 无效");
  }
  return value;
}

function pluginKeys(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(item))) {
    throw new ExpertCapabilityStoreError("capability_invalid_plugin_grant", "插件授权列表无效");
  }
  return [...new Set(value)];
}

function capabilityIdOf(spaceId: string, key: string): string {
  return capabilityDigest("capability", `${spaceId}\0${key}`);
}

function versionIdOf(capabilityId: string, version: number): string {
  return capabilityDigest("version", `${capabilityId}\0${version}`);
}

function grantIdOf(projectId: string, capabilityId: string, capabilityVersionId: string): string {
  return capabilityDigest("grant", `${projectId}\0${capabilityId}\0${capabilityVersionId}`);
}

function spaceDigestOf(spaceId: string): string {
  return capabilityDigest("space", spaceId);
}

export interface CreateExpertCapabilityDraftInput {
  spaceId: string;
  createdByUserId: string;
  key: string;
  name: string;
  professionalSummary: string;
  agentProfileId?: string;
  sourceKind: "manual" | "loop";
  sourceRef: string;
  sourceVersion?: string;
  definition?: CapabilityDefinition;
}

export async function createExpertCapabilityDraft(
  input: CreateExpertCapabilityDraftInput,
  db: PrismaClient = prisma,
): Promise<{ capabilityId: string; revision: number }> {
  const spaceId = requireText(input.spaceId, "spaceId", 96);
  const key = requireKey(input.key);
  const name = requireText(input.name, "name");
  const professionalSummary = requireText(input.professionalSummary, "professionalSummary", 2_000);
  const sourceRef = requireText(input.sourceRef, "sourceRef");
  if (input.sourceKind !== "manual" && input.sourceKind !== "loop") {
    throw new ExpertCapabilityStoreError("capability_invalid_input", "来源类型无效");
  }
  const capabilityId = capabilityIdOf(spaceId, key);
  return db.$transaction(async (tx) => {
    const existing = await tx.expertCapabilityRecord.findUnique({ where: { id: capabilityId } });
    if (existing) throw new ExpertCapabilityStoreError("capability_already_exists", "同一空间已存在该能力 key");
    await tx.expertCapabilityRecord.create({
      data: {
        id: capabilityId,
        spaceDigest: spaceDigestOf(spaceId),
        key,
        name,
        professionalSummary,
        status: "draft",
        draftRevision: 1,
        publishedVersion: 0,
        definition: (input.definition ?? {}) as Prisma.InputJsonValue,
        ...(input.agentProfileId ? { agentProfileDigest: capabilityDigest("agent-profile", input.agentProfileId) } : {}),
        sourceKind: input.sourceKind,
        sourceRef,
        ...(input.sourceVersion ? { sourceVersion: requireText(input.sourceVersion, "sourceVersion", 64) } : {}),
        createdByDigest: capabilityDigest("actor", input.createdByUserId),
      },
    });
    return { capabilityId, revision: 1 };
  });
}

export interface SaveExpertCapabilityDraftInput {
  spaceId: string;
  capabilityId: string;
  expectedRevision: number;
  name: string;
  professionalSummary: string;
  definition: CapabilityDefinition;
  agentProfileId?: string;
}

export async function saveExpertCapabilityDraft(
  input: SaveExpertCapabilityDraftInput,
  db: PrismaClient = prisma,
): Promise<{ revision: number } | null> {
  const spaceDigest = spaceDigestOf(requireText(input.spaceId, "spaceId", 96));
  const capabilityId = requireText(input.capabilityId, "capabilityId", 32);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ExpertCapabilityStoreError("capability_revision_conflict", "草稿修订号无效");
  }
  const name = requireText(input.name, "name");
  const professionalSummary = requireText(input.professionalSummary, "professionalSummary", 2_000);
  return db.$transaction(async (tx) => {
    const existing = await tx.expertCapabilityRecord.findFirst({ where: { id: capabilityId, spaceDigest } });
    if (!existing) throw new ExpertCapabilityStoreError("capability_not_found", "能力不存在");
    const updated = await tx.expertCapabilityRecord.updateMany({
      where: { id: capabilityId, spaceDigest, draftRevision: input.expectedRevision },
      data: {
        name,
        professionalSummary,
        definition: input.definition as unknown as Prisma.InputJsonValue,
        draftRevision: input.expectedRevision + 1,
        ...(input.agentProfileId ? { agentProfileDigest: capabilityDigest("agent-profile", input.agentProfileId) } : {}),
      },
    });
    return updated.count === 1 ? { revision: input.expectedRevision + 1 } : null;
  });
}

export interface PublishExpertCapabilityVersionInput {
  spaceId: string;
  capabilityId: string;
  expectedRevision: number;
  expectedPublishedVersion: number;
  definition: CapabilityDefinition;
  agentProfileId?: string;
  publishedAt: string;
  publishedByUserId?: string;
}

export async function publishExpertCapabilityVersion(
  input: PublishExpertCapabilityVersionInput,
  db: PrismaClient = prisma,
): Promise<{ version: number; checksum: string; versionId: string }> {
  const spaceDigest = spaceDigestOf(requireText(input.spaceId, "spaceId", 96));
  const capabilityId = requireText(input.capabilityId, "capabilityId", 32);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1
    || !Number.isInteger(input.expectedPublishedVersion) || input.expectedPublishedVersion < 0) {
    throw new ExpertCapabilityStoreError("capability_revision_conflict", "发布版本号无效");
  }
  if (Number.isNaN(Date.parse(input.publishedAt))) {
    throw new ExpertCapabilityStoreError("capability_invalid_input", "发布时间无效");
  }
  return db.$transaction(async (tx) => {
    const existing = await tx.expertCapabilityRecord.findFirst({ where: { id: capabilityId, spaceDigest } });
    if (!existing) throw new ExpertCapabilityStoreError("capability_not_found", "能力不存在");
    if (existing.draftRevision !== input.expectedRevision || existing.publishedVersion !== input.expectedPublishedVersion) {
      throw new ExpertCapabilityStoreError("capability_revision_conflict", "能力已被更新，请重新加载");
    }
    const version = existing.publishedVersion + 1;
    let snapshot;
    try {
      snapshot = publishCapabilityVersion({
        capabilityId,
        version,
        definition: input.definition,
        publishedAt: input.publishedAt,
      });
    } catch {
      throw new ExpertCapabilityStoreError("capability_invalid_definition", "能力定义未通过发布校验");
    }
    const versionId = versionIdOf(capabilityId, version);
    await tx.expertCapabilityVersionRecord.create({
      data: {
        id: versionId,
        capabilityId,
        version,
        checksum: snapshot.checksum,
        definition: snapshot.definition as unknown as Prisma.InputJsonValue,
        ...(input.agentProfileId ?? existing.agentProfileDigest
          ? { agentProfileDigest: input.agentProfileId ? capabilityDigest("agent-profile", input.agentProfileId) : existing.agentProfileDigest }
          : {}),
        publishedByDigest: capabilityDigest("actor", input.publishedByUserId ?? existing.createdByDigest),
        publishedAt: new Date(input.publishedAt),
      },
    });
    const updated = await tx.expertCapabilityRecord.updateMany({
      where: { id: capabilityId, spaceDigest, draftRevision: input.expectedRevision, publishedVersion: input.expectedPublishedVersion },
      data: {
        status: "published",
        publishedVersion: version,
        definition: snapshot.definition as unknown as Prisma.InputJsonValue,
        ...(input.agentProfileId ? { agentProfileDigest: capabilityDigest("agent-profile", input.agentProfileId) } : {}),
      },
    });
    if (updated.count !== 1) throw new ExpertCapabilityStoreError("capability_revision_conflict", "发布写入冲突");
    return { version, checksum: snapshot.checksum, versionId };
  });
}

export interface GrantExpertCapabilityToProjectInput {
  projectId: string;
  capabilityId: string;
  capabilityVersionId: string;
  pluginKeys: string[];
  actorUserId: string;
}

export async function grantExpertCapabilityToProject(
  input: GrantExpertCapabilityToProjectInput,
  db: PrismaClient = prisma,
): Promise<{ grantId: string; status: string; created: boolean }> {
  const projectId = requireText(input.projectId, "projectId", 64);
  const capabilityId = requireText(input.capabilityId, "capabilityId", 32);
  const capabilityVersionId = requireText(input.capabilityVersionId, "capabilityVersionId", 32);
  const requestedPlugins = pluginKeys(input.pluginKeys);
  return db.$transaction(async (tx) => {
    const project = await tx.project.findUnique({ where: { id: projectId }, select: { spaceId: true } });
    if (!project?.spaceId) throw new ExpertCapabilityStoreError("capability_project_not_found", "项目不存在");
    const spaceDigest = spaceDigestOf(project.spaceId);
    const capability = await tx.expertCapabilityRecord.findFirst({ where: { id: capabilityId, spaceDigest } });
    if (!capability) throw new ExpertCapabilityStoreError("capability_project_space_mismatch", "能力不属于项目所在空间");
    const version = await tx.expertCapabilityVersionRecord.findUnique({ where: { id: capabilityVersionId } });
    if (!version || version.capabilityId !== capabilityId) {
      throw new ExpertCapabilityStoreError("capability_version_not_found", "能力版本不存在");
    }
    const definition = version.definition as unknown as CapabilityDefinition;
    if (requestedPlugins.some((plugin) => !definition.pluginKeys.includes(plugin))) {
      throw new ExpertCapabilityStoreError("capability_invalid_plugin_grant", "插件授权超出能力定义");
    }
    const grantId = grantIdOf(projectId, capabilityId, capabilityVersionId);
    const existing = await tx.projectCapabilityGrantRecord.findUnique({ where: { id: grantId } });
    if (existing?.status === "active") {
      if (JSON.stringify(existing.pluginKeys) !== JSON.stringify(requestedPlugins)) {
        throw new ExpertCapabilityStoreError("capability_invalid_plugin_grant", "同一授权携带了不同插件范围");
      }
      return { grantId, status: "active", created: false };
    }
    if (existing) {
      await tx.projectCapabilityGrantRecord.updateMany({
        where: { id: grantId, status: "revoked" },
        data: { status: "active", pluginKeys: requestedPlugins, grantedByDigest: capabilityDigest("actor", input.actorUserId), revokedAt: null },
      });
      return { grantId, status: "active", created: true };
    }
    await tx.projectCapabilityGrantRecord.create({
      data: {
        id: grantId,
        projectDigest: capabilityDigest("project", projectId),
        capabilityId,
        capabilityVersionId,
        pluginKeys: requestedPlugins,
        status: "active",
        grantedByDigest: capabilityDigest("actor", input.actorUserId),
        revokedAt: null,
      },
    });
    return { grantId, status: "active", created: true };
  });
}

export interface ReadExpertCapabilityGrantInput {
  projectId: string;
  capabilityId: string;
  capabilityVersionId: string;
}

export async function readExpertCapabilityGrant(
  input: ReadExpertCapabilityGrantInput,
  db: PrismaClient = prisma,
): Promise<{ id: string; status: string; pluginKeys: string[] } | null> {
  const grantId = grantIdOf(requireText(input.projectId, "projectId", 64), requireText(input.capabilityId, "capabilityId", 32), requireText(input.capabilityVersionId, "capabilityVersionId", 32));
  const row = await db.projectCapabilityGrantRecord.findUnique({ where: { id: grantId } });
  return row ? { id: row.id, status: row.status, pluginKeys: Array.isArray(row.pluginKeys) ? row.pluginKeys as string[] : [] } : null;
}

export async function revokeExpertCapabilityGrant(
  input: ReadExpertCapabilityGrantInput & { actorUserId: string },
  db: PrismaClient = prisma,
): Promise<boolean> {
  const grantId = grantIdOf(requireText(input.projectId, "projectId", 64), requireText(input.capabilityId, "capabilityId", 32), requireText(input.capabilityVersionId, "capabilityVersionId", 32));
  const updated = await db.projectCapabilityGrantRecord.updateMany({
    where: { id: grantId, status: "active" },
    data: { status: "revoked", revokedAt: new Date() },
  });
  return updated.count === 1;
}

export async function readExpertCapability(
  input: { spaceId: string; capabilityId: string },
  db: PrismaClient = prisma,
): Promise<{ id: string; key: string; name: string; status: string; draftRevision: number; publishedVersion: number } | null> {
  const row = await db.expertCapabilityRecord.findFirst({
    where: { id: requireText(input.capabilityId, "capabilityId", 32), spaceDigest: spaceDigestOf(requireText(input.spaceId, "spaceId", 96)) },
  });
  return row ? { id: row.id, key: row.key, name: row.name, status: row.status, draftRevision: row.draftRevision, publishedVersion: row.publishedVersion } : null;
}

export async function listExpertCapabilities(
  input: { spaceId: string },
  db: PrismaClient = prisma,
): Promise<Array<{ id: string; key: string; name: string; status: string; draftRevision: number; publishedVersion: number }>> {
  const rows = await db.expertCapabilityRecord.findMany({ where: { spaceDigest: spaceDigestOf(requireText(input.spaceId, "spaceId", 96)) } });
  return rows.map((row) => ({ id: row.id, key: row.key, name: row.name, status: row.status, draftRevision: row.draftRevision, publishedVersion: row.publishedVersion }));
}
