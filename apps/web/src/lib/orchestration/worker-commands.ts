import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  appendOrchestrationEvents,
  appendLoopAttemptEvents,
  acknowledgeTuiPageInteractionCallback,
  buildAccessibleProjectWhere,
  claimAgentRun,
  completeLoopNode,
  fingerprintJsonValue,
  heartbeatAgentRun,
  isWorkerProcessStillAlive,
  matchesAgentRunCapabilities,
  readResumedPageHandoff,
  prisma,
  openTuiPageInteraction,
  requestRuntimeIntervention,
  scheduledTaskProjectDigest,
  resolveProjectEnvironmentSecrets,
  resolveWorkerModelSiteSecret,
  boundedPersistenceId,
  decryptWorkerSecret,
  resolveProjectPluginExecutionFacts,
  gatewayProjectDigest,
  waitWorkerPluginAttempt,
  waitForLoopNodeConfiguration,
  type ConfigurationGateDependencies,
} from "@humanthread/db";
import { deriveTaskBranch, readLoopGraphFeatureFlags, validateLease } from "@humanthread/orchestration-core";
import { liveSessionExpiresAt } from "../live-session/live-session-ttl";
import type { OrchestrationEventsTx } from "@humanthread/db";
import {
  agentWorkerCapabilitySnapshotSchema,
  withWorkerCommunicationLanguage,
  withWorkerCommunicationContext,
  builtInDecisionRouterContract,
  buildLocalAgentWorkerId,
  loopAgentEventBatchSchema,
  loopAssignmentSchema,
  loopAssignmentV2Schema,
  loopExecutionPhaseSchema,
  loopNodeResultSchema,
  parsePublishedLoopGraph,
  stableNodeId,
  runGraphSnapshotSchema,
  runGraphSnapshotV2Schema,
  matchesWorkerBranchPattern,
  isValidWorkerBranchName,
  workerExecutionSnapshotSchema,
  workerExecutionIdentitySchema,
  type WorkerExecutionIdentity,
  projectRepositoryConfigurationSchema,
  repositoryConfigurationAllowsRun,
  repositoryCredentialSecretNames,
  normalizeProjectMcpConfiguration,
  projectMcpConfigurationAllowsRun,
  projectMcpRuntimeServers,
  projectMcpSecretNames,
  projectResourcePolicyDigest,
  resolveProjectResourceDecision,
  type ProjectMcpRuntimeServer,
  type ProjectResourceDecision,
  type AgentWorkerCapabilitySnapshot,
  type LoopAgentEvent,
  type LoopAssignment,
  type LoopAssignmentV2,
  type LoopNodeResult,
  type LocalRouteDecision,
  type WorkerExecutionSnapshot,
  type WorkerNetworkPolicyObservation,
  type PluginWorkerCapability,
  type WorkerPluginArchive,
  type WorkerResourceObservation,
  type WorkerPluginWait,
  workerPluginWaitSchema,
  loopChecklistCreatedPayloadSchema,
  loopChecklistUpdatedPayloadSchema,
  pluginExecutionResumeSchema,
  type PluginExecutionResume,
} from "../../../../../packages/shared/src/index";
import type { LoopActionAuthorizationResult } from "./loop-action-authorization";
import { saveLoopReviewArtifact } from "./loop-review-artifacts";
import {
  bindTemporaryReviewPages,
  registerTemporaryReviewPage,
  TEMPORARY_REVIEW_PAGE_MAX_PER_INTERACTION,
} from "../workflow-interaction/temporary-review-page";
import {
  attemptKeyOf,
  registerTuiPageInteraction,
  TUI_PAGE_AWAIT_WINDOW_MS,
} from "../tui-page-interactions/page-interactions";

type RunRecord = { id: string; taskId: string | null; status: string; workerId: string | null; leaseGeneration: number; leaseExpiresAt: Date | null; lastEventSequence: number };
type LeaseInput = { runId: string; workerId: string; leaseGeneration: number; now: Date };
type Dependencies<TResult> = { loadRun(runId: string): Promise<RunRecord | null>; persist(input: unknown): Promise<TResult> };

type GraphRunRecord = RunRecord & {
  projectId?: string | null;
  loopRunId: string | null;
  loopNodeRunId: string | null;
  loopNodeAttemptId: string | null;
  attempt: number;
  nodeRunVersion: number;
  nodeRunAttemptCount: number;
  attemptVersion: number;
  checkpoint: unknown;
  inputSnapshot?: unknown;
  linuxWorkerPoolSessionId?: string | null;
  executionSnapshot?: unknown;
  node?: unknown;
};

type WorkerCheckpointEnvelope = {
  protocol: "loop-worker-checkpoint/v1";
  commandId: string;
  fingerprint: string;
  value: unknown;
};

type ClaimLoopAssignmentInput = {
  userId: string;
  workerId: string;
  deviceId: string;
  capabilities: string[];
  activeAgentRunIds?: string[];
  acceptAssignments?: boolean;
  now: Date;
  leaseDurationMs: number;
  /** Claim only projects bound to an execution gateway and return no credentials. */
  executionGatewayMode?: boolean;
  agentRunId?: string;
  loopRunId?: string;
  loopNodeRunId?: string;
  loopNodeAttemptId?: string;
};

export type ClaimLinuxWorkerAssignmentInput = {
  poolId: string;
  sessionId: string;
  instanceId: string;
  /**
   * Process generation recorded by the authenticated session. Stamped onto the
   * claimed run so a reconnect can be matched to the same process.
   */
  processEpoch: string;
  /** Docker workers own an isolated volume; Kubernetes replicas share storage and may switch. */
  runtime?: "docker" | "kubernetes";
  /** Claim only projects bound to an execution gateway and return no credentials. */
  executionGatewayMode?: boolean;
  agentRunId?: string;
  loopRunId?: string;
  loopNodeRunId?: string;
  loopNodeAttemptId?: string;
  ownerType: "personal" | "company";
  ownerUserId: string | null;
  companyId: string | null;
  capabilities: Record<string, unknown>;
  /**
   * Session health is resolved from the authenticated Worker session. Missing
   * observations fail closed rather than pretending the Worker is idle.
   */
  health?: "idle" | "running" | "degraded";
  /** Measurements reported by the authenticated Worker session, never inferred. */
  resources?: WorkerResourceObservation & {
    durationMs?: number;
    costUsd?: number;
  };
  networkPolicies?: WorkerNetworkPolicyObservation[];
  assetKinds?: Array<"text" | "image" | "video" | "node">;
  secretScopes?: Array<"project" | "company">;
  requestedConcurrency: number;
  maxConcurrentRuns: number;
  resourceLimits: { gpuConcurrency: number; unityBuildConcurrency: number };
  acceptAssignments: boolean;
  now: Date;
  leaseDurationMs: number;
};

type WorkerHeartbeatTx = {
  agentRun: {
    findUnique(args: unknown): Promise<{
      taskId: string | null;
      workerId: string | null;
      loopNodeAttempt: { id: string; status: string; attempt: number } | null;
      linuxWorkerPoolSessionId: string | null;
      workerProcessEpoch: string | null;
      leaseGeneration: number;
      leaseExpiresAt: Date | null;
      status: string;
      loopNodeRun: { id: string; loopRunId: string; nodeKey: string; status: string; attemptCount: number; loopRun: { engineKind: string | null; status: string } } | null;
    } | null>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  workerPoolSession: {
    findUnique(args: unknown): Promise<{ id: string; processEpoch: string | null; status: string; revokedAt: Date | null; expiresAt: Date } | null>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  workerPool: { updateMany(args: unknown): Promise<{ count: number }> };
  loopNodeRun: { findFirst(args: unknown): Promise<{ id: string } | null> };
  liveSession: { updateMany(args: unknown): Promise<{ count: number }> };
  orchestrationAggregateSequence: {
    upsert(args: unknown): Promise<{ sequence: number }>;
  };
  orchestrationEvent: { createMany(args: unknown): Promise<unknown> };
  outboxMessage: { createMany(args: unknown): Promise<unknown> };
};

type WorkerHeartbeatDb = {
  $transaction<T>(callback: (tx: WorkerHeartbeatTx) => Promise<T>): Promise<T>;
};

export type HeartbeatLinuxWorkerAssignmentInput = {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  /**
   * Process generation the Worker is currently running. The platform compares
   * it against the session and the run so a reconnect after the lease expired
   * renews the Attempt instead of orphaning it.
   */
  processEpoch: string;
  leaseGeneration: number;
  commandId: string;
  now: Date;
  leaseDurationMs: number;
};

export type AppendLinuxWorkerAssignmentEventsInput = {
  agentRunId: string;
  sessionId: string;
  leaseGeneration: number;
  commandId: string;
  loopNodeAttemptId: string;
  events: LoopAgentEvent[];
  now: Date;
};

export type SaveLinuxWorkerAssignmentCheckpointInput = {
  agentRunId: string;
  sessionId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  checkpoint: unknown;
  now: Date;
};

export type CompleteLinuxWorkerAssignmentInput = {
  agentRunId: string;
  sessionId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  result: LoopNodeResult;
  routeDecision?: LocalRouteDecision;
  now: Date;
};

export type LinuxWorkerPluginWaitResolution =
  | { kind: "result"; result: LoopNodeResult }
  | { kind: "plugin_wait"; wait: WorkerPluginWait };

export function resolveLinuxWorkerPluginWait(result: LoopNodeResult): LinuxWorkerPluginWaitResolution {
  const output = recordValue(result.output);
  if (!Object.hasOwn(output, "pluginWait")) return { kind: "result", result };
  return {
    kind: "plugin_wait",
    wait: workerPluginWaitSchema.parse(output.pluginWait),
  };
}

function assertLinuxWorkerPluginWaitIdentity(
  run: GraphRunRecord,
  input: CompleteLinuxWorkerAssignmentInput,
): void {
  const execution = recordValue(run.inputSnapshot);
  const plugin = recordValue(execution.plugin);
  const snapshot = recordValue(execution.workerExecutionSnapshot);
  const frozenPlugin = Object.keys(snapshot).length > 0 ? recordValue(snapshot.plugin) : plugin;
  const node = recordValue(run.node);
  if (
    node.type !== "extension_action"
    || typeof frozenPlugin.packageId !== "string"
    || typeof frozenPlugin.version !== "string"
    || typeof frozenPlugin.digest !== "string"
    || typeof frozenPlugin.nodeType !== "string"
    || typeof frozenPlugin.projectGrantId !== "string"
    || node.packageId !== frozenPlugin.packageId
    || node.packageVersion !== frozenPlugin.version
    || node.packageDigest !== frozenPlugin.digest
    || node.nodeType !== frozenPlugin.nodeType
    || node.projectGrantId !== frozenPlugin.projectGrantId
    || input.loopRunId !== run.loopRunId
    || input.loopNodeRunId !== run.loopNodeRunId
    || input.loopNodeAttemptId !== run.loopNodeAttemptId
    || input.attemptNo !== run.attempt
  ) {
    throw Object.assign(new Error("Plugin wait is not authorized for this frozen node"), {
      code: "plugin_wait_forbidden",
    });
  }
}

export type WriteLinuxWorkerChecklistInput = {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  operation: "create" | "update";
  payload: Record<string, unknown>;
  now: Date;
};

export type RequestLinuxWorkerInterventionInput = {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  commandId: string;
  reason: string;
  evidence?: unknown;
  suggestedRoute?: string;
  /**
   * Rendered HTML pages the human must read to answer. They are proxied from
   * short-lived process memory, never stored as platform artifacts.
   */
  pages?: Array<{ fileName: string; html: string }>;
  now: Date;
};

export type ReadLinuxWorkerAssignmentSequenceInput = {
  agentRunId: string;
  sessionId: string;
  now: Date;
};

export type WriteLocalWorkerChecklistInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  operation: "create" | "update";
  payload: Record<string, unknown>;
  now: Date;
};

export type RequestLocalWorkerInterventionInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  reason: string;
  evidence?: unknown;
  suggestedRoute?: string;
  pages?: Array<{ fileName: string; html: string }>;
  now: Date;
};

type LinuxWorkerClaimCandidate = {
  id: string;
  createdAt: Date;
  projectId: string | null;
  project: { ownerType: string; ownerUserId: string | null; companyId: string | null; environmentConfiguration?: unknown; repositoryConfiguration?: unknown; mcpConfiguration?: unknown } | null;
  attempt: number;
  leaseGeneration: number;
  lastEventSequence: number;
  inputSnapshot: unknown;
  loopNodeAttempt: {
    id: string;
    status: string;
    attempt: number;
    version: number;
    checkpoint: unknown;
  } | null;
  agentProfile: { id: string; provider: string; status: string; capabilities: unknown };
  loopNodeRun: { id: string; nodeKey: string; status: string; attemptCount: number; activationNo: number; version: number } | null;
  loopRun: {
    id: string;
    inputSnapshot: unknown;
    bindingSnapshot: unknown;
    executionSnapshot: unknown;
    grantSnapshot: unknown;
    policySnapshot: unknown;
    runGraphSnapshot: unknown;
    task: TaskExecutionContext & {
      title: string;
      description: string;
      contentMarkdown: string;
      linuxWorkerPoolId?: string | null;
      linuxWorkerInstanceId?: string | null;
      assigneeUserId: string | null;
      createdById: string;
    } | null;
    scheduledTaskRun: {
      id: string;
      taskSnapshot: unknown;
      contentSnapshot: string | null;
    } | null;
    parentLoopRun: {
      id: string;
      projectId: string | null;
      scheduledTaskRunId: string | null;
      inputSnapshot: unknown;
    } | null;
    loopVersion: { id: string; loopDefinitionId: string; graph: unknown } | null;
  } | null;
};

type WorkerScanPosition = { createdAt: string; orderKey: string };
type WorkerScanRecord = { id: string; version: number; cursor: unknown; highWater: unknown };

export type LinuxWorkerClaimDependencies = {
  tx: {
    workerClaimScanCursor: {
      upsert(args: unknown): Promise<WorkerScanRecord>;
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    agentRun: {
      count(args: { where: unknown }): Promise<number>;
      findMany(args: unknown): Promise<LinuxWorkerClaimCandidate[]>;
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    task: {
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    loopNodeRun: {
      findFirst(args: unknown): Promise<{ id: string } | null>;
      findMany(args: unknown): Promise<Array<{ id: string; loopRunId: string; nodeKey: string }>>;
      groupBy(args: unknown): Promise<Array<{ loopRunId: string; nodeKey: string; _max: { activationNo: number | null } }>>;
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    workflowInteraction: {
      findMany(args: unknown): Promise<Array<{
        id: string;
        version: number;
        policySnapshot: unknown;
        /** Closed-intervention resolution, when this row is a runtime intervention. */
        decision?: unknown;
      }>>;
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    orchestrationAggregateSequence: { upsert(args: unknown): Promise<{ sequence: number }> };
    orchestrationEvent: { createMany(args: unknown): Promise<unknown> };
    outboxMessage: { createMany(args: unknown): Promise<unknown> };
    projectScheduledTaskRun: {
      findUnique(args: unknown): Promise<{
        id: string;
        scheduledTaskId: string;
        projectDigest?: string | null;
        scheduledTask?: { projectDigest?: string | null } | null;
        taskSnapshot: unknown;
        contentSnapshot: string | null;
      } | null>;
    };
    gatewayProjectBinding: {
      findMany(args: unknown): Promise<Array<{ projectDigest: string }>>;
    };
  };
  flags: { graphV1: boolean };
  resolveModelSiteSecret(input: {
    scope: { ownerType: "personal" | "company"; ownerUserId: string | null; companyId: string | null };
    siteId: string;
  }): Promise<{
    id: string;
    endpoint: string;
    apiKeyReference: string;
    apiKey: string;
    routeId?: string;
  }>;
  resolveModelSiteRoute?(input: {
    scope: { ownerType: "personal" | "company"; ownerUserId: string | null; companyId: string | null };
    siteId: string;
    provider: "codex" | "deepseek" | "claude";
    model: string;
  }): Promise<{
    id: string;
    provider: "codex" | "deepseek" | "claude";
    endpoint: string;
    apiKeyReference: string;
    apiKey: string;
    routeId: string;
  } | null>;
  resolveProjectEnvironmentSecrets(input: {
    projectId: string;
    names: string[];
  }): Promise<Record<string, string>>;
  resolvePluginExecutionFacts?(input: {
    companyId: string;
    projectId: string;
    packageId: string;
    version: string;
    digest: string;
    nodeType: string;
    projectGrantId: string;
    now: Date;
    expiresAt: Date;
  }): Promise<{
    installationId: string;
    installationVersionId: string;
    packageVersionId: string;
    projectId: string;
    projectGrantId: string;
    packageId: string;
    version: string;
    digest: string;
    publisherId: string;
    nodeType: string;
    entry: string;
    permissions: string[];
    credentialScopes: Array<{
      name: string;
      purpose: "database" | "git" | "license" | "mcp" | "other";
    }>;
    networkPolicy: "none" | "allowlisted" | "internet";
    resourceRequirements: {
      cpu?: number;
      memoryMb?: number;
      gpu?: boolean;
      diskMb?: number;
      network?: "none" | "allowlisted" | "internet";
      timeoutMs: number;
    };
    pluginPackage: WorkerPluginArchive;
  } | null>;
  waitForNodeConfiguration?(input: Parameters<typeof waitForLoopNodeConfiguration>[0]): Promise<unknown>;
};

type ClaimExecutionConfigurationInput = {
  command: Pick<ClaimLoopAssignmentInput, "userId" | "workerId" | "deviceId" | "capabilities">;
  projectId: string;
  agentProfile: { id: string; provider: string; status: string };
  worker: { id: string; localDeviceId: string | null; status: string };
  bindingSnapshot: unknown;
  workspace: {
    id: string;
    projectId: string;
    userId: string;
    localDeviceId: string;
    status: string;
    configurationVersion: number;
    pathFingerprint: string;
  } | null;
  runtime: {
    id: string;
    userId: string;
    localDeviceId: string;
    provider: string;
    status: string;
    version: number;
  } | null;
  liveGrantScopes: unknown[];
};

type ScheduledTaskRunSelection = {
  id: string;
  taskSnapshot: unknown;
  contentSnapshot: string | null;
};

type ScheduledTaskRunReference = {
  scheduledTaskId: string | null;
  scheduledTaskRunId: string;
};

export async function resolveScheduledTaskRunForClaim(input: {
  projectId: string;
  direct: ScheduledTaskRunSelection | null;
  inputSnapshot: unknown;
  parent?: {
    id: string;
    projectId: string | null;
    scheduledTaskRunId?: string | null;
    inputSnapshot?: unknown;
  } | null;
  loadRun(scheduledTaskRunId: string): Promise<{
    id: string;
    scheduledTaskId: string;
    projectDigest?: string | null;
    scheduledTask?: { projectDigest?: string | null } | null;
    taskSnapshot: unknown;
    contentSnapshot: string | null;
  } | null>;
}): Promise<ScheduledTaskRunSelection | null> {
  const directReference = input.direct ? { scheduledTaskId: null, scheduledTaskRunId: input.direct.id } : null;
  const snapshotReference = scheduledTaskRunReference(input.inputSnapshot);
  const reference = directReference ?? snapshotReference;
  if (!reference) return null;
  if (input.direct && snapshotReference && snapshotReference.scheduledTaskRunId !== input.direct.id) {
    throw configurationRequired();
  }
  if (input.parent) {
    if (input.parent.projectId && input.parent.projectId !== input.projectId) throw configurationRequired();
    const parentReference = input.parent.scheduledTaskRunId
      ? { scheduledTaskId: null, scheduledTaskRunId: input.parent.scheduledTaskRunId }
      : scheduledTaskRunReference(input.parent.inputSnapshot);
    if (parentReference && parentReference.scheduledTaskRunId !== reference.scheduledTaskRunId) {
      throw configurationRequired();
    }
  }
  const loaded = await input.loadRun(reference.scheduledTaskRunId);
  const loadedProjectDigest = loaded?.projectDigest ?? loaded?.scheduledTask?.projectDigest ?? null;
  if (!loaded || loaded.id !== reference.scheduledTaskRunId
    || loadedProjectDigest !== scheduledTaskProjectDigest(input.projectId)
    || (reference.scheduledTaskId !== null && loaded.scheduledTaskId !== reference.scheduledTaskId)) {
    throw configurationRequired();
  }
  return {
    id: loaded.id,
    taskSnapshot: loaded.taskSnapshot,
    contentSnapshot: loaded.contentSnapshot,
  };
}

function scheduledTaskRunReference(value: unknown): ScheduledTaskRunReference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const scheduledTaskRunId = record.scheduledTaskRunId;
  if (typeof scheduledTaskRunId !== "string" || !/^[a-f0-9]{32}$/u.test(scheduledTaskRunId)) return null;
  const scheduledTaskId = typeof record.scheduledTaskId === "string" && /^[a-f0-9]{32}$/u.test(record.scheduledTaskId)
    ? record.scheduledTaskId
    : null;
  return { scheduledTaskId, scheduledTaskRunId };
}

type CompleteLoopAssignmentInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  result: LoopNodeResult;
  routeDecision?: LocalRouteDecision;
  now: Date;
};

export type UploadLoopAssignmentArtifactInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  relativePath: string;
  content: string;
  now: Date;
};

type AppendLoopAssignmentEventsInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  loopNodeAttemptId: string;
  events: LoopAgentEvent[];
  now: Date;
};

const EXECUTION_PHASE_EVENT_TYPE = "loop.node.execution_phase_changed";

function assertExecutionPhaseEvents(batch: { events: LoopAgentEvent[] }): void {
  for (const event of batch.events) {
    if (event.eventType !== EXECUTION_PHASE_EVENT_TYPE) continue;
    const parsed = loopExecutionPhaseSchema.safeParse(event.payloadSummary);
    if (!parsed.success) {
      throw Object.assign(new Error("Execution phase payload is invalid"), { code: "validation_failed" });
    }
  }
}

type GraphMutationInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  now: Date;
};

export function buildLoopAssignmentExecutionView(value: unknown): LoopAssignment["graph"] {
  return parsePublishedLoopGraph(value);
}

function frozenWorkerRunGraph(run: {
  runGraphSnapshot: unknown;
  loopVersion: { id: string; loopDefinitionId: string; graph: unknown };
}): LoopAssignment["graph"] {
  if (run.runGraphSnapshot === null || run.runGraphSnapshot === undefined) return buildLoopAssignmentExecutionView(run.loopVersion.graph);
  const v2 = runGraphSnapshotV2Schema.safeParse(run.runGraphSnapshot);
  const v1 = runGraphSnapshotSchema.safeParse(run.runGraphSnapshot);
  const snapshot = v2.success ? v2.data : v1.success ? v1.data : null;
  if (!snapshot) throw configurationRequired();
  const versions = snapshot.loopVersions.filter((version) => version.loopVersionId === run.loopVersion.id && version.loopDefinitionId === run.loopVersion.loopDefinitionId);
  if (versions.length !== 1) throw configurationRequired();
  // Frozen platform graphs own topology and stable node identity. Execution
  // fields (prompt, action, schemas) live on the referenced published version.
  const execution = buildLoopAssignmentExecutionView(run.loopVersion.graph);
  const frozen = versions[0]!.graph;
  const nodes = frozen.nodes.map((node) => {
    const definition = execution.nodes.find((candidate) => candidate.key === node.key && candidate.type === node.type);
    if (!definition) throw configurationRequired();
    // Project only platform fields supported by the execution contract.
    return {
      ...definition,
      nodeId: node.nodeId,
      label: node.label,
      offlinePolicy: node.offlinePolicy,
      requiredCapabilities: node.requiredCapabilities,
      workerRequirements: node.workerRequirements,
    };
  });
  return { ...execution, limits: frozen.limits, nodes, edges: frozen.edges };
}

export function resolveWorkerExecutionSnapshot(input: {
  builtInAction?: "worker.git.sync";
  workerPoolId: string;
  resourcePolicyVersion: `sha256:${string}`;
  workerInstanceId?: string;
  repository: {
    url: string;
    branch: string;
    taskGit?: { taskId: string; shortId: string; baseBranch: string };
    sync?: { version: 1; remote: "origin"; policy: "merge_source"; branch: string };
    branchPolicy: { allowedBranches: string[] };
  } | null;
  stageConfigurations: Record<string, {
    provider?: "codex" | "deepseek" | "claude";
    siteId: string;
    model: string;
    reasoningEffort: string;
    requireGitDelivery?: boolean;
  }>;
  modelSites: Array<{
    id: string;
    provider?: "codex" | "deepseek" | "claude";
    endpoint: string;
    apiKeyReference: string;
  }>;
  nodeKey: string;
  requiredCapabilities: string[];
  plugin?: {
    installationId: string;
    installationVersionId: string;
    packageVersionId: string;
    projectGrantId: string;
    packageId: string;
    version: string;
    digest: string;
    publisherId: string;
    nodeType: string;
    entry: string;
    permissions: string[];
    credentialScopes: Array<{
      name: string;
      purpose: "database" | "git" | "license" | "mcp" | "other";
    }>;
    networkPolicy: "none" | "allowlisted" | "internet";
    /** 公司策略下发的 remote_connector 端点。 */
    provisionedBaseUrl?: string;
    pluginPackage: WorkerPluginArchive;
  };
  requireGitDelivery: boolean;
  grants: unknown[];
}): WorkerExecutionSnapshot {
  const stage = input.stageConfigurations[input.nodeKey];
  if (input.plugin) {
    const parsed = workerExecutionSnapshotSchema.safeParse({
      version: 1,
      workerPoolId: input.workerPoolId,
      resourcePolicyVersion: input.resourcePolicyVersion,
      ...(input.workerInstanceId === undefined ? {} : { workerInstanceId: input.workerInstanceId }),
      ...(input.repository === null ? {} : { repository: input.repository }),
      plugin: {
        installationId: input.plugin.installationId,
        installationVersionId: input.plugin.installationVersionId,
        packageVersionId: input.plugin.packageVersionId,
        packageId: input.plugin.packageId,
        version: input.plugin.version,
        digest: input.plugin.digest,
        publisherId: input.plugin.publisherId,
        nodeType: input.plugin.nodeType,
        entry: input.plugin.entry,
        permissions: input.plugin.permissions,
        credentialScopes: input.plugin.credentialScopes,
        projectGrantId: input.plugin.projectGrantId,
        networkPolicy: input.plugin.networkPolicy,
        // 策略下发的 remote_connector 端点：漏掉会让执行期永远拿不到策略地址。
        ...(input.plugin.provisionedBaseUrl === undefined ? {} : { provisionedBaseUrl: input.plugin.provisionedBaseUrl }),
        package: input.plugin.pluginPackage,
      },
      resources: {
        gpu: input.requiredCapabilities.includes("gpu"),
        unityBuild: input.requiredCapabilities.includes("unity") || input.requiredCapabilities.includes("unity_build"),
      },
      deliveryPolicy: { requireGitDelivery: false },
      grants: input.grants,
      logPolicy: { redactCredentials: true },
    });
    if (!parsed.success) throw configurationRequired();
    return parsed.data;
  }
  if (!stage) {
    if (input.builtInAction !== "worker.git.sync") throw configurationRequired();
    const parsed = workerExecutionSnapshotSchema.safeParse({
      version: 1,
      workerPoolId: input.workerPoolId,
      resourcePolicyVersion: input.resourcePolicyVersion,
      ...(input.workerInstanceId === undefined ? {} : { workerInstanceId: input.workerInstanceId }),
      repository: input.repository,
      resources: {
        gpu: input.requiredCapabilities.includes("gpu"),
        unityBuild: input.requiredCapabilities.includes("unity") || input.requiredCapabilities.includes("unity_build"),
      },
      deliveryPolicy: { requireGitDelivery: false },
      grants: input.grants,
      logPolicy: { redactCredentials: true },
    });
    if (!parsed.success) throw configurationRequired();
    return parsed.data;
  }
  const site = stage ? input.modelSites.find(({ id }) => id === stage.siteId) : undefined;
  const provider = stage?.provider ?? site?.provider ?? "codex";
  if (stage && (!site || (site.provider !== undefined && site.provider !== provider))) throw configurationRequired();
  const parsed = workerExecutionSnapshotSchema.safeParse({
    version: 1,
    workerPoolId: input.workerPoolId,
    resourcePolicyVersion: input.resourcePolicyVersion,
    ...(input.workerInstanceId === undefined ? {} : { workerInstanceId: input.workerInstanceId }),
    repository: input.repository,
    ...(stage && site ? {
      model: {
        provider,
        siteId: site.id,
        endpoint: site.endpoint,
        apiKeyReference: site.apiKeyReference,
        model: stage.model,
        reasoningEffort: stage.reasoningEffort,
      },
    } : {}),
    resources: {
      gpu: input.requiredCapabilities.includes("gpu"),
      unityBuild: input.requiredCapabilities.includes("unity") || input.requiredCapabilities.includes("unity_build"),
    },
    deliveryPolicy: { requireGitDelivery: stage ? input.requireGitDelivery : false },
    grants: input.grants,
    logPolicy: { redactCredentials: true },
  });
  if (!parsed.success) throw configurationRequired();
  return parsed.data;
}

function configurationRequired(): Error & { code: "configuration_required" } {
  return Object.assign(new Error("Worker execution configuration is required"), {
    code: "configuration_required" as const,
  });
}

export function buildLoopAssignmentContract(input: {
  baseAssignment: unknown;
  runGraphSnapshot: unknown;
}): LoopAssignment | LoopAssignmentV2 {
  const baseAssignment = loopAssignmentSchema.parse(input.baseAssignment);
  const v2Snapshot = runGraphSnapshotV2Schema.safeParse(input.runGraphSnapshot);
  const v1Snapshot = runGraphSnapshotSchema.safeParse(input.runGraphSnapshot);
  const snapshot = v2Snapshot.success ? v2Snapshot.data : v1Snapshot.success ? v1Snapshot.data : null;
  if (!snapshot) return baseAssignment;
  return loopAssignmentV2Schema.parse({
    ...baseAssignment,
    contractVersion: 2 as const,
    runGraphSnapshot: snapshot,
    routerContract: builtInDecisionRouterContract,
    offlineContinuation: null,
  });
}

type HeartbeatLoopAssignmentInput = {
  agentRunId: string;
  workerId: string;
  deviceId: string;
  leaseGeneration: number;
  commandId: string;
  capabilitySnapshot: AgentWorkerCapabilitySnapshot;
  agentVersion?: string;
  now: Date;
  leaseDurationMs: number;
};

function assertLease(run: RunRecord | null, input: LeaseInput): asserts run is RunRecord {
  if (!run) throw Object.assign(new Error("AgentRun not found"), { code: "not_found" });
  const validation = validateLease({ run, workerId: input.workerId, leaseGeneration: input.leaseGeneration, now: input.now });
  if (!validation.ok) throw Object.assign(new Error("Stale or expired AgentRun lease"), { code: validation.code });
}

function assertCommandId(commandId: string): void {
  if (!commandId.trim() || commandId.length > 128) {
    throw Object.assign(new Error("Invalid worker command ID"), { code: "validation_failed" });
  }
}

function assertGraphRunIdentity(
  run: RunRecord,
  input: Pick<CompleteLoopAssignmentInput,
    "loopRunId" | "loopNodeRunId" | "loopNodeAttemptId" | "attemptNo"
  >,
): asserts run is GraphRunRecord {
  const graphRun = run as Partial<GraphRunRecord>;
  if (
    graphRun.taskId !== null
    || graphRun.loopRunId !== input.loopRunId
    || graphRun.loopNodeRunId !== input.loopNodeRunId
    || graphRun.loopNodeAttemptId !== input.loopNodeAttemptId
    || graphRun.attempt !== input.attemptNo
    || graphRun.nodeRunAttemptCount !== input.attemptNo
  ) {
    throw Object.assign(new Error("Stale or mismatched graph assignment"), { code: "stale_lease" });
  }
}

export async function claimLoopAssignment(
  input: ClaimLoopAssignmentInput,
  dependencies: {
    claim(input: ClaimLoopAssignmentInput): Promise<LoopAssignment | LoopAssignmentV2 | null>;
    authorizeAssignment?(
      assignment: LoopAssignment,
      context: { now: Date },
    ): Promise<LoopActionAuthorizationResult>;
  },
): Promise<{
  assignment: LoopAssignment | LoopAssignmentV2 | null;
  leaseGeneration: number | null;
  leaseExpiresAt: string | null;
  leaseDurationMs?: number;
}> {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  if (input.acceptAssignments === false) {
    return { assignment: null, leaseGeneration: null, leaseExpiresAt: null };
  }
  const claimed = await dependencies.claim(input);
  if (!claimed) {
    return { assignment: null, leaseGeneration: null, leaseExpiresAt: null };
  }

  const assignment = "contractVersion" in claimed && claimed.contractVersion === 2
    ? loopAssignmentV2Schema.parse(claimed)
    : loopAssignmentSchema.parse(claimed);
  if (dependencies.authorizeAssignment) {
    assertAssignmentAuthorization(
      await dependencies.authorizeAssignment(assignment, { now: input.now }),
    );
  }
  return {
    assignment,
    leaseGeneration: assignment.leaseGeneration,
    leaseExpiresAt: assignment.leaseExpiresAt,
    leaseDurationMs: input.leaseDurationMs,
  };
}

function assertAssignmentAuthorization(decision: LoopActionAuthorizationResult): void {
  if (decision.outcome === "allow" || decision.outcome === "auto_approve") return;
  if (decision.outcome === "deny") {
    throw Object.assign(new Error(decision.reasonCode), { code: "policy_denied" });
  }
  throw Object.assign(new Error(decision.reasonCode), {
    code: "approval_required",
    actionFingerprint: decision.actionFingerprint,
  });
}

export function buildClaimExecutionConfiguration(
  input: ClaimExecutionConfigurationInput,
): Pick<LoopAssignment, "runtime" | "workspace"> {
  const provider = input.agentProfile.provider;
  if (
    input.agentProfile.status !== "active"
    || (provider !== "codex" && provider !== "deepseek" && provider !== "claude")
    || input.worker.id !== input.command.workerId
    || input.worker.localDeviceId !== input.command.deviceId
    || input.worker.status !== "online"
  ) throw staleLeaseError();

  const binding = recordValue(input.bindingSnapshot);
  if (
    !stringArray(binding.allowedAgentProfileIds).includes(input.agentProfile.id)
    || !stringArray(binding.allowedProviders).includes(provider)
    || !input.command.capabilities.includes(provider)
  ) throw staleLeaseError();

  const workspace = input.workspace;
  const runtime = input.runtime;
  if (
    !workspace
    || workspace.projectId !== input.projectId
    || workspace.userId !== input.command.userId
    || workspace.localDeviceId !== input.command.deviceId
    || workspace.status !== "ready"
    || !runtime
    || runtime.userId !== input.command.userId
    || runtime.localDeviceId !== input.command.deviceId
    || runtime.provider !== provider
    || runtime.status !== "ready"
  ) throw staleLeaseError();

  const grantMatches = input.liveGrantScopes.some((scope) => {
    const grantScope = recordValue(scope);
    return stringArray(grantScope.workspaceBindingIds).includes(workspace.id)
      && stringArray(grantScope.agentProfileIds).includes(input.agentProfile.id)
      && stringArray(grantScope.providers).includes(provider)
      && stringArray(grantScope.deviceIds).includes(input.command.deviceId)
      && stringArray(grantScope.workerIds).includes(input.command.workerId);
  });
  if (!grantMatches) throw staleLeaseError();

  return {
    runtime: loopAssignmentSchema.shape.runtime.parse({
      agentProfileId: input.agentProfile.id,
      provider,
      runtimeProfileId: runtime.id,
      configurationVersion: runtime.version,
    }),
    workspace: loopAssignmentSchema.shape.workspace.parse({
      bindingId: workspace.id,
      configurationVersion: workspace.configurationVersion,
      pathFingerprint: workspace.pathFingerprint,
    }),
  };
}

export async function heartbeatLoopAssignment(
  input: HeartbeatLoopAssignmentInput,
  dependencies: {
    heartbeat(input: HeartbeatLoopAssignmentInput): Promise<{ leaseExpiresAt: Date }>;
  },
): Promise<{ leaseExpiresAt: string; leaseDurationMs: number }> {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  assertCommandId(input.commandId);
  const capabilitySnapshot = agentWorkerCapabilitySnapshotSchema.parse(
    input.capabilitySnapshot,
  );
  const result = await dependencies.heartbeat({ ...input, capabilitySnapshot });
  return {
    leaseExpiresAt: result.leaseExpiresAt.toISOString(),
    leaseDurationMs: input.leaseDurationMs,
  };
}

export async function heartbeatLinuxWorkerAssignment(
  input: HeartbeatLinuxWorkerAssignmentInput,
  dependencies: {
    heartbeat(input: HeartbeatLinuxWorkerAssignmentInput): Promise<{ leaseExpiresAt: Date }>;
  },
): Promise<{ leaseExpiresAt: string; leaseDurationMs: number }> {
  assertLinuxWorkerLeaseIdentity(input.poolId, input.sessionId);
  assertCommandId(input.commandId);
  if (!/^[a-f0-9]{32}$/u.test(input.processEpoch)) throw staleLeaseError();
  if (!Number.isInteger(input.leaseGeneration) || input.leaseGeneration <= 0) throw staleLeaseError();
  const result = await dependencies.heartbeat(input);
  return {
    leaseExpiresAt: result.leaseExpiresAt.toISOString(),
    leaseDurationMs: input.leaseDurationMs,
  };
}

export async function appendLoopAssignmentEvents(
  input: AppendLoopAssignmentEventsInput,
  dependencies: { persistEvents(input: AppendLoopAssignmentEventsInput): Promise<unknown> },
): Promise<unknown> {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  assertCommandId(input.commandId);
  const batch = loopAgentEventBatchSchema.parse({
    agentRunId: input.agentRunId,
    workerId: input.workerId,
    leaseGeneration: input.leaseGeneration,
    events: input.events,
  });
  if (batch.events.some((event) => event.loopNodeAttemptId !== input.loopNodeAttemptId)) {
    throw Object.assign(new Error("Event batch attempt identity mismatch"), { code: "stale_lease" });
  }
  if (new TextEncoder().encode(JSON.stringify(batch)).byteLength > 512 * 1_024) {
    throw Object.assign(new Error("AgentRun event batch exceeds 512 KiB"), { code: "validation_failed" });
  }
  assertExecutionPhaseEvents(batch);

  return dependencies.persistEvents({ ...input, events: batch.events });
}

export async function appendLinuxWorkerAssignmentEvents(
  input: AppendLinuxWorkerAssignmentEventsInput,
  dependencies: {
    persistEvents(input: AppendLinuxWorkerAssignmentEventsInput & { workerId?: undefined }): Promise<unknown>;
  },
): Promise<unknown> {
  assertLinuxWorkerSessionIdentity(input.sessionId);
  assertCommandId(input.commandId);
  const batch = loopAgentEventBatchSchema.parse({
    agentRunId: input.agentRunId,
    workerId: `linux-worker:${input.sessionId}`,
    leaseGeneration: input.leaseGeneration,
    events: input.events,
  });
  if (batch.events.some((event) => event.loopNodeAttemptId !== input.loopNodeAttemptId)) {
    throw Object.assign(new Error("Event batch attempt identity mismatch"), { code: "stale_lease" });
  }
  if (new TextEncoder().encode(JSON.stringify(batch)).byteLength > 512 * 1_024) {
    throw Object.assign(new Error("AgentRun event batch exceeds 512 KiB"), { code: "validation_failed" });
  }
  assertExecutionPhaseEvents(batch);
  return dependencies.persistEvents({ ...input, workerId: undefined, events: batch.events });
}

export async function completeLoopAssignment(
  input: CompleteLoopAssignmentInput,
  dependencies: {
    loadRun(runId: string): Promise<GraphRunRecord | null>;
    persistResult(input: {
      run: GraphRunRecord;
      command: CompleteLoopAssignmentInput;
      result: LoopNodeResult;
      routeDecision?: LocalRouteDecision;
    }): Promise<unknown>;
    executeIdempotent(input: {
      commandId: string;
      aggregateType: "loop_node";
      aggregateId: string;
      apply(): Promise<unknown>;
    }): Promise<unknown>;
  },
): Promise<unknown> {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  assertCommandId(input.commandId);
  const result = loopNodeResultSchema.parse(input.result);
  const run = await dependencies.loadRun(input.agentRunId);
  if (
    !run
    || run.workerId !== input.workerId
    || !run.loopRunId
    || !run.loopNodeRunId
    || !run.loopNodeAttemptId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
  ) {
    throw Object.assign(new Error("Stale or expired AgentRun lease"), {
      code: "stale_lease",
    });
  }
  assertGraphRunIdentity(run, input);

  if (
    input.routeDecision !== undefined
    && (run.status === "succeeded" || run.status === "failed")
    && recordValue(run.checkpoint).routeDecisionId === input.routeDecision.decisionId
  ) {
    return { completed: false, duplicate: true };
  }

  return dependencies.executeIdempotent({
    commandId: input.commandId,
    aggregateType: "loop_node",
    aggregateId: input.loopNodeRunId,
    apply: () => dependencies.persistResult({ run, command: input, result, ...(input.routeDecision === undefined ? {} : { routeDecision: input.routeDecision }) }),
  });
}

export async function completeLinuxWorkerAssignment(
  input: CompleteLinuxWorkerAssignmentInput,
  dependencies: {
    loadRun(runId: string): Promise<GraphRunRecord | null>;
    persistResult(input: {
      run: GraphRunRecord;
      command: CompleteLinuxWorkerAssignmentInput;
      result: LoopNodeResult;
      routeDecision?: LocalRouteDecision;
    }): Promise<unknown>;
    waitPlugin?(input: {
      loopRunId: string;
      nodeRunId: string;
      nodeRunVersion: number;
      attemptId: string;
      attemptNo: number;
      attemptVersion: number;
      agentRunId: string;
      linuxWorkerPoolSessionId: string;
      leaseGeneration: number;
      resumeToken: string;
      reason: string;
      wakeAt: Date;
      state: unknown;
      occurredAt: Date;
      correlationId: string;
      actor: { type: "worker"; id: string };
    }): Promise<unknown>;
    executeIdempotent(input: {
      commandId: string;
      aggregateType: "loop_node";
      aggregateId: string;
      apply(): Promise<unknown>;
    }): Promise<unknown>;
  },
): Promise<unknown> {
  assertLinuxWorkerSessionIdentity(input.sessionId);
  assertCommandId(input.commandId);
  const result = loopNodeResultSchema.parse(input.result);
  const run = await dependencies.loadRun(input.agentRunId);
  if (
    !run
    || run.workerId !== null
    || run.linuxWorkerPoolSessionId !== input.sessionId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
  ) throw staleLeaseError();
  if (run.leaseExpiresAt <= input.now && !["failed", "orphaned", "cancelled", "completed"].includes(run.status)) {
    throw staleLeaseError();
  }
  assertGraphRunIdentity(run, input);
  const resolution = resolveLinuxWorkerPluginWait(result);
  if (resolution.kind === "plugin_wait") {
    assertLinuxWorkerPluginWaitIdentity(run, input);
    if (!dependencies.waitPlugin) {
      throw Object.assign(new Error("Plugin wait persistence is not configured"), {
        code: "executor_not_configured",
      });
    }
    await dependencies.waitPlugin({
      loopRunId: input.loopRunId,
      nodeRunId: input.loopNodeRunId,
      nodeRunVersion: run.nodeRunVersion,
      attemptId: input.loopNodeAttemptId,
      attemptNo: input.attemptNo,
      attemptVersion: run.attemptVersion,
      agentRunId: input.agentRunId,
      linuxWorkerPoolSessionId: input.sessionId,
      leaseGeneration: input.leaseGeneration,
      resumeToken: resolution.wait.resumeToken,
      reason: resolution.wait.reason,
      wakeAt: new Date(resolution.wait.wakeAt),
      state: resolution.wait.state,
      occurredAt: input.now,
      correlationId: `loop:${input.loopRunId}`,
      actor: { type: "worker", id: `linux-worker:${input.sessionId}` },
    });
    return { completed: false, duplicate: false };
  }
  if (
    input.routeDecision !== undefined
    && (run.status === "succeeded" || run.status === "failed")
    && recordValue(run.checkpoint).routeDecisionId === input.routeDecision.decisionId
  ) {
    return { completed: false, duplicate: true };
  }
  return dependencies.executeIdempotent({
    commandId: input.commandId,
    aggregateType: "loop_node",
    aggregateId: input.loopNodeRunId,
    apply: () => dependencies.persistResult({
      run,
      command: input,
      result,
      ...(input.routeDecision === undefined ? {} : { routeDecision: input.routeDecision }),
    }),
  });
}

export async function saveLoopAssignmentCheckpoint(
  input: GraphMutationInput & { checkpoint: unknown },
  dependencies: {
    loadRun(runId: string): Promise<GraphRunRecord | null>;
    persistCheckpoint(input: {
      run: GraphRunRecord;
      command: GraphMutationInput & { checkpoint: unknown };
      storedCheckpoint: WorkerCheckpointEnvelope;
    }): Promise<unknown>;
  },
): Promise<unknown> {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  assertCommandId(input.commandId);
  if (new TextEncoder().encode(JSON.stringify(input.checkpoint)).byteLength > 65_536) {
    throw Object.assign(new Error("AgentRun checkpoint exceeds 64 KiB"), { code: "validation_failed" });
  }
  const run = await dependencies.loadRun(input.agentRunId);
  assertLease(run, {
    runId: input.agentRunId,
    workerId: input.workerId,
    leaseGeneration: input.leaseGeneration,
    now: input.now,
  });
  assertGraphRunIdentity(run, input);
  const checkpointFingerprint = fingerprintJsonValue(input.checkpoint);
  const existingCheckpoint = parseWorkerCheckpoint(run.checkpoint);
  if (existingCheckpoint?.commandId === input.commandId) {
    if (existingCheckpoint.fingerprint !== checkpointFingerprint) {
      throw Object.assign(new Error("Checkpoint command was already accepted with different content"), {
        code: "validation_failed",
      });
    }
    return { checkpointed: true, duplicate: true };
  }
  return dependencies.persistCheckpoint({
    run,
    command: input,
    storedCheckpoint: {
      protocol: "loop-worker-checkpoint/v1",
      commandId: input.commandId,
      fingerprint: checkpointFingerprint,
      value: input.checkpoint,
    },
  });
}

export async function saveLinuxWorkerAssignmentCheckpoint(
  input: SaveLinuxWorkerAssignmentCheckpointInput,
  dependencies: {
    loadRun(runId: string): Promise<GraphRunRecord | null>;
    persistCheckpoint(input: {
      run: GraphRunRecord;
      command: SaveLinuxWorkerAssignmentCheckpointInput;
      storedCheckpoint: WorkerCheckpointEnvelope;
    }): Promise<unknown>;
  },
): Promise<unknown> {
  assertLinuxWorkerSessionIdentity(input.sessionId);
  assertCommandId(input.commandId);
  if (new TextEncoder().encode(JSON.stringify(input.checkpoint)).byteLength > 65_536) {
    throw Object.assign(new Error("AgentRun checkpoint exceeds 64 KiB"), { code: "validation_failed" });
  }
  const run = await dependencies.loadRun(input.agentRunId);
  if (
    !run
    || run.workerId !== null
    || run.linuxWorkerPoolSessionId !== input.sessionId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
  ) throw staleLeaseError();
  assertGraphRunIdentity(run, input);
  const checkpointFingerprint = fingerprintJsonValue(input.checkpoint);
  const existingCheckpoint = parseWorkerCheckpoint(run.checkpoint);
  if (existingCheckpoint?.commandId === input.commandId) {
    if (existingCheckpoint.fingerprint !== checkpointFingerprint) {
      throw Object.assign(new Error("Checkpoint command was already accepted with different content"), {
        code: "validation_failed",
      });
    }
    return { checkpointed: true, duplicate: true };
  }
  return dependencies.persistCheckpoint({
    run,
    command: input,
    storedCheckpoint: {
      protocol: "loop-worker-checkpoint/v1",
      commandId: input.commandId,
      fingerprint: checkpointFingerprint,
      value: input.checkpoint,
    },
  });
}

export async function appendRunEvents(input: LeaseInput & { firstSequence: number; events: Array<{ id: string; type: string; payload: unknown }> }, dependencies: Dependencies<{ acceptedThroughSequence: number }>) {
  const run = await dependencies.loadRun(input.runId);
  assertLease(run, input);
  if (input.firstSequence > run.lastEventSequence + 1) throw Object.assign(new Error("AgentRun event sequence gap"), { code: "sequence_gap" });
  if (input.events.length === 0 && input.firstSequence > run.lastEventSequence) throw Object.assign(new Error("AgentRun event sequence gap"), { code: "sequence_gap" });
  if (input.firstSequence <= run.lastEventSequence) return { acceptedThroughSequence: run.lastEventSequence };
  return dependencies.persist(input);
}

export async function saveRunCheckpoint(input: LeaseInput & { checkpoint: unknown }, dependencies: Dependencies<{ checkpointId?: string }>) {
  const run = await dependencies.loadRun(input.runId);
  assertLease(run, input);
  if (new TextEncoder().encode(JSON.stringify(input.checkpoint)).byteLength > 65_536) throw Object.assign(new Error("AgentRun checkpoint exceeds 64 KiB"), { code: "validation_failed" });
  return dependencies.persist(input);
}

export async function submitRunResult(input: LeaseInput & { structuredResult: unknown; artifacts: unknown[]; usage: unknown }, dependencies: Dependencies<{ evaluationId: string; taskStatus: "verifying" }>) {
  const run = await dependencies.loadRun(input.runId);
  assertLease(run, input);
  if (!input.structuredResult || typeof input.structuredResult !== "object") throw Object.assign(new Error("Invalid structured result"), { code: "validation_failed" });
  return dependencies.persist(input);
}

export async function claimLoopAssignmentWithPrisma(
  input: ClaimLoopAssignmentInput,
) {
  const flags = readLoopGraphFeatureFlags(process.env);
  return claimLoopAssignment(input, {
    claim: async (command) => {
      if (!flags.graphV1) return null;
      return prisma.$transaction(async (tx) => {
        const runtimeProfiles = await tx.deviceAgentRuntimeProfile.findMany({
          where: {
            userId: command.userId,
            localDeviceId: command.deviceId,
            status: "ready",
          },
          select: { provider: true, capabilities: true },
        });
        const runtimeCapabilitiesByProvider = new Map(runtimeProfiles.map((profile) => [
          profile.provider,
          stringArray(profile.capabilities),
        ]));
        const activeCandidates = await tx.agentRun.findMany({
          where: {
            workerId: command.workerId,
            project: { is: buildAccessibleProjectWhere({ userId: command.userId }) },
            taskId: null,
            loopNodeRunId: { not: null },
            status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
            leaseExpiresAt: { gt: command.now },
            worker: {
              localDeviceId: command.deviceId,
              status: "online",
            },
          loopRun: { engineKind: "graph_v1" },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 25,
          select: {
            id: true,
            inputSnapshot: true,
            agentProfile: { select: { provider: true, capabilities: true } },
            worker: { select: { capabilities: true } },
              loopNodeRun: {
                select: {
                  nodeKey: true,
                  loopRun: { select: { bindingSnapshot: true, executionSnapshot: true, runGraphSnapshot: true, loopVersion: { select: { graph: true } } } },
              },
            },
          },
        });
        const activeAgentRunIds = new Set(command.activeAgentRunIds ?? []);
        const active = activeCandidates.find((candidate) => {
          if (activeAgentRunIds.has(candidate.id)) return false;
          if (hasLinuxWorkerExecution(candidate.loopNodeRun?.loopRun.executionSnapshot, candidate.loopNodeRun?.loopRun.bindingSnapshot)) return false;
          const graphValue = candidate.loopNodeRun?.loopRun.loopVersion?.graph;
          if (graphValue === undefined) return false;
          const graph = buildLoopAssignmentExecutionView(graphValue);
          const node = graph.nodes.find(({ key }) => key === candidate.loopNodeRun?.nodeKey);
          if (!node || node.type !== "agent_action") return false;
          return matchesAgentRunCapabilities({
            workerCapabilities: stringArray(candidate.worker?.capabilities),
            advertisedCapabilities: command.capabilities,
            runtimeCapabilities: runtimeCapabilitiesByProvider.get(candidate.agentProfile.provider) ?? [],
            profileCapabilities: stringArray(candidate.agentProfile.capabilities),
            requiredCapabilities: node.requiredCapabilities ?? [],
          });
        });
        const claimed = active ?? await claimAgentRun({
          tx,
          ...command,
        }) as { id: string } | null;
        if (!claimed) return null;
        const row = await tx.agentRun.findUnique({
          where: { id: claimed.id },
          select: {
            id: true,
            taskId: true,
            loopRunId: true,
            loopNodeRunId: true,
            attempt: true,
            leaseGeneration: true,
            leaseExpiresAt: true,
            lastEventSequence: true,
            checkpoint: true,
            inputSnapshot: true,
            project: { select: { id: true } },
            agentProfile: { select: { id: true, provider: true, status: true } },
            worker: { select: { id: true, localDeviceId: true, status: true, capabilities: true } },
            loopNodeAttempt: { select: { id: true } },
            loopNodeRun: { select: { nodeKey: true } },
            loopRun: {
              select: {
                id: true,
                task: {
                  select: {
                    id: true,
                    projectId: true,
                    taskNumber: true,
                    shortId: true,
                    taskBranch: true,
                    createdAt: true,
                    project: { select: { productionBranch: true, stagingBranch: true } },
                  },
                },
                scheduledTaskRun: {
                  select: { id: true, taskSnapshot: true, contentSnapshot: true },
                },
                engineKind: true,
                inputSnapshot: true,
                parentLoopRun: {
                  select: { id: true, projectId: true, scheduledTaskRunId: true, inputSnapshot: true },
                },
                policySnapshot: true,
                grantSnapshot: true,
                runGraphSnapshot: true,
                bindingSnapshot: true,
                loopVersion: { select: { id: true, loopDefinitionId: true, graph: true } },
              },
            },
          },
        });
        if (
          !row
          || row.taskId !== null
          || !row.loopRunId
          || !row.loopNodeRunId
          || !row.loopNodeAttempt
          || !row.loopNodeRun
          || row.loopRun?.engineKind !== "graph_v1"
          || !row.loopRun.loopVersion
          || !row.project
          || !row.worker
          || row.worker.localDeviceId !== command.deviceId
          || row.worker.status !== "online"
          || row.agentProfile.status !== "active"
          || !row.leaseExpiresAt
        ) throw staleLeaseError();
        const scheduledTaskRun = await resolveScheduledTaskRunForClaim({
          projectId: row.project.id,
          direct: row.loopRun.scheduledTaskRun,
          inputSnapshot: row.loopRun.inputSnapshot,
          parent: row.loopRun.parentLoopRun,
          loadRun: async (scheduledTaskRunId) => {
            const run = await tx.projectScheduledTaskRun.findUnique({
              where: { id: scheduledTaskRunId },
              select: {
                id: true,
                taskSnapshot: true,
                contentSnapshot: true,
                scheduledTaskId: true,
                scheduledTask: { select: { projectDigest: true } },
              },
            });
            return run;
          },
        });
        const provider = row.agentProfile.provider;
        const workspace = await tx.projectDeviceWorkspace.findFirst({
          where: {
            projectId: row.project.id,
            userId: command.userId,
            localDeviceId: command.deviceId,
            status: "ready",
          },
          select: {
            id: true,
            projectId: true,
            userId: true,
            localDeviceId: true,
            status: true,
            configurationVersion: true,
            pathFingerprint: true,
          },
        });
        const runtime = await tx.deviceAgentRuntimeProfile.findFirst({
          where: {
            userId: command.userId,
            localDeviceId: command.deviceId,
            provider,
            status: "ready",
          },
          select: {
            id: true,
            userId: true,
            localDeviceId: true,
            provider: true,
            status: true,
            version: true,
          },
        });
        const grantIds = stringArray(recordValue(row.loopRun.grantSnapshot).automationGrantIds);
        const grants = grantIds.length === 0 ? [] : await tx.automationGrant.findMany({
          where: {
            id: { in: grantIds },
            projectId: row.project.id,
            status: "active",
            revokedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: command.now } }],
          },
          select: { scope: true },
        });
        const executionConfiguration = buildClaimExecutionConfiguration({
          command,
          projectId: row.project.id,
          agentProfile: row.agentProfile,
          worker: row.worker,
          bindingSnapshot: row.loopRun.bindingSnapshot,
          workspace,
          runtime,
          liveGrantScopes: grants.map(({ scope }) => scope),
        });
        const graph = buildLoopAssignmentExecutionView(row.loopRun.loopVersion.graph);
        const node = graph.nodes.find(({ key }) => key === row.loopNodeRun!.nodeKey);
        if (!node || node.type !== "agent_action") throw staleLeaseError();
        const attemptId = row.loopNodeAttempt.id;
        const checkpointSnapshot = readWorkerCheckpointValue(row.checkpoint);
        const baseAssignment = {
          id: `assignment:${createHash("sha256").update(`${row.id}\0${row.leaseGeneration}`).digest("hex")}`,
          agentRunId: row.id,
          loopRunId: row.loopRunId,
          loopNodeRunId: row.loopNodeRunId,
          loopNodeAttemptId: attemptId,
          attemptNo: row.attempt,
          leaseGeneration: row.leaseGeneration,
          leaseExpiresAt: row.leaseExpiresAt.toISOString(),
          acceptedThroughSequence: row.lastEventSequence,
          stageRef: {
            loopDefinitionId: row.loopRun.loopVersion.loopDefinitionId,
            loopVersionId: row.loopRun.loopVersion.id,
            nodeId: stableNodeId(node),
            subloopId: stableNodeId(node),
          },
          node,
          graph,
          inputSnapshot: withScheduledTaskExecutionContext(
            withTaskExecutionContext(withWorkerCommunicationContext(row.inputSnapshot, row.loopRun.inputSnapshot), row.loopRun.task),
            scheduledTaskRunExecutionContext(scheduledTaskRun),
          ),
          policySnapshot: row.loopRun.policySnapshot,
          grantSnapshot: row.loopRun.grantSnapshot ?? {},
          ...executionConfiguration,
          prompt: node.promptTemplate,
          resultSchemaPath: `.humanthread/loop/results/${attemptId}.schema.json`,
          ...(checkpointSnapshot === undefined ? {} : { checkpointSnapshot }),
        };
        return buildLoopAssignmentContract({
          baseAssignment,
          runGraphSnapshot: row.loopRun.runGraphSnapshot,
        });
      });
    },
  });
}

function workerScanPosition(value: unknown): WorkerScanPosition | null {
  if (value === null || value === undefined) return null;
  const position = recordValue(value);
  if (typeof position.createdAt !== "string" || !Number.isFinite(Date.parse(position.createdAt))
    || typeof position.orderKey !== "string" || !position.orderKey || position.orderKey.length > 96) {
    throw new Error("Invalid Worker claim scan cursor");
  }
  return { createdAt: position.createdAt, orderKey: position.orderKey };
}

function scanPositionOf(row: { id: string; createdAt: Date }): WorkerScanPosition {
  return { createdAt: row.createdAt.toISOString(), orderKey: row.id };
}

function scanDigest(value: unknown): string {
  return createHash("md5").update(JSON.stringify(value)).digest("hex");
}

export { cleanupWorkerClaimScanCursors } from "../../../../../packages/db/src/worker-claim-scan-cursor-cleanup";

export async function claimLinuxWorkerAssignmentWithPrisma(
  input: ClaimLinuxWorkerAssignmentInput,
): Promise<{ assignment: LinuxWorkerAssignment | null; leaseDurationMs?: number }> {
  const flags = readLoopGraphFeatureFlags(process.env);
  return prisma.$transaction((tx) => claimLinuxWorkerAssignment(input, {
    tx: tx as unknown as LinuxWorkerClaimDependencies["tx"],
    flags,
    resolveModelSiteSecret: resolveWorkerModelSiteSecret,
    resolveProjectEnvironmentSecrets: async ({ projectId, names }) => resolveProjectEnvironmentSecrets({ projectId, names }),
    resolvePluginExecutionFacts: resolveProjectPluginExecutionFacts,
    waitForNodeConfiguration: (waitInput) => waitForLoopNodeConfiguration(waitInput, {
      db: { $transaction: <T>(callback: (transaction: typeof tx) => Promise<T>) => callback(tx) },
      loadNodeRun: ({ nodeRunId }: { nodeRunId: string }) => tx.loopNodeRun.findUnique({
        where: { id: nodeRunId },
        select: {
          id: true,
          loopRunId: true,
          nodeKey: true,
          activationNo: true,
          status: true,
          version: true,
          waitingReason: true,
          readinessEvidence: true,
        },
      }),
    } as unknown as ConfigurationGateDependencies),
  }), { isolationLevel: "Serializable" });
}

export async function claimLinuxWorkerAssignment(
  input: ClaimLinuxWorkerAssignmentInput,
  dependencies: LinuxWorkerClaimDependencies,
): Promise<{ assignment: LinuxWorkerAssignment | null; leaseDurationMs?: number }> {
  if (!input.acceptAssignments || !dependencies.flags.graphV1) {
    return { assignment: null };
  }
  if (!Number.isInteger(input.maxConcurrentRuns) || input.maxConcurrentRuns < 1 || input.maxConcurrentRuns > 128) {
    throw configurationRequired();
  }
  if (!input.instanceId.trim() || input.instanceId.length > 191) {
    throw configurationRequired();
  }
  if (!/^[a-f0-9]{32}$/u.test(input.processEpoch)) throw staleLeaseError();
  if (input.health === "degraded") return { assignment: null };
  const advertisedCapabilities = enabledLinuxCapabilities(input.capabilities);
  const fixedInstance = input.runtime !== "kubernetes";
  const tx = dependencies.tx;
  const sessionActiveCount = await tx.agentRun.count({
    where: {
      linuxWorkerPoolSessionId: input.sessionId,
      status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
      leaseExpiresAt: { gt: input.now },
    },
  });
  if (sessionActiveCount >= input.requestedConcurrency) return { assignment: null };
  const poolActiveCount = await tx.agentRun.count({
    where: {
      linuxWorkerPoolSession: { workerPoolId: input.poolId },
      status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
      leaseExpiresAt: { gt: input.now },
    },
  });
  if (poolActiveCount >= input.maxConcurrentRuns) return { assignment: null };
  // 一个 scope 一份 CODEX_HOME（内存与状态都在其中的 SQLite 里），并发写会互相
  // 踩锁：先把还被占用的 scope 读出来，在候选筛选中跳过。
  const occupiedScopes = new Set((await tx.agentRun.findMany({
    where: {
      memoryScopeKey: { not: null },
      status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
      leaseExpiresAt: { gt: input.now },
    },
    select: { memoryScopeKey: true },
  }) as Array<{ memoryScopeKey?: string | null }>).map((row) => row.memoryScopeKey)
    .filter((scope): scope is string => typeof scope === "string"));
  const scanStartedAt = Date.now();
  const exactScan = Boolean(input.agentRunId);
  const selectorDigest = scanDigest([input.loopRunId ?? null, input.loopNodeRunId ?? null, input.loopNodeAttemptId ?? null]);
  const scanId = scanDigest(["worker-claim-scan/v1", input.ownerType, input.ownerUserId, input.companyId, input.poolId, input.instanceId, Boolean(input.executionGatewayMode), selectorDigest]);
  const filterDigest = scanDigest([input.runtime ?? "docker", Object.keys(input.capabilities).sort().map((key) => [key, input.capabilities[key]])]);
  const scanState = exactScan ? null : await tx.workerClaimScanCursor.upsert({
    where: { id: scanId },
    create: { id: scanId, sessionDigest: scanDigest(input.sessionId), filterDigest, version: 0 },
    update: {},
  });
  const after = workerScanPosition(scanState?.cursor);
  let highWater = workerScanPosition(scanState?.highWater);
  const candidateWhere = {
      ...(input.agentRunId ? { id: input.agentRunId } : {}),
      ...(input.loopRunId ? { loopRunId: input.loopRunId } : {}),
      ...(input.loopNodeAttemptId ? { loopNodeAttemptId: input.loopNodeAttemptId } : {}),
      status: "queued",
      workerId: null,
      linuxWorkerPoolSessionId: null,
      taskId: null,
      project: {
        is: {
          ownerType: input.ownerType,
          ownerUserId: input.ownerUserId,
          companyId: input.companyId,
        },
      },
      loopNodeRunId: input.loopNodeRunId ?? { not: null },
      loopRun: {
        engineKind: "graph_v1", status: "running",
        ...(fixedInstance ? { OR: [
          { task: null },
          { task: { linuxWorkerPoolId: null, linuxWorkerInstanceId: null } },
          { task: { linuxWorkerPoolId: input.poolId, linuxWorkerInstanceId: input.instanceId } },
        ] } : {}),
      },
      loopNodeAttempt: { status: "running", loopNodeRun: { status: "running" } },
  };
  if (!highWater) {
    const newest = (await tx.agentRun.findMany({
      where: candidateWhere, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 1, select: { id: true, createdAt: true },
    }))[0];
    highWater = newest ? scanPositionOf(newest) : null;
  }
  const candidateRows = highWater ? await tx.agentRun.findMany({
    where: {
      ...candidateWhere,
      AND: [
        ...(after ? [{ OR: [
          { createdAt: { gt: new Date(after.createdAt) } },
          { createdAt: new Date(after.createdAt), id: { gt: after.orderKey } },
        ] }] : []),
        { OR: [
          { createdAt: { lt: new Date(highWater.createdAt) } },
          { createdAt: new Date(highWater.createdAt), id: { lte: highWater.orderKey } },
        ] },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
    select: {
        id: true,
        createdAt: true,
        projectId: true,
        project: { select: { ownerType: true, ownerUserId: true, companyId: true, environmentConfiguration: true, repositoryConfiguration: true, mcpConfiguration: true } },
        attempt: true,
        leaseGeneration: true,
        lastEventSequence: true,
        inputSnapshot: true,
        loopNodeAttempt: { select: { id: true, status: true, attempt: true } },
        agentProfile: { select: { id: true, provider: true, status: true, capabilities: true } },
        loopNodeRun: {
          select: { id: true, nodeKey: true, status: true, attemptCount: true, activationNo: true, version: true },
        },
        loopRun: {
          select: {
            id: true,
            inputSnapshot: true,
            bindingSnapshot: true,
            executionSnapshot: true,
            grantSnapshot: true,
            policySnapshot: true,
            runGraphSnapshot: true,
            task: {
              select: {
                id: true,
                projectId: true,
                taskNumber: true,
                shortId: true,
                taskBranch: true,
                createdAt: true,
                title: true,
                description: true,
                contentMarkdown: true,
                linuxWorkerPoolId: true,
                linuxWorkerInstanceId: true,
                assigneeUserId: true,
                createdById: true,
                project: { select: { productionBranch: true, stagingBranch: true } },
              },
            },
            scheduledTaskRun: {
              select: { id: true, taskSnapshot: true, contentSnapshot: true },
            },
            parentLoopRun: {
              select: { id: true, projectId: true, scheduledTaskRunId: true, inputSnapshot: true },
            },
            loopVersion: { select: { id: true, loopDefinitionId: true, graph: true } },
          },
        },
      },
    }) : [];
    const activeAssignments = await tx.agentRun.findMany({
      where: {
        linuxWorkerPoolSessionId: input.sessionId,
        status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
        leaseExpiresAt: { gt: input.now },
      },
      select: { inputSnapshot: true },
    });
    const activeResources = activeAssignments.reduce((total, run) => {
      const resources = recordValue(recordValue(run.inputSnapshot).workerExecutionSnapshot).resources;
      if (recordValue(resources).gpu === true) total.gpu += 1;
      if (recordValue(resources).unityBuild === true) total.unityBuild += 1;
      return total;
    }, { gpu: 0, unityBuild: 0 });
    const candidateProjectDigests = [...new Set(candidateRows.flatMap((row) => row.projectId ? [gatewayProjectDigest(row.projectId)] : []))];
    const gatewayBoundProjectDigests = new Set(candidateProjectDigests.length === 0
      ? []
      : (await tx.gatewayProjectBinding.findMany({
        where: {
          projectDigest: { in: candidateProjectDigests },
          status: "active",
        },
        select: { projectDigest: true },
      })).map((binding) => binding.projectDigest));
  const candidates = candidateRows.filter((row) => {
      const gatewayBound = Boolean(row.projectId && gatewayBoundProjectDigests.has(gatewayProjectDigest(row.projectId)));
      const scopeMatches = input.agentRunId === undefined || row.id === input.agentRunId;
      return scopeMatches && (input.executionGatewayMode ? gatewayBound : !gatewayBound);
    });
    const activationPairs = [...new Map(candidates.flatMap((row) => row.loopRun && row.loopNodeRun
      ? [[JSON.stringify([row.loopRun.id, row.loopNodeRun.nodeKey]), { loopRunId: row.loopRun.id, nodeKey: row.loopNodeRun.nodeKey }] as const]
      : [])).values()];
    const activationMaxima = activationPairs.length ? await tx.loopNodeRun.groupBy({
      by: ["loopRunId", "nodeKey"], where: { OR: activationPairs }, _max: { activationNo: true },
    }) : [];
    const latestTriples = activationMaxima.flatMap((row) => row._max.activationNo === null ? [] : [{
      loopRunId: row.loopRunId, nodeKey: row.nodeKey, activationNo: row._max.activationNo,
    }]);
    // schema唯一约束(loopRunId,nodeKey,activationNo)：每pair最多取回一行，不拉全历史做客户端distinct。
    const latestActivations = latestTriples.length ? await tx.loopNodeRun.findMany({
      where: { OR: latestTriples },
      select: { id: true, loopRunId: true, nodeKey: true },
    }) : [];
    const latestByPair = new Map(latestActivations.map((row) => [JSON.stringify([row.loopRunId, row.nodeKey]), row.id]));
    const currentActivations = new Set(candidates.filter((row) => row.loopRun && row.loopNodeRun
      && latestByPair.get(JSON.stringify([row.loopRun.id, row.loopNodeRun.nodeKey])) === row.loopNodeRun.id).map((row) => row.id));
    const health = input.health ?? (sessionActiveCount > 0 ? "running" : "idle");
    const blockedCandidates = new Map<string, ProjectResourceDecision>();
    const pluginFactsByCandidate = new Map<string, NonNullable<Awaited<ReturnType<NonNullable<LinuxWorkerClaimDependencies["resolvePluginExecutionFacts"]>>>>>();
    const pluginUnavailableCandidates = new Set<string>();
    const pluginScanPendingCandidates = new Set<string>();
    const pluginResourceBlockedCandidates = new Map<string, ProjectResourceDecision>();
    const evaluateCandidate = async (row: LinuxWorkerClaimCandidate) => {
      if (!currentActivations.has(row.id)) return false;
      if (input.loopRunId !== undefined && row.loopRun?.id !== input.loopRunId) return false;
      if (input.loopNodeRunId !== undefined && row.loopNodeRun?.id !== input.loopNodeRunId) return false;
      if (input.loopNodeAttemptId !== undefined && row.loopNodeAttempt?.id !== input.loopNodeAttemptId) return false;
      if (row.loopNodeAttempt?.status !== "running" || row.loopNodeRun?.status !== "running"
        || row.loopNodeAttempt.attempt !== row.loopNodeRun.attemptCount
        || row.attempt !== row.loopNodeAttempt.attempt) return false;
      const task = row.loopRun?.task;
      const rowScope = memoryScopeKeyOf({
        taskId: task?.id ?? null,
        loopVersionId: row.loopRun?.loopVersion?.id ?? null,
        projectId: row.projectId,
        agentRunId: row.id,
      });
      if (occupiedScopes.has(rowScope)) return false;
      if (task && fixedInstance) {
        const boundPoolId = task.linuxWorkerPoolId ?? null;
        const boundInstanceId = task.linuxWorkerInstanceId ?? null;
        if (boundPoolId !== null || boundInstanceId !== null) {
          // A partial affinity is corrupt state. Do not let an unrelated Docker
          // instance claim it and silently change the owner.
          if (boundPoolId === null || boundInstanceId === null) return false;
          if (boundPoolId !== input.poolId || boundInstanceId !== input.instanceId) return false;
        }
      }
      const graph = row.loopRun?.loopVersion ? frozenWorkerRunGraph({
        runGraphSnapshot: row.loopRun.runGraphSnapshot,
        loopVersion: row.loopRun.loopVersion,
      }) : null;
      const node = graph?.nodes.find(({ key }) => key === row.loopNodeRun?.nodeKey);
      if (!node || !isWorkerOwnedNode(node)) return false;
      if (node.type === "extension_action" && pluginCapabilityForNode(input.capabilities, node) === null) {
        return null;
      }
      const policy = frozenResourcePolicy(row.loopRun?.bindingSnapshot);
      const pluginFacts = node.type === "extension_action"
        ? await resolvePolicyPluginFacts(row, node, input, dependencies)
        : null;
      if (pluginFacts) pluginFactsByCandidate.set(row.id, pluginFacts);
      if (node.type === "extension_action" && pluginFacts === null) {
        pluginUnavailableCandidates.add(row.id);
        return null;
      }
      if (node.type === "extension_action" && pluginFacts?.pluginPackage.scanStatus !== "passed") {
        pluginScanPendingCandidates.add(row.id);
        return null;
      }
      const decision = evaluateWorkerResourcePolicy({
        row,
        node,
        poolId: input.poolId,
        input,
        policy,
        pluginFacts,
        health,
      });
      if (!decision.allowed) {
        if (node.type === "extension_action") {
          pluginResourceBlockedCandidates.set(row.id, decision);
        } else {
          blockedCandidates.set(row.id, decision);
        }
        return null;
      }
      if (node.type === "extension_action") {
        return row.project?.ownerType === input.ownerType
          && row.project.ownerUserId === input.ownerUserId
          && row.project.companyId === input.companyId
          ? row
          : null;
      }
      if (!matchesLinuxWorkerCandidate({ row, poolId: input.poolId, scope: workerResourceScope(input), capabilities: input.capabilities, advertisedCapabilities })) return null;
      const requiresGpu = node.requiredCapabilities?.includes("gpu") === true;
      const requiresUnity = node.requiredCapabilities?.includes("unity") === true || node.requiredCapabilities?.includes("unity_build") === true;
      return (!requiresGpu || activeResources.gpu < input.resourceLimits.gpuConcurrency)
        && (!requiresUnity || activeResources.unityBuild < input.resourceLimits.unityBuildConcurrency)
        ? row
        : null;
    };
    let candidate: LinuxWorkerClaimCandidate | null = null;
    let examined: LinuxWorkerClaimCandidate | null = null;
    const evaluatedCandidateIds = new Set<string>();
    // 最多100项；至少处理一项，超出预算在下一项前停止，跨请求续扫而不回队头。
    for (const row of candidateRows) {
      if (examined && Date.now() - scanStartedAt >= 200) break;
      if (candidates.includes(row)) {
        evaluatedCandidateIds.add(row.id);
        const matched = await evaluateCandidate(row);
        if (matched) candidate = matched;
      }
      examined = row;
      if (candidate) break;
    }
    if (scanState) {
      const last = examined ? scanPositionOf(examined) : after;
      const exhausted = candidateRows.length === 0 || (examined === candidateRows.at(-1)
        && (candidateRows.length < 100 || (last?.createdAt === highWater?.createdAt && last?.orderKey === highWater?.orderKey)));
      const advanced = await tx.workerClaimScanCursor.updateMany({
        where: { id: scanId, version: scanState.version },
        data: {
          sessionDigest: scanDigest(input.sessionId), filterDigest,
          version: { increment: 1 }, updatedAt: input.now,
          cursor: exhausted || !last ? Prisma.DbNull : last,
          highWater: exhausted || !highWater ? Prisma.DbNull : highWater,
        },
      });
      if (advanced.count !== 1) throw staleLeaseError();
    }
    const consideredCandidates = candidates.filter((row) => evaluatedCandidateIds.has(row.id));
    const blockedCandidate = consideredCandidates.find((row) => blockedCandidates.has(row.id));
    if (!candidate && blockedCandidate) {
      const decision = blockedCandidates.get(blockedCandidate.id);
      if (decision) await moveLinuxWorkerNodeToConfigurationWait(blockedCandidate, input, dependencies, decision);
      return { assignment: null };
    }
    const pluginResourceBlockedCandidate = consideredCandidates.find((row) => pluginResourceBlockedCandidates.has(row.id));
    if (!candidate && pluginResourceBlockedCandidate) {
      const decision = pluginResourceBlockedCandidates.get(pluginResourceBlockedCandidate.id);
      if (decision) await moveLinuxWorkerNodeToConfigurationWait(pluginResourceBlockedCandidate, input, dependencies, decision);
      return { assignment: null };
    }
    const missingInstallationCandidate = consideredCandidates.find((row) => {
      if (!currentActivations.has(row.id) || !row.loopRun?.loopVersion || !row.loopNodeRun) return false;
      const graph = frozenWorkerRunGraph({
        runGraphSnapshot: row.loopRun.runGraphSnapshot,
        loopVersion: row.loopRun.loopVersion,
      });
      const node = graph.nodes.find(({ key }) => key === row.loopNodeRun?.nodeKey);
      return node?.type === "extension_action"
        && pluginCapabilityForNode(input.capabilities, node) !== null
        && pluginUnavailableCandidates.has(row.id);
    });
    if (!candidate && missingInstallationCandidate) {
      await moveLinuxWorkerNodeToConfigurationWait(missingInstallationCandidate, input, dependencies);
      return { assignment: null };
    }
    const scanPendingCandidate = consideredCandidates.find((row) => pluginScanPendingCandidates.has(row.id)) ?? null;
    if (!candidate && scanPendingCandidate) {
      await moveLinuxWorkerNodeToConfigurationWait(scanPendingCandidate, input, dependencies);
      return { assignment: null };
    }
    const missingCapabilityCandidate = consideredCandidates.find((row) => {
      if (!currentActivations.has(row.id) || !row.loopRun?.loopVersion || !row.loopNodeRun) return false;
      const graph = frozenWorkerRunGraph({
        runGraphSnapshot: row.loopRun.runGraphSnapshot,
        loopVersion: row.loopRun.loopVersion,
      });
      const node = graph.nodes.find(({ key }) => key === row.loopNodeRun?.nodeKey);
      return node?.type === "extension_action" && pluginCapabilityForNode(input.capabilities, node) === null;
    });
    if (!candidate && missingCapabilityCandidate) {
      await moveLinuxWorkerNodeToConfigurationWait(missingCapabilityCandidate, input, dependencies);
      return { assignment: null };
    }
    const waitingCandidate = consideredCandidates.find((row) => {
      if (
        !currentActivations.has(row.id)
        || row.loopNodeAttempt?.status !== "running"
        || row.loopNodeRun?.status !== "running"
        || row.loopNodeAttempt.attempt !== row.loopNodeRun.attemptCount
        || row.attempt !== row.loopNodeAttempt.attempt
        || !row.loopRun?.loopVersion
      ) return false;
      const graph = frozenWorkerRunGraph({
        runGraphSnapshot: row.loopRun.runGraphSnapshot,
        loopVersion: row.loopRun.loopVersion,
      });
      const node = graph.nodes.find(({ key }) => key === row.loopNodeRun?.nodeKey);
      return node?.type === "extension_action";
    }) ?? null;
    if (candidate && candidate.loopRun?.loopVersion && candidate.loopNodeRun && candidate.loopNodeAttempt) {
      const graph = frozenWorkerRunGraph({
        runGraphSnapshot: candidate.loopRun.runGraphSnapshot,
        loopVersion: candidate.loopRun.loopVersion,
      });
      const node = graph.nodes.find(({ key }) => key === candidate.loopNodeRun?.nodeKey);
      if (node?.type === "extension_action") {
        try {
          await resolveClaimedPluginCapability({
            node,
            candidate,
            input,
            dependencies,
            expiresAt: new Date(input.now.getTime() + input.leaseDurationMs),
          });
        } catch (error) {
          const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
          if (code === "plugin_scan_pending" || code === "plugin_grant_missing") {
            await moveLinuxWorkerNodeToConfigurationWait(candidate, input, dependencies);
            return { assignment: null };
          }
          throw error;
        }
      }
    }
    if (!candidate || !candidate.loopRun || !candidate.loopRun.loopVersion || !candidate.loopNodeRun || !candidate.loopNodeAttempt) {
      if (waitingCandidate && !matchesPluginOwnedCandidate({
        row: waitingCandidate,
        poolId: input.poolId,
        scope: workerResourceScope(input),
        capabilities: input.capabilities,
      })) {
        await moveLinuxWorkerNodeToConfigurationWait(waitingCandidate, input, dependencies);
      }
      return { assignment: null };
    }
    if (!candidate.projectId) throw staleLeaseError();
    const workerConfig = parseLinuxWorkerBinding(candidate.loopRun.executionSnapshot, candidate.loopRun.bindingSnapshot);
    const graph = frozenWorkerRunGraph({
      runGraphSnapshot: candidate.loopRun.runGraphSnapshot,
      loopVersion: candidate.loopRun.loopVersion,
    });
    const node = graph.nodes.find(({ key }) => key === candidate.loopNodeRun?.nodeKey);
    if (!node || !isWorkerOwnedNode(node)) throw staleLeaseError();
    const builtInExecution = node.type === "platform_action" && node.executionTarget === "worker";
    const pluginExecution = node.type === "extension_action";
    const stage = builtInExecution
      ? null
      : pluginExecution
        ? null
        : workerConfig.stageConfigurations[candidate.loopNodeRun.nodeKey] ?? null;
    if (!builtInExecution && !pluginExecution && !stage) throw configurationRequired();
    const plugin = pluginExecution
      ? pluginFactsByCandidate.get(candidate.id) ?? await resolveClaimedPluginCapability({
        node,
        candidate,
        input,
        dependencies,
        expiresAt: new Date(input.now.getTime() + input.leaseDurationMs),
      })
      : null;
    const task = candidate.loopRun.task;
    if (task && (
      typeof task.shortId !== "string"
      || !/^[A-Z][A-Z0-9]{1,31}\d+$/u.test(task.shortId)
    )) throw Object.assign(new Error("Task Git identity is incomplete"), { code: "task_git_identity_invalid" });
    const branch = task ? `task/${task.shortId}` : resolveLinuxWorkerBranch(null, workerConfig.branchPolicy);
    if (!workerConfig.branchPolicy.allowedBranches.some((pattern) => matchesWorkerBranchPattern(branch, pattern))) {
      throw Object.assign(new Error("Canonical Task Git branch is blocked by the Worker branch policy"), { code: "task_git_branch_blocked" });
    }
    const taskGit = task ? { taskId: task.id, shortId: task.shortId!, baseBranch: "main" } : undefined;
    const syncSourceBranch = workerGitSyncBranch({
      inputSnapshot: candidate.inputSnapshot,
      task,
      branchPolicy: workerConfig.branchPolicy,
      required: builtInExecution,
    });
    const scheduledTaskRun = scheduledTaskRunExecutionContext(await resolveScheduledTaskRunForClaim({
      projectId: candidate.projectId,
      direct: candidate.loopRun.scheduledTaskRun,
      inputSnapshot: candidate.loopRun.inputSnapshot,
      parent: candidate.loopRun.parentLoopRun,
      loadRun: async (scheduledTaskRunId) => {
        const run = await tx.projectScheduledTaskRun.findUnique({
          where: { id: scheduledTaskRunId },
          select: {
            id: true,
            taskSnapshot: true,
            contentSnapshot: true,
            scheduledTaskId: true,
            scheduledTask: { select: { projectDigest: true } },
          },
        });
        return run;
      },
    }));
    const workerInputSnapshot = withScheduledTaskExecutionContext(
      withWorkerCommunicationContext(candidate.inputSnapshot, candidate.loopRun.inputSnapshot),
      scheduledTaskRun,
    );
    const assignmentInputSnapshot = sanitizeWorkerInputSnapshot(
      withTaskExecutionContext(workerInputSnapshot, task),
    );
    const executionIdentity = workerExecutionIdentitySchema.parse({
      loopRunId: candidate.loopRun.id,
      loopVersionId: candidate.loopRun.loopVersion.id,
      taskId: taskGit?.taskId ?? null,
      shortId: taskGit?.shortId ?? null,
      taskBranch: branch,
      progressPath: resolveWorkerProgressPath(candidate.loopRun.inputSnapshot, task?.contentMarkdown),
    });
    const authoritativeTaskInputSnapshot = {
      ...recordValue(assignmentInputSnapshot),
      _loopContinuation: recordValue(candidate.loopRun.inputSnapshot)._loopContinuation ?? null,
      ...executionIdentity,
      TASK_PROGRESS_PATH: executionIdentity.progressPath,
    };
    const rawRepositoryConfiguration = candidate.project?.repositoryConfiguration;
    const repositoryConfiguration = projectRepositoryConfigurationSchema.safeParse(rawRepositoryConfiguration);
    if (!pluginExecution && !repositoryConfigurationAllowsRun(rawRepositoryConfiguration)) {
      throw repositoryCredentialUnverified();
    }
    const rawMcpConfiguration = builtInExecution || pluginExecution ? null : candidate.project?.mcpConfiguration;
    const hasMcpConfiguration = rawMcpConfiguration !== null && rawMcpConfiguration !== undefined;
    if (hasMcpConfiguration && !projectMcpConfigurationAllowsRun(rawMcpConfiguration)) {
      throw Object.assign(new Error("项目 MCP 配置无法解析"), { code: "mcp_configuration_invalid" });
    }
    const normalizedMcpConfiguration = hasMcpConfiguration ? normalizeProjectMcpConfiguration(rawMcpConfiguration) : null;
    const projectMcpSecretReferences = normalizedMcpConfiguration ? projectMcpSecretNames(normalizedMcpConfiguration) : [];
    if (task && fixedInstance && task.linuxWorkerPoolId == null && task.linuxWorkerInstanceId == null) {
      const bound = await tx.task.updateMany({
        where: { id: task.id, linuxWorkerPoolId: null, linuxWorkerInstanceId: null },
        data: {
          linuxWorkerPoolId: input.poolId,
          linuxWorkerInstanceId: input.instanceId,
          version: { increment: 1 },
        },
      });
      if (bound.count !== 1) throw staleLeaseError();
    }
    const projectSecretNames = projectEnvironmentSecretNames(candidate.project?.environmentConfiguration);
    const repositorySecretNames = repositoryConfiguration.success
      ? repositoryCredentialSecretNames(repositoryConfiguration.data.authMode)
      : [];
    const requestedSecretNames = [...new Set([...projectSecretNames, ...repositorySecretNames, ...projectMcpSecretReferences])].sort();
    const resolvedProjectEnvironment = input.executionGatewayMode
      ? {}
      : requestedSecretNames.length > 0
        ? await dependencies.resolveProjectEnvironmentSecrets({ projectId: candidate.projectId ?? "", names: requestedSecretNames })
        : {};
    const projectEnvironment = repositoryConfiguration.success
      ? repositoryCredentialEnvironment(repositoryConfiguration.data.authMode, resolvedProjectEnvironment)
      : resolvedProjectEnvironment;
    const projectMcp = input.executionGatewayMode || normalizedMcpConfiguration === null
      ? { servers: [] as ProjectMcpRuntimeServer[], environment: {} }
      : await assembleProjectMcpRuntimeServers({
          mcpConfiguration: normalizedMcpConfiguration,
          resolveProjectEnvironmentSecrets: async (names) => Object.fromEntries(names.map((name) => [name, resolvedProjectEnvironment[name] ?? ""])),
        });
    const modelSite = stage === null
      ? null
      : input.executionGatewayMode
        ? await dependencies.resolveModelSiteRoute?.({
            scope: workerResourceScope(input),
            siteId: stage.siteId,
            provider: stage.provider ?? "codex",
            model: stage.model,
          }) ?? null
        : await dependencies.resolveModelSiteSecret({
            scope: workerResourceScope(input),
            siteId: stage.siteId,
          });
    if (input.executionGatewayMode && stage !== null && (!modelSite || !("routeId" in modelSite) || !modelSite.routeId)) {
      throw Object.assign(new Error("Execution gateway model route is unavailable"), {
        code: "configuration_required",
      });
    }
    const executionSnapshot = resolveWorkerExecutionSnapshot({
      ...(builtInExecution ? { builtInAction: "worker.git.sync" as const } : {}),
      workerPoolId: input.poolId,
      resourcePolicyVersion: resourcePolicyVersionOf(candidate.loopRun.bindingSnapshot),
      ...(fixedInstance ? { workerInstanceId: input.instanceId } : {}),
      repository: pluginExecution ? null : {
        url: workerConfig.repositoryUrl,
        branch,
        ...(taskGit === undefined ? {} : { taskGit }),
        ...(syncSourceBranch === null ? {} : {
          sync: {
            version: 1 as const,
            remote: "origin" as const,
            policy: "merge_source" as const,
            branch: syncSourceBranch,
          },
        }),
        branchPolicy: workerConfig.branchPolicy,
      },
      ...(plugin === null ? {} : { plugin }),
      stageConfigurations: stage === null ? {} : workerConfig.stageConfigurations,
      modelSites: modelSite === null ? [] : [modelSite],
      nodeKey: candidate.loopNodeRun.nodeKey,
      requiredCapabilities: node.requiredCapabilities ?? [],
      requireGitDelivery: stage?.requireGitDelivery
        ?? (!builtInExecution && /(?:开发|实现|测试|build|code)/iu.test(node.label)),
      grants: readGrantSnapshots(candidate.loopRun.grantSnapshot),
    });
    // 同一个 node run 重跑时，人已经提交的答案随新 Attempt 一起下达，模型不必
    // 为同一个决定第二次开口。
    const memoryScopeKey = memoryScopeKeyOf({
      taskId: task?.id ?? null,
      loopVersionId: candidate.loopRun.loopVersion.id,
      projectId: candidate.projectId,
      agentRunId: candidate.id,
    });
    const memoryScopeSource = memoryScopeSourceOf({
      taskId: task?.id ?? null,
      loopVersionId: candidate.loopRun.loopVersion.id,
      projectId: candidate.projectId,
      agentRunId: candidate.id,
    });
    const resumedPageAnswer = await consumeResumedPageHandoff(tx, {
      loopNodeRunId: candidate.loopNodeRun.id,
      loopRunId: candidate.loopRun.id,
      attemptKey: attemptKeyOf(candidate.loopNodeAttempt.id),
      occurredAt: input.now,
    });
    // A node re-armed by a human intervention must carry that decision into the
    // new Attempt; otherwise the model sees the original prompt only and asks
    // the same question again.
    const interventionDecision = await consumeInterventionDecisionHandoff(tx, {
      loopNodeRunId: candidate.loopNodeRun.id,
      loopRunId: candidate.loopRun.id,
      attemptKey: attemptKeyOf(candidate.loopNodeAttempt.id),
      occurredAt: input.now,
    });
    const pluginWaitResume = resolvePluginWaitResume(candidate.loopNodeAttempt, input.now);
    if (pluginWaitResume === null && pluginWaitNotDue(candidate.loopNodeAttempt, input.now)) {
      return { assignment: null };
    }
    const nextGeneration = candidate.leaseGeneration + 1;
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseDurationMs);
    const claimed = await tx.agentRun.updateMany({
      where: {
        id: candidate.id,
        status: "queued",
        workerId: null,
        linuxWorkerPoolSessionId: null,
        leaseGeneration: candidate.leaseGeneration,
      },
      data: {
        status: "claimed",
        linuxWorkerPoolSessionId: input.sessionId,
        workerProcessEpoch: input.processEpoch,
        memoryScopeKey,
        leaseGeneration: nextGeneration,
        leaseExpiresAt,
        lastHeartbeatAt: input.now,
        inputSnapshot: normalizePrismaJson(withLinuxExecutionSnapshot(
          withInterventionDecision(
            resumedPageAnswer === null
              ? candidate.inputSnapshot
              : { ...recordValue(candidate.inputSnapshot), resumedPageAnswer },
            interventionDecision,
          ),
          executionSnapshot,
        )),
        version: { increment: 1 },
      },
    });
    if (claimed.count !== 1) throw staleLeaseError();
    // The node is selected for a Linux Pool at claim time. Persist this before
    // the Worker starts so running and failed attempts never appear as local.
    if (tx.loopNodeRun) {
      const selected = await tx.loopNodeRun.updateMany({
        where: {
          id: candidate.loopNodeRun.id,
          loopRunId: candidate.loopRun.id,
          status: "running",
        },
        data: { selectedExecutionTarget: "linux_worker_pool" },
      });
      if (selected.count !== 1) throw staleLeaseError();
    }
    return {
      assignment: {
        workerKind: "linux",
        agentRunId: candidate.id,
        loopRunId: candidate.loopRun.id,
        loopNodeRunId: candidate.loopNodeRun.id,
        loopNodeAttemptId: candidate.loopNodeAttempt.id,
        attemptNo: candidate.attempt,
        leaseGeneration: nextGeneration,
        leaseExpiresAt: leaseExpiresAt.toISOString(),
        acceptedThroughSequence: candidate.lastEventSequence,
        stageRef: {
          loopDefinitionId: candidate.loopRun.loopVersion.loopDefinitionId,
          loopVersionId: candidate.loopRun.loopVersion.id,
          nodeId: stableNodeId(node),
          subloopId: stableNodeId(node),
        },
        node,
        graph,
        inputSnapshot: authoritativeTaskInputSnapshot,
        executionIdentity,
        stagePackageRequired: !builtInExecution && !pluginExecution,
        runGraphSnapshot: candidate.loopRun.runGraphSnapshot,
        ...(resumedPageAnswer === null ? {} : { resumedPageAnswer }),
        ...(interventionDecision === null ? {} : { interventionDecision }),
        ...(pluginWaitResume === null ? {} : { pluginWaitResume }),
        memoryScopeKey,
        memoryScopeSource,
        policySnapshot: candidate.loopRun.policySnapshot,
        grantSnapshot: candidate.loopRun.grantSnapshot ?? {},
        prompt: builtInExecution
          ? "Synchronize the platform Worker Git rules."
          : pluginExecution
            ? ""
            : buildLinuxWorkerStagePrompt({
              task: task ?? scheduledTaskPromptTask(scheduledTaskRun),
              node: requireAgentActionNode(node),
              taskBranch: branch,
              requireGitDelivery: executionSnapshot.deliveryPolicy.requireGitDelivery,
              inputSnapshot: authoritativeTaskInputSnapshot,
            }),
        resultSchemaPath: `.humanthread/loop/results/${candidate.loopNodeAttempt.id}.schema.json`,
        executionSnapshot,
        executionCredentials: input.executionGatewayMode
          ? { apiKey: "" }
          : {
              apiKey: "apiKey" in (modelSite ?? {}) ? modelSite?.apiKey ?? "" : "",
              ...(Object.keys(projectEnvironment).length > 0 ? { environment: projectEnvironment } : {}),
            },
        ...(input.executionGatewayMode ? {
          credentialRequirements: gatewayCredentialRequirements(candidate.project?.environmentConfiguration),
        } : {}),
        ...(!builtInExecution && !pluginExecution && projectMcp.servers.length > 0 ? { projectMcp: { servers: projectMcp.servers } } : {}),
      },
      leaseDurationMs: input.leaseDurationMs,
    };
}

/**
 * Stable scope for one Codex home. The same task retry must land in the same
 * directory so memory is inherited, while different work must never share the
 * SQLite files behind it. Fallback order: task -> loop version -> project ->
 * the run itself.
 */
export function memoryScopeSourceOf(input: {
  taskId?: string | null;
  loopVersionId?: string | null;
  projectId?: string | null;
  agentRunId: string;
}): "task" | "loop_version" | "project" | "agent_run" {
  if (input.taskId) return "task";
  if (input.loopVersionId) return "loop_version";
  if (input.projectId) return "project";
  return "agent_run";
}

export function memoryScopeKeyOf(input: {
  taskId?: string | null;
  loopVersionId?: string | null;
  projectId?: string | null;
  agentRunId: string;
}): string {
  const source = memoryScopeSourceOf(input);
  const value = source === "task"
    ? input.taskId
    : source === "loop_version"
      ? input.loopVersionId
      : source === "project"
        ? input.projectId
        : input.agentRunId;
  return createHash("md5").update([source, value ?? ""].join("\0")).digest("hex");
}

export type ResumedPageAnswer = {
  interactionId: string;
  submissionId: string;
  answers: Record<string, unknown>;
  body: string;
  submittedAt: string;
};

/** One human resolution of a runtime intervention, as delivered to the next Attempt. */
export type InterventionDecisionHandoff = {
  interactionId: string;
  action: "resume_checkpoint" | "route_upstream";
  reason: string;
  actorUserId: string;
  decidedAt: string;
};

export type LinuxWorkerAssignment = {
  workerKind: "linux";
  executionIdentity: WorkerExecutionIdentity;
  stagePackageRequired: boolean;
  runGraphSnapshot: unknown;
  agentRunId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  leaseExpiresAt: string;
  acceptedThroughSequence: number;
  /**
   * Answer a human already submitted for this node before the previous Attempt
   * died. The stage must continue from it instead of asking the same question
   * again (spec 7.2).
   */
  resumedPageAnswer?: ResumedPageAnswer;
  /**
   * The human's resolution of the runtime intervention that paused this node.
   * Without it the re-armed Attempt re-asks a question the human already
   * answered, because the decision only lives in the platform database.
   */
  interventionDecision?: InterventionDecisionHandoff;
  pluginWaitResume?: PluginExecutionResume;
  /** Codex home scope for this attempt; stable across retries of one task. */
  memoryScopeKey: string;
  /** `agent_run` means every broader scope was missing. */
  memoryScopeSource: "task" | "loop_version" | "project" | "agent_run";
  stageRef: {
    loopDefinitionId: string;
    loopVersionId: string;
    nodeId: string;
    subloopId: string;
  };
  node: unknown;
  graph: unknown;
  inputSnapshot: unknown;
  policySnapshot: unknown;
  grantSnapshot: unknown;
  prompt: string;
  resultSchemaPath: string;
  executionSnapshot: WorkerExecutionSnapshot;
  credentialRequirements?: Array<{
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
    version: number;
  }>;
  executionCredentials: { apiKey: string; environment?: Record<string, string> };
  checklistMcp?: { url: string };
  projectMcp?: { servers: ProjectMcpRuntimeServer[] };
  liveSession?: {
    sessionId: string;
    relayUrl: string;
    authorization: string;
    initialCols: number;
    initialRows: number;
  };
};

/**
 * Reads and consumes the one-shot answer handoff for the Attempt that is being
 * claimed. The consumption marker is written in the same transaction as the
 * claim, so an answer is delivered to exactly one Attempt.
 */
async function consumeResumedPageHandoff(
  tx: LinuxWorkerClaimDependencies["tx"],
  input: { loopNodeRunId: string; loopRunId: string; attemptKey: string; occurredAt: Date },
): Promise<ResumedPageAnswer | null> {
  const rows = await tx.workflowInteraction.findMany({
    where: {
      loopNodeRunId: input.loopNodeRunId,
      kind: "tui_page_interaction",
      status: "submitted",
    },
    orderBy: [{ closedAt: "desc" }, { id: "desc" }],
    select: { id: true, version: true, policySnapshot: true },
  });
  const pending = rows
    .map((row) => ({ row, handoff: readResumedPageHandoff(row.id, row.policySnapshot) }))
    // The answer is sticky for the node: if the Attempt that inherited it dies
    // before using it, the next retry must receive it again instead of asking
    // the human the same question twice. Only the recorded owner never gets a
    // second copy.
    .find((entry) => entry.handoff !== null && entry.handoff.consumedByAttemptKey !== input.attemptKey);
  if (!pending || pending.handoff === null) return null;

  const policy = recordValue(pending.row.policySnapshot);
  const consumed = await tx.workflowInteraction.updateMany({
    where: { id: pending.row.id, status: "submitted", version: pending.row.version },
    data: {
      policySnapshot: {
        ...policy,
        resumedHandoff: {
          ...recordValue(policy.resumedHandoff),
          // First consumer wins: re-delivery keeps the original attribution.
          consumedByAttemptKey: pending.handoff.consumedByAttemptKey ?? input.attemptKey,
        },
      },
      version: { increment: 1 },
    },
  });
  if (consumed.count !== 1) throw staleLeaseError();

  await appendOrchestrationEvents(tx as unknown as OrchestrationEventsTx, [{
    id: boundedPersistenceId("tui-page-answer-handoff", [pending.row.id, input.attemptKey]),
    eventType: "loop.node.tui_page_interaction.handed_off",
    aggregateType: "loop_node",
    aggregateId: input.loopNodeRunId,
    aggregateVersion: 1,
    sequence: 1,
    correlationId: `loop:${input.loopRunId}`,
    // Namespaced by interaction and Attempt so one handoff cannot be recorded
    // twice under the global (commandId, eventType) idempotency key. The id is
    // bounded because OrchestrationEvent.commandId is varchar(128) and a
    // workflow-interaction id alone is already 85 characters.
    commandId: boundedPersistenceId("tui-page-handoff", [pending.row.id, input.attemptKey], 128),
    actorType: "system",
    actorId: "loop-recovery",
    occurredAt: input.occurredAt,
    // The event records who received which decision, never the answer text.
    payload: {
      loopRunId: input.loopRunId,
      interactionId: pending.row.id,
      submissionId: pending.handoff.submissionId,
      attemptKey: input.attemptKey,
    },
  }]);

  return {
    interactionId: pending.row.id,
    submissionId: pending.handoff.submissionId,
    answers: pending.handoff.answers,
    body: pending.handoff.body,
    submittedAt: pending.handoff.submittedAt,
  };
}

/**
 * Reads and consumes the human's resolution of the runtime intervention that
 * re-armed this node. Like the page-answer handoff it is sticky for the node and
 * delivered to exactly one Attempt, so a Retry that dies before using it does
 * not lose the decision and does not re-ask the human.
 */
async function consumeInterventionDecisionHandoff(
  tx: LinuxWorkerClaimDependencies["tx"],
  input: { loopNodeRunId: string; loopRunId: string; attemptKey: string; occurredAt: Date },
): Promise<InterventionDecisionHandoff | null> {
  const rows = await tx.workflowInteraction.findMany({
    where: {
      loopNodeRunId: input.loopNodeRunId,
      kind: "runtime_intervention",
      status: "confirmed",
    },
    orderBy: [{ closedAt: "desc" }, { id: "desc" }],
    select: { id: true, version: true, policySnapshot: true, decision: true },
  });
  const pending = rows
    .map((row) => ({ row, handoff: readInterventionDecision(row) }))
    .find((entry) => entry.handoff !== null && entry.handoff.consumedByAttemptKey !== input.attemptKey);
  if (!pending || pending.handoff === null) return null;

  const policy = recordValue(pending.row.policySnapshot);
  const consumed = await tx.workflowInteraction.updateMany({
    where: { id: pending.row.id, status: "confirmed", version: pending.row.version },
    data: {
      policySnapshot: {
        ...policy,
        interventionHandoff: {
          ...recordValue(policy.interventionHandoff),
          consumedByAttemptKey: pending.handoff.consumedByAttemptKey ?? input.attemptKey,
        },
      },
      version: { increment: 1 },
    },
  });
  if (consumed.count !== 1) throw staleLeaseError();

  await appendOrchestrationEvents(tx as unknown as OrchestrationEventsTx, [{
    id: boundedPersistenceId("intervention-decision-handoff", [pending.row.id, input.attemptKey]),
    eventType: "loop.node.intervention_decision.handed_off",
    aggregateType: "loop_node",
    aggregateId: input.loopNodeRunId,
    aggregateVersion: 1,
    sequence: 1,
    correlationId: `loop:${input.loopRunId}`,
    // commandId 落到 OrchestrationEvent.commandId varchar(128)：交互 id 是
    // workflow-interaction:<64 hex>，直接拼接会到 139 字符，生产 claim 事务
    // 会因 column too long 整体回滚。
    commandId: boundedPersistenceId("intervention-handoff", [pending.row.id, input.attemptKey], 128),
    actorType: "system",
    actorId: "loop-recovery",
    occurredAt: input.occurredAt,
    // The decision text itself stays out of the event stream; only the handoff
    // identity is recorded.
    payload: {
      loopRunId: input.loopRunId,
      interactionId: pending.row.id,
      action: pending.handoff.action,
      attemptKey: input.attemptKey,
    },
  }]);

  return {
    interactionId: pending.row.id,
    action: pending.handoff.action,
    reason: pending.handoff.reason,
    actorUserId: pending.handoff.actorUserId,
    decidedAt: pending.handoff.decidedAt,
  };
}

/**
 * Shapes one closed intervention into a handoff, or null when the row is not a
 * usable decision.
 *
 * Only `resume_checkpoint` reaches a Worker here: it re-arms this same node run,
 * so the decision belongs in that node's next Attempt. `terminate` ends the Run
 * and `route_upstream` re-arms a different node run, whose own row is what the
 * next claim reads.
 */
function readInterventionDecision(row: {
  id: string;
  policySnapshot: unknown;
  decision?: unknown;
}): (InterventionDecisionHandoff & { consumedByAttemptKey: string | null }) | null {
  const decision = recordValue(row.decision);
  const action = decision.selectedEdgeId;
  // `terminate` ends the Run, so it never re-arms a node and must not be handed
  // to an Attempt as a continuation instruction.
  if (action !== "resume_checkpoint" && action !== "route_upstream") return null;
  const decidedAt = decision.createdAt;
  if (!(decidedAt instanceof Date) && typeof decidedAt !== "string") return null;
  const handoff = recordValue(recordValue(row.policySnapshot).interventionHandoff);
  return {
    interactionId: row.id,
    action,
    reason: typeof decision.reason === "string" ? decision.reason : "",
    actorUserId: typeof decision.actorUserId === "string" ? decision.actorUserId : "",
    decidedAt: new Date(decidedAt).toISOString(),
    consumedByAttemptKey: typeof handoff.consumedByAttemptKey === "string" ? handoff.consumedByAttemptKey : null,
  };
}

/** Merges a pending intervention decision into the Attempt's input snapshot. */
function withInterventionDecision(
  inputSnapshot: unknown,
  decision: InterventionDecisionHandoff | null,
): unknown {
  if (decision === null) return inputSnapshot;
  return { ...recordValue(inputSnapshot), interventionDecision: decision };
}

export async function readLinuxWorkerPageAnswerWithPrisma(input: {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  now: Date;
}): Promise<{
  status: "none" | "available";
  interactionId?: string;
  submissionId?: string;
  answers?: Record<string, unknown>;
  body?: string;
  submittedAt?: string;
  consumedByAttemptKey?: string | null;
  receipt?: PageSubmissionReceipt;
}> {
  const agentRun = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      id: true,
      status: true,
      loopRunId: true,
      loopNodeRunId: true,
      leaseExpiresAt: true,
      linuxWorkerPoolSessionId: true,
      loopNodeAttempt: { select: { id: true } },
    },
  });
  if (
    !agentRun
    || !agentRun.loopRunId
    || !agentRun.loopNodeRunId
    || agentRun.linuxWorkerPoolSessionId !== input.sessionId
    || !agentRun.leaseExpiresAt
    || agentRun.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
  ) throw staleLeaseError();
  const rows = await prisma.workflowInteraction.findMany({
    where: {
      loopNodeRunId: agentRun.loopNodeRunId,
      kind: "tui_page_interaction",
      status: "submitted",
    },
    orderBy: [{ closedAt: "desc" }, { id: "desc" }],
    select: { id: true, policySnapshot: true },
  });
  for (const row of rows) {
    const handoff = readResumedPageHandoff(row.id, row.policySnapshot);
    if (!handoff) continue;
    return {
      status: "available",
      interactionId: handoff.interactionId,
      submissionId: handoff.submissionId,
      answers: handoff.answers,
      body: handoff.body,
      submittedAt: handoff.submittedAt,
      consumedByAttemptKey: handoff.consumedByAttemptKey,
      ...(typeof recordValue(row.policySnapshot).submissionActorUserId === "string"
        && typeof recordValue(row.policySnapshot).submissionDigest === "string" ? {receipt: {
          actorUserId: recordValue(row.policySnapshot).submissionActorUserId as string,
          submissionDigest: recordValue(row.policySnapshot).submissionDigest as string,
          submittedAt: handoff.submittedAt,
        }} : {}),
    };
  }
  return { status: "none" };
}

function matchesLinuxWorkerCandidate(input: {
  row: {
    project: { ownerType: string; ownerUserId: string | null; companyId: string | null } | null;
    agentProfile: { provider: string; status: string; capabilities: unknown };
    loopNodeRun: { nodeKey: string } | null;
    loopRun: { bindingSnapshot: unknown; executionSnapshot?: unknown; loopVersion: { graph: unknown } | null } | null;
  };
  poolId: string;
  scope: { ownerType: "personal" | "company"; ownerUserId: string | null; companyId: string | null };
  capabilities: Record<string, unknown>;
  advertisedCapabilities: string[];
}): boolean {
  if (!hasLinuxWorkerExecution(input.row.loopRun?.executionSnapshot, input.row.loopRun?.bindingSnapshot)) return false;
  const binding = parseLinuxWorkerBinding(input.row.loopRun?.executionSnapshot, input.row.loopRun?.bindingSnapshot);
  if (binding.poolId !== input.poolId || !sameWorkerResourceScope(input.row.project, input.scope)) return false;
  const graph = input.row.loopRun?.loopVersion
    ? buildLoopAssignmentExecutionView(input.row.loopRun.loopVersion.graph)
    : null;
  const node = graph?.nodes.find(({ key }) => key === input.row.loopNodeRun?.nodeKey);
  return Boolean(
    node
    && isWorkerOwnedNode(node)
    && (node.type !== "extension_action" || pluginCapabilityForNode(input.capabilities, node) !== null)
    && matchesAgentRunCapabilities({
      workerCapabilities: input.advertisedCapabilities,
      advertisedCapabilities: input.advertisedCapabilities,
      runtimeCapabilities: input.advertisedCapabilities,
      // AgentProfile capabilities describe the Local Agent adapter. Linux
      // Workers advertise their own capabilities and must not inherit the
      // desktop profile's requirements (for example structured_result).
      profileCapabilities: [],
      requiredCapabilities: node.requiredCapabilities ?? [],
    }),
  );
}

function frozenResourcePolicy(bindingSnapshot: unknown): unknown {
  return recordValue(recordValue(bindingSnapshot).workerExecution).resourcePolicy;
}

async function resolvePolicyPluginFacts(
  row: LinuxWorkerClaimCandidate,
  node: Extract<LoopAssignment["graph"]["nodes"][number], { type: "extension_action" }>,
  input: ClaimLinuxWorkerAssignmentInput,
  dependencies: LinuxWorkerClaimDependencies,
) {
  if (input.ownerType !== "company" || !input.companyId || !row.projectId) return null;
  const resolveFacts = dependencies.resolvePluginExecutionFacts ?? resolveProjectPluginExecutionFacts;
  return resolveFacts({
    companyId: input.companyId,
    projectId: row.projectId,
    packageId: node.packageId,
    version: node.packageVersion,
    digest: node.packageDigest,
    nodeType: node.nodeType,
    projectGrantId: node.projectGrantId,
    now: input.now,
    expiresAt: new Date(input.now.getTime() + input.leaseDurationMs),
  });
}

function resourcePolicyVersionOf(bindingSnapshot: unknown): `sha256:${string}` {
  return projectResourcePolicyDigest(frozenResourcePolicy(bindingSnapshot));
}

function evaluateWorkerResourcePolicy(input: {
  row: LinuxWorkerClaimCandidate;
  node: LoopAssignment["graph"]["nodes"][number];
  poolId: string;
  input: ClaimLinuxWorkerAssignmentInput;
  policy: unknown;
  pluginFacts?: Awaited<ReturnType<NonNullable<LinuxWorkerClaimDependencies["resolvePluginExecutionFacts"]>>> | null;
  health: "idle" | "running";
}): ProjectResourceDecision {
  const declaredRequirements = input.node.workerRequirements;
  const pluginResources = input.pluginFacts?.resourceRequirements;
  const requiredPluginPackage = input.node.type === "extension_action"
    ? [{
        packageId: input.node.packageId,
        version: input.node.packageVersion,
        digest: input.node.packageDigest,
        nodeType: input.node.nodeType,
        protocolVersion: 1 as const,
      }]
    : [];
  // Network policies are observations of what this Worker can reach. The node
  // requirement must come from frozen node/plugin facts, otherwise a reachable
  // endpoint would be mistaken for required access and the Worker would block
  // itself.
  const requiresUnconstrainedNetwork = input.pluginFacts?.networkPolicy === "internet";
  const pluginNeedsDeclaredTargets = input.pluginFacts?.networkPolicy === "allowlisted"
    && (declaredRequirements?.networkTargets.length ?? 0) === 0;
  if (requiresUnconstrainedNetwork || pluginNeedsDeclaredTargets) {
    return {
      allowed: false,
      reason: "network_not_allowed",
      repairAction: requiresUnconstrainedNetwork
        ? "项目不允许无限制互联网访问，请改用可声明目标的插件网络策略"
        : "为插件节点声明具体网络目标并加入项目白名单",
    };
  }
  const requiredAssetKinds = declaredRequirements?.assetKinds ?? [];
  const requiredNetworkTargets = declaredRequirements?.networkTargets ?? [];
  return resolveProjectResourceDecision({
    workerPoolId: input.poolId,
    workerCompanyId: input.input.companyId ?? "",
    projectCompanyId: input.row.project?.companyId ?? "",
    worker: {
      status: "active",
      health: input.health,
      processEpoch: input.input.processEpoch,
      concurrency: input.input.requestedConcurrency,
      cpu: input.input.resources?.cpu ?? 0,
      memoryMb: input.input.resources?.memoryMb ?? 0,
      gpu: input.input.resources?.gpu ?? 0,
      diskMb: input.input.resources?.diskMb ?? 0,
      assetKinds: input.input.assetKinds ?? [],
      secretScopes: input.input.secretScopes ?? [],
      networkTargets: input.input.networkPolicies?.flatMap(({ targets }) => targets) ?? [],
      packages: input.pluginFacts
        ? [{
            packageId: input.pluginFacts.packageId,
            version: input.pluginFacts.version,
            digest: input.pluginFacts.digest,
            nodeType: input.pluginFacts.nodeType,
            protocolVersion: 1 as const,
          }]
        : [],
    },
    required: {
      concurrency: 1,
      cpu: declaredRequirements?.cpu ?? pluginResources?.cpu ?? 0,
      memoryMb: declaredRequirements?.memoryMb ?? pluginResources?.memoryMb ?? 0,
      gpu: declaredRequirements?.gpu ?? (pluginResources?.gpu === true || input.node.requiredCapabilities?.includes("gpu") ? 1 : 0),
      diskMb: declaredRequirements?.diskMb ?? pluginResources?.diskMb ?? 0,
      durationMs: declaredRequirements?.durationMs ?? pluginResources?.timeoutMs ?? 0,
      costUsd: declaredRequirements?.costUsd ?? 0,
      assetKinds: requiredAssetKinds,
      secretScopes: declaredRequirements?.secretScopes ?? [],
      networkTargets: requiredNetworkTargets,
      packages: requiredPluginPackage,
    },
  }, input.policy);
}

function isWorkerOwnedNode(node: LoopAssignment["graph"]["nodes"][number]): boolean {
  return node.type === "agent_action"
    || (node.type === "platform_action" && node.executionTarget === "worker")
    || node.type === "extension_action";
}

function pluginCapabilityForNode(
  capabilities: Record<string, unknown>,
  node: {
    packageId: string;
    packageVersion: string;
    packageDigest: string;
    nodeType: string;
  },
): PluginWorkerCapability | null {
  const raw = capabilities.pluginCapabilities;
  if (!Array.isArray(raw)) return null;
  return raw.find((value): value is PluginWorkerCapability => (
    Boolean(value && typeof value === "object" && !Array.isArray(value))
    && value.packageId === node.packageId
    && value.version === node.packageVersion
    && value.digest === node.packageDigest
    && value.nodeType === node.nodeType
    && value.protocolVersion === 1
    && value.healthy === true
  )) ?? null;
}

async function resolveClaimedPluginCapability(input: {
  node: Extract<LoopAssignment["graph"]["nodes"][number], { type: "extension_action" }>;
  candidate: LinuxWorkerClaimCandidate;
  input: ClaimLinuxWorkerAssignmentInput;
  dependencies: LinuxWorkerClaimDependencies;
  expiresAt: Date;
}) {
  const { node, candidate } = input;
  if (!pluginCapabilityForNode(input.input.capabilities, node)) throw staleLeaseError();
  if (input.input.ownerType !== "company" || !input.input.companyId || !candidate.projectId) {
    throw Object.assign(new Error("Plugin execution requires company-scoped project authorization"), {
      code: "plugin_grant_missing",
    });
  }
  const facts = input.dependencies.resolvePluginExecutionFacts
    ? await input.dependencies.resolvePluginExecutionFacts({
        companyId: input.input.companyId,
        projectId: candidate.projectId,
        packageId: node.packageId,
        version: node.packageVersion,
        digest: node.packageDigest,
        nodeType: node.nodeType,
        projectGrantId: node.projectGrantId,
        now: input.input.now,
        expiresAt: input.expiresAt,
      })
    : null;
  if (
    !facts
    || facts.projectId !== candidate.projectId
    || facts.projectGrantId !== node.projectGrantId
    || facts.packageId !== node.packageId
    || facts.version !== node.packageVersion
    || facts.digest !== node.packageDigest
    || facts.nodeType !== node.nodeType
  ) {
    throw Object.assign(new Error("Plugin installation or project grant is unavailable"), {
      code: "plugin_grant_missing",
    });
  }
  if (facts.pluginPackage.scanStatus !== "passed") {
    throw Object.assign(new Error("Plugin package scan is still pending"), {
      code: "plugin_scan_pending",
    });
  }
  return {
    installationId: facts.installationId,
    installationVersionId: facts.installationVersionId,
    packageVersionId: facts.packageVersionId,
    projectGrantId: facts.projectGrantId,
    packageId: facts.packageId,
    version: facts.version,
    digest: facts.digest,
    publisherId: facts.publisherId,
    nodeType: facts.nodeType,
    entry: facts.entry,
    permissions: facts.permissions,
    credentialScopes: facts.credentialScopes,
    networkPolicy: facts.networkPolicy,
    pluginPackage: facts.pluginPackage,
  };
}

function matchesPluginOwnedCandidate(input: {
  row: LinuxWorkerClaimCandidate;
  poolId: string;
  scope: { ownerType: "personal" | "company"; ownerUserId: string | null; companyId: string | null };
  capabilities: Record<string, unknown>;
}): boolean {
  if (!input.row.loopRun?.loopVersion || !input.row.loopNodeRun) return false;
  if (!hasLinuxWorkerExecution(input.row.loopRun.executionSnapshot, input.row.loopRun.bindingSnapshot)) return false;
  const binding = parseLinuxWorkerBinding(input.row.loopRun.executionSnapshot, input.row.loopRun.bindingSnapshot);
  if (binding.poolId !== input.poolId || !sameWorkerResourceScope(input.row.project, input.scope)) return false;
  const graph = frozenWorkerRunGraph({
    runGraphSnapshot: input.row.loopRun.runGraphSnapshot,
    loopVersion: input.row.loopRun.loopVersion,
  });
  const node = graph.nodes.find(({ key }) => key === input.row.loopNodeRun?.nodeKey);
  return node?.type === "extension_action" && pluginCapabilityForNode(input.capabilities, node) !== null;
}

async function moveLinuxWorkerNodeToConfigurationWait(
  row: LinuxWorkerClaimCandidate,
  input: ClaimLinuxWorkerAssignmentInput,
  dependencies: LinuxWorkerClaimDependencies,
  decision?: ProjectResourceDecision,
): Promise<void> {
  if (!row.loopRun || !row.loopNodeRun) return;
  const graph = row.loopRun.loopVersion
    ? frozenWorkerRunGraph({
        runGraphSnapshot: row.loopRun.runGraphSnapshot,
        loopVersion: row.loopRun.loopVersion,
      })
    : null;
  const node = graph?.nodes.find(({ key }) => key === row.loopNodeRun?.nodeKey);
  if (!node) return;
  let waitingReason: Parameters<typeof waitForLoopNodeConfiguration>[0]["waitingReason"] = "plugin_capability_missing";
  if (decision && !decision.allowed) {
    waitingReason = decision.reason;
  } else {
    if (node.type !== "extension_action") return;
    const capability = pluginCapabilityForNode(input.capabilities, node);
    if (capability && input.ownerType === "company" && input.companyId) {
      const resolveFacts = dependencies.resolvePluginExecutionFacts ?? resolveProjectPluginExecutionFacts;
      const facts = await resolveFacts({
        companyId: input.companyId,
        projectId: row.projectId ?? "",
        packageId: node.packageId,
        version: node.packageVersion,
        digest: node.packageDigest,
        nodeType: node.nodeType,
        projectGrantId: node.projectGrantId,
        now: input.now,
        expiresAt: new Date(input.now.getTime() + input.leaseDurationMs),
      });
      if (!facts
        || facts.projectGrantId !== node.projectGrantId
        || facts.packageId !== node.packageId
        || facts.version !== node.packageVersion
        || facts.digest !== node.packageDigest
        || facts.nodeType !== node.nodeType) {
        waitingReason = "plugin_installation_unavailable";
      } else if (facts.pluginPackage.scanStatus !== "passed") {
        waitingReason = "plugin_scan_pending";
      }
    }
  }
  const waitForNodeConfiguration = dependencies.waitForNodeConfiguration
    ?? ((waitInput) => waitForLoopNodeConfiguration(waitInput));
  await waitForNodeConfiguration({
    loopRunId: row.loopRun.id,
    nodeRunId: row.loopNodeRun.id,
    nodeRunVersion: row.loopNodeRun.version,
    projectId: row.projectId ?? "",
    recipientUserId: row.loopRun.task?.assigneeUserId
      ?? row.loopRun.task?.createdById
      ?? recordValue(row.loopRun.bindingSnapshot).createdByUserId as string,
    waitingReason,
    configurationVersion: resourcePolicyVersionOf(row.loopRun.bindingSnapshot),
    evidence: {
      bindingId: String(recordValue(row.loopRun.bindingSnapshot).id ?? ""),
      bindingVersion: Number(recordValue(row.loopRun.bindingSnapshot).version ?? 1),
      agentProfileId: row.agentProfile.id,
      provider: row.agentProfile.provider,
      workerId: `linux-pool:${input.poolId}`,
      workerVersion: null,
      deviceId: null,
      runtimeProfileId: null,
      runtimeVersion: null,
      workspaceBindingId: null,
      workspaceConfigurationVersion: null,
      automationGrantId: null,
      automationGrantVersion: null,
    },
    resumeStatus: "running",
    occurredAt: input.now,
    correlationId: `loop:${row.loopRun.id}`,
    actor: { type: "system", id: "worker-claim" },
  });
}

function requireAgentActionNode(
  node: LoopAssignment["graph"]["nodes"][number],
): Extract<LoopAssignment["graph"]["nodes"][number], { type: "agent_action" }> {
  if (node.type !== "agent_action") throw staleLeaseError();
  return node;
}

function parseLinuxWorkerBinding(executionSnapshot: unknown, bindingSnapshot: unknown): {
  poolId: string;
  repositoryUrl: string;
  branchPolicy: { allowedBranches: string[] };
  stageConfigurations: Record<string, {
    provider?: "codex" | "deepseek" | "claude";
    siteId: string;
    model: string;
    reasoningEffort: string;
    requireGitDelivery?: boolean;
  }>;
} {
  const execution = recordValue(recordValue(executionSnapshot).workerExecution);
  const legacyExecution = recordValue(recordValue(bindingSnapshot).workerExecution);
  const source = Object.keys(execution).length > 0 ? execution : legacyExecution;
  const poolId = typeof source.workerPoolId === "string" ? source.workerPoolId : "";
  const repositoryUrl = typeof source.workerRepositoryUrl === "string" ? source.workerRepositoryUrl : "";
  const branchPolicy = recordValue(source.workerBranchPolicy);
  const allowedBranches = stringArray(branchPolicy.allowedBranches);
  const stageConfigurations = Object.fromEntries(Object.entries(recordValue(source.workerStageConfigurations)).flatMap(([nodeKey, raw]) => {
    const stage = recordValue(raw);
    const provider: "deepseek" | "claude" | undefined = stage.provider === "deepseek" || stage.provider === "claude"
      ? stage.provider
      : undefined;
    return typeof stage.siteId === "string" && typeof stage.model === "string" && typeof stage.reasoningEffort === "string"
      && (stage.requireGitDelivery === undefined || typeof stage.requireGitDelivery === "boolean")
      && (stage.provider === undefined || stage.provider === "codex" || stage.provider === "deepseek" || stage.provider === "claude")
      ? [[nodeKey, {
          ...(provider ? { provider } : {}),
          siteId: stage.siteId,
          model: stage.model,
          reasoningEffort: stage.reasoningEffort,
          ...(typeof stage.requireGitDelivery === "boolean" ? { requireGitDelivery: stage.requireGitDelivery } : {}),
        }]]
      : [];
  }));
  return { poolId, repositoryUrl, branchPolicy: { allowedBranches }, stageConfigurations };
}

/**
 * Shared by Loop claims and task-free Worker sessions. The returned servers
 * contain Secret *names* only; referenced values are returned separately so
 * the caller can place them in the Codex child environment without ever
 * persisting them next to the server configuration.
 */
export async function assembleProjectMcpRuntimeServers(input: {
  mcpConfiguration: unknown;
  resolveProjectEnvironmentSecrets: (names: string[]) => Promise<Record<string, string>>;
}): Promise<{ servers: ProjectMcpRuntimeServer[]; environment: Record<string, string> }> {
  if (input.mcpConfiguration === null || input.mcpConfiguration === undefined) return { servers: [], environment: {} };
  if (!projectMcpConfigurationAllowsRun(input.mcpConfiguration)) {
    throw Object.assign(new Error("项目 MCP 配置无法解析"), { code: "mcp_configuration_invalid" });
  }
  const configuration = normalizeProjectMcpConfiguration(input.mcpConfiguration);
  const servers = projectMcpRuntimeServers(configuration);
  const names = projectMcpSecretNames(configuration);
  const resolved = names.length > 0 ? await input.resolveProjectEnvironmentSecrets(names) : {};
  const missing = names.filter((name) => !resolved[name]?.trim());
  if (missing.length > 0) {
    throw Object.assign(new Error("项目 MCP 配置引用的凭证不存在或已撤销"), { code: "mcp_secret_missing" });
  }
  return {
    servers,
    environment: Object.fromEntries(names.map((name) => [name, resolved[name] ?? ""])),
  };
}

function projectEnvironmentSecretNames(value: unknown): string[] {
  const configuration = recordValue(value);
  const entries = Array.isArray(configuration.entries) ? configuration.entries : [];
  return [...new Set(entries.flatMap((entry) => {
    const candidate = recordValue(entry);
    const name = typeof candidate.name === "string" ? candidate.name.trim().toUpperCase() : "";
    const targets = stringArray(candidate.executionTargets);
    return /^[A-Z][A-Z0-9_]*$/u.test(name)
      && candidate.sourceType === "humanthread"
      && candidate.status === "configured"
      && targets.includes("worker")
      ? [name]
      : [];
  }))].sort();
}

function gatewayCredentialRequirements(value: unknown): NonNullable<LinuxWorkerAssignment["credentialRequirements"]> {
  const configuration = recordValue(value);
  const entries = Array.isArray(configuration.entries) ? configuration.entries : [];
  return entries.flatMap((entry) => {
    const candidate = recordValue(entry);
    const name = typeof candidate.name === "string" ? candidate.name.trim().toUpperCase() : "";
    const purpose = candidate.purpose;
    const version = candidate.revision;
    const targets = stringArray(candidate.executionTargets);
    const validPurpose = purpose === "database"
      || purpose === "git"
      || purpose === "license"
      || purpose === "mcp"
      || purpose === "other";
    return candidate.sourceType === "humanthread"
      && candidate.status === "configured"
      && targets.includes("worker")
      && /^[A-Z][A-Z0-9_]*$/u.test(name)
      && validPurpose
      && typeof version === "number"
      && Number.isInteger(version)
      && version > 0
      ? [{ name, purpose, version }]
      : [];
  });
}

function repositoryCredentialEnvironment(
  authMode: "account_password" | "project_token",
  values: Record<string, string>,
): Record<string, string> {
  const username = values.HT_GIT_USERNAME?.trim() ?? "";
  const secret = (authMode === "project_token" ? values.HT_GIT_TOKEN : values.HT_GIT_PASSWORD)?.trim() ?? "";
  if (!username || !secret) throw repositoryCredentialUnverified();
  const environment = { ...values };
  delete environment.HT_GIT_TOKEN;
  delete environment.HT_GIT_PASSWORD;
  environment.HT_GIT_USERNAME = username;
  environment.HT_GIT_SECRET = secret;
  return environment;
}

function repositoryCredentialUnverified(): Error & { code: string } {
  return Object.assign(new Error("项目仓库凭证尚未通过校验"), { code: "repository_credential_unverified" });
}

function workerResourceScope(input: Pick<ClaimLinuxWorkerAssignmentInput, "ownerType" | "ownerUserId" | "companyId">) {
  if (input.ownerType === "personal") {
    if (!input.ownerUserId || input.companyId !== null) throw configurationRequired();
  } else if (!input.companyId || input.ownerUserId !== null) {
    throw configurationRequired();
  }
  return { ownerType: input.ownerType, ownerUserId: input.ownerUserId, companyId: input.companyId };
}

function sameWorkerResourceScope(
  project: LinuxWorkerClaimCandidate["project"],
  scope: { ownerType: "personal" | "company"; ownerUserId: string | null; companyId: string | null },
): boolean {
  return project?.ownerType === scope.ownerType
    && project.ownerUserId === scope.ownerUserId
    && project.companyId === scope.companyId;
}

function enabledLinuxCapabilities(capabilities: Record<string, unknown>): string[] {
  return Object.entries(capabilities)
    .filter(([, enabled]) => enabled === true)
    .map(([capability]) => capability)
    .concat("codex");
}

export function resolveLinuxWorkerBranch(taskBranch: string | null, policy: { allowedBranches: string[] }): string {
  const literalBranches = policy.allowedBranches.filter((candidate) => isValidWorkerBranchName(candidate));
  const branch = taskBranch
    ?? literalBranches.find((candidate) => candidate === "main")
    ?? literalBranches.find((candidate) => candidate === "master")
    ?? literalBranches[0];
  if (!branch || !isValidWorkerBranchName(branch) || !policy.allowedBranches.some((pattern) => matchesWorkerBranchPattern(branch, pattern))) {
    throw configurationRequired();
  }
  return branch;
}

function resolveWorkerProgressPath(runInput: unknown, taskMarkdown?: string): string | null {
  const input = recordValue(runInput);
  const candidates = [input.progressPath, input.TASK_PROGRESS_PATH, input.taskProgressPath]
    .filter((path): path is string => typeof path === "string" && path.trim() !== "");
  if (candidates.length === 0 && taskMarkdown) {
    for (const match of taskMarkdown.matchAll(/(?:TASK_PROGRESS_PATH|Progress file|progressPath)\s*[:：]\s*`?([^`\s]+)`?/giu)) {
      candidates.push(match[1]!);
    }
  }
  if (new Set(candidates).size > 1) {
    throw Object.assign(new Error("任务进度路径存在歧义"), { code: "worker_execution_identity_invalid" });
  }
  return candidates[0] ?? null;
}

function workerGitSyncBranch(input: {
  inputSnapshot: unknown;
  task: { project: { productionBranch: string | null; stagingBranch: string | null } | null } | null;
  branchPolicy: { allowedBranches: string[] };
  required?: boolean;
}): string | null {
  const snapshot = recordValue(input.inputSnapshot);
  const directive = recordValue(snapshot.workerGitSync);
  if (!input.required && (
    directive.version !== 1
    || directive.remote !== "origin"
    || directive.policy !== "merge_source"
  )) return null;
  const candidates = [
    typeof snapshot.sourceBranch === "string" ? snapshot.sourceBranch : null,
    input.task?.project?.stagingBranch,
    typeof snapshot.stagingBranch === "string" ? snapshot.stagingBranch : null,
    input.task?.project?.productionBranch,
    typeof snapshot.productionBranch === "string" ? snapshot.productionBranch : null,
    ...(input.required ? input.branchPolicy.allowedBranches.filter(isValidWorkerBranchName) : []),
  ];
  const branch = candidates.find((candidate): candidate is string => (
    typeof candidate === "string"
    && isValidWorkerBranchName(candidate)
    && input.branchPolicy.allowedBranches.some((pattern) => matchesWorkerBranchPattern(candidate, pattern))
  ));
  if (!branch) throw configurationRequired();
  return branch;
}

function readGrantSnapshots(value: unknown): unknown[] {
  const snapshot = recordValue(value);
  return Array.isArray(snapshot.grants) ? snapshot.grants : [];
}

function withLinuxExecutionSnapshot(input: unknown, executionSnapshot: WorkerExecutionSnapshot): unknown {
  return {
    ...recordValue(input),
    workerExecutionSnapshot: executionSnapshot,
  };
}

type TaskExecutionContext = {
  id: string;
  projectId: string | null;
  taskNumber: number | null;
  shortId: string | null;
  taskBranch: string | null;
  createdAt: Date;
  project: { productionBranch: string | null; stagingBranch: string | null } | null;
};

type LinuxWorkerPromptTask = Pick<TaskExecutionContext, "id" | "projectId" | "taskNumber" | "shortId"> & {
  title: string;
  description: string;
  contentMarkdown: string;
};

type LinuxWorkerPromptNode = {
  key: string;
  label: string;
  promptTemplate: string;
};

function boundedPromptText(value: string, maxLength = 12_000): string {
  const normalized = value.trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength)}\n\n[Task content truncated by the platform]`;
}

const sensitiveInputKey = /(?:token|password|secret|credential|authorization|cookie|api[_-]?key|dsn|database[_-]?url|private[_-]?key|ssh[_-]?key|basic[_-]?auth|access[_-]?key|client[_-]?secret)/iu;
const sensitiveInputValue = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+\/-]+=*\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b|\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s]+|\bhttps?:\/\/[^\s:@]+:[^\s@]+@[^\s]+/giu;
const sensitiveInputAssignment = /((?:access[_-]?key|api[_-]?key|authorization|client[_-]?secret|credential|password|secret|token)\s*[=:]\s*)[^\s,;]+/giu;

function redactWorkerPromptInput(value: unknown, key?: string): unknown {
  if (key && sensitiveInputKey.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    return value
      .replace(sensitiveInputValue, "[REDACTED]")
      .replace(sensitiveInputAssignment, "$1[REDACTED]");
  }
  if (Array.isArray(value)) return value.map((item) => redactWorkerPromptInput(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      redactWorkerPromptInput(entryValue, entryKey),
    ]));
  }
  return value;
}

export function sanitizeWorkerInputSnapshot(value: unknown): unknown {
  return redactWorkerPromptInput(value);
}

function serializeWorkerPromptInput(value: unknown): string {
  try {
    return boundedPromptText(JSON.stringify(redactWorkerPromptInput(value)) ?? "{}", 8_000);
  } catch {
    return "[Run input unavailable]";
  }
}

export function buildLinuxWorkerStagePrompt(input: {
  task: LinuxWorkerPromptTask | null;
  node: LinuxWorkerPromptNode;
  taskBranch: string;
  requireGitDelivery: boolean;
  inputSnapshot?: unknown;
}): string {
  const task = input.task;
  const taskIdentity = task
    ? `${task.shortId ?? task.id}${task.taskNumber === null || task.taskNumber === undefined ? "" : ` (#${task.taskNumber})`}`
    : "Unavailable task identity";
  const taskTitle = task?.title.trim() || "Untitled task";
  const taskDescription = task?.description.trim() || "No task description was provided.";
  const taskContent = task?.contentMarkdown.trim();
  const deliveryRequirement = input.requireGitDelivery
    ? "Implement the assigned work, run relevant checks, commit and push the task branch. Do not report success without a pushed task commit."
    : "Complete only this stage. Do not make or push unrelated code changes unless the stage explicitly requires it.";
  const scopeInstruction = "Keep the work within the assigned stage and its declared execution scope.";

  return withWorkerCommunicationLanguage([
    "You are executing one bounded HumanThread Loop stage in an isolated task worktree.",
    "Use the Run input below as execution context. Before acting, inspect repository-local instructions and Stage Package when present; follow those local rules as authoritative for this stage.",
    "",
    `Task: ${boundedPromptText(taskTitle, 512)} (${taskIdentity})`,
    `Task branch: ${input.taskBranch}`,
    `Node: ${input.node.label} (${input.node.key})`,
    "",
    "Task description:",
    boundedPromptText(taskDescription),
    ...(taskContent ? ["", "Task details and acceptance criteria:", boundedPromptText(taskContent)] : []),
    ...(input.inputSnapshot === undefined ? [] : ["", "Run input (credentials redacted):", serializeWorkerPromptInput(withWorkerCommunicationContext(input.inputSnapshot, input.inputSnapshot))]),
    "",
    "Stage instructions:",
    boundedPromptText(input.node.promptTemplate || "Complete the stage described above.", 4_000),
    "",
    "Delivery contract:",
    deliveryRequirement,
    `${scopeInstruction} Report concrete results and any blockers through the Loop checklist protocol.`,
    "If you can prove the Run must redo work at another node, return a non-SUCCESS Stage result "
      + "with a `suggestedRoute` naming that node instead of asking a person to choose. The platform "
      + "routes to any node in this Run; the drawn edges are only the default path.",
  ].join("\n"), input.inputSnapshot);
}

export function withTaskExecutionContext(
  inputSnapshot: unknown,
  task: TaskExecutionContext | null,
): unknown {
  if (!task?.projectId || !task.shortId || !Number.isInteger(task.taskNumber)) return inputSnapshot;
  const taskBranch = task.taskBranch ?? deriveTaskBranch({ createdAt: task.createdAt, shortId: task.shortId });
  const input = inputSnapshot && typeof inputSnapshot === "object" && !Array.isArray(inputSnapshot)
    ? inputSnapshot as Record<string, unknown>
    : { nodeInput: inputSnapshot };
  return {
    ...input,
    taskId: task.id,
    projectId: task.projectId,
    taskNumber: task.taskNumber,
    shortId: task.shortId,
    taskBranch,
    taskCreatedAt: task.createdAt.toISOString(),
    productionBranch: task.project?.productionBranch ?? null,
    stagingBranch: task.project?.stagingBranch ?? null,
  };
}

export function scheduledTaskPromptTask(value: {
  id: string;
  taskSnapshot: unknown;
  contentMode: string;
  contentSnapshot: string | null;
} | null): LinuxWorkerPromptTask | null {
  if (!value) return null;
  if (value.contentMode !== "platform" && value.contentMode !== "loop_managed") throw configurationRequired();
  const snapshot = recordValue(value.taskSnapshot);
  const name = typeof snapshot.name === "string" ? snapshot.name : "Scheduled task";
  const description = typeof snapshot.description === "string" ? snapshot.description : "";
  const contentMarkdown = value.contentMode === "platform" ? requiredPlatformContent(value) : "";
  return {
    id: value.id,
    projectId: null,
    taskNumber: null,
    shortId: null,
    title: name,
    description,
    contentMarkdown,
  };
}

function scheduledTaskRunExecutionContext(value: ScheduledTaskRunSelection | null): {
  id: string;
  taskSnapshot: unknown;
  contentMode: string;
  contentSnapshot: string | null;
} | null {
  if (!value) return null;
  const contentMode = recordValue(value.taskSnapshot).contentMode;
  if (contentMode !== "platform" && contentMode !== "loop_managed") throw configurationRequired();
  return { ...value, contentMode };
}

export function withScheduledTaskExecutionContext(
  inputSnapshot: unknown,
  value: {
    id: string;
    taskSnapshot: unknown;
    contentMode: string;
    contentSnapshot: string | null;
  } | null,
): unknown {
  if (!value) return inputSnapshot;
  if (value.contentMode !== "platform" && value.contentMode !== "loop_managed") throw configurationRequired();
  const snapshot = recordValue(value.taskSnapshot);
  const scheduledTask = {
    id: value.id,
    name: typeof snapshot.name === "string" ? snapshot.name : "Scheduled task",
    description: typeof snapshot.description === "string" ? snapshot.description : "",
    contentMode: value.contentMode,
    ...(value.contentMode === "platform" ? { contentMarkdown: requiredPlatformContent(value) } : {}),
  };
  return { ...recordValue(inputSnapshot), scheduledTask };
}

function requiredPlatformContent(value: {
  contentMode: string;
  contentSnapshot: string | null;
}): string {
  const contentMarkdown = value.contentSnapshot?.trim();
  if (value.contentMode !== "platform" || !contentMarkdown) throw configurationRequired();
  return contentMarkdown;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export async function heartbeatLoopAssignmentWithPrisma(
  input: Parameters<typeof heartbeatLoopAssignment>[0],
) {
  return heartbeatLoopAssignment(input, {
    heartbeat: (command) => prisma.$transaction(async (tx) => {
      const advertisedCapabilities = [
        ...command.capabilitySnapshot.capabilities,
        ...command.capabilitySnapshot.providers.map(({ name }) => name),
      ];
      const run = await tx.agentRun.findUnique({
        where: { id: command.agentRunId },
        select: {
          taskId: true,
          workerId: true,
          leaseGeneration: true,
          leaseExpiresAt: true,
          status: true,
          agentProfile: { select: { provider: true, capabilities: true } },
          worker: {
            select: {
              localDeviceId: true,
              status: true,
              capabilities: true,
            },
          },
          loopNodeRun: {
            select: {
              nodeKey: true,
              loopRun: {
                select: {
                  engineKind: true,
                  loopVersion: { select: { graph: true } },
                },
              },
            },
          },
        },
      });
      const graphValue = run?.loopNodeRun?.loopRun.loopVersion?.graph;
      if (
        !run
        || run.taskId !== null
        || run.workerId !== command.workerId
        || run.leaseGeneration !== command.leaseGeneration
        || !run.leaseExpiresAt
        || run.leaseExpiresAt <= command.now
        || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(run.status)
        || run.worker?.localDeviceId !== command.deviceId
        || run.worker.status !== "online"
        || run.loopNodeRun?.loopRun.engineKind !== "graph_v1"
        || graphValue === undefined
      ) throw staleLeaseError();
      const graph = buildLoopAssignmentExecutionView(graphValue);
      const node = graph.nodes.find(({ key }) => key === run.loopNodeRun?.nodeKey);
      const runtime = await tx.deviceAgentRuntimeProfile.findFirst({
        where: {
          localDeviceId: command.deviceId,
          provider: run.agentProfile.provider,
          status: "ready",
        },
        select: { capabilities: true },
      });
      if (
        !node
        || node.type !== "agent_action"
        || !matchesAgentRunCapabilities({
          workerCapabilities: stringArray(run.worker.capabilities),
          advertisedCapabilities,
          runtimeCapabilities: stringArray(runtime?.capabilities),
          profileCapabilities: stringArray(run.agentProfile.capabilities),
          requiredCapabilities: node.requiredCapabilities ?? [],
        })
      ) throw staleLeaseError();
      const worker = await tx.agentWorker.updateMany({
        where: {
          id: command.workerId,
          localDeviceId: command.deviceId,
          status: "online",
        },
        data: {
          capabilities: advertisedCapabilities,
          maxConcurrentRuns: command.capabilitySnapshot.maxConcurrency,
          ...(command.agentVersion === undefined ? {} : { agentVersion: command.agentVersion }),
          lastHeartbeatAt: command.now,
        },
      });
      const device = await tx.localDevice.updateMany({
        where: { id: command.deviceId, status: "authorized" },
        data: {
          capabilitySnapshot: command.capabilitySnapshot,
          lastSeenAt: command.now,
        },
      });
      if (worker.count !== 1 || device.count !== 1) throw staleLeaseError();
      return heartbeatAgentRun({
        tx,
        runId: command.agentRunId,
        workerId: command.workerId,
        leaseGeneration: command.leaseGeneration,
        now: command.now,
        leaseDurationMs: command.leaseDurationMs,
      });
    }),
  });
}

export async function heartbeatLinuxWorkerAssignmentWithPrisma(
  input: HeartbeatLinuxWorkerAssignmentInput,
  db: WorkerHeartbeatDb = prisma as unknown as WorkerHeartbeatDb,
) {
  return heartbeatLinuxWorkerAssignment(input, {
    heartbeat: (command) => db.$transaction(async (tx) => {
      const run = await tx.agentRun.findUnique({
        where: { id: command.agentRunId },
        select: {
          taskId: true,
          workerId: true,
        loopNodeAttempt: { select: { id: true, status: true, attempt: true, version: true, checkpoint: true } },
          linuxWorkerPoolSessionId: true,
          workerProcessEpoch: true,
          leaseGeneration: true,
          leaseExpiresAt: true,
          status: true,
          loopNodeRun: { select: { id: true, loopRunId: true, nodeKey: true, status: true, attemptCount: true, loopRun: { select: { engineKind: true, status: true } } } },
        },
      });
      if (
        !run
        || run.taskId !== null
        || run.workerId !== null
        || run.linuxWorkerPoolSessionId !== command.sessionId
        || run.leaseGeneration !== command.leaseGeneration
        || !run.leaseExpiresAt
        || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(run.status)
        || run.loopNodeRun?.loopRun.engineKind !== "graph_v1"
        || !run.loopNodeAttempt || !["running", "waiting_tui_interaction", "waiting_approval"].includes(run.loopNodeAttempt.status)
        || run.loopNodeAttempt.attempt !== run.loopNodeRun.attemptCount
        || !["running", "waiting_tui_interaction", "waiting_approval"].includes(run.loopNodeRun.status)
        || !["running", "waiting"].includes(run.loopNodeRun.loopRun.status)
      ) throw staleLeaseError();

      const currentActivation = await tx.loopNodeRun.findFirst({
        where: { loopRunId: run.loopNodeRun.loopRunId, nodeKey: run.loopNodeRun.nodeKey },
        orderBy: [{ activationNo: "desc" }, { id: "desc" }], select: { id: true },
      });
      if (currentActivation?.id !== run.loopNodeRun.id) throw staleLeaseError();
      const session = await tx.workerPoolSession.findUnique({
        where: { id: command.sessionId },
        select: { id: true, processEpoch: true, status: true, revokedAt: true, expiresAt: true },
      });
      if (
        !session
        || session.processEpoch === null
        || session.processEpoch !== command.processEpoch
        || run.workerProcessEpoch !== command.processEpoch
      ) throw staleLeaseError();

      /**
       * The lease expiring only means the platform stopped hearing from this
       * Worker. The same process generation coming back proves the Attempt is
       * still alive, so the lease is renewed instead of leaving a waiting
       * interaction stranded.
       */
      const leaseExpired = run.leaseExpiresAt <= command.now;
      if (leaseExpired && !isWorkerProcessStillAlive({
        run: {
          linuxWorkerPoolSessionId: run.linuxWorkerPoolSessionId,
          workerProcessEpoch: run.workerProcessEpoch,
          status: run.status,
        },
        session,
        processEpoch: command.processEpoch,
        now: command.now,
      })) throw staleLeaseError();

      const [renewedSession, pool] = await Promise.all([
        tx.workerPoolSession.updateMany({
          where: {
            id: command.sessionId,
            workerPoolId: command.poolId,
            status: "active",
            revokedAt: null,
            expiresAt: { gt: command.now },
          },
          data: { lastSeenAt: command.now },
        }),
        tx.workerPool.updateMany({
          where: { id: command.poolId, status: "active", revokedAt: null },
          data: { lastSeenAt: command.now },
        }),
      ]);
      if (renewedSession.count !== 1 || pool.count !== 1) throw staleLeaseError();

      const leaseExpiresAt = new Date(command.now.getTime() + command.leaseDurationMs);
      const updated = await tx.agentRun.updateMany({
        where: {
          id: command.agentRunId,
          taskId: null,
          workerId: null,
          linuxWorkerPoolSessionId: command.sessionId,
          leaseGeneration: command.leaseGeneration,
          status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
        },
        data: {
          lastHeartbeatAt: command.now,
          leaseExpiresAt,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw staleLeaseError();

      /**
       * The member's page link is resolved through this session, and a page
       * interaction deliberately has no business timeout. Renewing the session
       * here keeps the link usable for exactly as long as an execution target is
       * alive; when the Worker dies the heartbeats stop and the existing
       * process-gone recovery converges the interaction.
       */
      const attemptId = run.loopNodeAttempt?.id ?? null;
      if (attemptId !== null) {
        await tx.liveSession.updateMany({
          where: {
            loopNodeAttemptId: attemptId,
            leaseGeneration: command.leaseGeneration,
            autoCreated: true,
            status: { in: ["starting", "running", "detached"] },
          },
          data: { expiresAt: liveSessionExpiresAt(command.now), lastTargetHeartbeatAt: command.now },
        });
      }

      if (leaseExpired) {
        // The heartbeat transaction carries only the event-append surface; the
        // command-receipt member of the shared interface is unused here.
        await appendOrchestrationEvents(tx as unknown as OrchestrationEventsTx, [{
          id: boundedPersistenceId("worker-process-reconnected", [command.sessionId, command.processEpoch, String(command.now.getTime())]),
          eventType: "worker.process.reconnected",
          aggregateType: "worker_pool_session",
          aggregateId: command.sessionId,
          aggregateVersion: 1,
          sequence: 1,
          correlationId: `worker-session:${command.sessionId}`,
          // Namespaced by session and generation so the same reconnect cannot
          // be recorded twice under the global (commandId, eventType) key.
          commandId: `worker-process-reconnected:${command.sessionId}:${command.processEpoch}`,
          actorType: "agent",
          actorId: "worker:heartbeat",
          occurredAt: command.now,
          payload: {
            sessionId: command.sessionId,
            poolId: command.poolId,
            agentRunId: command.agentRunId,
            processEpoch: command.processEpoch,
          },
        }]);
      }
      return { leaseExpiresAt };
    }),
  });
}

export async function appendLoopAssignmentEventsWithPrisma(
  input: AppendLoopAssignmentEventsInput,
) {
  return appendLoopAssignmentEvents(input, {
    persistEvents: async (command) => {
      await appendLoopAttemptEvents({
        agentRunId: command.agentRunId,
        attemptId: command.loopNodeAttemptId,
        workerId: command.workerId,
        leaseGeneration: command.leaseGeneration,
        events: command.events,
      });
      return {
        acceptedThroughSequence: command.events.at(-1)?.sequence ?? 0,
      };
    },
  });
}

export async function appendLinuxWorkerAssignmentEventsWithPrisma(
  input: AppendLinuxWorkerAssignmentEventsInput,
) {
  return appendLinuxWorkerAssignmentEvents(input, {
    persistEvents: async (command) => {
      await appendLoopAttemptEvents({
        agentRunId: command.agentRunId,
        attemptId: command.loopNodeAttemptId,
        linuxWorkerPoolSessionId: command.sessionId,
        leaseGeneration: command.leaseGeneration,
        events: command.events,
      });
      return {
        acceptedThroughSequence: command.events.at(-1)?.sequence ?? 0,
      };
    },
  });
}

/**
 * The execution model never supplies Run/Attempt/lease identity for a runtime
 * checklist. This command resolves the live lease from the authenticated
 * Worker session and creates the next durable lifecycle event server-side.
 */
export async function writeLinuxWorkerChecklistWithPrisma(
  input: WriteLinuxWorkerChecklistInput,
): Promise<{ acceptedThroughSequence: number }> {
  return writeChecklistWithSequenceRetry(
    () => writeLinuxWorkerChecklistOnce(input),
  );
}

/**
 * Opens the one runtime intervention for the Attempt on this Worker lease.
 *
 * A stage Agent is the only actor that knows when it is genuinely blocked, so
 * it may ask for a human directly instead of ending its turn with prose that
 * the platform would otherwise record as success. Every piece of orchestration
 * identity is resolved from the authenticated lease: the caller supplies only
 * a command id, a reason and optional evidence.
 */
export async function requestLinuxWorkerInterventionWithPrisma(
  input: RequestLinuxWorkerInterventionInput,
): Promise<{ interactionId: string; status: string; loopRunId: string }> {
  const agentRun = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      id: true,
      status: true,
      attempt: true,
      loopRunId: true,
      loopNodeRunId: true,
      leaseGeneration: true,
      leaseExpiresAt: true,
      linuxWorkerPoolSessionId: true,
      loopNodeAttempt: { select: { id: true } },
    },
  });
  if (
    !agentRun
    || !agentRun.loopRunId
    || !agentRun.loopNodeRunId
    || !agentRun.loopNodeAttempt
    || agentRun.linuxWorkerPoolSessionId !== input.sessionId
    || !agentRun.leaseExpiresAt
    || agentRun.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
  ) throw staleLeaseError();
  const pages = registerInterventionPages(input.pages);
  const result = await requestRuntimeIntervention({
    loopNodeAttemptId: agentRun.loopNodeAttempt.id,
    actor: { type: "agent", id: `worker:${input.poolId}`, runId: agentRun.id },
    commandId: input.commandId,
    reason: input.reason,
    ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    ...(input.suggestedRoute === undefined ? {} : { suggestedRoute: input.suggestedRoute }),
    ...(pages.length === 0 ? {} : { reviewPages: pages }),
    occurredAt: input.now,
    correlationId: `loop:${agentRun.loopRunId}`,
  });
  // Pages only become readable once they are bound to the interaction the
  // human was actually asked to answer.
  if (pages.length > 0) {
    bindTemporaryReviewPages({
      interactionId: result.interactionId,
      tokens: pages.map((page) => page.token),
    });
  }
  return {
    interactionId: result.interactionId,
    status: result.status,
    loopRunId: result.loopRunId,
  };
}

/**
 * Turns Agent-supplied HTML into proxy references. Registration happens before
 * the intervention exists; the platform layer binds the returned tokens to the
 * interaction it creates, so an unbound page is never readable.
 */
function registerInterventionPages(
  pages: Array<{ fileName: string; html: string }> | undefined,
): Array<{ token: string; fileName: string; byteSize: number; checksum: string }> {
  if (!pages || pages.length === 0) return [];
  if (pages.length > TEMPORARY_REVIEW_PAGE_MAX_PER_INTERACTION) {
    throw Object.assign(
      new Error(`A runtime intervention may attach at most ${TEMPORARY_REVIEW_PAGE_MAX_PER_INTERACTION} review pages`),
      { code: "validation_failed" },
    );
  }
  return pages.map((page) => registerTemporaryReviewPage({ fileName: page.fileName, html: page.html }));
}

/**
 * Reads the intervention attached to this Attempt. A resumed stage uses it to
 * learn the human's answer; without it the Agent would re-ask the same
 * question and the Loop would stall in a request/answer cycle.
 */
export async function openLinuxWorkerPageInteraction(
  input: {
    agentRunId: string;
    poolId: string;
    sessionId: string;
    commandId: string;
    title: string;
    entryPath: string;
    assetDigest: string;
  },
  dependencies: {
    register(input: {
      agentRunId: string;
      commandId: string;
      title: string;
      entryPath: string;
      assetDigest: string;
    }): Promise<{ interactionId: string; publicPath: string; status: "open" | "submitted" }>;
    openWaiting(input: {
      agentRunId: string;
      poolSessionId: string;
      commandId: string;
      interactionId: string;
      occurredAt: Date;
    }): Promise<{ status: "waiting_tui_interaction"; loopRunId: string; loopNodeRunId: string }>;
    now(): Date;
  },
): Promise<{
  interactionId: string;
  publicPath: string;
  status: "waiting_tui_interaction" | "submitted";
  loopRunId?: string;
  loopNodeRunId?: string;
}> {
  if (!input.sessionId.trim()) throw staleLeaseError();
  const registered = await dependencies.register({
    agentRunId: input.agentRunId,
    commandId: input.commandId,
    title: input.title,
    entryPath: input.entryPath,
    assetDigest: input.assetDigest,
  }).catch((error: unknown) => {
    // 原始唯一键冲突对模型毫无意义，还会被它转述成正文里的「被阻塞」。
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    throw code === "P2002"
      ? Object.assign(new Error("TUI page interaction registration conflicted"), { code: "tui_page_conflict" })
      : error;
  });
  if (registered.status === "submitted") return {
    interactionId: registered.interactionId,
    publicPath: registered.publicPath,
    status: "submitted",
  };
  const waiting = await dependencies.openWaiting({
    agentRunId: input.agentRunId,
    poolSessionId: input.sessionId,
    commandId: input.commandId,
    interactionId: registered.interactionId,
    occurredAt: dependencies.now(),
  });
  return {
    interactionId: registered.interactionId,
    publicPath: registered.publicPath,
    status: waiting.status,
    loopRunId: waiting.loopRunId,
    loopNodeRunId: waiting.loopNodeRunId,
  };
}

type PageSubmissionReceipt = import("../tui-page-interactions/page-interactions").TuiPageSubmissionReceipt;

export async function awaitLinuxWorkerPageInteraction(
  input: { agentRunId: string; poolId: string; sessionId: string },
  dependencies: {
    read(input: { agentRunId: string; poolId: string; sessionId: string; now: Date; windowMs: number }): Promise<
      | { status: "pending"; interactionId: string }
      | {
          status: "submitted";
          interactionId: string;
          submissionId: string;
          leaseGeneration: number;
          answers: Record<string, unknown>;
          body: string;
          receipt?: PageSubmissionReceipt;
        }
    >;
    /**
     * Restores the paused Attempt. This runs inside the waiting tool call, so
     * the provider thread that opened the interaction is the same one that
     * confirms it; the platform never resumes a page interaction on its own.
     */
    acknowledge(input: {
      agentRunId: string;
      interactionId: string;
      submissionId: string;
      leaseGeneration: number;
      occurredAt: Date;
    }): Promise<{ status: "running" | "duplicate"; loopRunId: string; loopNodeRunId: string }>;
    now(): Date;
  },
): Promise<{
  interactionId: string;
  submissionId: string | null;
  status: "running" | "duplicate" | "pending";
  answers: Record<string, unknown>;
  body: string;
  receipt?: PageSubmissionReceipt;
}> {
  if (!input.sessionId.trim()) throw staleLeaseError();
  const read = await dependencies.read({
    ...input,
    now: dependencies.now(),
    windowMs: TUI_PAGE_AWAIT_WINDOW_MS,
  });
  if (read.status === "pending") {
    return {
      interactionId: read.interactionId,
      submissionId: null,
      status: "pending",
      answers: {},
      body: "",
    };
  }
  const acknowledged = await dependencies.acknowledge({
    agentRunId: input.agentRunId,
    interactionId: read.interactionId,
    submissionId: read.submissionId,
    leaseGeneration: read.leaseGeneration,
    occurredAt: dependencies.now(),
  });
  return {
    interactionId: read.interactionId,
    submissionId: read.submissionId,
    status: acknowledged.status,
    answers: read.answers,
    body: read.body,
    ...(read.receipt ? { receipt: read.receipt } : {}),
  };
}

export async function openLinuxWorkerPageInteractionWithPrisma(input: {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  commandId: string;
  title: string;
  entryPath: string;
  assetDigest: string;
  now: Date;
}) {
  return openLinuxWorkerPageInteraction(input, {
    register: (registration) => registerTuiPageInteraction(registration),
    openWaiting: (waiting) => openTuiPageInteraction(waiting),
    now: () => input.now,
  });
}

export async function awaitLinuxWorkerPageInteractionWithPrisma(input: {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  now: Date;
  timeoutMs?: number;
  pollMs?: number;
}) {
  // The wait window is one tool call, not the interaction lifetime: the Agent
  // re-enters the wait while the Attempt stays leased indefinitely.
  const windowMs = input.timeoutMs ?? TUI_PAGE_AWAIT_WINDOW_MS;
  const deadline = input.now.getTime() + windowMs;
  const pollMs = input.pollMs ?? 2_000;
  return awaitLinuxWorkerPageInteraction(input, {
    read: async (request) => {
      // The wait is intentionally unbounded by business time: the Worker keeps
      // heartbeating while the human reads the page, and only an explicit
      // submission or cancellation ends the wait.
      for (;;) {
        const agentRun = await prisma.agentRun.findUnique({
          where: { id: request.agentRunId },
          select: {
            id: true,
            status: true,
            loopRunId: true,
            loopNodeRunId: true,
            leaseGeneration: true,
            leaseExpiresAt: true,
            linuxWorkerPoolSessionId: true,
          },
        });
        if (
          !agentRun
          || !agentRun.loopRunId
          || !agentRun.loopNodeRunId
          || agentRun.linuxWorkerPoolSessionId !== request.sessionId
          || !agentRun.leaseExpiresAt
          || agentRun.leaseExpiresAt <= request.now
          || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
        ) throw staleLeaseError();
        const interaction = await prisma.workflowInteraction.findFirst({
          where: {
            loopRunId: agentRun.loopRunId,
            loopNodeRunId: agentRun.loopNodeRunId,
            kind: "tui_page_interaction",
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, status: true, policySnapshot: true },
        });
        if (!interaction) throw Object.assign(new Error("TUI page interaction is unavailable"), { code: "not_found" });
        const policy = recordValue(interaction.policySnapshot) ?? {};
        const submissionId = typeof policy.submissionId === "string" ? policy.submissionId : "";
        if (submissionId) {
          const payload = recordValue(policy.submissionPayload ?? policy.resumedHandoff);
          return {
            status: "submitted" as const,
            interactionId: interaction.id,
            submissionId,
            leaseGeneration: agentRun.leaseGeneration,
            answers: recordValue(payload.answers),
            body: typeof payload.body === "string" ? payload.body : "",
            ...(typeof policy.submissionActorUserId === "string"
              && typeof policy.submittedAt === "string"
              && typeof policy.submissionDigest === "string" ? {
              receipt: {
                actorUserId: policy.submissionActorUserId,
                submittedAt: policy.submittedAt,
                submissionDigest: policy.submissionDigest,
              },
            } : {}),
          };
        }
        // Returning `pending` keeps one MCP tool call inside the Agent client's
        // own timeout; the Agent immediately re-enters the wait. The platform
        // itself never expires this interaction.
        if (Date.now() >= deadline) return { status: "pending" as const, interactionId: interaction.id };
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
    acknowledge: (acknowledgement) => acknowledgeTuiPageInteractionCallback(acknowledgement),
    now: () => input.now,
  });
}

export async function acknowledgeLinuxWorkerPageCallbackWithPrisma(input: {
  agentRunId: string;
  poolId: string;
  sessionId: string;
  interactionId: string;
  submissionId: string;
  leaseGeneration: number;
  now: Date;
}) {
  const agentRun = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: { id: true, linuxWorkerPoolSessionId: true },
  });
  if (
    !agentRun
    || agentRun.linuxWorkerPoolSessionId !== input.sessionId
  ) throw staleLeaseError();
  const resumed = await acknowledgeTuiPageInteractionCallback({
    interactionId: input.interactionId,
    submissionId: input.submissionId,
    agentRunId: input.agentRunId,
    leaseGeneration: input.leaseGeneration,
    occurredAt: input.now,
  });
  return {
    status: resumed.status,
    loopRunId: resumed.loopRunId,
    loopNodeRunId: resumed.loopNodeRunId,
  };
}

export async function readLinuxWorkerInterventionWithPrisma(
  input: { agentRunId: string; poolId: string; sessionId: string; now: Date },
): Promise<{ interactionId: string | null; status: string | null; decision: unknown; messages: unknown[] }> {
  const agentRun = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      id: true,
      status: true,
      loopRunId: true,
      loopNodeRunId: true,
      leaseGeneration: true,
      leaseExpiresAt: true,
      linuxWorkerPoolSessionId: true,
      loopNodeAttempt: { select: { id: true } },
    },
  });
  if (
    !agentRun
    || !agentRun.loopRunId
    || !agentRun.loopNodeRunId
    || !agentRun.loopNodeAttempt
    || agentRun.linuxWorkerPoolSessionId !== input.sessionId
    || !agentRun.leaseExpiresAt
    || agentRun.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
  ) throw staleLeaseError();
  const interaction = await prisma.workflowInteraction.findFirst({
    where: {
      loopRunId: agentRun.loopRunId,
      // The interaction is bound to the node run activation, not to a single
      // Attempt, so a resumed stage still finds the human's decision.
      loopNodeRunId: agentRun.loopNodeRunId,
      kind: "runtime_intervention",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      status: true,
      decision: { select: { decision: true, reason: true, selectedEdgeId: true } },
      messages: {
        orderBy: [{ sequence: "asc" }],
        select: { sequence: true, actorType: true, body: true, structuredAnswers: true, createdAt: true },
      },
    },
  });
  if (!interaction) return { interactionId: null, status: null, decision: null, messages: [] };
  return {
    interactionId: interaction.id,
    status: interaction.status,
    decision: interaction.decision,
    messages: interaction.messages,
  };
}

async function writeLinuxWorkerChecklistOnce(
  input: WriteLinuxWorkerChecklistInput,
): Promise<{ acceptedThroughSequence: number }> {
  const agentRun = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      id: true,
      loopRunId: true,
      loopNodeRunId: true,
      attempt: true,
      leaseGeneration: true,
      lastEventSequence: true,
      linuxWorkerPoolSessionId: true,
      leaseExpiresAt: true,
      status: true,
      loopNodeAttempt: { select: { id: true } },
    },
  });
  if (
    !agentRun
    || !agentRun.loopRunId
    || !agentRun.loopNodeRunId
    || !agentRun.loopNodeAttempt
    || agentRun.linuxWorkerPoolSessionId !== input.sessionId
    || !agentRun.leaseExpiresAt
    || agentRun.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
  ) throw staleLeaseError();
  const sequence = agentRun.lastEventSequence + 1;
  const candidatePayload = {
    loopRunId: agentRun.loopRunId,
    loopNodeRunId: agentRun.loopNodeRunId,
    loopNodeAttemptId: agentRun.loopNodeAttempt.id,
    attemptNo: agentRun.attempt,
    leaseGeneration: agentRun.leaseGeneration,
    ...input.payload,
  };
  const boundPayload = input.operation === "create"
    ? loopChecklistCreatedPayloadSchema.parse(candidatePayload)
    : loopChecklistUpdatedPayloadSchema.parse(candidatePayload);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([input.operation, boundPayload]))
    .digest("hex");
  await appendLinuxWorkerAssignmentEventsWithPrisma({
    agentRunId: agentRun.id,
    sessionId: input.sessionId,
    leaseGeneration: agentRun.leaseGeneration,
    commandId: `checklist:${fingerprint}`,
    loopNodeAttemptId: agentRun.loopNodeAttempt.id,
    events: [await readChecklistEventForRedelivery({
      eventId: boundedPersistenceId("checklist", [agentRun.id, agentRun.loopNodeAttempt.id, input.operation, fingerprint]),
      loopRunId: agentRun.loopRunId,
      loopNodeRunId: agentRun.loopNodeRunId,
      loopNodeAttemptId: agentRun.loopNodeAttempt.id,
      attemptNo: agentRun.attempt,
      leaseGeneration: agentRun.leaseGeneration,
      sequence,
      eventType: input.operation === "create" ? "loop.checklist.created" : "loop.checklist.updated",
      occurredAt: input.now.toISOString(),
      payloadSummary: boundPayload,
      artifactRefs: [],
    })],
    now: input.now,
  });
  return readLinuxWorkerAssignmentSequenceWithPrisma(input);
}

export async function readLinuxWorkerAssignmentSequenceWithPrisma(
  input: ReadLinuxWorkerAssignmentSequenceInput,
): Promise<{ acceptedThroughSequence: number }> {
  const run = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: { linuxWorkerPoolSessionId: true, leaseExpiresAt: true, status: true, lastEventSequence: true },
  });
  if (
    !run
    || run.linuxWorkerPoolSessionId !== input.sessionId
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
    || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(run.status)
  ) throw staleLeaseError();
  return { acceptedThroughSequence: run.lastEventSequence };
}

export async function writeLocalWorkerChecklistWithPrisma(
  input: WriteLocalWorkerChecklistInput,
): Promise<{ acceptedThroughSequence: number }> {
  return writeChecklistWithSequenceRetry(
    () => writeLocalWorkerChecklistOnce(input),
  );
}

/**
 * Desktop Local Agent equivalent of the Worker intervention command. The Loop
 * identity comes from the leased AgentRun, never from the model.
 */
export async function requestLocalWorkerInterventionWithPrisma(
  input: RequestLocalWorkerInterventionInput,
): Promise<{ interactionId: string; status: string; loopRunId: string }> {
  const run = await loadGraphRun(input.agentRunId);
  if (
    !run
    || run.workerId !== input.workerId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
    || !run.loopNodeAttemptId
    || !run.loopNodeRunId
  ) throw staleLeaseError();
  const pages = registerInterventionPages(input.pages);
  const result = await requestRuntimeIntervention({
    loopNodeAttemptId: run.loopNodeAttemptId,
    actor: { type: "agent", id: `local-agent:${input.workerId}`, runId: run.id },
    commandId: input.commandId,
    reason: input.reason,
    ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    ...(input.suggestedRoute === undefined ? {} : { suggestedRoute: input.suggestedRoute }),
    ...(pages.length === 0 ? {} : { reviewPages: pages }),
    occurredAt: input.now,
    correlationId: `loop:${run.loopRunId}`,
  });
  if (pages.length > 0) {
    bindTemporaryReviewPages({
      interactionId: result.interactionId,
      tokens: pages.map((page) => page.token),
    });
  }
  return {
    interactionId: result.interactionId,
    status: result.status,
    loopRunId: result.loopRunId,
  };
}

/**
 * Desktop Local Agent equivalent of the Worker intervention read-back.
 */
export async function readLocalWorkerInterventionWithPrisma(
  input: { agentRunId: string; workerId: string; deviceId: string; leaseGeneration: number; now: Date },
): Promise<{ interactionId: string | null; status: string | null; decision: unknown; messages: unknown[] }> {
  const run = await loadGraphRun(input.agentRunId);
  if (
    !run
    || run.workerId !== input.workerId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
    || !run.loopNodeAttemptId
    || !run.loopNodeRunId
  ) throw staleLeaseError();
  const loopNodeRunId = run.loopNodeRunId;
  const interaction = await prisma.workflowInteraction.findFirst({
    where: {
      // Bound to the node run activation so a resumed Attempt still sees the
      // decision the human made for this stage.
      loopNodeRunId,
      kind: "runtime_intervention",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      status: true,
      decision: { select: { decision: true, reason: true, selectedEdgeId: true } },
      messages: {
        orderBy: [{ sequence: "asc" }],
        select: { sequence: true, actorType: true, body: true, structuredAnswers: true, createdAt: true },
      },
    },
  });
  if (!interaction) return { interactionId: null, status: null, decision: null, messages: [] };
  return {
    interactionId: interaction.id,
    status: interaction.status,
    decision: interaction.decision,
    messages: interaction.messages,
  };
}

async function writeLocalWorkerChecklistOnce(
  input: WriteLocalWorkerChecklistInput,
): Promise<{ acceptedThroughSequence: number }> {
  const run = await loadGraphRun(input.agentRunId);
  if (
    !run
    || run.workerId !== input.workerId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
  ) throw staleLeaseError();
  const loopRunId = run.loopRunId;
  const loopNodeRunId = run.loopNodeRunId;
  const loopNodeAttemptId = run.loopNodeAttemptId;
  if (!loopRunId || !loopNodeRunId || !loopNodeAttemptId) throw staleLeaseError();
  const candidatePayload = {
    loopRunId,
    loopNodeRunId,
    loopNodeAttemptId,
    attemptNo: run.attempt,
    leaseGeneration: run.leaseGeneration,
    ...input.payload,
  };
  const payload = input.operation === "create"
    ? loopChecklistCreatedPayloadSchema.parse(candidatePayload)
    : loopChecklistUpdatedPayloadSchema.parse(candidatePayload);
  const fingerprint = createHash("sha256").update(JSON.stringify([input.operation, payload])).digest("hex");
  const sequence = run.lastEventSequence + 1;
  await appendLoopAssignmentEventsWithPrisma({
    agentRunId: input.agentRunId,
    workerId: input.workerId,
    deviceId: input.deviceId,
    leaseGeneration: input.leaseGeneration,
    commandId: `checklist:${fingerprint}`,
    loopNodeAttemptId,
    events: [await readChecklistEventForRedelivery({
      eventId: boundedPersistenceId("checklist", [run.id, loopNodeAttemptId, input.operation, fingerprint]),
      loopRunId,
      loopNodeRunId,
      loopNodeAttemptId,
      attemptNo: run.attempt,
      leaseGeneration: run.leaseGeneration,
      sequence,
      eventType: input.operation === "create" ? "loop.checklist.created" : "loop.checklist.updated",
      occurredAt: input.now.toISOString(),
      payloadSummary: payload,
      artifactRefs: [],
    })],
    now: input.now,
  });
  return readLocalWorkerAssignmentSequenceWithPrisma(input);
}

/**
 * Payload-derived checklist IDs survive MCP retries, while their sequence and
 * timestamp must stay those of the accepted event. Replay through the normal
 * append path so the current lease and the complete fingerprint are checked.
 */
async function readChecklistEventForRedelivery(event: LoopAgentEvent): Promise<LoopAgentEvent> {
  const existing = await prisma.orchestrationEvent.findUnique({
    where: { id: boundedPersistenceId("agent-event", [event.eventId]) },
    select: { occurredAt: true, payload: true },
  });
  if (!existing) return event;
  // OrchestrationEvent.sequence belongs to the node aggregate; the Worker
  // sequence used in the immutable event fingerprint lives in clientSequence.
  const sequence = recordValue(existing.payload).clientSequence;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw Object.assign(new Error("Accepted checklist event has an invalid client sequence"), {
      code: "validation_failed",
    });
  }
  return { ...event, sequence, occurredAt: existing.occurredAt.toISOString() };
}

/**
 * App Server MCP calls can overlap a normal lifecycle write. Both paths are
 * lease-fenced, so retry just once after a sequence CAS loss or an event that
 * became visible after the redelivery read. The next append still rejects a
 * real lease loss or a conflicting immutable fingerprint.
 */
async function writeChecklistWithSequenceRetry(
  write: () => Promise<{ acceptedThroughSequence: number }>,
): Promise<{ acceptedThroughSequence: number }> {
  try {
    return await write();
  } catch (error) {
    if (!error || typeof error !== "object") throw error;
    const code = Reflect.get(error, "code");
    const message = Reflect.get(error, "message");
    const acceptedDuringRead = code === "validation_failed"
      && typeof message === "string"
      && message.startsWith("eventId was already accepted with different content: checklist:");
    if (code !== "stale_lease" && !acceptedDuringRead) throw error;
    return write();
  }
}

export async function readLocalWorkerAssignmentSequenceWithPrisma(input: {
  agentRunId: string;
  workerId: string;
  leaseGeneration: number;
  now: Date;
}): Promise<{ acceptedThroughSequence: number }> {
  const run = await loadGraphRun(input.agentRunId);
  if (!run || run.workerId !== input.workerId || run.leaseGeneration !== input.leaseGeneration || !run.leaseExpiresAt || run.leaseExpiresAt <= input.now) {
    throw staleLeaseError();
  }
  return { acceptedThroughSequence: run.lastEventSequence };
}

export async function saveLoopAssignmentCheckpointWithPrisma(
  input: GraphMutationInput & { checkpoint: unknown },
) {
  return saveLoopAssignmentCheckpoint(input, {
    loadRun: loadGraphRun,
    persistCheckpoint: ({ run, command, storedCheckpoint }) => prisma.$transaction(async (tx) => {
      const checkpoint = normalizePrismaJson(storedCheckpoint);
      const agentRun = await tx.agentRun.updateMany({
        where: {
          id: run.id,
          taskId: null,
          loopRunId: command.loopRunId,
          loopNodeRunId: command.loopNodeRunId,
          attempt: command.attemptNo,
          workerId: command.workerId,
          leaseGeneration: command.leaseGeneration,
          status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
          leaseExpiresAt: { gt: command.now },
        },
        data: { checkpoint, version: { increment: 1 } },
      });
      const attempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: command.loopNodeAttemptId,
          loopNodeRunId: command.loopNodeRunId,
          agentRunId: command.agentRunId,
          executorType: "local",
          status: "running",
          version: run.attemptVersion,
        },
        data: { checkpoint, version: { increment: 1 } },
      });
      if (agentRun.count !== 1 || attempt.count !== 1) throw staleLeaseError();
      return { checkpointed: true, duplicate: false };
    }),
  });
}

export async function saveLinuxWorkerAssignmentCheckpointWithPrisma(
  input: SaveLinuxWorkerAssignmentCheckpointInput,
) {
  return saveLinuxWorkerAssignmentCheckpoint(input, {
    loadRun: loadGraphRun,
    persistCheckpoint: ({ run, command, storedCheckpoint }) => prisma.$transaction(async (tx) => {
      const checkpoint = normalizePrismaJson(storedCheckpoint);
      const agentRun = await tx.agentRun.updateMany({
        where: {
          id: run.id,
          taskId: null,
          loopRunId: command.loopRunId,
          loopNodeRunId: command.loopNodeRunId,
          attempt: command.attemptNo,
          workerId: null,
          linuxWorkerPoolSessionId: command.sessionId,
          leaseGeneration: command.leaseGeneration,
          status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
          leaseExpiresAt: { gt: command.now },
        },
        data: { checkpoint, version: { increment: 1 } },
      });
      const attempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: command.loopNodeAttemptId,
          loopNodeRunId: command.loopNodeRunId,
          agentRunId: command.agentRunId,
          executorType: "local",
          status: "running",
          version: run.attemptVersion,
        },
        data: { checkpoint, version: { increment: 1 } },
      });
      if (agentRun.count !== 1 || attempt.count !== 1) throw staleLeaseError();
      return { checkpointed: true, duplicate: false };
    }),
  });
}

export async function completeLoopAssignmentWithPrisma(
  input: CompleteLoopAssignmentInput,
) {
  return completeLoopAssignment(input, {
    loadRun: loadGraphRun,
    executeIdempotent: ({ apply }) => apply(),
    persistResult: ({ run, command, result, routeDecision }) => completeLoopNode({
      loopRunId: command.loopRunId,
      nodeRunId: command.loopNodeRunId,
      nodeRunVersion: run.nodeRunVersion,
      attemptId: command.loopNodeAttemptId,
      attemptNo: command.attemptNo,
      attemptVersion: run.attemptVersion,
      agentRunId: command.agentRunId,
      workerId: command.workerId,
      leaseGeneration: command.leaseGeneration,
      commandId: command.commandId,
      result,
      ...(routeDecision === undefined ? {} : { routeDecision }),
      occurredAt: command.now,
      correlationId: `loop:${command.loopRunId}`,
      actor: { type: "worker", id: command.workerId },
    }),
  });
}

export async function uploadLoopAssignmentArtifactWithPrisma(
  input: UploadLoopAssignmentArtifactInput,
) {
  if (input.workerId !== buildLocalAgentWorkerId(input.deviceId)) throw staleLeaseError();
  assertCommandId(input.commandId);
  const run = await loadGraphRun(input.agentRunId);
  assertLease(run, {
    runId: input.agentRunId,
    workerId: input.workerId,
    leaseGeneration: input.leaseGeneration,
    now: input.now,
  });
  assertGraphRunIdentity(run, input);
  if (!run.projectId) {
    throw Object.assign(new Error("Graph assignment Project is unavailable"), {
      code: "validation_failed",
    });
  }
  return saveLoopReviewArtifact({
    projectId: run.projectId,
    taskId: run.taskId,
    agentRunId: input.agentRunId,
    loopNodeRunId: input.loopNodeRunId,
    relativePath: input.relativePath,
    content: input.content,
    now: input.now,
  });
}

export async function uploadLinuxWorkerAssignmentArtifactWithPrisma(input: {
  agentRunId: string;
  sessionId: string;
  leaseGeneration: number;
  commandId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  relativePath: string;
  content: string;
  now: Date;
}) {
  assertLinuxWorkerSessionIdentity(input.sessionId);
  assertCommandId(input.commandId);
  const run = await loadGraphRun(input.agentRunId);
  if (
    !run
    || run.workerId !== null
    || run.linuxWorkerPoolSessionId !== input.sessionId
    || run.leaseGeneration !== input.leaseGeneration
    || !run.leaseExpiresAt
    || run.leaseExpiresAt <= input.now
  ) throw staleLeaseError();
  assertGraphRunIdentity(run, input);
  if (!run.projectId) {
    throw Object.assign(new Error("Graph assignment Project is unavailable"), {
      code: "validation_failed",
    });
  }
  return saveLoopReviewArtifact({
    projectId: run.projectId,
    taskId: run.taskId,
    agentRunId: input.agentRunId,
    loopNodeRunId: input.loopNodeRunId,
    relativePath: input.relativePath,
    content: input.content,
    now: input.now,
  });
}

export async function completeLinuxWorkerAssignmentWithPrisma(
  input: CompleteLinuxWorkerAssignmentInput,
) {
  return completeLinuxWorkerAssignment(input, {
    loadRun: loadGraphRun,
    executeIdempotent: ({ apply }) => apply(),
    persistResult: ({ run, command, result, routeDecision }) => completeLoopNode({
      loopRunId: command.loopRunId,
      nodeRunId: command.loopNodeRunId,
      nodeRunVersion: run.nodeRunVersion,
      attemptId: command.loopNodeAttemptId,
      attemptNo: command.attemptNo,
      attemptVersion: run.attemptVersion,
      agentRunId: command.agentRunId,
      linuxWorkerPoolSessionId: command.sessionId,
      leaseGeneration: command.leaseGeneration,
      commandId: command.commandId,
      result,
      ...(routeDecision === undefined ? {} : { routeDecision }),
      occurredAt: command.now,
      correlationId: `loop:${command.loopRunId}`,
      actor: { type: "worker", id: `linux-worker:${command.sessionId}` },
    }),
    waitPlugin: (input) => waitWorkerPluginAttempt(input),
  });
}

async function loadGraphRun(runId: string): Promise<GraphRunRecord | null> {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: {
      id: true,
      projectId: true,
      taskId: true,
      loopRunId: true,
      loopNodeRunId: true,
      attempt: true,
      status: true,
      workerId: true,
      linuxWorkerPoolSessionId: true,
      leaseGeneration: true,
      leaseExpiresAt: true,
      lastEventSequence: true,
      checkpoint: true,
      inputSnapshot: true,
      loopRun: {
        select: {
          executionSnapshot: true,
          runGraphSnapshot: true,
          loopVersion: { select: { graph: true } },
        },
      },
      loopNodeRun: { select: { nodeKey: true, version: true, attemptCount: true } },
      loopNodeAttempt: { select: { id: true, version: true } },
    },
  });
  if (!run || !run.loopNodeRun || !run.loopNodeAttempt) return null;
  const graph = run.loopRun?.loopVersion?.graph;
  if (graph === undefined || graph === null) return null;
  const nodeKey = run.loopNodeRun
    ? parsePublishedLoopGraph(graph).nodes.find((candidate) => candidate.key === run.loopNodeRun?.nodeKey)
    : undefined;
  return {
    ...run,
    loopNodeAttemptId: run.loopNodeAttempt.id,
    nodeRunVersion: run.loopNodeRun.version,
    nodeRunAttemptCount: run.loopNodeRun.attemptCount,
    attemptVersion: run.loopNodeAttempt.version,
    executionSnapshot: run.loopRun?.executionSnapshot,
    node: nodeKey,
  };
}

const PLUGIN_WAIT_ENCRYPTION_KEY_NAME = "HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY";

function resolvePluginWaitResume(
  attempt: NonNullable<LinuxWorkerClaimCandidate["loopNodeAttempt"]>,
  now: Date,
): PluginExecutionResume | null {
  const checkpoint = recordValue(attempt.checkpoint);
  if (checkpoint.waitingReason !== "plugin_wait") return null;
  const wakeAt = parsePluginWaitDate(checkpoint.wakeAt);
  if (wakeAt === null || wakeAt > now) return null;
  const encrypted = checkpoint.resumeTokenEncrypted;
  const expectedHash = checkpoint.resumeTokenHash;
  if (
    typeof encrypted !== "string"
    || encrypted.length === 0
    || typeof expectedHash !== "string"
    || !/^[a-f0-9]{64}$/u.test(expectedHash)
  ) throw pluginWaitRecoveryError();
  let resumeToken: string;
  try {
    resumeToken = decryptWorkerSecret(
      encrypted,
      process.env.HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY ?? "",
      PLUGIN_WAIT_ENCRYPTION_KEY_NAME,
    );
  } catch {
    throw pluginWaitRecoveryError();
  }
  const actualHash = createHash("sha256").update(resumeToken).digest();
  if (!timingSafeEqual(actualHash, Buffer.from(expectedHash, "hex"))) {
    throw pluginWaitRecoveryError();
  }
  return pluginExecutionResumeSchema.parse({
    resumeToken,
    reason: checkpoint.reason,
    wakeAt: wakeAt.toISOString(),
    state: checkpoint.state,
  });
}

function pluginWaitNotDue(attempt: NonNullable<LinuxWorkerClaimCandidate["loopNodeAttempt"]>, now: Date): boolean {
  const checkpoint = recordValue(attempt.checkpoint);
  if (checkpoint.waitingReason !== "plugin_wait") return false;
  const wakeAt = parsePluginWaitDate(checkpoint.wakeAt);
  return wakeAt !== null && wakeAt > now;
}

function parsePluginWaitDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function pluginWaitRecoveryError(): Error {
  return Object.assign(new Error("Plugin wait recovery ticket cannot be authenticated"), {
    code: "validation_failed",
  });
}

function staleLeaseError(): Error {
  return Object.assign(new Error("Stale or expired graph assignment lease"), {
    code: "stale_lease",
  });
}

function assertLinuxWorkerLeaseIdentity(poolId: string, sessionId: string): void {
  if (!/^[a-f0-9]{32}$/u.test(poolId)) {
    throw staleLeaseError();
  }
  assertLinuxWorkerSessionIdentity(sessionId);
}

function assertLinuxWorkerSessionIdentity(sessionId: string): void {
  if (!/^[a-f0-9]{32}$/u.test(sessionId)) throw staleLeaseError();
}

function normalizePrismaJson(value: unknown): Prisma.InputJsonValue {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw Object.assign(new Error("Worker payload is not JSON serializable"), {
      code: "validation_failed",
    });
  }
  return JSON.parse(serialized) as Prisma.InputJsonValue;
}

function hasLinuxWorkerExecution(executionSnapshot: unknown, bindingSnapshot: unknown): boolean {
  const target = recordValue(executionSnapshot).target;
  if (recordValue(target).type === "linux_worker_pool") return true;
  if (recordValue(target).type === "local_agent") return false;
  return Object.prototype.hasOwnProperty.call(recordValue(bindingSnapshot), "workerExecution");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : [];
}

function parseWorkerCheckpoint(value: unknown): WorkerCheckpointEnvelope | null {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Reflect.get(value, "protocol") !== "loop-worker-checkpoint/v1"
    || typeof Reflect.get(value, "commandId") !== "string"
    || typeof Reflect.get(value, "fingerprint") !== "string"
  ) return null;
  return value as WorkerCheckpointEnvelope;
}

function readWorkerCheckpointValue(value: unknown): unknown {
  return parseWorkerCheckpoint(value)?.value;
}
