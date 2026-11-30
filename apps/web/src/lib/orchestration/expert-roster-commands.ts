import {
  assertCanWriteProject,
  assertCanWriteSpace,
  createExpertRosterDraft,
  grantExpertRosterToProject,
  publishExpertRosterVersion,
  revokeExpertRosterProjectGrant,
  saveExpertRosterDraft,
} from "@humanthread/db";
import {
  createExpertRosterFromTemplate,
  ExpertRosterError,
  type ExpertTeamRosterDefinition,
} from "@humanthread/orchestration-core";

export type ExpertRosterCommandErrorCode =
  | "roster_forbidden"
  | "roster_invalid_request"
  | "roster_template_not_found";

export class ExpertRosterCommandError extends Error {
  readonly code: ExpertRosterCommandErrorCode;

  constructor(code: ExpertRosterCommandErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertRosterCommandError";
    this.code = code;
  }
}

export interface ExpertRosterCommandDependencies {
  authorizeSpace(input: { userId: string; spaceId: string }): Promise<boolean>;
  authorizeProject(input: { userId: string; projectId: string }): Promise<boolean>;
  createDraft(input: {
    spaceId: string; createdByUserId: string; key: string; name: string;
    definition: ExpertTeamRosterDefinition; sourceSmartTeamDigest?: string;
  }): Promise<{ rosterId: string; revision: number }>;
  saveDraft(input: {
    spaceId: string; rosterId: string; expectedRevision: number; name: string; definition: ExpertTeamRosterDefinition;
  }): Promise<{ revision: number } | null>;
  publishVersion(input: {
    spaceId: string; rosterId: string; expectedRevision: number; expectedPublishedVersion: number;
    definition: ExpertTeamRosterDefinition; publishedAt: string; publishedByUserId?: string;
  }): Promise<{ version: number; checksum: string; versionId: string }>;
  grantRoster(input: {
    projectId: string; rosterId: string; rosterVersionId: string; actorUserId: string;
  }): Promise<{ grantId: string; status: string; created: boolean }>;
  revokeRoster(input: {
    projectId: string; rosterId: string; rosterVersionId: string; actorUserId: string;
  }): Promise<boolean>;
}

const defaults: ExpertRosterCommandDependencies = {
  authorizeSpace: async ({ userId, spaceId }) => {
    try {
      await assertCanWriteSpace({ userId, spaceId });
      return true;
    } catch {
      return false;
    }
  },
  createDraft: (input) => createExpertRosterDraft(input),
  saveDraft: (input) => saveExpertRosterDraft(input),
  publishVersion: (input) => publishExpertRosterVersion(input),
  authorizeProject: async ({ userId, projectId }) => {
    try {
      await assertCanWriteProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  grantRoster: (input) => grantExpertRosterToProject(input),
  revokeRoster: (input) => revokeExpertRosterProjectGrant(input),
};

const isKey = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

function text(value: unknown, field: string, max = 191): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ExpertRosterCommandError("roster_invalid_request", `${field} 无效`);
  }
  return value.trim();
}

async function requireSpace(actorUserId: string, spaceId: string, deps: ExpertRosterCommandDependencies): Promise<void> {
  if (!await deps.authorizeSpace({ userId: actorUserId, spaceId })) {
    throw new ExpertRosterCommandError("roster_forbidden", "没有当前空间的写权限");
  }
}

export interface CreateExpertRosterCommandInput {
  actorUserId: string;
  spaceId: string;
  key: string;
  name?: string;
  templateId?: string;
  definition?: ExpertTeamRosterDefinition;
  sourceSmartTeamDefinitionDigest?: string;
}

export async function createExpertRosterCommand(
  input: CreateExpertRosterCommandInput,
  deps: ExpertRosterCommandDependencies = defaults,
): Promise<{ rosterId: string; revision: number }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  if (!isKey(input.key)) throw new ExpertRosterCommandError("roster_invalid_request", "名册 key 无效");
  const name = input.name === undefined ? undefined : text(input.name, "name");
  if (input.sourceSmartTeamDefinitionDigest !== undefined && !isDigest(input.sourceSmartTeamDefinitionDigest)) {
    throw new ExpertRosterCommandError("roster_invalid_request", "旧智能团队摘要无效");
  }
  let definition: ExpertTeamRosterDefinition;
  if (input.templateId !== undefined) {
    try {
      definition = createExpertRosterFromTemplate(input.templateId, {
        ...(name ? { name } : {}),
        ...(input.sourceSmartTeamDefinitionDigest ? { sourceSmartTeamDefinitionDigest: input.sourceSmartTeamDefinitionDigest } : {}),
      });
    } catch (error) {
      if (error instanceof ExpertRosterError && error.code === "template_not_found") {
        throw new ExpertRosterCommandError("roster_template_not_found", "找不到行业团队模板");
      }
      throw error;
    }
  } else {
    if (!input.definition || typeof input.definition !== "object") {
      throw new ExpertRosterCommandError("roster_invalid_request", "名册定义无效");
    }
    definition = input.definition;
  }
  await requireSpace(actorUserId, spaceId, deps);
  return deps.createDraft({
    spaceId, createdByUserId: actorUserId, key: input.key,
    name: name ?? definition.name,
    definition,
    ...(input.sourceSmartTeamDefinitionDigest ? { sourceSmartTeamDigest: input.sourceSmartTeamDefinitionDigest } : {}),
  });
}

export interface SaveExpertRosterDraftCommandInput {
  actorUserId: string;
  spaceId: string;
  rosterId: string;
  expectedRevision: number;
  name: string;
  definition: ExpertTeamRosterDefinition;
}

export async function saveExpertRosterDraftCommand(
  input: SaveExpertRosterDraftCommandInput,
  deps: ExpertRosterCommandDependencies = defaults,
): Promise<{ revision: number } | null> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  if (!isDigest(input.rosterId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册修订号无效");
  }
  const name = text(input.name, "name");
  if (!input.definition || typeof input.definition !== "object") {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册定义无效");
  }
  await requireSpace(actorUserId, spaceId, deps);
  return deps.saveDraft({ spaceId, rosterId: input.rosterId, expectedRevision: input.expectedRevision, name, definition: input.definition });
}

export interface PublishExpertRosterCommandInput {
  actorUserId: string;
  spaceId: string;
  rosterId: string;
  expectedRevision: number;
  expectedPublishedVersion: number;
  definition: ExpertTeamRosterDefinition;
  publishedAt?: string;
}

export async function publishExpertRosterCommand(
  input: PublishExpertRosterCommandInput,
  deps: ExpertRosterCommandDependencies = defaults,
): Promise<{ version: number; checksum: string; versionId: string }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const spaceId = text(input.spaceId, "spaceId", 96);
  if (!isDigest(input.rosterId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1
    || !Number.isInteger(input.expectedPublishedVersion) || input.expectedPublishedVersion < 0) {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册发布版本号无效");
  }
  if (!input.definition || typeof input.definition !== "object") {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册定义无效");
  }
  const publishedAt = input.publishedAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(publishedAt))) throw new ExpertRosterCommandError("roster_invalid_request", "发布时间无效");
  await requireSpace(actorUserId, spaceId, deps);
  return deps.publishVersion({
    spaceId, rosterId: input.rosterId, expectedRevision: input.expectedRevision,
    expectedPublishedVersion: input.expectedPublishedVersion, definition: input.definition,
    publishedAt, publishedByUserId: actorUserId,
  });
}

async function requireProject(actorUserId: string, projectId: string, deps: ExpertRosterCommandDependencies): Promise<void> {
  if (!await deps.authorizeProject({ userId: actorUserId, projectId })) {
    throw new ExpertRosterCommandError("roster_forbidden", "没有当前项目的写权限");
  }
}

export interface GrantExpertRosterCommandInput {
  actorUserId: string;
  projectId: string;
  rosterId: string;
  rosterVersionId: string;
}

export async function grantExpertRosterCommand(
  input: GrantExpertRosterCommandInput,
  deps: ExpertRosterCommandDependencies = defaults,
): Promise<{ grantId: string; status: string; created: boolean }> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  if (!isDigest(input.rosterId) || !isDigest(input.rosterVersionId)) {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册/版本标识无效");
  }
  await requireProject(actorUserId, projectId, deps);
  return deps.grantRoster({ projectId, rosterId: input.rosterId, rosterVersionId: input.rosterVersionId, actorUserId });
}

export interface RevokeExpertRosterCommandInput {
  actorUserId: string;
  projectId: string;
  rosterId: string;
  rosterVersionId: string;
}

export async function revokeExpertRosterCommand(
  input: RevokeExpertRosterCommandInput,
  deps: ExpertRosterCommandDependencies = defaults,
): Promise<boolean> {
  const actorUserId = text(input.actorUserId, "actorUserId", 64);
  const projectId = text(input.projectId, "projectId", 64);
  if (!isDigest(input.rosterId) || !isDigest(input.rosterVersionId)) {
    throw new ExpertRosterCommandError("roster_invalid_request", "名册/版本标识无效");
  }
  await requireProject(actorUserId, projectId, deps);
  return deps.revokeRoster({ projectId, rosterId: input.rosterId, rosterVersionId: input.rosterVersionId, actorUserId });
}
