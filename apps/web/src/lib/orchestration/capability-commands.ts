import type { Prisma } from "@prisma/client";
import {
  assertCanWriteProject,
  assertCanWriteSpace,
  createExpertCapabilityDraft,
  grantExpertCapabilityToProject,
  prisma,
  publishExpertCapabilityVersion,
  revokeExpertCapabilityGrant,
  saveExpertCapabilityDraft,
} from "@humanthread/db";
import type { CapabilityDefinition } from "@humanthread/orchestration-core";

export type CapabilityCommandErrorCode = "capability_forbidden" | "capability_invalid_request";

export class CapabilityCommandError extends Error {
  readonly code: CapabilityCommandErrorCode;

  constructor(code: CapabilityCommandErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CapabilityCommandError";
    this.code = code;
  }
}

export interface CapabilityCommandDependencies {
  authorizeSpace(input: { userId: string; spaceId: string }): Promise<boolean>;
  authorizeProject(input: { userId: string; projectId: string }): Promise<boolean>;
  createDraft(input: {
    spaceId: string; createdByUserId: string; key: string; name: string; professionalSummary: string;
    agentProfileId?: string; sourceKind: "manual" | "loop"; sourceRef: string; sourceVersion?: string;
    definition?: CapabilityDefinition;
  }): Promise<{ capabilityId: string; revision: number }>;
  saveDraft(input: {
    spaceId: string; capabilityId: string; expectedRevision: number; name: string; professionalSummary: string;
    definition: CapabilityDefinition; agentProfileId?: string;
  }): Promise<{ revision: number } | null>;
  publishVersion(input: {
    spaceId: string; capabilityId: string; expectedRevision: number; expectedPublishedVersion: number;
    definition: CapabilityDefinition; agentProfileId?: string; publishedAt: string; publishedByUserId?: string;
  }): Promise<{ version: number; checksum: string; versionId: string }>;
  grantCapability(input: {
    projectId: string; capabilityId: string; capabilityVersionId: string; pluginKeys: string[]; actorUserId: string;
  }): Promise<{ grantId: string; status: string; created: boolean }>;
  revokeGrant(input: {
    projectId: string; capabilityId: string; capabilityVersionId: string; actorUserId: string;
  }): Promise<boolean>;
}

const defaults: CapabilityCommandDependencies = {
  authorizeSpace: async ({ userId, spaceId }) => {
    try {
      await assertCanWriteSpace({ userId, spaceId });
      return true;
    } catch {
      return false;
    }
  },
  authorizeProject: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  createDraft: (input) => createExpertCapabilityDraft(input),
  saveDraft: (input) => saveExpertCapabilityDraft(input),
  publishVersion: (input) => publishExpertCapabilityVersion(input),
  grantCapability: (input) => grantExpertCapabilityToProject(input),
  revokeGrant: (input) => revokeExpertCapabilityGrant(input),
};

function text(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new CapabilityCommandError("capability_invalid_request", `${field} 无效`);
  }
  return value.trim();
}

function key(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    throw new CapabilityCommandError("capability_invalid_request", "能力 key 无效");
  }
  return value;
}

function capabilityId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{32}$/.test(value)) {
    throw new CapabilityCommandError("capability_invalid_request", "能力标识无效");
  }
  return value;
}

function definition(value: CapabilityDefinition): CapabilityDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CapabilityCommandError("capability_invalid_request", "能力定义无效");
  }
  return value;
}

async function requireSpace(actorUserId: string, spaceId: string, deps: CapabilityCommandDependencies): Promise<void> {
  if (!await deps.authorizeSpace({ userId: actorUserId, spaceId })) {
    throw new CapabilityCommandError("capability_forbidden", "没有当前空间的写权限");
  }
}

async function requireProject(actorUserId: string, projectId: string, deps: CapabilityCommandDependencies): Promise<void> {
  if (!await deps.authorizeProject({ userId: actorUserId, projectId })) {
    throw new CapabilityCommandError("capability_forbidden", "没有当前项目的写权限");
  }
}

export interface CreateExpertCapabilityCommandInput {
  actorUserId: string;
  spaceId: string;
  key: string;
  name: string;
  professionalSummary: string;
  agentProfileId?: string;
  sourceKind: "manual" | "loop";
  sourceRef: string;
  sourceVersion?: string;
  definition?: CapabilityDefinition;
}

export async function createExpertCapabilityCommand(
  input: CreateExpertCapabilityCommandInput,
  deps: CapabilityCommandDependencies = defaults,
): Promise<{ capabilityId: string; revision: number }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  const capabilityKey = key(input.key);
  const name = text(input.name, "name");
  const professionalSummary = text(input.professionalSummary, "professionalSummary", 2_000);
  const sourceRef = text(input.sourceRef, "sourceRef");
  if (input.sourceKind !== "manual" && input.sourceKind !== "loop") {
    throw new CapabilityCommandError("capability_invalid_request", "来源类型无效");
  }
  if (input.definition !== undefined) definition(input.definition);
  await requireSpace(actorUserId, spaceId, deps);
  return deps.createDraft({
    spaceId, createdByUserId: actorUserId, key: capabilityKey, name, professionalSummary,
    ...(input.agentProfileId ? { agentProfileId: text(input.agentProfileId, "agentProfileId", 96) } : {}),
    sourceKind: input.sourceKind, sourceRef,
    ...(input.sourceVersion ? { sourceVersion: text(input.sourceVersion, "sourceVersion", 64) } : {}),
    ...(input.definition === undefined ? {} : { definition: input.definition }),
  });
}

export interface SaveExpertCapabilityDraftCommandInput {
  actorUserId: string;
  spaceId: string;
  capabilityId: string;
  expectedRevision: number;
  name: string;
  professionalSummary: string;
  definition: CapabilityDefinition;
  agentProfileId?: string;
}

export async function saveExpertCapabilityDraftCommand(
  input: SaveExpertCapabilityDraftCommandInput,
  deps: CapabilityCommandDependencies = defaults,
): Promise<{ revision: number } | null> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  const capId = capabilityId(input.capabilityId);
  const name = text(input.name, "name");
  const professionalSummary = text(input.professionalSummary, "professionalSummary", 2_000);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new CapabilityCommandError("capability_invalid_request", "草稿修订号无效");
  }
  definition(input.definition);
  await requireSpace(actorUserId, spaceId, deps);
  return deps.saveDraft({
    spaceId, capabilityId: capId, expectedRevision: input.expectedRevision, name, professionalSummary,
    definition: input.definition,
    ...(input.agentProfileId ? { agentProfileId: text(input.agentProfileId, "agentProfileId", 96) } : {}),
  });
}

export interface PublishExpertCapabilityCommandInput {
  actorUserId: string;
  spaceId: string;
  capabilityId: string;
  expectedRevision: number;
  expectedPublishedVersion: number;
  definition: CapabilityDefinition;
  agentProfileId?: string;
  publishedAt?: string;
}

export async function publishExpertCapabilityCommand(
  input: PublishExpertCapabilityCommandInput,
  deps: CapabilityCommandDependencies = defaults,
): Promise<{ version: number; checksum: string; versionId: string }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  const capId = capabilityId(input.capabilityId);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1
    || !Number.isInteger(input.expectedPublishedVersion) || input.expectedPublishedVersion < 0) {
    throw new CapabilityCommandError("capability_invalid_request", "发布版本号无效");
  }
  definition(input.definition);
  const publishedAt = input.publishedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(publishedAt))) throw new CapabilityCommandError("capability_invalid_request", "发布时间无效");
  await requireSpace(actorUserId, spaceId, deps);
  return deps.publishVersion({
    spaceId, capabilityId: capId, expectedRevision: input.expectedRevision,
    expectedPublishedVersion: input.expectedPublishedVersion, definition: input.definition,
    publishedAt, publishedByUserId: actorUserId,
    ...(input.agentProfileId ? { agentProfileId: text(input.agentProfileId, "agentProfileId", 96) } : {}),
  });
}

export interface GrantExpertCapabilityCommandInput {
  actorUserId: string;
  projectId: string;
  capabilityId: string;
  capabilityVersionId: string;
  pluginKeys?: string[];
}

export async function grantExpertCapabilityCommand(
  input: GrantExpertCapabilityCommandInput,
  deps: CapabilityCommandDependencies = defaults,
): Promise<{ grantId: string; status: string; created: boolean }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  const capId = capabilityId(input.capabilityId);
  const versionId = capabilityId(input.capabilityVersionId);
  const plugins = input.pluginKeys ?? [];
  if (!Array.isArray(plugins) || plugins.some((plugin) => typeof plugin !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(plugin))) {
    throw new CapabilityCommandError("capability_invalid_request", "插件授权列表无效");
  }
  await requireProject(actorUserId, projectId, deps);
  return deps.grantCapability({ projectId, capabilityId: capId, capabilityVersionId: versionId, pluginKeys: [...new Set(plugins)], actorUserId });
}

export interface RevokeExpertCapabilityCommandInput {
  actorUserId: string;
  projectId: string;
  capabilityId: string;
  capabilityVersionId: string;
}

export async function revokeExpertCapabilityCommand(
  input: RevokeExpertCapabilityCommandInput,
  deps: CapabilityCommandDependencies = defaults,
): Promise<boolean> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  const capId = capabilityId(input.capabilityId);
  const versionId = capabilityId(input.capabilityVersionId);
  await requireProject(actorUserId, projectId, deps);
  return deps.revokeGrant({ projectId, capabilityId: capId, capabilityVersionId: versionId, actorUserId });
}
