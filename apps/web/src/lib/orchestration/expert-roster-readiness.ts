import {
  assertCanReadProject,
  prisma,
  readExpertRosterProjectGrant,
  rosterDigest,
} from "@humanthread/db";
import {
  resolveRosterReadiness,
  type ExpertRosterReadinessReason as CoreRosterReadinessReason,
  type ExpertTeamRosterDefinition,
} from "@humanthread/orchestration-core";
import { resolveCapabilityReadiness } from "./capability-readiness";

export type ExpertRosterReadinessCommandErrorCode =
  | "roster_forbidden"
  | "roster_project_not_found"
  | "roster_version_not_found";

export class ExpertRosterReadinessCommandError extends Error {
  readonly code: ExpertRosterReadinessCommandErrorCode;

  constructor(code: ExpertRosterReadinessCommandErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ExpertRosterReadinessCommandError";
    this.code = code;
  }
}

export type ExpertRosterReadinessReason =
  | CoreRosterReadinessReason
  | { code: "project_grant_missing" | "project_grant_revoked" };

export interface ExpertRosterReadinessDependencies {
  authorizeProject(input: { userId: string; projectId: string }): Promise<boolean>;
  readProject(input: { projectId: string }): Promise<{ spaceId: string } | null>;
  readRosterVersion(input: {
    spaceId: string; rosterId: string; rosterVersionId: string;
  }): Promise<{ version: number; definition: ExpertTeamRosterDefinition } | null>;
  readProjectGrant(input: {
    projectId: string; rosterId: string; rosterVersionId: string;
  }): Promise<{ status: "active" | "revoked" } | null>;
  listReadyHumanIds(input: { projectId: string }): Promise<ReadonlySet<string>>;
  resolveCapability(input: {
    actorUserId: string; projectId: string; capabilityVersionId: string;
  }): Promise<{ ready: boolean; reason?: string }>;
}

const readyHumanRoles = new Set(["owner", "maintainer", "contributor"]);

const defaults: ExpertRosterReadinessDependencies = {
  authorizeProject: async ({ userId, projectId }) => {
    try {
      await assertCanReadProject({ userId, projectId });
      return true;
    } catch {
      return false;
    }
  },
  readProject: async ({ projectId }) => {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { spaceId: true } });
    return project?.spaceId ? { spaceId: project.spaceId } : null;
  },
  readRosterVersion: async ({ spaceId, rosterId, rosterVersionId }) => {
    const roster = await prisma.expertTeamRosterRecord.findFirst({
      where: { id: rosterId, spaceDigest: rosterDigest("space", spaceId) },
      select: { id: true },
    });
    if (!roster) return null;
    const version = await prisma.expertTeamRosterVersionRecord.findFirst({
      where: { id: rosterVersionId, rosterId },
      select: { version: true, snapshot: true },
    });
    return version ? { version: version.version, definition: version.snapshot as unknown as ExpertTeamRosterDefinition } : null;
  },
  readProjectGrant: async ({ projectId, rosterId, rosterVersionId }) => {
    const grant = await readExpertRosterProjectGrant({ projectId, rosterId, rosterVersionId });
    return grant ? { status: grant.status as "active" | "revoked" } : null;
  },
  listReadyHumanIds: async ({ projectId }) => {
    const members = await prisma.projectMember.findMany({
      where: { projectId, status: "active", role: { in: [...readyHumanRoles] } },
      select: { userId: true },
    });
    return new Set(members.map((member) => member.userId));
  },
  resolveCapability: async ({ actorUserId, projectId, capabilityVersionId }) => {
    const version = await prisma.expertCapabilityVersionRecord.findUnique({
      where: { id: capabilityVersionId },
      select: { capabilityId: true, version: true },
    });
    if (!version) return { ready: false, reason: "capability_version_not_found" };
    try {
      const result = await resolveCapabilityReadiness({
        actorUserId, projectId, capabilityId: version.capabilityId,
        capabilityVersionId, version: version.version,
      });
      return { ready: result.ready, ...(result.ready ? {} : { reason: result.reason }) };
    } catch {
      return { ready: false, reason: "capability_readiness_error" };
    }
  },
};

export interface ResolveExpertRosterReadinessInput {
  actorUserId: string;
  projectId: string;
  rosterId: string;
  rosterVersionId: string;
}

export interface ExpertRosterReadinessResult {
  ready: boolean;
  reasons: ExpertRosterReadinessReason[];
  rosterVersionId: string;
}

export async function resolveExpertRosterReadiness(
  input: ResolveExpertRosterReadinessInput,
  deps: ExpertRosterReadinessDependencies = defaults,
): Promise<ExpertRosterReadinessResult> {
  if (!await deps.authorizeProject({ userId: input.actorUserId, projectId: input.projectId })) {
    throw new ExpertRosterReadinessCommandError("roster_forbidden", "没有当前项目的读取权限");
  }
  const project = await deps.readProject({ projectId: input.projectId });
  if (!project?.spaceId) throw new ExpertRosterReadinessCommandError("roster_project_not_found", "项目不存在");
  const version = await deps.readRosterVersion({
    spaceId: project.spaceId, rosterId: input.rosterId, rosterVersionId: input.rosterVersionId,
  });
  if (!version) throw new ExpertRosterReadinessCommandError("roster_version_not_found", "名册版本不存在");
  const grant = await deps.readProjectGrant({
    projectId: input.projectId, rosterId: input.rosterId, rosterVersionId: input.rosterVersionId,
  });
  if (!grant) {
    return { ready: false, reasons: [{ code: "project_grant_missing" }], rosterVersionId: input.rosterVersionId };
  }
  if (grant.status !== "active") {
    return { ready: false, reasons: [{ code: "project_grant_revoked" }], rosterVersionId: input.rosterVersionId };
  }
  const [readyHumanIds, capabilityReadiness] = await Promise.all([
    deps.listReadyHumanIds({ projectId: input.projectId }),
    (async () => {
      const map = new Map<string, { ready: boolean; reason?: string }>();
      const digests = [...new Set(version.definition.roles.flatMap((role) => role.capabilityVersionDigests))];
      for (const digest of digests) {
        map.set(digest, await deps.resolveCapability({
          actorUserId: input.actorUserId, projectId: input.projectId, capabilityVersionId: digest,
        }));
      }
      return map;
    })(),
  ]);
  const result = resolveRosterReadiness(version.definition, { readyHumanIds, capabilityReadiness });
  return { ...result, rosterVersionId: input.rosterVersionId };
}
