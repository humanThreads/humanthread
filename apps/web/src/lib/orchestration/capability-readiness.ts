import { assertCanReadProject, collaborationDigest, prisma } from "@humanthread/db";
import {
  checkCapabilityReadiness,
  type CapabilityDefinition,
  type CapabilityReadinessReason,
} from "@humanthread/orchestration-core";

export type CapabilityReadinessCommandErrorCode =
  | "capability_forbidden"
  | "capability_project_not_found"
  | "capability_not_found"
  | "capability_version_not_found";

export class CapabilityReadinessCommandError extends Error {
  readonly code: CapabilityReadinessCommandErrorCode;

  constructor(code: CapabilityReadinessCommandErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CapabilityReadinessCommandError";
    this.code = code;
  }
}

export interface CapabilityReadinessDependencies {
  authorize(input: { userId: string; projectId: string }): Promise<boolean>;
  readProject(input: { projectId: string }): Promise<{ spaceId: string } | null>;
  readCapability(input: { spaceId: string; capabilityId: string }): Promise<{ spaceId: string; publishedVersion: number } | null>;
  readVersion(input: { spaceId: string; capabilityId: string; capabilityVersionId: string; version: number }): Promise<{
    version: number;
    definition: CapabilityDefinition;
    agentProfileDigest?: string;
  } | null>;
  readGrant(input: { projectId: string; capabilityId: string; capabilityVersionId: string }): Promise<{
    status: "active" | "revoked";
    pluginKeys: string[];
  } | null>;
  readProfile(input: { spaceId: string; agentProfileDigest: string }): Promise<{
    id: string;
    status: "active" | "disabled";
    provider: string;
    model?: string;
    providerConfigReady: boolean;
    capabilities: string[];
  } | null>;
  listReadyPluginKeys(input: { projectId: string }): Promise<ReadonlySet<string>>;
  isWorkerReady(input: { projectId: string; spaceId: string }): Promise<boolean>;
}

const defaults: CapabilityReadinessDependencies = {
  authorize: async ({ userId, projectId }) => {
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
  readCapability: async ({ spaceId, capabilityId }) => {
    const row = await prisma.expertCapabilityRecord.findFirst({
      where: { id: capabilityId, spaceDigest: collaborationDigest("space", spaceId) },
      select: { id: true, publishedVersion: true },
    });
    return row ? { spaceId, publishedVersion: row.publishedVersion } : null;
  },
  readVersion: async ({ spaceId, capabilityId, capabilityVersionId }) => {
    const capability = await prisma.expertCapabilityRecord.findFirst({
      where: { id: capabilityId, spaceDigest: collaborationDigest("space", spaceId) },
      select: { id: true },
    });
    if (!capability) return null;
    const version = await prisma.expertCapabilityVersionRecord.findFirst({
      where: { id: capabilityVersionId, capabilityId },
      select: { version: true, definition: true, agentProfileDigest: true },
    });
    return version ? {
      version: version.version,
      definition: version.definition as unknown as CapabilityDefinition,
      ...(version.agentProfileDigest ? { agentProfileDigest: version.agentProfileDigest } : {}),
    } : null;
  },
  readGrant: async ({ projectId, capabilityId, capabilityVersionId }) => {
    const row = await prisma.projectCapabilityGrantRecord.findFirst({
      where: {
        projectDigest: collaborationDigest("project", projectId),
        capabilityId,
        capabilityVersionId,
      },
      select: { status: true, pluginKeys: true },
    });
    return row ? { status: row.status as "active" | "revoked", pluginKeys: Array.isArray(row.pluginKeys) ? row.pluginKeys as string[] : [] } : null;
  },
  readProfile: async ({ spaceId, agentProfileDigest }) => {
    const rows = await prisma.agentProfile.findMany({
      where: { spaceId, status: "active" },
      select: { id: true, status: true, provider: true, model: true, providerConfig: true, capabilities: true },
    });
    const row = rows.find((profile) => collaborationDigest("agent-profile", profile.id) === agentProfileDigest);
    if (!row) return null;
    const providerConfig = row.providerConfig && typeof row.providerConfig === "object" && !Array.isArray(row.providerConfig)
      ? row.providerConfig as Record<string, unknown>
      : {};
    return {
      id: row.id,
      status: row.status as "active" | "disabled",
      provider: row.provider,
      ...(row.model ? { model: row.model } : {}),
      providerConfigReady: Object.keys(providerConfig).length > 0,
      capabilities: Array.isArray(row.capabilities) ? row.capabilities.filter((item): item is string => typeof item === "string") : [],
    };
  },
  listReadyPluginKeys: async ({ projectId }) => {
    const rows = await prisma.companyPluginProjectGrant.findMany({
      where: { projectId, status: "active" },
      select: { installation: { select: { packageId: true } } },
    });
    return new Set<string>(rows.map((row) => row.installation.packageId));
  },
  isWorkerReady: async ({ projectId, spaceId }) => {
    const cutoff = new Date(Date.now() - 10 * 60_000);
    const [pool, worker] = await Promise.all([
      prisma.workerPool.findFirst({
        where: { status: "active", lastSeenAt: { gt: cutoff }, projects: { some: { id: projectId } } },
        select: { id: true },
      }),
      prisma.agentWorker.findFirst({
        where: { spaceId, status: "active", lastHeartbeatAt: { gt: cutoff } },
        select: { id: true },
      }),
    ]);
    return Boolean(pool || worker);
  },
};

export interface ResolveCapabilityReadinessInput {
  actorUserId: string;
  projectId: string;
  capabilityId: string;
  capabilityVersionId: string;
  version: number;
}

export interface CapabilityReadinessResult {
  ready: boolean;
  reason: CapabilityReadinessReason;
  evidence: Record<string, unknown>;
  capabilityVersionId: string;
}

export async function resolveCapabilityReadiness(
  input: ResolveCapabilityReadinessInput,
  deps: CapabilityReadinessDependencies = defaults,
): Promise<CapabilityReadinessResult> {
  if (!await deps.authorize({ userId: input.actorUserId, projectId: input.projectId })) {
    throw new CapabilityReadinessCommandError("capability_forbidden", "没有当前项目的读取权限");
  }
  const project = await deps.readProject({ projectId: input.projectId });
  if (!project?.spaceId) throw new CapabilityReadinessCommandError("capability_project_not_found", "项目不存在");
  const capability = await deps.readCapability({ spaceId: project.spaceId, capabilityId: input.capabilityId });
  if (!capability || capability.spaceId !== project.spaceId) {
    throw new CapabilityReadinessCommandError("capability_not_found", "能力不存在或不属于项目空间");
  }
  const version = await deps.readVersion({
    spaceId: project.spaceId,
    capabilityId: input.capabilityId,
    capabilityVersionId: input.capabilityVersionId,
    version: input.version,
  });
  if (!version) throw new CapabilityReadinessCommandError("capability_version_not_found", "能力版本不存在");
  const grant = await deps.readGrant({
    projectId: input.projectId,
    capabilityId: input.capabilityId,
    capabilityVersionId: input.capabilityVersionId,
  });
  const profile = version.agentProfileDigest
    ? await deps.readProfile({ spaceId: project.spaceId, agentProfileDigest: version.agentProfileDigest })
    : null;
  const readyPluginKeys = await deps.listReadyPluginKeys({ projectId: input.projectId });
  const workerReady = await deps.isWorkerReady({ projectId: input.projectId, spaceId: project.spaceId });
  const result = checkCapabilityReadiness({
    projectId: input.projectId,
    capability: {
      id: input.capabilityId,
      publishedVersion: capability.publishedVersion,
      definition: version.definition,
    },
    requestedVersion: input.version,
    grant: grant ? {
      projectId: input.projectId,
      capabilityId: input.capabilityId,
      version: input.version,
      status: grant.status,
      pluginKeys: grant.pluginKeys,
    } : null,
    profile: profile ? {
      id: profile.id,
      status: profile.status,
      provider: profile.provider,
      ...(profile.model ? { model: profile.model } : {}),
      providerConfigReady: profile.providerConfigReady,
    } : null,
    readyToolKeys: new Set(profile?.capabilities ?? []),
    readyPluginKeys,
    workerReady,
  });
  return { ...result, capabilityVersionId: input.capabilityVersionId };
}
