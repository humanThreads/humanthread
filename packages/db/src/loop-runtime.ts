import {
  applyTransitionBudget,
  calculateMaxTransitions,
  createEventEnvelope,
  planLoopContinuation,
  parseRunGraphSnapshot as parseVerifiedRunGraphSnapshot,
  parseRunGraphSnapshotV2 as parseVerifiedRunGraphSnapshotV2,
  selectNextEdge,
  transitionLoopNode,
  validateJsonSchemaValue,
} from "@humanthread/orchestration-core";
import type { TransitionCounters, TransitionExhaustionReason } from "@humanthread/orchestration-core";
import {
  gateDecisionSchema,
  loopAgentEventBatchSchema,
  loopChecklistCreatedPayloadSchema,
  loopChecklistUpdatedPayloadSchema,
  evaluateLoopChecklistClosure,
  validateLoopChecklistTransition,
  loopGraphSchema,
  loopGraphV2Schema,
  loopExecutionPhaseSchema,
  loopNodeResultSchema,
  loopRuntimeBudgetSchema,
  loopTransitionCountersSchema,
  parsePublishedLoopGraph,
  localRouteDecisionSchema,
  isHighFrequencyLoopAgentEventType,
  runGraphSnapshotSchema,
  runGraphSnapshotV2Schema,
  stableNodeId,
} from "@humanthread/shared";
import type {
  GateDecision,
  LoopAgentEvent,
  LoopEdgeDefinition,
  LoopGraph,
  LoopNodeDefinition,
  LoopNodeResult,
  LoopChecklistItem,
  LoopChecklistStatus,
  LoopChecklistCreatedPayload,
  LoopChecklistUpdatedPayload,
  LoopConfigurationWaitingReason,
  OrchestrationActor,
  OrchestrationEventEnvelope,
  RunGraphSnapshot,
  RunGraphSnapshotV2,
} from "@humanthread/shared";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createHash, timingSafeEqual } from "node:crypto";
import { createAgentRunRecord, invalidateLoopRunAgentLeases } from "./agent-orchestration";
import { boundedPersistenceId } from "./bounded-id";
import { decideLoopFailure, effectiveMaxRetries, type FailureDecision } from "./loop-failure-decision";
import { gatewayCompanyDigest, gatewayProjectDigest } from "./local-gateway";
import { createLoopNotificationIntentInTransaction } from "./loop-notifications";
import { prisma } from "./prisma";
import { decryptWorkerSecret, encryptWorkerSecret } from "./worker-pools";
import { WORKER_ATTEMPT_ABANDONED_REASON, WORKER_LEASE_ACTIVE_STATUSES } from "./worker-process";
import {
  TUI_PAGE_ATTEMPT_KEY_SENTINEL,
  appendWorkflowInteractionMessageRecord,
  closeWorkflowInteraction,
  createWorkflowInteractionRecord,
} from "./workflow-interactions";

type JsonRecord = Record<string, unknown>;

function parseChildRecoveryRunGraphSnapshot(value: unknown) {
  const v2 = runGraphSnapshotV2Schema.safeParse(value);
  if (v2.success) return v2.data;

  const v1 = runGraphSnapshotSchema.safeParse(value);
  if (v1.success) return v1.data;

  throw validationError("Child Loop recovery graph snapshot is invalid");
}

function isRunGraphSnapshotV2(
  value: RunGraphSnapshot | RunGraphSnapshotV2,
): value is RunGraphSnapshotV2 {
  return Reflect.get(value, "schemaVersion") === 2;
}

type RuntimeTx = Pick<Prisma.TransactionClient,
  | "$queryRaw"
  | "commandReceipt"
  | "agentRun"
  | "agentWorker"
  | "effectExecution"
  | "loopNodeAttempt"
  | "loopNodeRun"
  | "loopRun"
  | "loopVersion"
  | "notificationIntent"
  | "orchestrationAggregateSequence"
  | "orchestrationEvent"
  | "outboxMessage"
  | "projectLoopBinding"
  | "projectScheduledTaskRun"
  | "project"
  | "gatewayHaGroup"
  | "gatewayNode"
  | "gatewayProjectBinding"
  | "triggerReceipt"
  | "task"
  | "workerPoolSession"
  | "workflowInteraction"
  | "workflowInteractionMessage"
  | "workflowInteractionAttachment"
  | "workflowInteractionMention"
>;

interface RuntimeDb {
  $transaction<T>(
    callback: (tx: RuntimeTx) => Promise<T>,
    options?: { isolationLevel: "Serializable" },
  ): Promise<T>;
  effectExecution?: Pick<PrismaClient["effectExecution"], "findUnique">;
  loopRun: Pick<PrismaClient["loopRun"], "findUnique">;
  triggerReceipt?: Pick<PrismaClient["triggerReceipt"], "findUnique">;
}

interface RuntimeDependencies {
  db: RuntimeDb;
  now?: () => Date;
  failureDecisionRollout?: LoopFailureDecisionRollout;
  recordFailureDecision?: (event: string, metadata: Record<string, unknown>) => void;
}

export interface LoopFailureDecisionRollout {
  shadowClassification: boolean;
  enforceFailureDecision: boolean;
  enforceMobileSourceIntervention: boolean;
}

const DEFAULTS: RuntimeDependencies = { db: prisma, now: () => new Date() };
const SUBLOOP_ATTEMPT_LIMIT_REASON = "subloop_attempt_limit_exceeded";
/**
 * Ceiling for infrastructure-only reclaims of the same activation. Technical
 * abandonments do not consume content-optimization rounds, but a permanently
 * broken Worker still must not retry forever.
 */
const TECHNICAL_RECOVERY_LIMIT = 10;
/**
 * `LoopNodeRun.waitingReason` / `LoopRun.statusReason` prefix that marks a Run
 * parked on a Worker-hosted page interaction. Recovery must accept this state:
 * the run is waiting for a human, not for a dead lease.
 */
const TUI_PAGE_INTERACTION_WAITING_REASON_PREFIX = "tui_page_interaction:";
const WORKER_PROCESS_REPLACED_REASON = "worker_process_replaced";
/** Attempt and NodeRun statuses a live Worker process still owns. */
const ACTIVE_ATTEMPT_STATUSES = ["running", "waiting_tui_interaction"] as const;
const SCHEDULED_ATTEMPT_STATUS = "scheduled";
const PLUGIN_WAIT_REASON = "plugin_wait";
const PLUGIN_WAIT_ENCRYPTION_KEY_NAME = "HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY";

export interface WaitWorkerPluginAttemptInput {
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
  actor: OrchestrationActor;
}

export interface ResumeDueWorkerPluginWaitInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  attemptId: string;
  attemptNo: number;
  attemptVersion: number;
  commandId: string;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export interface WorkerPluginWaitResumeHandoff {
  wakeAt: string;
  reason: string;
  state: unknown;
  resumeTokenEncrypted: string;
  resumeTokenHash: string;
}

export async function waitWorkerPluginAttempt(
  input: WaitWorkerPluginAttemptInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<void> {
  assertValidDate(input.occurredAt, "Plugin wait occurredAt");
  assertValidDate(input.wakeAt, "Plugin wait wakeAt");
  if (input.wakeAt <= input.occurredAt) throw validationError("Plugin wait wakeAt must be in the future");
  assertBoundedText(input.resumeToken, "Plugin wait resume token", 512);
  if (input.resumeToken.length < 16) throw validationError("Plugin wait resume token is invalid");
  assertBoundedText(input.reason, "Plugin wait reason", 512);
  assertBoundedText(input.agentRunId, "Plugin wait AgentRun id", 96);
  assertBoundedText(input.loopRunId, "Plugin wait LoopRun id", 96);
  assertBoundedText(input.nodeRunId, "Plugin wait NodeRun id", 96);
  assertBoundedText(input.attemptId, "Plugin wait Attempt id", 128);
  if (!/^[a-f0-9]{32}$/u.test(input.linuxWorkerPoolSessionId)) throw staleLeaseError();
  if (!Number.isInteger(input.leaseGeneration) || input.leaseGeneration < 1) throw staleLeaseError();

  const encryptionKey = process.env.HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY ?? "";
  const resumeTokenEncrypted = encryptWorkerSecret(
    input.resumeToken,
    encryptionKey,
    PLUGIN_WAIT_ENCRYPTION_KEY_NAME,
  );
  const resumeTokenHash = createHash("sha256").update(input.resumeToken).digest("hex");
  await dependencies.db.$transaction(async (tx) => {
    const serverNow = dependencies.now?.() ?? new Date();
    const attempt = await tx.loopNodeAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true,
        loopNodeRunId: true,
        attempt: true,
        executorType: true,
        status: true,
        agentRunId: true,
        version: true,
        loopNodeRun: {
          select: { loopRunId: true, version: true, status: true },
        },
      },
    });
    if (
      !attempt
      || attempt.loopNodeRunId !== input.nodeRunId
      || attempt.loopNodeRun.loopRunId !== input.loopRunId
      || attempt.loopNodeRun.version !== input.nodeRunVersion
      || attempt.loopNodeRun.status !== "running"
      || attempt.attempt !== input.attemptNo
      || attempt.version !== input.attemptVersion
      || attempt.executorType !== "local"
      || attempt.agentRunId !== input.agentRunId
      || attempt.status !== "running"
    ) throw staleLeaseError();

    const agentRun = await tx.agentRun.findUnique({
      where: { id: input.agentRunId },
      select: {
        id: true,
        status: true,
        attempt: true,
        loopRunId: true,
        loopNodeRunId: true,
        linuxWorkerPoolSessionId: true,
        leaseGeneration: true,
        leaseExpiresAt: true,
      },
    });
    if (
      !agentRun
      || agentRun.status !== "running"
      || agentRun.attempt !== input.attemptNo
      || agentRun.loopRunId !== input.loopRunId
      || agentRun.loopNodeRunId !== input.nodeRunId
      || agentRun.linuxWorkerPoolSessionId !== input.linuxWorkerPoolSessionId
      || agentRun.leaseGeneration !== input.leaseGeneration
      || !agentRun.leaseExpiresAt
      || agentRun.leaseExpiresAt <= serverNow
    ) throw staleLeaseError();

    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        engineKind: true,
        status: true,
        version: true,
        projectionVersion: true,
      },
    });
    if (!run || run.engineKind !== "graph_v1" || run.status !== "running") throw staleLeaseError();

    const checkpoint = {
      waitingReason: PLUGIN_WAIT_REASON,
      wakeAt: input.wakeAt.toISOString(),
      reason: input.reason,
      state: input.state,
      resumeTokenEncrypted,
      resumeTokenHash,
    };
    const updatedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: input.attemptId,
        loopNodeRunId: input.nodeRunId,
        attempt: input.attemptNo,
        executorType: "local",
        agentRunId: input.agentRunId,
        status: "running",
        version: input.attemptVersion,
      },
      data: {
        status: "waiting",
        checkpoint: toPrismaJson(checkpoint),
        version: { increment: 1 },
      },
    });
    if (updatedAttempt.count !== 1) throw staleLeaseError();
    const updatedRun = await tx.agentRun.updateMany({
      where: {
        id: input.agentRunId,
        status: "running",
        loopRunId: input.loopRunId,
        loopNodeRunId: input.nodeRunId,
        linuxWorkerPoolSessionId: input.linuxWorkerPoolSessionId,
        leaseGeneration: input.leaseGeneration,
        leaseExpiresAt: { gt: serverNow },
      },
      data: {
        status: "waiting",
        linuxWorkerPoolSessionId: null,
        leaseExpiresAt: null,
        lastHeartbeatAt: serverNow,
        version: { increment: 1 },
      },
    });
    if (updatedRun.count !== 1) throw staleLeaseError();
    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: input.nodeRunId,
        loopRunId: input.loopRunId,
        version: input.nodeRunVersion,
        status: "running",
      },
      data: {
        status: "waiting_input",
        waitingReason: PLUGIN_WAIT_REASON,
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();
    const suspendedLoop = await tx.loopRun.updateMany({
      where: {
        id: input.loopRunId,
        engineKind: "graph_v1",
        status: "running",
        version: run.version,
        projectionVersion: run.projectionVersion,
      },
      data: {
        status: "waiting",
        statusReason: PLUGIN_WAIT_REASON,
        projectionVersion: { increment: 1 },
        version: { increment: 1 },
      },
    });
    if (suspendedLoop.count !== 1) throw staleLeaseError();

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.waiting",
      aggregateType: "loop_node",
      aggregateId: input.nodeRunId,
      aggregateVersion: input.nodeRunVersion + 1,
      sequence: input.nodeRunVersion + 1,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        attemptId: input.attemptId,
        waitingReason: PLUGIN_WAIT_REASON,
        wakeAt: input.wakeAt.toISOString(),
        reason: input.reason,
      },
    })]);
  }, { isolationLevel: "Serializable" });
}

export async function resumeDueWorkerPluginWait(
  input: ResumeDueWorkerPluginWaitInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<{ resumed: boolean; duplicate: boolean }> {
  assertBoundedText(input.commandId, "Plugin wait resume command id", 128);
  assertValidDate(input.occurredAt, "Plugin wait resume time");
  return dependencies.db.$transaction(async (tx) => {
    const attempt = await tx.loopNodeAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true,
        loopNodeRunId: true,
        attempt: true,
        executorType: true,
        status: true,
        agentRunId: true,
        version: true,
        checkpoint: true,
        loopNodeRun: {
          select: {
            id: true,
            loopRunId: true,
            nodeKey: true,
            version: true,
            status: true,
            waitingReason: true,
            loopRun: { select: { id: true, engineKind: true, status: true, statusReason: true } },
          },
        },
      },
    });
    if (
      !attempt
      || attempt.loopNodeRunId !== input.nodeRunId
      || attempt.attempt !== input.attemptNo
      || attempt.executorType !== "local"
      || attempt.agentRunId === null
      || attempt.loopNodeRun.loopRunId !== input.loopRunId
      || attempt.loopNodeRun.nodeKey.length === 0
    ) throw staleLeaseError();

    const checkpoint = isPlainObject(attempt.checkpoint) ? attempt.checkpoint : null;
    if (
      checkpoint?.waitingReason !== PLUGIN_WAIT_REASON
      || checkpoint.resumedCommandId === input.commandId
    ) {
      if (checkpoint?.waitingReason === PLUGIN_WAIT_REASON
        && checkpoint.resumedCommandId === input.commandId
        && attempt.status === "running") return { resumed: false, duplicate: true };
      throw staleLeaseError();
    }
    const wakeAt = typeof checkpoint.wakeAt === "string" ? new Date(checkpoint.wakeAt) : null;
    if (
      !wakeAt
      || !Number.isFinite(wakeAt.getTime())
      || wakeAt > input.occurredAt
      || typeof checkpoint.reason !== "string"
      || checkpoint.reason.length === 0
      || checkpoint.reason.length > 512
      || typeof checkpoint.resumeTokenEncrypted !== "string"
      || checkpoint.resumeTokenEncrypted.length === 0
      || typeof checkpoint.resumeTokenHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(checkpoint.resumeTokenHash)
    ) throw validationError("Plugin wait checkpoint is invalid");
    let decryptedResumeToken: string;
    try {
      decryptedResumeToken = decryptWorkerSecret(
        checkpoint.resumeTokenEncrypted,
        process.env.HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY ?? "",
        PLUGIN_WAIT_ENCRYPTION_KEY_NAME,
      );
    } catch {
      throw validationError("Plugin wait recovery ticket cannot be authenticated");
    }
    if (!timingSafeEqual(
      createHash("sha256").update(decryptedResumeToken).digest(),
      Buffer.from(checkpoint.resumeTokenHash, "hex"),
    )) throw validationError("Plugin wait recovery ticket does not match its digest");
    if (
      attempt.status !== "waiting"
      || attempt.version !== input.attemptVersion
      || attempt.loopNodeRun.version !== input.nodeRunVersion
      || attempt.loopNodeRun.status !== "waiting_input"
      || attempt.loopNodeRun.waitingReason !== PLUGIN_WAIT_REASON
      || attempt.loopNodeRun.loopRun.id !== input.loopRunId
      || attempt.loopNodeRun.loopRun.engineKind !== "graph_v1"
      || attempt.loopNodeRun.loopRun.status !== "waiting"
      || attempt.loopNodeRun.loopRun.statusReason !== PLUGIN_WAIT_REASON
    ) throw staleLeaseError();

    const agentRun = await tx.agentRun.findUnique({
      where: { id: attempt.agentRunId },
      select: {
        id: true,
        status: true,
        attempt: true,
        loopRunId: true,
        loopNodeRunId: true,
        linuxWorkerPoolSessionId: true,
        leaseExpiresAt: true,
      },
    });
    if (
      !agentRun
      || agentRun.status !== "waiting"
      || agentRun.attempt !== input.attemptNo
      || agentRun.loopRunId !== input.loopRunId
      || agentRun.loopNodeRunId !== input.nodeRunId
      || agentRun.linuxWorkerPoolSessionId !== null
      || agentRun.leaseExpiresAt !== null
    ) throw staleLeaseError();

    const handoff: WorkerPluginWaitResumeHandoff = {
      wakeAt: wakeAt.toISOString(),
      reason: checkpoint.reason,
      state: checkpoint.state,
      resumeTokenEncrypted: checkpoint.resumeTokenEncrypted,
      resumeTokenHash: checkpoint.resumeTokenHash,
    };
    const updatedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: input.attemptId,
        loopNodeRunId: input.nodeRunId,
        attempt: input.attemptNo,
        executorType: "local",
        agentRunId: attempt.agentRunId,
        status: "waiting",
        version: input.attemptVersion,
      },
      data: {
        status: "running",
        checkpoint: toPrismaJson({
          ...checkpoint,
          pluginWaitResume: handoff,
          resumedCommandId: input.commandId,
          resumedAt: input.occurredAt.toISOString(),
        }),
        version: { increment: 1 },
      },
    });
    if (updatedAttempt.count !== 1) throw staleLeaseError();
    const queuedRun = await tx.agentRun.updateMany({
      where: {
        id: attempt.agentRunId,
        status: "waiting",
        loopRunId: input.loopRunId,
        loopNodeRunId: input.nodeRunId,
        linuxWorkerPoolSessionId: null,
        leaseExpiresAt: null,
      },
      data: {
        status: "queued",
        leaseGeneration: { increment: 1 },
        lastHeartbeatAt: input.occurredAt,
        version: { increment: 1 },
      },
    });
    if (queuedRun.count !== 1) throw staleLeaseError();
    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: input.nodeRunId,
        loopRunId: input.loopRunId,
        version: input.nodeRunVersion,
        status: "waiting_input",
        waitingReason: PLUGIN_WAIT_REASON,
      },
      data: {
        status: "running",
        waitingReason: null,
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();
    const resumedLoop = await tx.loopRun.updateMany({
      where: {
        id: input.loopRunId,
        engineKind: "graph_v1",
        status: "waiting",
        statusReason: PLUGIN_WAIT_REASON,
      },
      data: {
        status: "running",
        statusReason: null,
        projectionVersion: { increment: 1 },
        version: { increment: 1 },
      },
    });
    if (resumedLoop.count !== 1) throw staleLeaseError();

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.resumed",
      aggregateType: "loop_node",
      aggregateId: input.nodeRunId,
      aggregateVersion: input.nodeRunVersion + 1,
      sequence: input.nodeRunVersion + 1,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        attemptId: input.attemptId,
        waitingReason: PLUGIN_WAIT_REASON,
        wakeAt: wakeAt.toISOString(),
        reason: checkpoint.reason,
      },
    })]);
    return { resumed: true, duplicate: false };
  }, { isolationLevel: "Serializable" });
}

// Keep retry Attempt IDs aligned with the scheduler's existing deterministic ID
// so a transaction-created continuation can be claimed by the normal ready scan.
export function buildLoopNodeAttemptId(nodeRunId: string, attemptNo: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([nodeRunId, String(attemptNo)]))
    .digest("hex");
  return `loop_attempt:${digest}`;
}

export function getLoopFailureDecisionRollout(
  env: Record<string, string | undefined> = process.env,
): LoopFailureDecisionRollout {
  const enabled = (value: string | undefined) => value?.trim().toLowerCase() === "true";
  return {
    shadowClassification: enabled(env.HUMANTHREAD_LOOP_FAILURE_SHADOW),
    enforceFailureDecision: enabled(env.HUMANTHREAD_LOOP_FAILURE_ENFORCED),
    enforceMobileSourceIntervention: enabled(env.HUMANTHREAD_LOOP_MOBILE_SOURCE_INTERVENTION),
  };
}

function isRequirementInputPause(attempt: { status: string; error: unknown }): boolean {
  return attempt.status === "cancelled" && isPlainObject(attempt.error) && attempt.error.code === "requirement_input";
}

function legacyFailureDecision(classified: FailureDecision): FailureDecision {
  const base = {
    category: classified.category,
    code: classified.code,
    attemptNo: classified.attemptNo,
    maxRetries: classified.maxRetries,
    ...(classified.retryBudgetAttemptNo === undefined ? {} : { retryBudgetAttemptNo: classified.retryBudgetAttemptNo }),
  };
  if ((classified.retryBudgetAttemptNo ?? classified.attemptNo) <= classified.maxRetries) {
    return {
      ...base,
      disposition: "retry_attempt",
      reasonCode: "legacy_retry",
      nextAttemptNo: classified.attemptNo + 1,
    };
  }
  return {
    ...base,
    disposition: "terminate",
    reasonCode: "legacy_retry_budget_exhausted",
  };
}

function rolledOutFailureDecision(
  classified: FailureDecision,
  rollout: LoopFailureDecisionRollout,
): { applied: FailureDecision; shadow: boolean } {
  const mobileSource = classified.code === "MOBILE_SOURCE_UNAVAILABLE";
  const enforced = mobileSource
    ? rollout.enforceMobileSourceIntervention
    : rollout.enforceFailureDecision;
  return {
    applied: enforced ? classified : legacyFailureDecision(classified),
    shadow: rollout.shadowClassification && !enforced,
  };
}

export interface RequestRuntimeInterventionInput {
  loopNodeAttemptId: string;
  actor: OrchestrationActor;
  commandId: string;
  reason: string;
  evidence?: unknown;
  /** A graph node the Agent proved the Run must return to. */
  suggestedRoute?: string;
  /**
   * References to pages the human must read, already registered with the
   * short-lived proxy. The platform stores only these references in the
   * interaction's policy snapshot; the page body never reaches the database.
   */
  reviewPages?: Array<{ token: string; fileName: string; byteSize: number; checksum: string }>;
  occurredAt: Date;
  correlationId?: string;
}

export interface RequestRuntimeInterventionResult {
  interactionId: string;
  status: string;
  version: number;
  loopRunId: string;
  loopNodeRunId: string;
  recovered: boolean;
}

function resolveAutomationSuggestedRoute(input: {
  node: {
    nodeKey: string;
    loopRun: {
      runGraphSnapshot: unknown;
      loopVersion: { graph: unknown } | null;
    };
  };
  run: {
    runGraphSnapshot: unknown;
    loopVersion: { graph: unknown } | null;
  };
  suggestedRoute: string;
}): { targetNode: LoopNodeDefinition; edge: LoopEdgeDefinition; graph: LoopGraph } | null {
  const requested = input.suggestedRoute.trim();
  if (!requested) return null;
  try {
    const graph = parsePublishedLoopVersionGraph(input.run.runGraphSnapshot ?? input.run.loopVersion?.graph);
    const targetNode = resolveSuggestedRouteNode(graph, requested);
    if (!targetNode || targetNode.type === "start" || targetNode.key === input.node.nodeKey) return null;
    const traversals = graph.edges.filter((edge) => edge.source === input.node.nodeKey && edge.target === targetNode.key);
    const edge = traversals.find((candidate) => candidate.kind === "feedback")
      ?? traversals[0]
      ?? {
        id: virtualDecisionEdgeId(targetNode.key),
        source: input.node.nodeKey,
        target: targetNode.key,
        kind: "feedback" as const,
        outcome: "rework" as const,
      };
    return { targetNode, edge, graph };
  } catch {
    return null;
  }
}

/**
 * Fences an active execution and opens the one runtime intervention for its
 * activation. The unique interaction key is checked inside the same
 * Serializable command transaction so retries and concurrent callers recover
 * the original result instead of creating a second recovery path.
 */
export async function requestRuntimeIntervention(
  input: RequestRuntimeInterventionInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<RequestRuntimeInterventionResult> {
  if (!input.loopNodeAttemptId.trim()) throw validationError("Loop node Attempt id is required");
  if (!input.commandId.trim()) throw validationError("Command id is required");
  const reason = input.reason.trim();
  if (!reason) throw validationError("Intervention reason is required");
  if (reason.length > 20_000) throw validationError("Intervention reason is too long");
  if (!(input.occurredAt instanceof Date) || Number.isNaN(input.occurredAt.getTime())) {
    throw validationError("Intervention time is invalid");
  }

  const execute = () => dependencies.db.$transaction(async (tx) => {
      const prior = await tx.commandReceipt.findUnique({ where: { id: input.commandId } });
      if (prior?.status === "completed") return prior.result as unknown as RequestRuntimeInterventionResult;
      if (prior) throw validationError(`Command is already ${prior.status}`);
      await tx.commandReceipt.create({
        data: {
          id: input.commandId,
          aggregateType: "loop_node",
          aggregateId: boundedPersistenceId("loop-attempt", [input.loopNodeAttemptId], 96),
          status: "processing",
          createdAt: input.occurredAt,
        },
      });

      const attempt = await tx.loopNodeAttempt.findUnique({
        where: { id: input.loopNodeAttemptId },
        select: {
          id: true,
          attempt: true,
          status: true,
          version: true,
          loopNodeRunId: true,
          loopNodeRun: {
            select: {
              id: true,
              loopRunId: true,
              nodeKey: true,
              activationNo: true,
              attemptCount: true,
              inputSnapshot: true,
              status: true,
              version: true,
              loopRun: {
                select: {
                  id: true,
                  projectId: true,
                  taskId: true,
                  engineKind: true,
                  loopVersionId: true,
                  status: true,
                  statusReason: true,
                  version: true,
                  projectionVersion: true,
                  transitionCount: true,
                  repeatCount: true,
                  usageAggregate: true,
                  budgetSnapshot: true,
                  runGraphSnapshot: true,
                  loopVersion: {
                    select: {
                      id: true,
                      graph: true,
                      maxRepeatCount: true,
                      platformMaxTransitions: true,
                    },
                  },
                  task: { select: { assigneeUserId: true, createdById: true } },
                },
              },
            },
          },
        },
      });
      if (!attempt) throw validationError("Loop node Attempt not found");

      const node = attempt.loopNodeRun;
      const run = node.loopRun;
      // Status alone is insufficient: pre-fix activations can remain running
      // after a restart. Fence their writes against the latest activation.
      const currentActivation = await tx.loopNodeRun.findFirst({
        where: { loopRunId: run.id, nodeKey: node.nodeKey },
        orderBy: [{ activationNo: "desc" }, { id: "desc" }],
        select: { activationNo: true },
      });
      if (!currentActivation || currentActivation.activationNo !== node.activationNo) throw staleLeaseError();
      const existing = await tx.workflowInteraction.findUnique({
        where: {
          loopNodeRunId_activationNo_attemptKey_kind: {
            loopNodeRunId: node.id,
            activationNo: node.activationNo,
            attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL,
            kind: "runtime_intervention",
          },
        },
        select: { id: true, status: true, version: true },
      });

      let applied: {
        result: RequestRuntimeInterventionResult;
        events: OrchestrationEventEnvelope[];
      };
      if (existing) {
        applied = {
          result: {
            interactionId: existing.id,
            status: existing.status,
            version: existing.version,
            loopRunId: run.id,
            loopNodeRunId: node.id,
            recovered: true,
          },
          events: [],
        };
      } else {
        if (!run.projectId) throw validationError("LoopRun is not project-scoped");
        if (
          run.status !== "running"
          || node.status !== "running"
          || attempt.status !== "running"
          || attempt.attempt !== node.attemptCount
        ) throw staleLeaseError();

        const automationRoute = run.engineKind === "graph_v1" && input.suggestedRoute && run.loopVersion
          ? resolveAutomationSuggestedRoute({ node, run, suggestedRoute: input.suggestedRoute })
          : null;

        if (automationRoute) {
          const transition = applyTransitionBudget({
            counters: parseTransitionCounters(run.usageAggregate),
            edge: automationRoute.edge,
            limits: {
              maxRepeatCount: Math.min(
                parseRuntimeBudget(run.budgetSnapshot).maxRepeatCount,
                run.loopVersion?.maxRepeatCount ?? 1,
                automationRoute.graph.limits.maxRepeatCount,
                20,
              ),
              maxTransitions: Math.min(
                parseRuntimeBudget(run.budgetSnapshot).maxTransitions,
                run.loopVersion?.platformMaxTransitions ?? calculateMaxTransitions(automationRoute.graph),
                calculateMaxTransitions(automationRoute.graph),
                1_024,
              ),
            },
            progressFingerprint: fingerprintJsonValue({
              targetNodeKey: automationRoute.targetNode.key,
              reason,
              evidence: input.evidence ?? null,
            }),
          });
          if (!transition.ok) throw validationError(`Automation route is exhausted: ${transition.reason}`);

          const previousTarget = await tx.loopNodeRun.findFirst({
            where: { loopRunId: run.id, nodeKey: automationRoute.targetNode.key },
            orderBy: { activationNo: "desc" },
            select: { activationNo: true, inputSnapshot: true },
          });
          if (!previousTarget || typeof previousTarget.activationNo !== "number") {
            throw validationError("Automation route has no prior target activation");
          }

          const targetActivationNo = previousTarget.activationNo + 1;
          await tx.loopNodeRun.create({
            data: {
              id: buildNodeRunId(run.id, automationRoute.targetNode.key, targetActivationNo),
              loopRunId: run.id,
              nodeKey: automationRoute.targetNode.key,
              activationNo: targetActivationNo,
              status: "ready",
              inputSnapshot: previousTarget.inputSnapshot as never,
              attemptCount: 0,
              version: 1,
              readyAt: input.occurredAt,
            },
          });

          const routedAttempt = await tx.loopNodeAttempt.updateMany({
            where: { id: attempt.id, loopNodeRunId: node.id, status: "running", version: attempt.version },
            data: {
              status: "failed",
              error: toPrismaJson({
                code: "automation_route_requested",
                reason,
                suggestedRoute: automationRoute.targetNode.key,
              }),
              finishedAt: input.occurredAt,
              version: { increment: 1 },
            },
          });
          if (routedAttempt.count !== 1) throw staleLeaseError();

          const routedNode = await tx.loopNodeRun.updateMany({
            where: { id: node.id, loopRunId: run.id, status: "running", version: node.version },
            data: {
              status: "blocked",
              waitingReason: "automation:routed",
              selectedEdgeId: automationRoute.edge.id,
              finishedAt: input.occurredAt,
              version: { increment: 1 },
            },
          });
          if (routedNode.count !== 1) throw staleLeaseError();

          const routedRun = await tx.loopRun.updateMany({
            where: {
              id: run.id,
              engineKind: "graph_v1",
              status: "running",
              version: run.version,
              projectionVersion: run.projectionVersion,
            },
            data: {
              status: "running",
              statusReason: null,
              transitionCount: transition.counters.transitions,
              repeatCount: transition.counters.repeats,
              usageAggregate: toPrismaJson(transition.counters),
              version: { increment: 1 },
              projectionVersion: { increment: 1 },
            },
          });
          if (routedRun.count !== 1) throw staleLeaseError();

          const command = {
            commandId: input.commandId,
            correlationId: input.correlationId ?? `loop:${run.id}`,
            causationId: attempt.id,
            actor: input.actor,
            payload: { source: input.actor.type, reason, suggestedRoute: automationRoute.targetNode.key },
            issuedAt: input.occurredAt,
          } as const;
          const opened = await createWorkflowInteractionRecord({
            command,
            projectId: run.projectId,
            taskId: run.taskId,
            loopRunId: run.id,
            loopNodeRunId: node.id,
            activationNo: node.activationNo,
            kind: "runtime_intervention",
            policySnapshot: {
              source: input.actor.type,
              reason,
              automationRoute: automationRoute.targetNode.key,
              evidence: input.evidence ?? null,
            },
          }, tx as never);
          await appendWorkflowInteractionMessageRecord({
            command: {
              ...command,
              commandId: `${input.commandId}:route`,
              causationId: input.commandId,
            },
            interactionId: opened.result.id,
            message: {
              body: `自动回流到 ${automationRoute.targetNode.key}：${reason}`,
              answers: {},
              attachmentIds: [],
              mentionedUserIds: [],
            },
          }, tx as never);
          const closed = await closeWorkflowInteraction({
            interactionId: opened.result.id,
            expectedVersion: opened.result.version,
            status: "confirmed",
            actor: toWorkflowDecisionActor(input.actor),
            commandId: input.commandId,
            reason,
            selectedEdgeId: automationRoute.edge.id,
            occurredAt: input.occurredAt,
          }, tx as never);

          applied = {
            result: {
              interactionId: opened.result.id,
              status: "routed",
              version: closed.version,
              loopRunId: run.id,
              loopNodeRunId: node.id,
              recovered: false,
            },
            events: [
              ...opened.events,
              runtimeEvent({
                eventType: "loop.node.failed",
                aggregateType: "loop_node",
                aggregateId: node.id,
                aggregateVersion: node.version + 1,
                sequence: node.version + 1,
                correlationId: command.correlationId,
                commandId: input.commandId,
                actor: input.actor,
                occurredAt: input.occurredAt,
                payload: {
                  loopRunId: run.id,
                  nodeKey: node.nodeKey,
                  activationNo: node.activationNo,
                  reason: "automation:suggested_route",
                  targetNodeKey: automationRoute.targetNode.key,
                },
              }),
              runtimeEvent({
                eventType: "loop.intervention.requested",
                aggregateType: "run",
                aggregateId: run.id,
                aggregateVersion: run.version + 1,
                sequence: run.version + 1,
                correlationId: command.correlationId,
                commandId: input.commandId,
                actor: input.actor,
                occurredAt: input.occurredAt,
                payload: {
                  loopNodeRunId: node.id,
                  loopNodeAttemptId: attempt.id,
                  reason,
                  automationRoute: automationRoute.targetNode.key,
                },
              }),
            ],
          };
        } else {

        const blockedAttempt = await tx.loopNodeAttempt.updateMany({
          where: { id: attempt.id, loopNodeRunId: node.id, status: "running", version: attempt.version },
          data: {
            status: "blocked",
            error: toPrismaJson({ code: "runtime_intervention_requested", reason }),
            finishedAt: input.occurredAt,
            version: { increment: 1 },
          },
        });
        if (blockedAttempt.count !== 1) throw staleLeaseError();
        const waitingNode = await tx.loopNodeRun.updateMany({
          where: { id: node.id, loopRunId: run.id, status: "running", version: node.version },
          data: {
            status: "waiting_intervention",
            waitingReason: "runtime_intervention:manual_request",
            version: { increment: 1 },
          },
        });
        if (waitingNode.count !== 1) throw staleLeaseError();
        const waitingRun = await tx.loopRun.updateMany({
          where: { id: run.id, status: "running", version: run.version, projectionVersion: run.projectionVersion },
          data: {
            status: "waiting",
            statusReason: "intervention:manual_request",
            version: { increment: 1 },
            projectionVersion: { increment: 1 },
          },
        });
        if (waitingRun.count !== 1) throw staleLeaseError();

        const command = {
          commandId: input.commandId,
          correlationId: input.correlationId ?? `loop:${run.id}`,
          actor: input.actor,
          payload: { source: input.actor.type, reason },
          issuedAt: input.occurredAt,
        } as const;
        const opened = await createWorkflowInteractionRecord({
          command,
          projectId: run.projectId,
          taskId: run.taskId,
          loopRunId: run.id,
          loopNodeRunId: node.id,
          activationNo: node.activationNo,
          kind: "runtime_intervention",
          policySnapshot: {
            source: input.actor.type,
            reason,
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
            ...(input.reviewPages === undefined ? {} : { reviewPages: input.reviewPages }),
          },
        }, tx as never);
        const message = await appendWorkflowInteractionMessageRecord({
          command: {
            ...command,
            commandId: `${input.commandId}:initial`,
            causationId: input.commandId,
          },
          interactionId: opened.result.id,
          message: { body: reason, answers: {}, attachmentIds: [], mentionedUserIds: [] },
        }, tx as never);
        const events = [
          ...opened.events,
          ...message.events,
          runtimeEvent({
            eventType: "loop.node.waiting_intervention",
            aggregateType: "loop_node",
            aggregateId: node.id,
            aggregateVersion: node.version + 1,
            sequence: node.version + 1,
            correlationId: command.correlationId,
            commandId: input.commandId,
            actor: input.actor,
            occurredAt: input.occurredAt,
            payload: {
              loopRunId: run.id,
              nodeKey: node.nodeKey,
              activationNo: node.activationNo,
              reason: "intervention:manual_request",
            },
          }),
          runtimeEvent({
            eventType: "loop.intervention.requested",
            aggregateType: "run",
            aggregateId: run.id,
            aggregateVersion: run.version + 1,
            sequence: run.version + 1,
            correlationId: command.correlationId,
            commandId: input.commandId,
            actor: input.actor,
            occurredAt: input.occurredAt,
            payload: { loopNodeRunId: node.id, loopNodeAttemptId: attempt.id, reason },
          }),
        ];
        const recipientUserId = run.task?.assigneeUserId
          ?? run.task?.createdById
          ?? (input.actor.type === "user" ? input.actor.id : null);
        if (recipientUserId) {
          await createLoopNotificationIntentInTransaction({
            projectId: run.projectId,
            loopRunId: run.id,
            loopNodeRunId: node.id,
            recipientUserId,
            eventType: "loop.intervention.required",
            title: "Loop 需要人工介入",
            description: reason,
            occurredAt: input.occurredAt,
            dedupeKey: `manual-intervention:${node.id}:${node.activationNo}`,
            templateData: { source: input.actor.type },
          }, tx as never);
        }
        applied = {
          result: {
            interactionId: opened.result.id,
            status: "open",
            version: message.result.version,
            loopRunId: run.id,
            loopNodeRunId: node.id,
            recovered: false,
          },
          events,
        };
        }
      }

      await appendRuntimeEvents(tx, applied.events);
      await tx.commandReceipt.update({
        where: { id: input.commandId },
        data: { status: "completed", result: toPrismaJson(applied.result), completedAt: input.occurredAt },
      });
      return applied.result;
    }, { isolationLevel: "Serializable" });

  for (let retry = 0; retry < 2; retry += 1) {
    try {
      return await execute();
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
      if (retry === 1 || (code !== "P2002" && code !== "P2034")) throw error;
    }
  }
  throw validationError("Runtime intervention transaction could not be completed");
}

export interface RecoverLegacyLoopInterventionInput {
  loopRunId: string;
  occurredAt: Date;
  correlationId: string;
  actor?: OrchestrationActor;
}

export interface RecoverLegacyLoopInterventionResult {
  recovered: boolean;
  interactionId: string | null;
  loopNodeRunId: string | null;
  reasonCode: string | null;
}

/**
 * Repairs the state written by the pre-classification runtime. Those runs can
 * be paused with a live-looking retry NodeRun while its AgentRun was already
 * orphaned. The repair is deliberately narrow and idempotent: only that
 * legacy shape is eligible, and the runtime_intervention unique key is the
 * recovery fence for retries and concurrent reads.
 */
export async function recoverLegacyLoopIntervention(
  input: RecoverLegacyLoopInterventionInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<RecoverLegacyLoopInterventionResult> {
  assertBoundedText(input.loopRunId, "Legacy LoopRun id", 96);
  assertBoundedText(input.correlationId, "Legacy recovery correlation id", 128);
  assertValidDate(input.occurredAt, "Legacy recovery time");
  const actor = input.actor ?? { type: "system", id: "legacy-loop-recovery" };

  const execute = () => dependencies.db.$transaction(async (tx) => {
    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        projectId: true,
        taskId: true,
        status: true,
        statusReason: true,
        version: true,
        projectionVersion: true,
        task: { select: { assigneeUserId: true, createdById: true } },
      },
    });
    if (!run || !run.projectId || !["paused", "running", "waiting", "failed"].includes(run.status)) {
      return { recovered: false, interactionId: null, loopNodeRunId: null, reasonCode: null };
    }

    const node = await tx.loopNodeRun.findFirst({
      where: {
        loopRunId: input.loopRunId,
        status: { in: ["running", "failed", "waiting_intervention"] },
        OR: [
          { waitingReason: "subloop_retry" },
          { waitingReason: { startsWith: "runtime_intervention:" } },
          { status: "failed", waitingReason: null },
        ],
      },
      orderBy: [{ activationNo: "desc" }, { updatedAt: "desc" }],
      select: {
        id: true,
        loopRunId: true,
        nodeKey: true,
        activationNo: true,
        status: true,
        waitingReason: true,
        selectedEdgeId: true,
        version: true,
        inputSnapshot: true,
        attempts: {
          orderBy: { attempt: "desc" },
          take: 1,
          select: {
            id: true,
            attempt: true,
            executorType: true,
            inputFingerprint: true,
            status: true,
            version: true,
            agentRunId: true,
            result: true,
            error: true,
            agentRun: { select: { id: true, status: true } },
          },
        },
      },
    });
    if (!node) return { recovered: false, interactionId: null, loopNodeRunId: null, reasonCode: null };

    const latestActivation = await tx.loopNodeRun.findFirst({
      where: { loopRunId: input.loopRunId, nodeKey: node.nodeKey },
      orderBy: [{ activationNo: "desc" }, { updatedAt: "desc" }],
      select: { id: true, activationNo: true, status: true },
    });

    const existing = await tx.workflowInteraction.findUnique({
      where: {
        loopNodeRunId_activationNo_attemptKey_kind: {
          loopNodeRunId: node.id,
          activationNo: node.activationNo,
          attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL,
          kind: "runtime_intervention",
        },
      },
      select: { id: true, status: true, version: true },
    });
    if (existing) {
      const superseded = latestActivation === null
        || latestActivation.id !== node.id
        || latestActivation.activationNo !== node.activationNo
        || Boolean(node.selectedEdgeId)
        || node.status !== "waiting_intervention";
      if (superseded && existing.status === "open") {
        const expired = await closeWorkflowInteraction({
          interactionId: existing.id,
          expectedVersion: existing.version,
          status: "expired",
          actor: toWorkflowDecisionActor(actor),
          commandId: `legacy-intervention-expire:${existing.id}:${latestActivation?.activationNo ?? "unknown"}`,
          reason: "该人工介入已被更新的 Loop activation 替代。",
          selectedEdgeId: null,
          occurredAt: input.occurredAt,
        }, tx as never);
        // A routed failure remains failed as historical evidence. Its active
        // successor may already hold a Worker lease and must not be restarted.
        if (node.selectedEdgeId && node.status === "waiting_intervention") {
          const restored = await tx.loopNodeRun.updateMany({
            where: { id: node.id, status: "waiting_intervention", version: node.version, selectedEdgeId: node.selectedEdgeId },
            data: { status: "failed", waitingReason: null, version: { increment: 1 } },
          });
          if (restored.count !== 1) throw staleLeaseError();
        }
        const readyNode = await tx.loopNodeRun.findFirst({
          where: { loopRunId: input.loopRunId, status: { in: ["ready", "running"] } },
          orderBy: [{ activationNo: "desc" }, { updatedAt: "desc" }],
          select: { id: true, activationNo: true },
        });
        if (run.status === "waiting" && run.statusReason?.startsWith("intervention:") && readyNode) {
          const resumedRun = await tx.loopRun.updateMany({
            where: {
              id: input.loopRunId,
              status: "waiting",
              version: run.version,
              projectionVersion: run.projectionVersion,
            },
            data: {
              status: "running",
              statusReason: null,
              version: { increment: 1 },
              projectionVersion: { increment: 1 },
            },
          });
          if (resumedRun.count !== 1) throw staleLeaseError();
          await appendRuntimeEvents(tx, [
            runtimeEvent({
              eventType: "workflow.interaction.expired",
              aggregateType: "workflow_interaction",
              aggregateId: existing.id,
              aggregateVersion: expired.version,
              sequence: expired.version,
              correlationId: input.correlationId,
              commandId: `legacy-intervention-expire:${existing.id}:${latestActivation?.activationNo ?? "unknown"}`,
              actor,
              occurredAt: input.occurredAt,
              payload: { reason: "superseded_activation", loopNodeRunId: node.id },
            }),
            runtimeEvent({
              eventType: "loop.run.resumed",
              aggregateType: "run",
              aggregateId: input.loopRunId,
              aggregateVersion: run.version + 1,
              sequence: run.version + 1,
              correlationId: input.correlationId,
              commandId: `legacy-intervention-resume:${input.loopRunId}:${readyNode.activationNo}`,
              actor,
              occurredAt: input.occurredAt,
              payload: { reason: "superseded_intervention", readyNodeRunId: readyNode.id },
            }),
          ]);
          return {
            recovered: true,
            interactionId: null,
            loopNodeRunId: readyNode.id,
            reasonCode: null,
          };
        }
      }
      if (!superseded) {
        return {
          recovered: true,
          interactionId: existing.id,
          loopNodeRunId: node.id,
          reasonCode: node.waitingReason?.replace(/^runtime_intervention:/u, "") ?? null,
        };
      }
      return { recovered: false, interactionId: null, loopNodeRunId: node.id, reasonCode: null };
    }

    // Historical failed activations remain as evidence, but must never pause
    // a newer execution just because the Run is read by a client.
    if (node.selectedEdgeId || !latestActivation || latestActivation.id !== node.id || latestActivation.activationNo !== node.activationNo) {
      return { recovered: false, interactionId: null, loopNodeRunId: node.id, reasonCode: null };
    }

    const currentAttempt = node.attempts[0];
    const orphanedRetry = Boolean(
      node.status === "running"
      && node.waitingReason === "subloop_retry"
      && currentAttempt
      && currentAttempt.status === "running"
      && currentAttempt.executorType === "local"
      && typeof currentAttempt.agentRunId === "string"
      && currentAttempt.agentRun?.status === "orphaned",
    );
    const failedLegacy = Boolean(
      node.status === "failed"
      && currentAttempt
      && ["failed", "blocked"].includes(currentAttempt.status)
      && (currentAttempt.agentRun === undefined || currentAttempt.agentRun === null || ["failed", "orphaned"].includes(currentAttempt.agentRun.status)),
    );
    if (run.status === "waiting" || (!orphanedRetry && !failedLegacy) || !currentAttempt) {
      return { recovered: false, interactionId: null, loopNodeRunId: node.id, reasonCode: null };
    }

    const previousAttempt = orphanedRetry
      ? await tx.loopNodeAttempt.findFirst({
          where: {
            loopNodeRunId: node.id,
            attempt: { lt: currentAttempt.attempt },
            status: { in: ["failed", "blocked"] },
          },
          orderBy: { attempt: "desc" },
          select: { id: true, attempt: true, result: true, error: true },
        })
      : null;
    const sourceAttempt = previousAttempt ?? currentAttempt;
    const legacyResult = legacyFailureResult(sourceAttempt.result ?? sourceAttempt.error);
    const decision = decideLoopFailure({ result: legacyResult, attemptNo: sourceAttempt.attempt });
    if (decision.disposition !== "open_intervention") {
      return { recovered: false, interactionId: null, loopNodeRunId: node.id, reasonCode: null };
    }
    const reason = decision.code;
    const commandId = `legacy-intervention:${node.id}:${node.activationNo}`;
    const description = legacyInterventionDescription(reason, legacyResult.output);

    if (orphanedRetry) {
      const failedAttempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: currentAttempt.id,
          loopNodeRunId: node.id,
          status: "running",
          version: currentAttempt.version,
        },
        data: {
          status: "blocked",
          result: toPrismaJson(legacyResult),
          error: toPrismaJson({ code: "legacy_intervention_recovery", sourceFailure: reason }),
          outputFingerprint: fingerprintJsonValue(legacyResult.output),
          finishedAt: input.occurredAt,
          version: { increment: 1 },
        },
      });
      if (failedAttempt.count !== 1) throw staleLeaseError();

      const failedAgent = await tx.agentRun.updateMany({
        where: { id: currentAttempt.agentRunId as string, loopRunId: input.loopRunId, status: "orphaned" },
        data: {
          status: "failed",
          structuredResult: toPrismaJson(legacyResult),
          finishedAt: input.occurredAt,
          version: { increment: 1 },
        },
      });
      if (failedAgent.count !== 1) throw staleLeaseError();
    }

    const waitingNode = await tx.loopNodeRun.updateMany({
      where: { id: node.id, loopRunId: input.loopRunId, status: node.status, version: node.version },
      data: {
        status: "waiting_intervention",
        waitingReason: `runtime_intervention:${reason}`,
        structuredOutput: toPrismaJson(legacyResult.output),
        finishedAt: input.occurredAt,
        version: { increment: 1 },
      },
    });
    if (waitingNode.count !== 1) throw staleLeaseError();

    const waitingRun = await tx.loopRun.updateMany({
      where: {
        id: input.loopRunId,
        status: run.status,
        version: run.version,
        projectionVersion: run.projectionVersion,
      },
      data: {
        status: "waiting",
        statusReason: `intervention:${reason}`,
        stopReason: null,
        finishedAt: null,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      },
    });
    if (waitingRun.count !== 1) throw staleLeaseError();

    const command = {
      commandId,
      correlationId: input.correlationId,
      causationId: currentAttempt.id,
      actor,
      payload: { source: "legacy_state_recovery", reason, previousAttemptId: previousAttempt?.id ?? null },
      issuedAt: input.occurredAt,
    } as const;
    const opened = await createWorkflowInteractionRecord({
      command,
      projectId: run.projectId,
      taskId: run.taskId,
      loopRunId: input.loopRunId,
      loopNodeRunId: node.id,
      activationNo: node.activationNo,
      kind: "runtime_intervention",
      policySnapshot: {
        source: "legacy_state_recovery",
        failureCode: reason,
        category: decision.category,
        reasonCode: decision.reasonCode,
        previousAttemptId: previousAttempt?.id ?? null,
      },
    }, tx as never);
    const message = await appendWorkflowInteractionMessageRecord({
      command: { ...command, commandId: `${commandId}:initial` },
      interactionId: opened.result.id,
      message: { body: description, answers: {}, attachmentIds: [], mentionedUserIds: [] },
    }, tx as never);
    const events = [
      runtimeEvent({
        eventType: "loop.failure.classified",
        aggregateType: "loop_node",
        aggregateId: node.id,
        aggregateVersion: node.version + 1,
        sequence: node.version + 1,
        correlationId: input.correlationId,
        causationId: currentAttempt.id,
        commandId,
        actor,
        occurredAt: input.occurredAt,
        payload: {
          loopRunId: input.loopRunId,
          nodeKey: node.nodeKey,
          activationNo: node.activationNo,
          attemptId: currentAttempt.id,
          code: reason,
          category: decision.category,
          disposition: "open_intervention",
          proposedDisposition: decision.disposition,
          reasonCode: "legacy_state_recovery",
          attemptNo: decision.attemptNo,
          maxRetries: decision.maxRetries,
        },
      }),
      runtimeEvent({
        eventType: "loop.node.waiting_intervention",
        aggregateType: "loop_node",
        aggregateId: node.id,
        aggregateVersion: node.version + 1,
        sequence: node.version + 1,
        correlationId: input.correlationId,
        causationId: currentAttempt.id,
        commandId,
        actor,
        occurredAt: input.occurredAt,
        payload: { loopRunId: input.loopRunId, nodeKey: node.nodeKey, activationNo: node.activationNo, reason: `intervention:${reason}` },
      }),
      runtimeEvent({
        eventType: "loop.intervention.required",
        aggregateType: "run",
        aggregateId: input.loopRunId,
        aggregateVersion: run.version + 1,
        sequence: run.version + 1,
        correlationId: input.correlationId,
        causationId: currentAttempt.id,
        commandId,
        actor,
        occurredAt: input.occurredAt,
        payload: { loopNodeRunId: node.id, loopNodeAttemptId: currentAttempt.id, reason: `intervention:${reason}`, source: "legacy_state_recovery" },
      }),
    ];
    await appendRuntimeEvents(tx, [...opened.events, ...message.events, ...events]);
    const recipientUserId = run.task?.assigneeUserId ?? run.task?.createdById;
    if (recipientUserId) {
      await createLoopNotificationIntentInTransaction({
        projectId: run.projectId,
        loopRunId: input.loopRunId,
        loopNodeRunId: node.id,
        recipientUserId,
        eventType: "loop.intervention.required",
        title: "Loop 需要人工介入",
        description,
        occurredAt: input.occurredAt,
        dedupeKey: `loop-intervention:${node.id}:${node.activationNo}:${reason}`,
        templateData: { source: "legacy_state_recovery", code: reason, category: decision.category },
      }, tx as never);
    }
    return {
      recovered: false,
      interactionId: opened.result.id,
      loopNodeRunId: node.id,
      reasonCode: reason,
    };
  }, { isolationLevel: "Serializable" });

  for (let retry = 0; retry < 2; retry += 1) {
    try {
      return await execute();
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
      if (retry === 1 || (code !== "P2002" && code !== "P2034")) throw error;
    }
  }
  throw validationError("Legacy loop intervention recovery could not be completed");
}

function legacyFailureResult(value: unknown): LoopNodeResult {
  const parsed = loopNodeResultSchema.safeParse(value);
  if (parsed.success && parsed.data.outcome === "failure") return parsed.data;
  const source = recordValue(value);
  const output = recordValue(source.output);
  const fallback = Object.keys(output).length > 0 ? output : source;
  // Older lease recovery persisted `{ code, agentRunId }` directly on the
  // attempt. Normal failure classification reads `output.errorCode`; preserve
  // that causal code instead of collapsing it into `unknown_failure` when the
  // recovery service later opens an intervention.
  const failureCode = typeof fallback.errorCode === "string" && fallback.errorCode.trim()
    ? fallback.errorCode
    : typeof fallback.code === "string" && fallback.code.trim()
      ? fallback.code
      : "legacy_failure_unclassified";
  const failureMessage = typeof fallback.message === "string" && fallback.message.trim()
    ? fallback.message
    : failureCode;
  return {
    outcome: "failure",
    output: {
      ...fallback,
      errorCode: failureCode,
      ...(typeof fallback.message === "string" ? {} : { message: failureMessage }),
    },
    artifactRefs: Array.isArray(source.artifactRefs) ? source.artifactRefs.filter((item): item is string => typeof item === "string") : [],
    effectReceipts: Array.isArray(source.effectReceipts) ? source.effectReceipts : [],
  };
}

function legacyInterventionDescription(code: string, output: unknown): string {
  if (code === "stage_artifact_ambiguous") {
    return "阶段结果检查已暂停：执行规则中的文件路径未能解析，无法定位应检查的文件。这是执行规则问题，无需重新提交确认，也无需填写内部变量。请联系维护人员检查任务与章节的路径绑定，修复后从当前节点继续。";
  }
  const source = recordValue(output);
  const detail = typeof source.summary === "string" ? source.summary : typeof source.message === "string" ? source.message : "历史失败状态需要人工确认。";
  return `历史 Loop 失败（${code}）需要人工介入：${detail}`;
}

export interface CreateGraphLoopRunInput {
  id: string;
  triggerReceiptId: string;
  bindingId: string;
  triggerType: string;
  sourceEventId: string;
  commandId?: string;
  /** Rechecked inside the same Serializable transaction as receipt/Run creation. */
  continuationFence?: { loopRunId: string; version: number; sourceNodeId: string };
  supersedeTaskRuns?: boolean;
  scheduledTaskRunId?: string;
  scheduledTaskPreparationFence?: {
    scheduledTaskRunId: string;
    expectedVersion: number;
    leaseToken: string;
    now: Date;
  };
  projectId: string;
  taskId?: string | null;
  loopVersionId: string;
  inputSnapshot: unknown;
  bindingSnapshot: unknown;
  executionSnapshot?: unknown;
  policySnapshot: unknown;
  grantSnapshot?: unknown;
  runGraphSnapshot?: RunGraphSnapshot | RunGraphSnapshotV2;
  budgetSnapshot: unknown;
  occurredAt: Date;
  correlationId: string;
  causationId?: string;
  actor: OrchestrationActor;
  parent?: {
    loopRunId: string;
    nodeRunId: string;
    attemptId: string;
  };
}

export async function createGraphLoopRun(
  input: CreateGraphLoopRunInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<{ id: string; engineKind: "graph_v1" }> {
  const scheduledTaskRunId = parseScheduledTaskRunId(input.scheduledTaskRunId);
  const parent = parseParentLoopIdentity(input.parent);
  const bindingSnapshot = parseRunBindingSnapshot(input.bindingSnapshot);
  const budgetSnapshot = parseRuntimeBudget(input.budgetSnapshot);
  const verifiedRunGraph = input.runGraphSnapshot === undefined
    ? undefined
    : isRunGraphSnapshotV2(input.runGraphSnapshot)
      ? { snapshot: parseVerifiedRunGraphSnapshotV2(input.runGraphSnapshot), snapshotVersion: 2 as const }
      : { snapshot: parseVerifiedRunGraphSnapshot(input.runGraphSnapshot), snapshotVersion: 1 as const };
  const runGraphSnapshot = verifiedRunGraph?.snapshot;
  const runGraphSnapshotVersion = verifiedRunGraph?.snapshotVersion;
  const createRun = (): Promise<{ id: string; engineKind: "graph_v1" }> => dependencies.db.$transaction(async (tx) => {
      const serialTaskEntry = input.continuationFence || input.supersedeTaskRuns;
      if (serialTaskEntry) {
        if (!input.taskId || parent !== undefined) throw validationError("Root Task identity is required for continuation or restart");
        // Take the Task lock before any Serializable read. A receipt read first
        // can hold a shared index-gap lock while waiting here, deadlocking the
        // current owner when it inserts its receipt.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM Task WHERE id = ${input.taskId} FOR UPDATE`;
        if (locked.length !== 1) throw validationError("Task is unavailable");
      }
      const existing = await tx.triggerReceipt.findUnique({
        where: { bindingId_triggerType_sourceEventId: {
          bindingId: input.bindingId,
          triggerType: input.triggerType,
          sourceEventId: input.sourceEventId,
        } },
        include: { loopRun: { select: { id: true, engineKind: true } } },
      });
      if (existing?.loopRun) return graphRunResult(existing.loopRun);

      let taskRunCreatedAt: Date | undefined;
      if (serialTaskEntry) {
        const latest = await tx.loopRun.findFirst({ where: { taskId: input.taskId!, parentLoopRunId: null }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
        // Keep a strict per-Task insertion order even within the same DB clock
        // millisecond, and when a caller captured occurredAt before taking lock.
        taskRunCreatedAt = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
      }
      if (input.continuationFence) await assertLoopContinuationFence(tx, input);

      const preparationFence = input.scheduledTaskPreparationFence;
      if (preparationFence !== undefined) {
        const scheduledTaskPreparing = scheduledTaskRunId === undefined
          ? null
          : await tx.projectScheduledTaskRun.findUnique({
            where: { id: preparationFence.scheduledTaskRunId },
            select: {
              id: true,
              status: true,
              version: true,
              preparationLeaseToken: true,
              preparationLeaseExpiresAt: true,
            },
          });
        if (
          scheduledTaskPreparing === null
          || scheduledTaskRunId !== preparationFence.scheduledTaskRunId
          || scheduledTaskPreparing.id !== preparationFence.scheduledTaskRunId
          || scheduledTaskPreparing.id !== scheduledTaskRunId
          || scheduledTaskPreparing.status !== "preparing"
          || scheduledTaskPreparing.version !== preparationFence.expectedVersion
          || scheduledTaskPreparing.preparationLeaseToken !== preparationFence.leaseToken
          || scheduledTaskPreparing.preparationLeaseExpiresAt === null
          || scheduledTaskPreparing.preparationLeaseExpiresAt <= preparationFence.now
        ) {
          throw preparationLeaseLostError();
        }
      }

      const currentBinding = await tx.projectLoopBinding.findUnique({
        where: { id: input.bindingId },
        select: {
          id: true,
          projectId: true,
          loopDefinitionId: true,
          status: true,
          version: true,
          activeVersionId: true,
          loopDefinition: { select: { status: true } },
        },
      });
      if (!currentBinding) throw validationError("Loop binding changed before Run creation");
      if (currentBinding.loopDefinition?.status === "archived") {
        throw loopBindingUnavailableError();
      }
      const snapshotChild = parent !== undefined && runGraphSnapshot !== undefined;
      const bindingVersionPolicy = bindingSnapshot.versionPolicy;
      if (
        currentBinding.id !== bindingSnapshot.id
        || currentBinding.projectId !== input.projectId
        || currentBinding.projectId !== bindingSnapshot.projectId
        || currentBinding.loopDefinitionId !== bindingSnapshot.loopDefinitionId
        || currentBinding.status !== "enabled"
        || currentBinding.version !== bindingSnapshot.version
        || (!snapshotChild && currentBinding.activeVersionId !== bindingSnapshot.activeVersionId && bindingVersionPolicy === "pinned")
        || (!snapshotChild && input.loopVersionId !== bindingSnapshot.activeVersionId)
        || (!snapshotChild
          && bindingVersionPolicy === "pinned"
          && currentBinding.activeVersionId !== input.loopVersionId)
      ) {
        throw validationError("Loop binding changed before Run creation");
      }

      const loopVersion = await tx.loopVersion.findUnique({
        where: { id: input.loopVersionId },
        select: { graph: true, status: true, loopDefinitionId: true },
      });
      if (
        !loopVersion
        || loopVersion.status !== "published"
        || loopVersion.loopDefinitionId !== bindingSnapshot.loopDefinitionId
      ) {
        throw validationError("Graph runs require a published loop version");
      }
      if (runGraphSnapshot !== undefined) {
        const snapshot = runGraphSnapshot;
        if (parent === undefined && snapshot.rootLoopVersionId !== input.loopVersionId) {
          throw validationError("Run graph snapshot root does not match the bound loop version");
        }
        if (parent !== undefined) {
          const persistedParent = await tx.loopRun.findUnique({
            where: { id: parent.loopRunId },
            select: {
              id: true,
              projectId: true,
              taskId: true,
              scheduledTaskRunId: true,
              runGraphSnapshot: true,
              graphDigest: true,
              snapshotVersion: true,
            },
          });
          const childScheduledTaskRunId = parseChildScheduledTaskRunId(input.inputSnapshot);
          if (
            !persistedParent
            || persistedParent.id !== parent.loopRunId
            || persistedParent.projectId !== input.projectId
            || (!persistedParent.scheduledTaskRunId
              ? !input.taskId || persistedParent.taskId !== input.taskId
              : input.taskId !== undefined
                || childScheduledTaskRunId !== persistedParent.scheduledTaskRunId)
            || persistedParent.graphDigest !== snapshot.graphDigest
            || persistedParent.snapshotVersion !== runGraphSnapshotVersion
            || fingerprintJsonValue(persistedParent.runGraphSnapshot) !== fingerprintJsonValue(snapshot)
          ) throw validationError("Child Loop snapshot does not match its parent Run");
          const target = snapshot.loopVersions.find((version) => (
            version.loopVersionId === input.loopVersionId
            && version.loopDefinitionId === bindingSnapshot.loopDefinitionId
            && version.scope === "task"
          ));
          if (!target) throw validationError("Child Loop version is outside the parent Run graph snapshot");
        }
      }
      const graph = parsePublishedLoopVersionGraph(loopVersion.graph);
      const startNodes = graph.nodes.filter((node) => node.type === "start");
      if (startNodes.length !== 1 || !startNodes[0]) {
        throw validationError("Published loop graph must contain exactly one Start node");
      }
      const startNode = startNodes[0];
      const startNodeRunId = buildNodeRunId(input.id, startNode.key, 1);

      if (input.supersedeTaskRuns) {
        const active = await tx.loopRun.findMany({ where: {
          taskId: input.taskId!, parentLoopRunId: null,
          status: { in: ["created", "pending", "running", "paused", "waiting", "waiting_approval"] },
        }, select: { id: true, status: true, version: true } });
        for (const prior of active) {
          const changed = await tx.loopRun.updateMany({ where: { id: prior.id, status: prior.status, version: prior.version },
            data: { status: "cancelled", stopReason: "superseded_by_restart", finishedAt: input.occurredAt, version: { increment: 1 } } });
          if (changed.count !== 1) throw staleLeaseError();
          await invalidateLoopRunAgentLeases({ tx, loopRunId: prior.id, reason: "cancel", now: input.occurredAt });
          await appendRuntimeEvents(tx, [runtimeEvent({ eventType: "loop.run.cancelled", aggregateType: "run", aggregateId: prior.id,
            aggregateVersion: prior.version + 1, sequence: prior.version + 1, correlationId: input.correlationId,
            actor: input.actor, occurredAt: input.occurredAt,
            payload: { reason: "superseded_by_restart", successorRunId: input.id, projectId: input.projectId } })]);
        }
      }

      await tx.triggerReceipt.create({
        data: {
          id: input.triggerReceiptId,
          bindingId: input.bindingId,
          triggerType: input.triggerType,
          sourceEventId: input.sourceEventId,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
          inputSnapshot: toPrismaJson(input.inputSnapshot),
          createdAt: input.occurredAt,
        },
      });
      await tx.loopRun.create({
        data: {
          id: input.id,
          projectId: input.projectId,
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
          engineKind: "graph_v1",
          loopVersionId: input.loopVersionId,
          bindingId: input.bindingId,
          triggerReceiptId: input.triggerReceiptId,
          ...(scheduledTaskRunId === undefined ? {} : { scheduledTaskRunId }),
          ...(parent === undefined ? {} : {
            parentLoopRunId: parent.loopRunId,
            parentNodeRunId: parent.nodeRunId,
            parentAttemptId: parent.attemptId,
          }),
          inputSnapshot: toPrismaJson(input.inputSnapshot),
          bindingSnapshot: toPrismaJson(input.bindingSnapshot),
          ...(input.executionSnapshot === undefined ? {} : { executionSnapshot: toPrismaJson(input.executionSnapshot) }),
          policySnapshot: toPrismaJson(input.policySnapshot),
          ...(input.grantSnapshot === undefined ? {} : { grantSnapshot: toPrismaJson(input.grantSnapshot) }),
          ...(runGraphSnapshot === undefined ? {} : {
            runGraphSnapshot: toPrismaJson(runGraphSnapshot),
            graphDigest: runGraphSnapshot.graphDigest,
            snapshotVersion: runGraphSnapshotVersion ?? 1,
          }),
          budgetSnapshot: toPrismaJson(budgetSnapshot),
          usageAggregate: { transitions: 0, repeats: 0, edgeTraversals: {} },
          status: "pending",
          transitionCount: 0,
          repeatCount: 0,
          projectionVersion: 1,
          version: 1,
          startedAt: input.occurredAt,
          ...(taskRunCreatedAt ? { createdAt: taskRunCreatedAt } : {}),
        },
      });
      await tx.loopNodeRun.create({
        data: {
          id: startNodeRunId,
          loopRunId: input.id,
          nodeKey: startNode.key,
          activationNo: 1,
          status: "ready",
          inputSnapshot: toPrismaJson(input.inputSnapshot),
          attemptCount: 0,
          version: 1,
          readyAt: input.occurredAt,
        },
      });
      await appendRuntimeEvents(tx, [
        runtimeEvent({
          eventType: "loop.run.created",
          aggregateType: "run",
          aggregateId: input.id,
          aggregateVersion: 1,
          sequence: 1,
          correlationId: input.correlationId,
          ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
          actor: input.actor,
          occurredAt: input.occurredAt,
          payload: { bindingId: input.bindingId, loopVersionId: input.loopVersionId, engineKind: "graph_v1" },
        }),
        runtimeEvent({
          eventType: "loop.node.ready",
          aggregateType: "loop_node",
          aggregateId: startNodeRunId,
          aggregateVersion: 1,
          sequence: 1,
          correlationId: input.correlationId,
          ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
          actor: input.actor,
          occurredAt: input.occurredAt,
          payload: { loopRunId: input.id, nodeKey: startNode.key, activationNo: 1 },
        }),
      ]);
      return { id: input.id, engineKind: "graph_v1" };
  }, { isolationLevel: "Serializable" });
  const recoverCommittedRun = async (): Promise<{ id: string; engineKind: "graph_v1" } | undefined> => {
    if (!dependencies.db.triggerReceipt) return undefined;
    const existing = await dependencies.db.triggerReceipt.findUnique({
      where: { bindingId_triggerType_sourceEventId: {
        bindingId: input.bindingId,
        triggerType: input.triggerType,
        sourceEventId: input.sourceEventId,
      } },
      include: { loopRun: { select: { id: true, engineKind: true } } },
    });
    return existing?.loopRun ? graphRunResult(existing.loopRun) : undefined;
  };

  try {
    return await createRun();
  } catch (error) {
    if (isUniqueConstraint(error)) {
      // The duplicate receipt is already committed, so its Run can be read back
      // directly without rerunning the command.
      const recovered = await recoverCommittedRun();
      if (recovered) return recovered;
      throw error;
    }
    if (!isSerializationConflict(error)) throw error;
    // MariaDB can instead report the losing side of the duplicate trigger as a
    // serializable deadlock (P2034). That abort may happen before the winner
    // commits, so a side read here would observe nothing; rerun the Serializable
    // command once, whose initial receipt lookup then recovers the winner.
    try {
      return await createRun();
    } catch (retryError) {
      if (!isUniqueConstraint(retryError) && !isSerializationConflict(retryError)) throw retryError;
      const recovered = await recoverCommittedRun();
      if (recovered) return recovered;
      throw retryError;
    }
  }
}

async function assertLoopContinuationFence(tx: RuntimeTx, input: CreateGraphLoopRunInput): Promise<void> {
  const fence = input.continuationFence!;
  const source = await tx.loopRun.findUnique({ where: { id: fence.loopRunId }, include: { nodeRuns: true } });
  const reject = (code: string): never => { throw Object.assign(new Error("自动续跑条件已变化，已停止创建后续运行。"), { code }); };
  if (!source || source.version !== fence.version || source.status !== "completed"
    || source.taskId !== input.taskId || source.projectId !== input.projectId
    || source.bindingId !== input.bindingId || source.loopVersionId !== input.loopVersionId
    || source.parentLoopRunId !== null) return reject("loop_continuation_source_changed");
  const plan = planLoopContinuation(source);
  if (plan.kind !== "continue" || plan.sourceNodeId !== fence.sourceNodeId) return reject("loop_continuation_source_changed");
  const nextInput = { ...recordValue(source.inputSnapshot), _loopContinuation: plan.marker };
  if (fingerprintJsonValue(nextInput) !== fingerprintJsonValue(input.inputSnapshot)) reject("loop_continuation_source_changed");
  for (const key of ["bindingSnapshot", "executionSnapshot", "policySnapshot", "grantSnapshot", "runGraphSnapshot", "budgetSnapshot"] as const) {
    if (fingerprintJsonValue(source[key] ?? null) !== fingerprintJsonValue(input[key] ?? null)) reject("loop_continuation_source_changed");
  }
  const task = await tx.task.findUnique({ where: { id: input.taskId! }, select: { id: true, projectId: true, statusCategory: true, archivedAt: true } });
  if (!task || task.projectId !== input.projectId || task.archivedAt
    || task.statusCategory === "completed" || task.statusCategory === "cancelled") reject("loop_continuation_task_closed");
  // An old completion event must not overtake a manual restart, even when the
  // newer Run has already finished. Serializable isolation protects this scan.
  const superseding = await tx.loopRun.findFirst({ where: {
    taskId: input.taskId!, parentLoopRunId: null, id: { not: source.id },
    OR: [
      { createdAt: { gte: source.createdAt } },
      { status: { in: ["pending", "running", "paused", "waiting", "waiting_approval"] } },
    ],
  }, select: { id: true } });
  if (superseding) reject("loop_continuation_superseded");
}

export interface ActivateLoopNodeInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  nodeKey: string;
  activationNo: number;
  inputSnapshot: unknown;
  executionTarget: "platform" | "local";
  /**
   * Persisted plane marker for targets whose machine executor sits behind the
   * company execution gateway. Execution still runs on the local plane, but the
   * NodeRun records the gateway so desktop Workers can never claim that lease.
   */
  persistedExecutionTarget?: "platform" | "local" | "execution_gateway";
  attemptId: string;
  agentRun?: {
    id: string;
    projectId?: string | null;
    agentProfileId: string;
    inputSnapshot: unknown;
    leaseGeneration?: number;
    lastEventSequence?: number;
  };
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export async function activateLoopNode(
  input: ActivateLoopNodeInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<{ nodeRunId: string; attemptId: string }> {
  assertExecutorAgentRunPair(input);
  const activation = await dependencies.db.$transaction(async (tx) => {
    const readyNode = await tx.loopNodeRun.findUnique({
      where: { id: input.nodeRunId },
      select: {
        id: true,
        loopRunId: true,
        nodeKey: true,
        activationNo: true,
        status: true,
        version: true,
        attemptCount: true,
        inputSnapshot: true,
      },
    });
    if (
      !readyNode
      || readyNode.loopRunId !== input.loopRunId
      || readyNode.nodeKey !== input.nodeKey
      || readyNode.activationNo !== input.activationNo
      || readyNode.status !== "ready"
      || readyNode.version !== input.nodeRunVersion
      || fingerprintJsonValue(readyNode.inputSnapshot) !== fingerprintJsonValue(input.inputSnapshot)
    ) throw staleLeaseError();

    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        projectId: true,
        engineKind: true,
        status: true,
        version: true,
        projectionVersion: true,
        loopVersionId: true,
        loopVersion: { select: { id: true, graph: true } },
      },
    });
    if (
      !run
      || run.engineKind !== "graph_v1"
      || !run.projectId
      || !run.loopVersionId
      || run.loopVersion?.id !== run.loopVersionId
      || (run.status !== "pending" && run.status !== "running")
    ) throw staleLeaseError();

    const graph = parsePublishedLoopVersionGraph(run.loopVersion.graph);
    const node = graph.nodes.find((candidate) => candidate.key === readyNode.nodeKey);
    if (!node || !nodeSupportsExecutionTarget(node, input.executionTarget)) {
      throw validationError("Activation execution target does not match the published node");
    }
    if (input.agentRun?.projectId && input.agentRun.projectId !== run.projectId) {
      throw validationError("Graph AgentRun project does not match its LoopRun");
    }

    const activationAttempts = await tx.loopNodeAttempt.findMany({
      where: { loopNodeRunId: readyNode.id },
      select: { status: true, error: true },
    });
    const subloopAttemptCount = activationAttempts.filter((candidate) => !(
      isRequirementInputPause(candidate)
      || (isPlainObject(candidate.error) && candidate.error.code === WORKER_ATTEMPT_ABANDONED_REASON)
    )).length;
    const attemptNo = readyNode.attemptCount + 1;
    const scheduledAttempt = await tx.loopNodeAttempt.findUnique({
      where: { loopNodeRunId_attempt: { loopNodeRunId: readyNode.id, attempt: attemptNo } },
      select: {
        id: true,
        attempt: true,
        executorType: true,
        status: true,
        agentRunId: true,
        inputFingerprint: true,
        version: true,
      },
    });
    const nodeRetryPolicy = recordValue(node).retryPolicy;
    const nodeMaxRetries = isPlainObject(nodeRetryPolicy) && typeof nodeRetryPolicy.maxRetries === "number"
      ? nodeRetryPolicy.maxRetries
      : undefined;
    const maxRetries = effectiveMaxRetries({
      ...(graph.retryPolicy?.maxRetries === undefined ? {} : { loopMaxRetries: graph.retryPolicy.maxRetries }),
      ...(nodeMaxRetries === undefined ? {} : { nodeMaxRetries }),
    });
    const activatedAttemptCount = subloopAttemptCount
      - (scheduledAttempt?.status === SCHEDULED_ATTEMPT_STATUS ? 1 : 0);
    if (activatedAttemptCount >= maxRetries + 1) {
      const failedNode = await tx.loopNodeRun.updateMany({
        where: {
          id: readyNode.id,
          loopRunId: readyNode.loopRunId,
          nodeKey: readyNode.nodeKey,
          activationNo: readyNode.activationNo,
          status: "ready",
          version: readyNode.version,
        },
        data: {
          status: "failed",
          selectedExecutionTarget: null,
          waitingReason: null,
          finishedAt: input.occurredAt,
          version: { increment: 1 },
        },
      });
      if (failedNode.count !== 1) throw staleLeaseError();
      const failedRun = await tx.loopRun.updateMany({
        where: {
          id: run.id,
          engineKind: "graph_v1",
          loopVersionId: run.loopVersionId,
          status: run.status,
          version: run.version,
          projectionVersion: run.projectionVersion,
        },
        data: {
          status: "failed",
          statusReason: SUBLOOP_ATTEMPT_LIMIT_REASON,
          stopReason: SUBLOOP_ATTEMPT_LIMIT_REASON,
          finishedAt: input.occurredAt,
          projectionVersion: { increment: 1 },
          version: { increment: 1 },
        },
      });
      if (failedRun.count !== 1) throw staleLeaseError();
      await appendRuntimeEvents(tx, [runtimeEvent({
        eventType: "loop.node.failed",
        aggregateType: "loop_node",
        aggregateId: readyNode.id,
        aggregateVersion: readyNode.version + 1,
        sequence: readyNode.version + 1,
        correlationId: input.correlationId,
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: {
          loopRunId: readyNode.loopRunId,
          nodeKey: readyNode.nodeKey,
          activationNo: readyNode.activationNo,
          reason: SUBLOOP_ATTEMPT_LIMIT_REASON,
        },
      })]);
      return null;
    }

    if (run.status === "pending") {
      const startedRun = await tx.loopRun.updateMany({
        where: {
          id: run.id,
          engineKind: "graph_v1",
          loopVersionId: run.loopVersionId,
          status: "pending",
          version: run.version,
          projectionVersion: run.projectionVersion,
        },
        data: { status: "running", projectionVersion: { increment: 1 }, version: { increment: 1 } },
      });
      if (startedRun.count !== 1) throw staleLeaseError();
    }

    if (scheduledAttempt && (
      scheduledAttempt.id !== input.attemptId
      || scheduledAttempt.attempt !== attemptNo
      || scheduledAttempt.executorType !== input.executionTarget
      || scheduledAttempt.status !== SCHEDULED_ATTEMPT_STATUS
      || scheduledAttempt.agentRunId !== null
      || scheduledAttempt.inputFingerprint !== fingerprintJsonValue(readyNode.inputSnapshot)
      || scheduledAttempt.version !== 1
    )) throw staleLeaseError();

    const activated = await tx.loopNodeRun.updateMany({
      where: {
        id: readyNode.id,
        loopRunId: readyNode.loopRunId,
        nodeKey: readyNode.nodeKey,
        activationNo: readyNode.activationNo,
        status: "ready",
        version: readyNode.version,
      },
      data: {
        status: "running",
        selectedExecutionTarget: input.persistedExecutionTarget ?? input.executionTarget,
        attemptCount: { increment: 1 },
        version: { increment: 1 },
        startedAt: input.occurredAt,
      },
    });
    if (activated.count !== 1) throw staleLeaseError();
    if (input.agentRun) {
      await createAgentRunRecord({
        agentRun: tx.agentRun,
        data: {
          id: input.agentRun.id,
          projectId: input.agentRun.projectId ?? run.projectId,
          taskId: null,
          loopRunId: input.loopRunId,
          loopNodeRunId: input.nodeRunId,
          attempt: attemptNo,
          agentProfileId: input.agentRun.agentProfileId,
          status: "queued",
          ...(input.agentRun.leaseGeneration === undefined ? {} : { leaseGeneration: input.agentRun.leaseGeneration }),
          ...(input.agentRun.lastEventSequence === undefined ? {} : { lastEventSequence: input.agentRun.lastEventSequence }),
          inputSnapshot: toPrismaJson(input.agentRun.inputSnapshot),
        },
      });
    }
    if (scheduledAttempt) {
      const activatedAttempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: scheduledAttempt.id,
          loopNodeRunId: input.nodeRunId,
          attempt: attemptNo,
          executorType: input.executionTarget,
          status: SCHEDULED_ATTEMPT_STATUS,
          agentRunId: null,
          version: scheduledAttempt.version,
        },
        data: {
          status: "running",
          ...(input.agentRun === undefined ? {} : { agentRunId: input.agentRun.id }),
          startedAt: input.occurredAt,
          version: { increment: 1 },
        },
      });
      if (activatedAttempt.count !== 1) throw staleLeaseError();
    } else {
      await tx.loopNodeAttempt.create({
        data: {
          id: input.attemptId,
          loopNodeRunId: input.nodeRunId,
          attempt: attemptNo,
          executorType: input.executionTarget,
          status: "running",
          ...(input.agentRun === undefined ? {} : { agentRunId: input.agentRun.id }),
          inputFingerprint: fingerprintJsonValue(readyNode.inputSnapshot),
          version: 1,
          startedAt: input.occurredAt,
        },
      });
    }
    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.activated",
      aggregateType: "loop_node",
      aggregateId: input.nodeRunId,
      aggregateVersion: readyNode.version + 1,
      sequence: readyNode.version + 1,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: readyNode.loopRunId,
        nodeKey: readyNode.nodeKey,
        activationNo: readyNode.activationNo,
        attemptNo,
        executionTarget: input.executionTarget,
      },
    })]);
    if (input.executionTarget === "platform") {
      await tx.outboxMessage.createMany({
        data: [{
          id: boundedPersistenceId("outbox", ["loop.platform.execute", input.attemptId]),
          topic: "loop.platform.execute",
          aggregateType: "loop_node",
          aggregateId: input.nodeRunId,
          payload: toPrismaJson({
            loopRunId: input.loopRunId,
            projectId: run.projectId,
            nodeRunId: input.nodeRunId,
            attemptId: input.attemptId,
            attemptNo,
            nodeKey: input.nodeKey,
            correlationId: input.correlationId,
          }),
          availableAt: input.occurredAt,
        }],
      });
    }
    return { nodeRunId: input.nodeRunId, attemptId: input.attemptId };
  });
  if (!activation) throw staleLeaseError();
  return activation;
}

/**
 * Stable code recorded when a gateway assignment stays unclaimed past its
 * lease window. The Attempt and AgentRun fail closed; the NodeRun is requeued
 * so the normal retry policy decides whether the Run may try again.
 */
export const GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE = "gateway_execution_claim_timeout";
/**
 * Stable code recorded once an assignment exhausted its claim-timeout budget.
 * At that point the NodeRun fails instead of returning to Ready, so the
 * scheduler cannot reactivate it forever.
 */
export const GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE = "gateway_execution_claim_timeout_exhausted";
/**
 * A gateway may only dispatch while it holds leadership, so a leader whose
 * heartbeat is older than this window is not a dispatch candidate.
 */
export const GATEWAY_EXECUTION_LEADER_HEARTBEAT_STALE_MS = 90_000;
/**
 * Default number of consecutive unclaimed-assignment timeouts tolerated before
 * the NodeRun fails closed. Mirrors the bounded technical-recovery precedent:
 * infrastructure retries are limited instead of unbounded.
 */
export const GATEWAY_EXECUTION_DEFAULT_MAX_CLAIM_TIMEOUTS = 3;
const GATEWAY_EXECUTION_DEFAULT_CLAIM_TIMEOUT_MS = 30 * 60_000;
const GATEWAY_EXECUTION_PERSISTED_TARGET = "execution_gateway" as const;

export interface GatewayExecutionTargetSnapshot {
  type: "execution_gateway";
  companyId: string | null;
  haGroupId: string | null;
  installationId: string | null;
}

/**
 * Reads the frozen `executionSnapshot.target` of a Run that executes on the
 * company execution gateway. Older Runs may only carry `{type}`; the HA group
 * is then resolved from the Project binding at readiness time.
 */
export function parseGatewayExecutionTarget(value: unknown): GatewayExecutionTargetSnapshot | null {
  const snapshot = isPlainObject(value) ? value : null;
  const target = snapshot && isPlainObject(snapshot.target) ? snapshot.target : null;
  if (target?.type !== GATEWAY_EXECUTION_PERSISTED_TARGET) return null;
  return {
    type: GATEWAY_EXECUTION_PERSISTED_TARGET,
    companyId: target.companyId === undefined
      ? null
      : gatewayBoundedText(target.companyId, "Gateway execution target company", 64),
    haGroupId: target.haGroupId === undefined
      ? null
      : gatewayHexId(target.haGroupId, "Gateway execution target HA group"),
    installationId: target.installationId === undefined
      ? null
      : gatewayBoundedText(target.installationId, "Gateway execution target installation", 191),
  };
}

/** Deterministic AgentRun identity for one gateway Attempt; never re-synthesized per retry. */
export function buildGatewayExecutionAgentRunId(nodeRunId: string, attemptNo: number): string {
  if (!Number.isInteger(attemptNo) || attemptNo < 1) throw validationError("Gateway execution attempt number is invalid");
  return boundedPersistenceId("agent_run", [nodeRunId, `attempt:${attemptNo}`], 96);
}

export interface GatewayExecutionReadinessInput {
  projectId: string;
  executionSnapshot: unknown;
  bindingSnapshot: unknown;
  now: Date;
}

export interface GatewayExecutionReadiness {
  ready: boolean;
  reason: LoopConfigurationWaitingReason | null;
  configurationVersion: string;
  evidence: LoopConfigurationReadinessEvidence;
  companyId: string;
  haGroupId: string;
  installationId: string | null;
}

/**
 * Derives gateway dispatch readiness from persisted facts only: the Project's
 * company scope, the bound HA group and a fresh leader of that group. It never
 * creates an Attempt lease; the caller either activates or parks the NodeRun.
 */
export async function readGatewayExecutionReadiness(
  input: GatewayExecutionReadinessInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<GatewayExecutionReadiness> {
  assertBoundedText(input.projectId, "Gateway execution projectId", 64);
  assertValidDate(input.now, "Gateway execution readiness time");
  const target = parseGatewayExecutionTarget(input.executionSnapshot);
  if (!target) throw validationError("Gateway execution target is missing");
  const binding = parseGatewayBindingSnapshot(input.bindingSnapshot);
  return dependencies.db.$transaction(async (tx) => {
    const project = await tx.project.findUnique({
      where: { id: input.projectId },
      select: { id: true, companyId: true, ownerType: true, ownerUserId: true },
    });
    if (!project) throw validationError("Gateway execution Project is unavailable");
    if (
      project.ownerType !== "company"
      || typeof project.companyId !== "string"
      || project.companyId.trim() === ""
      || project.ownerUserId
    ) {
      throw validationError("Gateway execution requires a company Project");
    }
    const companyId = project.companyId.trim();
    if (target.companyId !== null && target.companyId !== companyId) {
      throw validationError("Gateway execution target belongs to another company");
    }
    const companyDigest = gatewayCompanyDigest(companyId);
    let haGroupId = target.haGroupId;
    if (haGroupId === null) {
      const bindings = await tx.gatewayProjectBinding.findMany({
        where: {
          projectDigest: gatewayProjectDigest(input.projectId),
          companyDigest,
          status: "active",
        },
        take: 2,
      });
      if (bindings.length === 0) throw validationError("Gateway execution Project is not bound to a gateway");
      if (bindings.length > 1) throw validationError("Gateway execution Project has ambiguous gateway bindings");
      haGroupId = String(bindings[0]!.haGroupId);
    }
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } });
    const groupUsable = Boolean(group)
      && group!.companyDigest === companyDigest
      && !group!.archivedAt;
    const leader = groupUsable
      ? await tx.gatewayNode.findFirst({
          where: {
            companyDigest,
            haGroupId,
            role: "leader",
            status: "online",
            revokedAt: null,
            lastSeenAt: { gt: new Date(input.now.getTime() - GATEWAY_EXECUTION_LEADER_HEARTBEAT_STALE_MS) },
          },
          orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
          select: { id: true },
        })
      : null;
    const agentProfileId = binding.allowedAgentProfileIds[0] ?? null;
    const evidence: LoopConfigurationReadinessEvidence = {
      bindingId: binding.id,
      bindingVersion: binding.version,
      agentProfileId,
      provider: null,
      workerId: leader ? `gateway:${String(leader.id)}` : null,
      workerVersion: null,
      deviceId: null,
      runtimeProfileId: null,
      runtimeVersion: null,
      workspaceBindingId: null,
      workspaceConfigurationVersion: null,
      automationGrantId: null,
      automationGrantVersion: null,
    };
    const reason: LoopConfigurationWaitingReason | null = agentProfileId === null
      ? "profile_not_allowed"
      : leader === null
        ? "worker_offline"
        : null;
    return {
      ready: reason === null,
      reason,
      configurationVersion: gatewayReadinessConfigurationVersion(evidence),
      evidence,
      companyId,
      haGroupId,
      installationId: target.installationId,
    };
  });
}

export interface ActivateGatewayExecutionTargetInput {
  loopRunId: string;
  projectId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  nodeKey: string;
  activationNo: number;
  attemptCount: number;
  inputSnapshot: unknown;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export type ActivateGatewayExecutionTargetResult =
  | {
      status: "activated" | "already_activated";
      nodeRunId: string;
      attemptId: string;
      agentRunId: string;
      attemptNo: number;
      leaseGeneration: number;
    }
  | {
      status: "waiting_configuration";
      reason: LoopConfigurationWaitingReason;
      configurationVersion: string;
      evidence: LoopConfigurationReadinessEvidence;
      recipientUserId: string;
    };

/**
 * Activates one Ready graph node whose frozen execution target is the company
 * execution gateway. The write path reuses the standard activation CAS so an
 * offline gateway, a retried scheduler tick or an HA leader switch can never
 * create a second Attempt or AgentRun.
 */
export async function activateGatewayExecutionTarget(
  input: ActivateGatewayExecutionTargetInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<ActivateGatewayExecutionTargetResult> {
  assertBoundedText(input.loopRunId, "Gateway execution LoopRun id", 96);
  assertBoundedText(input.projectId, "Gateway execution projectId", 64);
  assertBoundedText(input.nodeRunId, "Gateway execution NodeRun id", 96);
  assertBoundedText(input.nodeKey, "Gateway execution nodeKey", 96);
  assertBoundedText(input.correlationId, "Gateway execution correlationId", 96);
  if (!Number.isInteger(input.nodeRunVersion) || input.nodeRunVersion < 1) {
    throw validationError("Gateway execution NodeRun version is invalid");
  }
  if (!Number.isInteger(input.activationNo) || input.activationNo < 1) {
    throw validationError("Gateway execution activation number is invalid");
  }
  if (!Number.isInteger(input.attemptCount) || input.attemptCount < 0) {
    throw validationError("Gateway execution attempt count is invalid");
  }
  assertValidDate(input.occurredAt, "Gateway execution activation time");

  const replay = await loadExistingGatewayActivation(dependencies, input);
  if (replay) return { status: "already_activated", nodeRunId: input.nodeRunId, ...replay };

  const run = await dependencies.db.$transaction(async (tx) => tx.loopRun.findUnique({
    where: { id: input.loopRunId },
    select: { projectId: true, executionSnapshot: true, bindingSnapshot: true },
  }));
  if (!run) throw validationError("Gateway execution LoopRun is unavailable");
  if (run.projectId !== input.projectId) throw validationError("Gateway execution LoopRun belongs to another Project");
  const binding = parseGatewayBindingSnapshot(run.bindingSnapshot);
  if (!binding.createdByUserId) throw validationError("Gateway execution binding creator is invalid");
  const readiness = await readGatewayExecutionReadiness({
    projectId: input.projectId,
    executionSnapshot: run.executionSnapshot,
    bindingSnapshot: run.bindingSnapshot,
    now: input.occurredAt,
  }, dependencies);
  if (!readiness.ready) {
    if (readiness.reason === null) throw validationError("Gateway execution readiness is inconsistent");
    return {
      status: "waiting_configuration",
      reason: readiness.reason,
      configurationVersion: readiness.configurationVersion,
      evidence: readiness.evidence,
      recipientUserId: binding.createdByUserId,
    };
  }
  const agentProfileId = readiness.evidence.agentProfileId;
  if (!agentProfileId) throw validationError("Gateway execution Agent Profile identity is missing");

  const attemptNo = input.attemptCount + 1;
  const attemptId = buildLoopNodeAttemptId(input.nodeRunId, attemptNo);
  const agentRunId = buildGatewayExecutionAgentRunId(input.nodeRunId, attemptNo);
  try {
    await activateLoopNode({
      loopRunId: input.loopRunId,
      nodeRunId: input.nodeRunId,
      nodeRunVersion: input.nodeRunVersion,
      nodeKey: input.nodeKey,
      activationNo: input.activationNo,
      inputSnapshot: input.inputSnapshot,
      executionTarget: "local",
      persistedExecutionTarget: GATEWAY_EXECUTION_PERSISTED_TARGET,
      attemptId,
      agentRun: {
        id: agentRunId,
        projectId: input.projectId,
        agentProfileId,
        inputSnapshot: input.inputSnapshot,
        // First lease is released explicitly so gateway claims start from a
        // known generation and event sequence instead of an implicit default.
        leaseGeneration: 0,
        lastEventSequence: 0,
      },
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      actor: input.actor,
    }, dependencies);
  } catch (error) {
    if (gatewayErrorCode(error) !== "stale_lease") throw error;
    const concurrent = await loadExistingGatewayActivation(dependencies, input);
    if (concurrent) return { status: "already_activated", nodeRunId: input.nodeRunId, ...concurrent };
    throw error;
  }
  return {
    status: "activated",
    nodeRunId: input.nodeRunId,
    attemptId,
    agentRunId,
    attemptNo,
    leaseGeneration: 0,
  };
}

export interface ExpireUnclaimedGatewayAssignmentsInput {
  now: Date;
  timeoutMs?: number;
  /**
   * Consecutive claim timeouts tolerated before the NodeRun fails closed.
   * Defaults to `GATEWAY_EXECUTION_DEFAULT_MAX_CLAIM_TIMEOUTS`.
   */
  maxClaimTimeouts?: number;
  limit?: number;
  correlationId?: string;
  actor?: OrchestrationActor;
}

/**
 * Fails closed on gateway assignments that were activated but never claimed by
 * a Worker within `timeoutMs`. Timeouts are bounded: while the budget lasts the
 * NodeRun returns to Ready with the plain timeout code, and on the last
 * tolerated timeout the NodeRun, Attempt and AgentRun all record the
 * `gateway_execution_claim_timeout_exhausted` code and the node never reactivates.
 */
export async function expireUnclaimedGatewayAssignments(
  input: ExpireUnclaimedGatewayAssignmentsInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<{ scanned: number; expired: number }> {
  assertValidDate(input.now, "Gateway claim timeout scan time");
  const timeoutMs = input.timeoutMs ?? GATEWAY_EXECUTION_DEFAULT_CLAIM_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw validationError("Gateway claim timeout is invalid");
  const maxClaimTimeouts = input.maxClaimTimeouts ?? GATEWAY_EXECUTION_DEFAULT_MAX_CLAIM_TIMEOUTS;
  if (!Number.isInteger(maxClaimTimeouts) || maxClaimTimeouts < 1 || maxClaimTimeouts > 100) {
    throw validationError("Gateway claim timeout budget is invalid");
  }
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw validationError("Gateway claim timeout limit is invalid");
  const cutoff = new Date(input.now.getTime() - timeoutMs);
  const actor = input.actor ?? { type: "system" as const, id: "gateway-claim-timeout" };
  return dependencies.db.$transaction(async (tx) => {
    const candidates = await tx.loopNodeRun.findMany({
      where: {
        status: "running",
        selectedExecutionTarget: GATEWAY_EXECUTION_PERSISTED_TARGET,
        startedAt: { lte: cutoff },
      },
      orderBy: [{ startedAt: "asc" }, { id: "asc" }],
      take: limit,
      select: {
        id: true,
        loopRunId: true,
        nodeKey: true,
        activationNo: true,
        version: true,
        startedAt: true,
      },
    });
    let expired = 0;
    for (const nodeRun of candidates) {
      const attempt = await tx.loopNodeAttempt.findFirst({
        where: { loopNodeRunId: nodeRun.id, status: "running", agentRunId: { not: null } },
        orderBy: [{ attempt: "desc" }],
        select: { id: true, attempt: true, agentRunId: true, version: true },
      });
      if (!attempt || typeof attempt.agentRunId !== "string" || attempt.agentRunId.trim() === "") continue;
      const agentRun = await tx.agentRun.findUnique({
        where: { id: attempt.agentRunId },
        select: { id: true, status: true, version: true, loopRunId: true, loopNodeRunId: true },
      });
      // A claimed or running lease belongs to Worker lease recovery, not here.
      if (!agentRun || agentRun.status !== "queued") continue;
      if (agentRun.loopRunId !== nodeRun.loopRunId || agentRun.loopNodeRunId !== nodeRun.id) continue;
      // Count the earlier bounded retries for this activation so the timeout
      // budget is enforced from persisted Attempts, not in-memory state.
      const priorAttempts = await tx.loopNodeAttempt.findMany({
        where: { loopNodeRunId: nodeRun.id, status: "failed" },
        select: { id: true, error: true },
      });
      const priorTimeouts = priorAttempts.filter((entry) => {
        const error = entry.error;
        return isPlainObject(error) && error.code === GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE;
      }).length;
      const claimTimeoutCount = priorTimeouts + 1;
      const exhausted = claimTimeoutCount >= maxClaimTimeouts;
      const code = exhausted
        ? GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE
        : GATEWAY_EXECUTION_CLAIM_TIMEOUT_CODE;
      const failedAgentRun = await tx.agentRun.updateMany({
        where: { id: agentRun.id, status: "queued", version: agentRun.version },
        data: {
          status: "failed",
          exitReason: code,
          finishedAt: input.now,
          version: { increment: 1 },
        },
      });
      if (failedAgentRun.count !== 1) continue;
      const failedAttempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: attempt.id,
          loopNodeRunId: nodeRun.id,
          agentRunId: attempt.agentRunId,
          status: "running",
          version: attempt.version,
        },
        data: {
          status: "failed",
          error: toPrismaJson({
            code,
            agentRunId: attempt.agentRunId,
            claimTimeoutCount,
          }),
          finishedAt: input.now,
          version: { increment: 1 },
        },
      });
      if (failedAttempt.count !== 1) throw staleLeaseError();
      const settledNode = await tx.loopNodeRun.updateMany({
        where: {
          id: nodeRun.id,
          loopRunId: nodeRun.loopRunId,
          status: "running",
          version: nodeRun.version,
        },
        data: exhausted
          ? {
              status: "failed",
              selectedExecutionTarget: null,
              waitingReason: null,
              structuredOutput: toPrismaJson({
                error: { code: GATEWAY_EXECUTION_CLAIM_TIMEOUT_EXHAUSTED_CODE },
              }),
              finishedAt: input.now,
              version: { increment: 1 },
            }
          : {
              status: "ready",
              selectedExecutionTarget: null,
              waitingReason: null,
              startedAt: null,
              readyAt: input.now,
              version: { increment: 1 },
            },
      });
      if (settledNode.count !== 1) throw staleLeaseError();
      if (exhausted) {
        // The Run cannot make progress without this node, so fail it closed
        // with the same stable code instead of leaving it silently running.
        await tx.loopRun.updateMany({
          where: {
            id: nodeRun.loopRunId,
            status: { in: ["pending", "running", "waiting", "waiting_approval", "paused"] },
          },
          data: {
            status: "failed",
            statusReason: code,
            finishedAt: input.now,
            version: { increment: 1 },
            projectionVersion: { increment: 1 },
          },
        });
      }
      await appendRuntimeEvents(tx, [runtimeEvent({
        eventType: exhausted ? "loop.node.failed" : "loop.node.ready",
        aggregateType: "loop_node",
        aggregateId: nodeRun.id,
        aggregateVersion: nodeRun.version + 1,
        sequence: nodeRun.version + 1,
        correlationId: input.correlationId ?? `loop:${nodeRun.loopRunId}`,
        actor,
        occurredAt: input.now,
        payload: {
          loopRunId: nodeRun.loopRunId,
          nodeKey: nodeRun.nodeKey,
          activationNo: nodeRun.activationNo,
          attemptNo: Number(attempt.attempt),
          agentRunId: attempt.agentRunId,
          reason: code,
          claimTimeoutCount,
          ...(exhausted ? { exhausted: true } : {}),
        },
      })]);
      expired += 1;
    }
    return { scanned: candidates.length, expired };
  });
}

async function loadExistingGatewayActivation(
  dependencies: { db: RuntimeDb },
  input: ActivateGatewayExecutionTargetInput,
): Promise<{ attemptId: string; agentRunId: string; attemptNo: number; leaseGeneration: number } | null> {
  return dependencies.db.$transaction(async (tx) => {
    const nodeRun = await tx.loopNodeRun.findUnique({
      where: { id: input.nodeRunId },
      select: { id: true, loopRunId: true, nodeKey: true, activationNo: true, status: true },
    });
    if (
      !nodeRun
      || nodeRun.loopRunId !== input.loopRunId
      || nodeRun.nodeKey !== input.nodeKey
      || nodeRun.activationNo !== input.activationNo
    ) throw staleLeaseError();
    if (nodeRun.status !== "running") return null;
    const attempt = await tx.loopNodeAttempt.findFirst({
      where: { loopNodeRunId: nodeRun.id, status: "running", agentRunId: { not: null } },
      orderBy: [{ attempt: "desc" }],
      select: { id: true, attempt: true, agentRunId: true },
    });
    if (!attempt || typeof attempt.agentRunId !== "string" || attempt.agentRunId.trim() === "") {
      throw staleLeaseError();
    }
    const agentRun = await tx.agentRun.findUnique({
      where: { id: attempt.agentRunId },
      select: { id: true, leaseGeneration: true },
    });
    if (!agentRun) throw staleLeaseError();
    return {
      attemptId: String(attempt.id),
      agentRunId: String(attempt.agentRunId),
      attemptNo: Number(attempt.attempt),
      leaseGeneration: Number(agentRun.leaseGeneration ?? 0),
    };
  });
}

function parseGatewayBindingSnapshot(value: unknown): {
  id: string;
  version: number;
  createdByUserId: string;
  allowedAgentProfileIds: string[];
} {
  if (!isPlainObject(value)) throw validationError("Gateway execution binding snapshot is invalid");
  const id = gatewayBoundedText(value.id, "Gateway execution binding id", 96);
  const version = Number(value.version);
  if (!Number.isInteger(version) || version < 1) throw validationError("Gateway execution binding version is invalid");
  const createdByUserId = typeof value.createdByUserId === "string" ? value.createdByUserId.trim() : "";
  if (createdByUserId.length > 64) throw validationError("Gateway execution binding creator is invalid");
  const allowedAgentProfileIds = Array.isArray(value.allowedAgentProfileIds)
    ? [...new Set(value.allowedAgentProfileIds.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
      ).map((entry) => entry.trim()))]
    : [];
  return { id, version, createdByUserId, allowedAgentProfileIds };
}

function gatewayBoundedText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.trim().length > maxLength) {
    throw validationError(`${name} is invalid`);
  }
  return value.trim();
}

function gatewayHexId(value: unknown, name: string): string {
  const text = gatewayBoundedText(value, name, 32);
  if (!/^[a-f0-9]{32}$/u.test(text)) throw validationError(`${name} is invalid`);
  return text;
}

function gatewayReadinessConfigurationVersion(evidence: LoopConfigurationReadinessEvidence): string {
  const digest = createHash("sha256").update(JSON.stringify([
    evidence.bindingId,
    evidence.bindingVersion,
    evidence.agentProfileId,
    evidence.provider,
    evidence.workerId,
    evidence.workerVersion,
    evidence.deviceId,
    evidence.runtimeProfileId,
    evidence.runtimeVersion,
    evidence.workspaceBindingId,
    evidence.workspaceConfigurationVersion,
    evidence.automationGrantId,
    evidence.automationGrantVersion,
    null,
    null,
    null,
    null,
  ])).digest("hex");
  return `configuration:${digest}`;
}

function gatewayErrorCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

export interface LoopConfigurationReadinessEvidence {
  bindingId: string;
  bindingVersion: number;
  agentProfileId: string | null;
  provider: string | null;
  workerId: string | null;
  workerVersion: number | null;
  deviceId: string | null;
  runtimeProfileId: string | null;
  runtimeVersion: number | null;
  workspaceBindingId: string | null;
  workspaceConfigurationVersion: number | null;
  automationGrantId: string | null;
  automationGrantVersion: number | null;
}

export interface WaitForLoopNodeConfigurationInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  projectId: string;
  recipientUserId: string;
  waitingReason: LoopConfigurationWaitingReason;
  configurationVersion: string;
  evidence: LoopConfigurationReadinessEvidence;
  /** A claimed Worker keeps its already-created Attempt while parked. */
  resumeStatus?: "ready" | "running";
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export type ConfigurationGateDependencies = {
  db: RuntimeDb;
  loadNodeRun?(input: { nodeRunId: string }): Promise<{
    id: string;
    loopRunId: string;
    nodeKey: string;
    activationNo: number;
    status: string;
    version: number;
    waitingReason: string | null;
    readinessEvidence: unknown;
  } | null>;
};

export async function waitForLoopNodeConfiguration(
  input: WaitForLoopNodeConfigurationInput,
  dependencies: ConfigurationGateDependencies = DEFAULTS,
): Promise<{ status: "waiting_configuration"; nodeRunVersion: number }> {
  validateConfigurationGateInput(input);
  const loadNodeRun = dependencies.loadNodeRun
    ?? ((lookup: { nodeRunId: string }) => prisma.loopNodeRun.findUnique({
      where: { id: lookup.nodeRunId },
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
    }));
  const nodeRun = await loadNodeRun({ nodeRunId: input.nodeRunId });
  if (
    !nodeRun
    || nodeRun.loopRunId !== input.loopRunId
    || nodeRun.version !== input.nodeRunVersion
  ) throw staleLeaseError();
  const refreshingWait = nodeRun.status === "waiting_configuration";
  const claimCanPark = nodeRun.status === "running";
  if (!refreshingWait && nodeRun.status !== "ready" && !claimCanPark) throw staleLeaseError();
  if (
    refreshingWait
    && nodeRun.waitingReason === input.waitingReason
    && storedConfigurationVersion(nodeRun.readinessEvidence) === input.configurationVersion
  ) {
    return { status: "waiting_configuration", nodeRunVersion: nodeRun.version };
  }

  return dependencies.db.$transaction(async (tx) => {
    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        projectId: true,
        engineKind: true,
        status: true,
        version: true,
        projectionVersion: true,
      },
    });
    if (
      !run
      || run.projectId !== input.projectId
      || run.engineKind !== "graph_v1"
      || (refreshingWait
        ? run.status !== "waiting"
        : claimCanPark
          ? run.status !== "running"
          : run.status !== "pending" && run.status !== "running")
    ) throw staleLeaseError();

    const nextNodeVersion = nodeRun.version + 1;
    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: nodeRun.id,
        loopRunId: nodeRun.loopRunId,
        activationNo: nodeRun.activationNo,
        status: refreshingWait ? "waiting_configuration" : claimCanPark ? "running" : "ready",
        version: nodeRun.version,
      },
      data: {
        status: "waiting_configuration",
        waitingReason: input.waitingReason,
        readinessEvidence: toPrismaJson({
          configurationVersion: input.configurationVersion,
          evidence: input.evidence,
          ...(claimCanPark ? { resumeStatus: "running" as const } : {}),
        }),
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();
    const updatedRun = await tx.loopRun.updateMany({
      where: {
        id: run.id,
        engineKind: "graph_v1",
        status: refreshingWait ? "waiting" : claimCanPark ? "running" : { in: ["pending", "running"] },
        version: run.version,
        projectionVersion: run.projectionVersion,
      },
      data: {
        status: "waiting",
        statusReason: input.waitingReason,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      },
    });
    if (updatedRun.count !== 1) throw staleLeaseError();

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.waiting_configuration",
      aggregateType: "loop_node",
      aggregateId: nodeRun.id,
      aggregateVersion: nextNodeVersion,
      sequence: nextNodeVersion,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        nodeKey: nodeRun.nodeKey,
        activationNo: nodeRun.activationNo,
        reason: input.waitingReason,
        configurationVersion: input.configurationVersion,
        evidence: input.evidence,
      },
    })]);
    await createLoopNotificationIntentInTransaction({
      projectId: input.projectId,
      loopRunId: input.loopRunId,
      loopNodeRunId: input.nodeRunId,
      recipientUserId: input.recipientUserId,
      eventType: "loop.configuration.required",
      title: "Loop 需要本地执行配置",
      description: configurationActionDescription(input.waitingReason),
      occurredAt: input.occurredAt,
      dedupeKey: `loop-configuration:${input.nodeRunId}:${input.waitingReason}:${input.configurationVersion}`,
      templateData: {
        reason: input.waitingReason,
        configurationVersion: input.configurationVersion,
        route: configurationActionRoute(input),
      },
    }, tx as unknown as Parameters<typeof createLoopNotificationIntentInTransaction>[1]);
    return { status: "waiting_configuration", nodeRunVersion: nextNodeVersion };
  });
}

export async function resumeLoopNodeAfterConfiguration(
  input: {
    loopRunId: string;
    nodeRunId: string;
    nodeRunVersion: number;
    targetStatus?: "ready" | "running";
    occurredAt: Date;
    correlationId: string;
    actor: OrchestrationActor;
  },
  dependencies: ConfigurationGateDependencies = DEFAULTS,
): Promise<{ status: "ready" | "running"; nodeRunVersion: number }> {
  validateConfigurationResumeInput(input);
  const loadNodeRun = dependencies.loadNodeRun
    ?? ((lookup: { nodeRunId: string }) => prisma.loopNodeRun.findUnique({
      where: { id: lookup.nodeRunId },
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
    }));
  const nodeRun = await loadNodeRun({ nodeRunId: input.nodeRunId });
  if (
    !nodeRun
    || nodeRun.loopRunId !== input.loopRunId
    || nodeRun.status !== "waiting_configuration"
    || nodeRun.version !== input.nodeRunVersion
  ) throw staleLeaseError();
  const targetStatus = input.targetStatus ?? storedResumeStatus(nodeRun.readinessEvidence) ?? "ready";

  return dependencies.db.$transaction(async (tx) => {
    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: { id: true, engineKind: true, status: true, version: true, projectionVersion: true },
    });
    if (!run || run.engineKind !== "graph_v1" || run.status !== "waiting") throw staleLeaseError();
    const nextNodeVersion = nodeRun.version + 1;
    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: nodeRun.id,
        loopRunId: nodeRun.loopRunId,
        activationNo: nodeRun.activationNo,
        status: "waiting_configuration",
        version: nodeRun.version,
      },
      data: {
        status: targetStatus,
        waitingReason: null,
        readinessEvidence: Prisma.JsonNull,
        ...(targetStatus === "ready" ? { readyAt: input.occurredAt } : {}),
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();
    const updatedRun = await tx.loopRun.updateMany({
      where: {
        id: run.id,
        engineKind: "graph_v1",
        status: "waiting",
        version: run.version,
        projectionVersion: run.projectionVersion,
      },
      data: {
        status: "running",
        statusReason: null,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      },
    });
    if (updatedRun.count !== 1) throw staleLeaseError();
    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.configuration_ready",
      aggregateType: "loop_node",
      aggregateId: nodeRun.id,
      aggregateVersion: nextNodeVersion,
      sequence: nextNodeVersion,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        nodeKey: nodeRun.nodeKey,
        activationNo: nodeRun.activationNo,
      },
    })]);
    return { status: targetStatus, nodeRunVersion: nextNodeVersion };
  });
}

function validateConfigurationGateInput(input: WaitForLoopNodeConfigurationInput): void {
  validateConfigurationResumeInput(input);
  if (!input.projectId.trim() || !input.recipientUserId.trim()) {
    throw validationError("Loop configuration wait target is invalid");
  }
  if (!input.configurationVersion.trim() || input.configurationVersion.length > 191) {
    throw validationError("Loop configuration version is invalid");
  }
}

function storedConfigurationVersion(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const version = (value as Record<string, unknown>).configurationVersion;
  return typeof version === "string" ? version : null;
}

function storedResumeStatus(value: unknown): "ready" | "running" | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const status = (value as Record<string, unknown>).resumeStatus;
  return status === "ready" || status === "running" ? status : null;
}

function validateConfigurationResumeInput(input: {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  occurredAt: Date;
  correlationId: string;
}): void {
  if (!input.loopRunId.trim() || !input.nodeRunId.trim() || !input.correlationId.trim()) {
    throw validationError("Loop configuration transition identity is invalid");
  }
  if (!Number.isInteger(input.nodeRunVersion) || input.nodeRunVersion <= 0) {
    throw validationError("Loop configuration NodeRun version is invalid");
  }
  if (!Number.isFinite(input.occurredAt.getTime())) {
    throw validationError("Loop configuration transition time is invalid");
  }
}

function configurationActionDescription(reason: LoopConfigurationWaitingReason): string {
  const descriptions: Record<LoopConfigurationWaitingReason, string> = {
    workspace_missing: "请为此项目配置本地目录后继续运行。",
    workspace_stale: "本地目录配置已变化，请重新验证后继续运行。",
    runtime_missing: "请配置可用的本地 Agent 运行时后继续运行。",
    runtime_unauthenticated: "本地 Agent 运行时尚未登录，请完成认证后继续运行。",
    provider_not_allowed: "当前 Provider 不在 Loop 绑定允许范围内。",
    profile_not_allowed: "当前 Agent Profile 不在 Loop 绑定允许范围内。",
    worker_offline: "本地 Agent 当前离线，请启动客户端并保持连接。",
    repository_credential_unverified: "项目仓库凭证尚未通过校验，请完成仓库配置校验后继续运行。",
    grant_missing: "当前自动化授权不覆盖此本地执行配置。",
    plugin_capability_missing: "当前 Worker 未安装此节点的精确插件版本，请同步插件能力后继续。",
    plugin_grant_missing: "当前项目没有此插件版本的授权，请由公司管理员完成授权后继续。",
    plugin_installation_unavailable: "此插件版本当前不可用，请重新安装或选择已启用的版本。",
    plugin_scan_pending: "插件安全扫描尚未通过，完成后会自动重新调度，无需重新安装。",
    worker_pool_not_allowed: "项目未授权当前 Worker Pool，请选择公司内健康且启用的资源。",
    worker_capability_mismatch: "Worker 能力与节点所需的精确插件版本不一致，请同步能力后继续。",
    resource_limit_exceeded: "运行资源或预算超过项目上限，请降低需求或调整授权后继续。",
    network_not_allowed: "运行所需的网络目标不在项目白名单内，请调整网络授权后继续。",
    data_boundary_violation: "运行所需的资产或凭证超出项目数据边界，请调整授权后继续。",
    resource_policy_invalid: "项目资源策略无效，请重新保存策略后继续。",
  };
  return descriptions[reason] ?? "请完成本地执行配置后继续运行。";
}

function configurationActionRoute(input: WaitForLoopNodeConfigurationInput): string {
  if (input.waitingReason === "workspace_missing" || input.waitingReason === "workspace_stale") {
    return `/projects/${input.projectId}`;
  }
  if (input.waitingReason === "repository_credential_unverified") {
    return `/projects/${input.projectId}/settings?tab=environment`;
  }
  if (input.waitingReason.startsWith("plugin_")) {
    return `/projects/${input.projectId}/settings?tab=plugins`;
  }
  if (
    input.waitingReason === "worker_pool_not_allowed"
    || input.waitingReason === "worker_capability_mismatch"
    || input.waitingReason === "resource_limit_exceeded"
    || input.waitingReason === "network_not_allowed"
    || input.waitingReason === "data_boundary_violation"
    || input.waitingReason === "resource_policy_invalid"
  ) {
    return `/projects/${input.projectId}/settings?tab=workers`;
  }
  return "/settings/agents";
}

export interface RecoverOrphanedGraphNodeInput {
  loopRunId: string;
  agentRunId: string;
  occurredAt: Date;
  correlationId: string;
  causationId?: string;
  actor: OrchestrationActor;
}

export async function recoverOrphanedGraphNode(
  input: RecoverOrphanedGraphNodeInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<{ recovered: boolean; nodeRunId: string | null }> {
  return dependencies.db.$transaction(async (tx) => {
    const agentRun = await tx.agentRun.findUnique({
      where: { id: input.agentRunId },
      select: {
        id: true,
        status: true,
        loopRunId: true,
        loopNodeRunId: true,
        exitReason: true,
        loopRun: {
          select: {
            engineKind: true,
            status: true,
            statusReason: true,
            version: true,
            projectionVersion: true,
            loopVersion: { select: { graph: true } },
          },
        },
      },
    });
    // A Run parked on a page interaction is `waiting` with a
    // `tui_page_interaction:<id>` reason. It has to be recoverable too: the
    // process that could still confirm the callback is gone, so the node must
    // go back to the scheduler instead of waiting for a dead Worker.
    const pageInteractionId = agentRun?.loopRun?.status === "waiting"
      && agentRun.loopRun.statusReason?.startsWith(TUI_PAGE_INTERACTION_WAITING_REASON_PREFIX) === true
      ? agentRun.loopRun.statusReason.slice(TUI_PAGE_INTERACTION_WAITING_REASON_PREFIX.length)
      : null;
    if (
      !agentRun
      || agentRun.status !== "orphaned"
      || agentRun.loopRunId !== input.loopRunId
      || !agentRun.loopNodeRunId
      || agentRun.loopRun?.engineKind !== "graph_v1"
      || (agentRun.loopRun.status !== "running" && pageInteractionId === null)
    ) {
      return { recovered: false, nodeRunId: agentRun?.loopNodeRunId ?? null };
    }

    const [attempt, nodeRun] = await Promise.all([
      tx.loopNodeAttempt.findUnique({
        where: { agentRunId: input.agentRunId },
        select: {
          id: true,
          loopNodeRunId: true,
          agentRunId: true,
          executorType: true,
          status: true,
          version: true,
        },
      }),
      tx.loopNodeRun.findUnique({
        where: { id: agentRun.loopNodeRunId },
        select: {
          id: true,
          loopRunId: true,
          nodeKey: true,
          activationNo: true,
          status: true,
          version: true,
        },
      }),
    ]);
    if (
      !attempt
      || attempt.loopNodeRunId !== agentRun.loopNodeRunId
      || attempt.agentRunId !== input.agentRunId
      || attempt.executorType !== "local"
      || !hasStatus(ACTIVE_ATTEMPT_STATUSES, attempt.status)
      || !nodeRun
      || nodeRun.loopRunId !== input.loopRunId
      || !hasStatus(ACTIVE_ATTEMPT_STATUSES, nodeRun.status)
    ) {
      return { recovered: false, nodeRunId: agentRun.loopNodeRunId };
    }

    // Technical abandonments do not consume the content-optimization rounds.
    // Only Attempts that actually produced a content outcome may exhaust the
    // stage retry limit; infrastructure reclamation has its own ceiling so a
    // permanently broken Worker can never retry forever.
    const attemptErrors = await tx.loopNodeAttempt.findMany({
      where: { loopNodeRunId: nodeRun.id },
      select: { status: true, error: true },
    });
    const technicalRecoveryCount = attemptErrors.filter((candidate) => (
      isPlainObject(candidate.error)
      && (
        candidate.error.code === WORKER_ATTEMPT_ABANDONED_REASON
        || candidate.error.code === "lease_expired"
      )
    )).length;
    const subloopAttemptCount = attemptErrors.length - technicalRecoveryCount
      - attemptErrors.filter((candidate) => isRequirementInputPause(candidate)).length;
    const recoveryGraph = agentRun.loopRun.loopVersion?.graph === undefined
      ? null
      : parsePublishedLoopVersionGraph(agentRun.loopRun.loopVersion.graph);
    const recoveryNode = recoveryGraph?.nodes.find((node) => node.key === nodeRun.nodeKey);
    const recoveryNodeRetryPolicy = recordValue(recoveryNode).retryPolicy;
    const recoveryNodeMaxRetries = isPlainObject(recoveryNodeRetryPolicy) && typeof recoveryNodeRetryPolicy.maxRetries === "number"
      ? recoveryNodeRetryPolicy.maxRetries
      : undefined;
    const recoveryMaxRetries = effectiveMaxRetries({
      ...(recoveryGraph?.retryPolicy?.maxRetries === undefined ? {} : { loopMaxRetries: recoveryGraph.retryPolicy.maxRetries }),
      ...(recoveryNodeMaxRetries === undefined ? {} : { nodeMaxRetries: recoveryNodeMaxRetries }),
    });
    const exhausted = subloopAttemptCount >= recoveryMaxRetries + 1
      || technicalRecoveryCount >= TECHNICAL_RECOVERY_LIMIT;

    const failedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: attempt.id,
        loopNodeRunId: nodeRun.id,
        agentRunId: input.agentRunId,
        executorType: "local",
        status: { in: [...ACTIVE_ATTEMPT_STATUSES] },
        version: attempt.version,
      },
      data: {
        status: "failed",
        error: toPrismaJson({ code: recoveryReason(agentRun.exitReason), agentRunId: input.agentRunId }),
        finishedAt: input.occurredAt,
        version: { increment: 1 },
      },
    });
    if (failedAttempt.count !== 1) throw staleLeaseError();

    const requeued = await tx.loopNodeRun.updateMany({
      where: {
        id: nodeRun.id,
        loopRunId: input.loopRunId,
        status: { in: [...ACTIVE_ATTEMPT_STATUSES] },
        version: nodeRun.version,
      },
      data: {
        status: exhausted ? "failed" : "ready",
        selectedExecutionTarget: null,
        waitingReason: exhausted ? null : "lease_recovery",
        ...(exhausted
          ? { finishedAt: input.occurredAt }
          : { readyAt: input.occurredAt, startedAt: null }),
        version: { increment: 1 },
      },
    });
    if (requeued.count !== 1) throw staleLeaseError();

    if (exhausted) {
      const failedRun = await tx.loopRun.updateMany({
        where: {
          id: input.loopRunId,
          engineKind: "graph_v1",
          status: { in: ["running", "waiting"] },
          version: agentRun.loopRun.version,
          projectionVersion: agentRun.loopRun.projectionVersion,
        },
        data: {
          status: "failed",
          statusReason: SUBLOOP_ATTEMPT_LIMIT_REASON,
          stopReason: SUBLOOP_ATTEMPT_LIMIT_REASON,
          finishedAt: input.occurredAt,
          projectionVersion: { increment: 1 },
          version: { increment: 1 },
        },
      });
      if (failedRun.count !== 1) throw staleLeaseError();
    } else if (pageInteractionId !== null) {
      // The Run was parked on the page interaction; the node is schedulable
      // again, so the Run has to leave `waiting` for the ready scan to pick it
      // up. Only the page-wait branch flips the Run: a plain running Run is
      // already in the only status the scheduler accepts.
      const resumedRun = await tx.loopRun.updateMany({
        where: {
          id: input.loopRunId,
          engineKind: "graph_v1",
          status: "waiting",
          version: agentRun.loopRun.version,
          projectionVersion: agentRun.loopRun.projectionVersion,
        },
        data: {
          status: "running",
          statusReason: null,
          version: { increment: 1 },
          projectionVersion: { increment: 1 },
        },
      });
      if (resumedRun.count !== 1) throw staleLeaseError();
    }

    if (pageInteractionId !== null) {
      // Nobody can confirm the page callback any more, and once the node run is
      // converged its waitingReason is gone: the interaction must reach a
      // terminal state on every recovery path, including an exhausted budget,
      // or the page keeps rendering a Worker that no longer exists and a later
      // human submission has nobody to deliver it to.
      await expireTuiPageInteractionTx(tx, {
        interactionId: pageInteractionId,
        reason: agentRun.exitReason === WORKER_PROCESS_REPLACED_REASON
          ? WORKER_PROCESS_REPLACED_REASON
          : "worker_process_gone",
        occurredAt: input.occurredAt,
      });
    }

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: exhausted ? "loop.node.failed" : "loop.node.ready",
      aggregateType: "loop_node",
      aggregateId: nodeRun.id,
      aggregateVersion: nodeRun.version + 1,
      sequence: nodeRun.version + 1,
      correlationId: input.correlationId,
      ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        nodeKey: nodeRun.nodeKey,
        activationNo: nodeRun.activationNo,
        reason: exhausted ? SUBLOOP_ATTEMPT_LIMIT_REASON : "lease_recovery",
        agentRunId: input.agentRunId,
        ...(pageInteractionId === null ? {} : { interactionId: pageInteractionId }),
      },
    })]);
    return { recovered: true, nodeRunId: nodeRun.id };
  });
}

export interface ExpireTuiPageInteractionInput {
  interactionId: string;
  /**
   * Why the page interaction can no longer be answered: the Worker process was
   * replaced by a new generation, or it is gone entirely.
   */
  reason: "worker_process_replaced" | "worker_process_gone";
  occurredAt: Date;
}

export interface ExpireTuiPageInteractionResult {
  expired: boolean;
  loopRunId: string | null;
  loopNodeRunId: string | null;
}

/**
 * Moves one Worker-hosted page interaction to its terminal `expired` state.
 *
 * Only the interaction is converged here; the owning Run, node and Attempt are
 * requeued by `recoverOrphanedGraphNode`, so the run-level state machine has a
 * single authority instead of two that can drift. The call is idempotent: a
 * second convergence of the same interaction reports `expired: false` and does
 * not re-emit the expiry event.
 */
export async function expireTuiPageInteraction(
  input: ExpireTuiPageInteractionInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<ExpireTuiPageInteractionResult> {
  assertBoundedText(input.interactionId, "TUI page interaction id", 96);
  assertValidDate(input.occurredAt, "TUI page interaction expiry time");
  return dependencies.db.$transaction(
    (tx) => expireTuiPageInteractionTx(tx, input),
    { isolationLevel: "Serializable" },
  );
}

async function expireTuiPageInteractionTx(
  tx: RuntimeTx,
  input: ExpireTuiPageInteractionInput,
): Promise<ExpireTuiPageInteractionResult> {
  const interaction = await tx.workflowInteraction.findUnique({
    where: { id: input.interactionId },
    select: {
      id: true,
      kind: true,
      status: true,
      version: true,
      attemptKey: true,
      loopRunId: true,
      loopNodeRunId: true,
      policySnapshot: true,
    },
  });
  if (!interaction || interaction.kind !== "tui_page_interaction") {
    return {
      expired: false,
      loopRunId: interaction?.loopRunId ?? null,
      loopNodeRunId: interaction?.loopNodeRunId ?? null,
    };
  }
  if (interaction.status !== "open") {
    return {
      expired: false,
      loopRunId: interaction.loopRunId,
      loopNodeRunId: interaction.loopNodeRunId,
    };
  }

  const policy = recordValue(interaction.policySnapshot);
  const { submissionPayload: pendingSubmissionPayload, ...policyWithoutPayload } = policy;
  const pendingSubmissionId = typeof policy.submissionId === "string" && policy.submissionId.length > 0
    ? policy.submissionId
    : null;
  const pendingPayload = recordValue(pendingSubmissionPayload);
  // 人已经提交、只是 TUI 还没来得及确认的答案必须交接给下一个 Attempt，而不是
  // 随风消失：交互走 submitted 终态并留下一份一次性 handoff 记录。
  const handedOff = policy.submissionStatus === "pending_delivery"
    && pendingSubmissionId !== null
    && pendingSubmissionPayload !== undefined;
  const nextPolicy: JsonRecord = handedOff
    ? {
        ...policyWithoutPayload,
        submissionStatus: "submitted",
        acknowledgedBy: "recovery",
        acknowledgedAt: input.occurredAt.toISOString(),
        resumedHandoff: {
          submissionId: pendingSubmissionId,
          answers: recordValue(pendingPayload.answers),
          body: typeof pendingPayload.body === "string" ? pendingPayload.body : "",
          submittedAt: typeof policy.submittedAt === "string"
            ? policy.submittedAt
            : input.occurredAt.toISOString(),
          supersededAttemptKey: interaction.attemptKey,
          consumedByAttemptKey: null,
        },
      }
    : {
        ...policyWithoutPayload,
        expiryReason: input.reason,
        expiredAt: input.occurredAt.toISOString(),
      };

  const expired = await tx.workflowInteraction.updateMany({
    where: {
      id: input.interactionId,
      kind: "tui_page_interaction",
      loopNodeRunId: interaction.loopNodeRunId,
      status: "open",
      version: interaction.version,
    },
    data: {
      status: handedOff ? "submitted" : "expired",
      closedAt: input.occurredAt,
      policySnapshot: toPrismaJson(nextPolicy),
    },
  });
  if (expired.count !== 1) throw staleLeaseError();

  const nodeRun = await tx.loopNodeRun.findUnique({
    where: { id: interaction.loopNodeRunId },
    select: { id: true, loopRunId: true, version: true },
  });
  if (!nodeRun || nodeRun.loopRunId !== interaction.loopRunId) throw staleLeaseError();

  await appendRuntimeEvents(tx, [runtimeEvent({
    eventType: "loop.node.tui_page_interaction.expired",
    aggregateType: "loop_node",
    aggregateId: nodeRun.id,
    aggregateVersion: nodeRun.version + 1,
    sequence: nodeRun.version + 1,
    correlationId: `loop:${interaction.loopRunId}`,
    // Namespaced by the interaction so a repeated convergence cannot collide
    // on the global (commandId, eventType) idempotency key.
    commandId: `tui-page-expire:${input.interactionId}`,
    actor: { type: "system", id: "loop-recovery" },
    occurredAt: input.occurredAt,
    payload: {
      loopRunId: interaction.loopRunId,
      interactionId: input.interactionId,
      reason: input.reason,
      outcome: handedOff ? "handed_off" : "expired",
    },
  })]);

  return {
    expired: true,
    loopRunId: interaction.loopRunId,
    loopNodeRunId: interaction.loopNodeRunId,
  };
}

export interface SupersedeWorkerProcessRunsInput {
  workerPoolId: string;
  instanceId: string;
  /** Generation that served the work which is now owned by nobody. */
  previousProcessEpoch: string;
  occurredAt: Date;
}

/**
 * Converges the in-flight work of a replaced Worker process generation.
 *
 * Triggered when the same instance re-registers under a new `processEpoch`:
 * waiting page interactions are expired immediately (so the browser stops
 * showing a page nobody serves) and every in-flight run is orphaned with a
 * `run.recover` outbox message, whether or not its lease already expired.
 */
export async function supersedeWorkerProcessRuns(
  input: SupersedeWorkerProcessRunsInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<{ superseded: number }> {
  assertBoundedText(input.workerPoolId, "Worker pool id", 64);
  assertBoundedText(input.instanceId, "Worker instance id", 128);
  assertBoundedText(input.previousProcessEpoch, "Previous Worker process generation", 64);
  assertValidDate(input.occurredAt, "Worker process supersession time");

  return dependencies.db.$transaction(async (tx) => {
    const session = await tx.workerPoolSession.findUnique({
      where: {
        workerPoolId_instanceId: {
          workerPoolId: input.workerPoolId,
          instanceId: input.instanceId,
        },
      },
      select: { id: true, processEpoch: true },
    });
    if (
      !session
      || session.processEpoch === null
      || session.processEpoch === input.previousProcessEpoch
    ) {
      return { superseded: 0 };
    }

    const runs = await tx.agentRun.findMany({
      where: {
        linuxWorkerPoolSessionId: session.id,
        workerProcessEpoch: input.previousProcessEpoch,
        status: { in: [...WORKER_LEASE_ACTIVE_STATUSES] },
      },
      select: { id: true, loopRunId: true, loopNodeRunId: true, status: true },
      orderBy: { id: "asc" },
    });

    let superseded = 0;
    for (const run of runs) {
      if (run.status === "waiting_tui_interaction" && run.loopNodeRunId !== null) {
        const nodeRun = await tx.loopNodeRun.findUnique({
          where: { id: run.loopNodeRunId },
          select: { id: true, waitingReason: true },
        });
        const interactionId = parseTuiPageInteractionId(nodeRun?.waitingReason);
        if (interactionId !== null) {
          await expireTuiPageInteractionTx(tx, {
            interactionId,
            reason: WORKER_PROCESS_REPLACED_REASON,
            occurredAt: input.occurredAt,
          });
        }
      }

      const orphaned = await tx.agentRun.updateMany({
        where: {
          id: run.id,
          linuxWorkerPoolSessionId: session.id,
          workerProcessEpoch: input.previousProcessEpoch,
          status: { in: [...WORKER_LEASE_ACTIVE_STATUSES] },
        },
        data: {
          status: "orphaned",
          finishedAt: input.occurredAt,
          exitReason: WORKER_PROCESS_REPLACED_REASON,
          version: { increment: 1 },
        },
      });
      if (orphaned.count !== 1) continue;
      if (run.loopRunId !== null) {
        await tx.outboxMessage.upsert({
          where: { id: `recover:${run.id}` },
          create: {
            id: `recover:${run.id}`,
            topic: "run.recover",
            aggregateType: "loop",
            aggregateId: run.loopRunId,
            payload: { loopRunId: run.loopRunId, runId: run.id, reason: "orphaned" },
            availableAt: input.occurredAt,
          },
          update: {},
        });
      }
      superseded += 1;
    }

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "worker.process.superseded",
      aggregateType: "worker_pool_session",
      aggregateId: session.id,
      aggregateVersion: 1,
      sequence: 1,
      correlationId: `worker-session:${session.id}`,
      // Namespaced by the replaced generation so one process restart is
      // recorded once, even if the registration is retried.
      commandId: `worker-process-superseded:${session.id}:${input.previousProcessEpoch}`,
      actor: { type: "system", id: "worker-process-supersession" },
      occurredAt: input.occurredAt,
      payload: {
        sessionId: session.id,
        workerPoolId: input.workerPoolId,
        instanceId: input.instanceId,
        previousProcessEpoch: input.previousProcessEpoch,
        processEpoch: session.processEpoch,
        supersededRunCount: superseded,
      },
    })]);

    return { superseded };
  }, { isolationLevel: "Serializable" });
}

export interface CompleteLoopNodeInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  attemptId: string;
  attemptNo: number;
  attemptVersion: number;
  agentRunId?: string;
  workerId?: string;
  linuxWorkerPoolSessionId?: string;
  leaseGeneration?: number;
  commandId?: string;
  claimToken?: string;
  result: LoopNodeResult;
  gateDecision?: unknown;
  routeDecision?: unknown;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export interface ResumeWaitingLoopNodeInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  attemptId: string;
  attemptNo: number;
  attemptVersion: number;
  commandId: string;
  waitingReason: "timer" | "callback" | "child_loop";
  callbackId?: string;
  secretHash?: string;
  childLoopRunId?: string;
  result: LoopNodeResult;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

type WaitingResume = Pick<ResumeWaitingLoopNodeInput,
  "commandId" | "waitingReason" | "callbackId" | "secretHash" | "childLoopRunId"
>;

type InternalCompleteLoopNodeInput = CompleteLoopNodeInput & { waitingResume?: WaitingResume };

export interface ClaimPlatformLoopAttemptInput {
  loopRunId: string;
  projectId: string;
  nodeRunId: string;
  attemptId: string;
  attemptNo: number;
  nodeKey: string;
  claimToken: string;
  now: Date;
  claimExpiresAt: Date;
}

export interface PlatformLoopAttemptLease {
  loopRunId: string;
  projectId: string;
  taskId?: string | null;
  actorUserId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  attemptId: string;
  attemptNo: number;
  attemptVersion: number;
  claimToken: string;
  node: LoopNodeDefinition;
  inputSnapshot: unknown;
}

export async function claimPlatformLoopAttempt(
  input: ClaimPlatformLoopAttemptInput,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<PlatformLoopAttemptLease | null> {
  for (const [name, value, maxLength] of [
    ["LoopRun id", input.loopRunId, 96],
    ["Project id", input.projectId, 64],
    ["NodeRun id", input.nodeRunId, 96],
    ["Attempt id", input.attemptId, 128],
    ["Node key", input.nodeKey, 96],
    ["Claim token", input.claimToken, 128],
  ] as const) assertBoundedText(value, name, maxLength);
  if (!Number.isInteger(input.attemptNo) || input.attemptNo <= 0) {
    throw validationError("Attempt number must be a positive integer");
  }
  assertValidDate(input.now, "Platform claim time");
  assertValidDate(input.claimExpiresAt, "Platform claim expiry");
  if (input.claimExpiresAt <= input.now) throw validationError("Platform claim expiry must be in the future");

  return dependencies.db.$transaction(async (tx) => {
    const attempt = await tx.loopNodeAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true,
        loopNodeRunId: true,
        attempt: true,
        executorType: true,
        status: true,
        agentRunId: true,
        claimToken: true,
        claimExpiresAt: true,
        version: true,
        loopNodeRun: {
          select: {
            id: true,
            loopRunId: true,
            nodeKey: true,
            version: true,
            status: true,
            inputSnapshot: true,
            loopRun: {
              select: {
                id: true,
                projectId: true,
                taskId: true,
                engineKind: true,
                status: true,
                binding: { select: { createdByUserId: true } },
                loopVersion: { select: { graph: true } },
              },
            },
          },
        },
      },
    });
    if (
      !attempt
      || attempt.loopNodeRunId !== input.nodeRunId
      || attempt.attempt !== input.attemptNo
      || attempt.executorType !== "platform"
      || attempt.agentRunId !== null
      || attempt.loopNodeRun.loopRunId !== input.loopRunId
      || attempt.loopNodeRun.nodeKey !== input.nodeKey
      || attempt.loopNodeRun.loopRun.id !== input.loopRunId
      || attempt.loopNodeRun.loopRun.projectId !== input.projectId
      || attempt.loopNodeRun.loopRun.engineKind !== "graph_v1"
    ) throw staleLeaseError();
    if (attempt.status !== "running") return null;
    if (
      attempt.loopNodeRun.status !== "running"
      || attempt.loopNodeRun.loopRun.status !== "running"
      || !attempt.loopNodeRun.loopRun.binding
      || !attempt.loopNodeRun.loopRun.loopVersion
    ) throw staleLeaseError();

    const graph = parsePublishedLoopVersionGraph(attempt.loopNodeRun.loopRun.loopVersion.graph);
    const node = graph.nodes.find((candidate) => candidate.key === input.nodeKey);
    if (!node || !nodeSupportsExecutionTarget(node, "platform")) {
      throw validationError("Platform attempt does not match its published node");
    }
    const claimed = await tx.loopNodeAttempt.updateMany({
      where: {
        id: input.attemptId,
        loopNodeRunId: input.nodeRunId,
        attempt: input.attemptNo,
        executorType: "platform",
        status: "running",
        agentRunId: null,
        version: attempt.version,
        OR: [{ claimToken: null }, { claimExpiresAt: { lte: input.now } }],
      },
      data: {
        claimToken: input.claimToken,
        claimExpiresAt: input.claimExpiresAt,
        version: { increment: 1 },
      },
    });
    if (claimed.count !== 1) throw staleLeaseError();

    return {
      loopRunId: input.loopRunId,
      projectId: input.projectId,
      taskId: attempt.loopNodeRun.loopRun.taskId,
      actorUserId: attempt.loopNodeRun.loopRun.binding.createdByUserId,
      nodeRunId: input.nodeRunId,
      nodeRunVersion: attempt.loopNodeRun.version,
      attemptId: input.attemptId,
      attemptNo: input.attemptNo,
      attemptVersion: attempt.version + 1,
      claimToken: input.claimToken,
      node,
      inputSnapshot: attempt.loopNodeRun.inputSnapshot,
    };
  });
}

interface WaitPlatformLoopAttemptBaseInput {
  loopRunId: string;
  nodeRunId: string;
  nodeRunVersion: number;
  attemptId: string;
  attemptNo: number;
  attemptVersion: number;
  claimToken: string;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export type WaitPlatformLoopAttemptInput = WaitPlatformLoopAttemptBaseInput & (
  | { waitingReason: "timer"; wakeAt: Date }
  | { waitingReason: "callback"; callbackId: string; secretHash: string }
  | { waitingReason: "child_loop"; childLoopRunId: string }
);

export async function waitPlatformLoopAttempt(
  input: WaitPlatformLoopAttemptInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<void> {
  assertValidDate(input.occurredAt, "Platform wait occurredAt");
  if (input.waitingReason === "timer") {
    assertValidDate(input.wakeAt, "Platform wait wakeAt");
    if (input.wakeAt <= input.occurredAt) throw validationError("Platform wait wakeAt must be in the future");
  } else if (input.waitingReason === "callback") {
    assertBoundedText(input.callbackId, "Platform wait callback id", 128);
    if (!/^[a-f0-9]{64}$/u.test(input.secretHash)) throw validationError("Platform wait secret hash is invalid");
  } else {
    assertBoundedText(input.childLoopRunId, "Child LoopRun id", 96);
  }
  assertBoundedText(input.claimToken, "Platform wait claim token", 128);
  await dependencies.db.$transaction(async (tx) => {
    const serverNow = dependencies.now?.() ?? new Date();
    const attempt = await tx.loopNodeAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true,
        loopNodeRunId: true,
        attempt: true,
        executorType: true,
        status: true,
        agentRunId: true,
        claimToken: true,
        claimExpiresAt: true,
        version: true,
        loopNodeRun: {
          select: {
            loopRunId: true,
            nodeKey: true,
            version: true,
            status: true,
          },
        },
      },
    });
    if (
      !attempt
      || attempt.loopNodeRunId !== input.nodeRunId
      || attempt.loopNodeRun.loopRunId !== input.loopRunId
      || attempt.loopNodeRun.version !== input.nodeRunVersion
      || attempt.loopNodeRun.status !== "running"
      || attempt.attempt !== input.attemptNo
      || attempt.version !== input.attemptVersion
      || attempt.executorType !== "platform"
      || attempt.agentRunId !== null
      || attempt.status !== "running"
      || attempt.claimToken !== input.claimToken
      || !attempt.claimExpiresAt
      || attempt.claimExpiresAt <= serverNow
    ) throw staleLeaseError();

    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        engineKind: true,
        status: true,
        version: true,
        projectionVersion: true,
      },
    });
    if (!run || run.engineKind !== "graph_v1" || run.status !== "running") throw staleLeaseError();

    const checkpoint = input.waitingReason === "timer"
      ? { waitingReason: "timer", wakeAt: input.wakeAt.toISOString() }
      : input.waitingReason === "callback"
        ? { waitingReason: "callback", callbackId: input.callbackId, secretHash: input.secretHash }
        : { waitingReason: "child_loop", childLoopRunId: input.childLoopRunId };
    const updatedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: input.attemptId,
        loopNodeRunId: input.nodeRunId,
        attempt: input.attemptNo,
        executorType: "platform",
        agentRunId: null,
        status: "running",
        version: input.attemptVersion,
        claimToken: input.claimToken,
        claimExpiresAt: { gt: serverNow },
      },
      data: {
        status: "waiting",
        checkpoint: toPrismaJson(checkpoint),
        claimToken: null,
        claimExpiresAt: null,
        version: { increment: 1 },
      },
    });
    if (updatedAttempt.count !== 1) throw staleLeaseError();
    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: input.nodeRunId,
        loopRunId: input.loopRunId,
        version: input.nodeRunVersion,
        status: "running",
      },
      data: {
        status: "waiting_input",
        waitingReason: input.waitingReason,
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();
    const updatedRun = await tx.loopRun.updateMany({
      where: {
        id: run.id,
        engineKind: "graph_v1",
        status: "running",
        version: run.version,
        projectionVersion: run.projectionVersion,
      },
      data: {
        status: "waiting",
        projectionVersion: { increment: 1 },
        version: { increment: 1 },
      },
    });
    if (updatedRun.count !== 1) throw staleLeaseError();

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.waiting",
      aggregateType: "loop_node",
      aggregateId: input.nodeRunId,
      aggregateVersion: input.nodeRunVersion + 1,
      sequence: input.nodeRunVersion + 1,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: input.loopRunId,
        attemptId: input.attemptId,
        waitingReason: input.waitingReason,
        ...(input.waitingReason === "timer"
          ? { wakeAt: input.wakeAt.toISOString() }
          : input.waitingReason === "callback"
            ? { callbackId: input.callbackId }
            : { childLoopRunId: input.childLoopRunId }),
      },
    })]);
  });
}

type DerivedNodeTransition =
  | { status: "routed"; edge: LoopEdgeDefinition | null; targetNodeKey: string; counters: TransitionCounters; targetActivationNo: number }
  | { status: "exhausted"; edge: LoopEdgeDefinition | null; targetNodeKey: string; reason: TransitionExhaustionReason }
  | { status: "completed" };

type CalculatedNodeTransition =
  | { status: "routed"; edge: LoopEdgeDefinition | null; targetNodeKey: string; counters: TransitionCounters }
  | { status: "exhausted"; edge: LoopEdgeDefinition | null; targetNodeKey: string; reason: TransitionExhaustionReason }
  | { status: "completed" };

export async function completeLoopNode(
  input: CompleteLoopNodeInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<void | { completed: boolean; duplicate: boolean }> {
  if (input.commandId !== undefined) {
    assertBoundedText(input.commandId, "Local result command id", 128);
  }
  const completed = await completeLoopNodeInternal(input, dependencies);
  return input.commandId === undefined
    ? undefined
    : { completed, duplicate: !completed };
}

export async function resumeWaitingLoopNode(
  input: ResumeWaitingLoopNodeInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<{ completed: boolean; duplicate: boolean }> {
  assertBoundedText(input.commandId, "Wait resume command id", 128);
  if (input.waitingReason === "callback") {
    assertBoundedText(input.callbackId ?? "", "Wait callback id", 128);
    if (!input.secretHash || !/^[a-f0-9]{64}$/u.test(input.secretHash)) {
      throw validationError("Wait callback secret hash is invalid");
    }
    if (input.childLoopRunId !== undefined) throw validationError("Callback resume cannot include a child LoopRun id");
  } else if (input.waitingReason === "child_loop") {
    assertBoundedText(input.childLoopRunId ?? "", "Wait child LoopRun id", 96);
    if (input.callbackId !== undefined || input.secretHash !== undefined) {
      throw validationError("Child Loop resume cannot include callback credentials");
    }
  } else if (
    input.callbackId !== undefined
    || input.secretHash !== undefined
    || input.childLoopRunId !== undefined
  ) {
    throw validationError("Timer resume cannot include callback credentials");
  }
  const completed = await completeLoopNodeInternal({
    loopRunId: input.loopRunId,
    nodeRunId: input.nodeRunId,
    nodeRunVersion: input.nodeRunVersion,
    attemptId: input.attemptId,
    attemptNo: input.attemptNo,
    attemptVersion: input.attemptVersion,
    result: input.result,
    occurredAt: input.occurredAt,
    correlationId: input.correlationId,
    actor: input.actor,
    waitingResume: {
      commandId: input.commandId,
      waitingReason: input.waitingReason,
      ...(input.callbackId === undefined ? {} : { callbackId: input.callbackId }),
      ...(input.secretHash === undefined ? {} : { secretHash: input.secretHash }),
      ...(input.childLoopRunId === undefined ? {} : { childLoopRunId: input.childLoopRunId }),
    },
  }, dependencies);
  return { completed, duplicate: !completed };
}

export interface OpenTuiPageInteractionInput {
  agentRunId: string;
  poolSessionId: string;
  commandId: string;
  interactionId: string;
  occurredAt: Date;
}

export interface AcknowledgeTuiPageInteractionCallbackInput {
  interactionId: string;
  submissionId: string;
  agentRunId: string;
  leaseGeneration: number;
  occurredAt: Date;
}

/**
 * Moves one live Worker attempt into the normal page-interaction wait without
 * fencing it. The Attempt, AgentRun lease, and Worker capacity all stay alive;
 * only the scheduling projection changes until the original TUI acknowledges
 * the human submission.
 */
export async function openTuiPageInteraction(
  input: OpenTuiPageInteractionInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<{ status: "waiting_tui_interaction"; loopRunId: string; loopNodeRunId: string }> {
  assertBoundedText(input.agentRunId, "TUI page AgentRun id", 96);
  assertBoundedText(input.poolSessionId, "TUI page pool session id", 32);
  assertBoundedText(input.commandId, "TUI page command id", 128);
  assertBoundedText(input.interactionId, "TUI page interaction id", 96);
  assertValidDate(input.occurredAt, "TUI page interaction time");

  return dependencies.db.$transaction(async (tx) => {
    const agentRun = await tx.agentRun.findUnique({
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
        loopNodeAttempt: { select: { id: true, status: true, version: true } },
        loopNodeRun: {
          select: {
            id: true,
            status: true,
            version: true,
            waitingReason: true,
            loopRun: { select: { id: true, status: true, version: true, projectionVersion: true } },
          },
        },
      },
    });
    if (
      !agentRun
      || !agentRun.loopRunId
      || !agentRun.loopNodeRunId
      || !agentRun.loopNodeAttempt
      || !agentRun.loopNodeRun
      || agentRun.linuxWorkerPoolSessionId !== input.poolSessionId
      || !agentRun.leaseExpiresAt
      || agentRun.leaseExpiresAt <= input.occurredAt
      || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
    ) throw staleLeaseError();
    if (
      agentRun.status === "waiting_tui_interaction"
      && agentRun.loopNodeAttempt.status === "waiting_tui_interaction"
      && agentRun.loopNodeRun.status === "waiting_tui_interaction"
      && agentRun.loopNodeRun.waitingReason === `tui_page_interaction:${input.interactionId}`
      && agentRun.loopNodeRun.loopRun.status === "waiting"
    ) return { status: "waiting_tui_interaction" as const, loopRunId: agentRun.loopRunId, loopNodeRunId: agentRun.loopNodeRunId };
    if (
      agentRun.loopNodeAttempt.status !== "running"
      || agentRun.loopNodeRun.status !== "running"
      || agentRun.loopNodeRun.loopRun.status !== "running"
    ) throw staleLeaseError();

    const waitingAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: agentRun.loopNodeAttempt.id,
        loopNodeRunId: agentRun.loopNodeRunId,
        status: "running",
        version: agentRun.loopNodeAttempt.version,
      },
      data: { status: "waiting_tui_interaction", version: { increment: 1 } },
    });
    if (waitingAttempt.count !== 1) throw staleLeaseError();

    const waitingNode = await tx.loopNodeRun.updateMany({
      where: {
        id: agentRun.loopNodeRunId,
        loopRunId: agentRun.loopRunId,
        status: "running",
        version: agentRun.loopNodeRun.version,
      },
      data: {
        status: "waiting_tui_interaction",
        waitingReason: `tui_page_interaction:${input.interactionId}`,
        version: { increment: 1 },
      },
    });
    if (waitingNode.count !== 1) throw staleLeaseError();

    const waitingRun = await tx.loopRun.updateMany({
      where: {
        id: agentRun.loopRunId,
        status: "running",
        version: agentRun.loopNodeRun.loopRun.version,
        projectionVersion: agentRun.loopNodeRun.loopRun.projectionVersion,
      },
      data: {
        status: "waiting",
        statusReason: `tui_page_interaction:${input.interactionId}`,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      },
    });
    if (waitingRun.count !== 1) throw staleLeaseError();

    const waitingAgentRun = await tx.agentRun.updateMany({
      where: {
        id: agentRun.id,
        loopRunId: agentRun.loopRunId,
        loopNodeRunId: agentRun.loopNodeRunId,
        attempt: agentRun.attempt,
        leaseGeneration: agentRun.leaseGeneration,
        status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
        leaseExpiresAt: { gt: input.occurredAt },
      },
      data: { status: "waiting_tui_interaction", version: { increment: 1 } },
    });
    if (waitingAgentRun.count !== 1) throw staleLeaseError();

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.waiting_tui_interaction",
      aggregateType: "loop_node",
      aggregateId: agentRun.loopNodeRunId,
      aggregateVersion: agentRun.loopNodeRun.version + 1,
      sequence: agentRun.loopNodeRun.version + 1,
      correlationId: `loop:${agentRun.loopRunId}`,
      // Namespaced by the interaction so the same Agent-chosen command id can
      // be reused across Runs (and across an open retry) without colliding on
      // the global (commandId, eventType) idempotency key.
      commandId: `tui-page-open:${input.interactionId}`,
      actor: { type: "agent", id: "worker:tui-page", runId: agentRun.id },
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: agentRun.loopRunId,
        interactionId: input.interactionId,
        attemptId: agentRun.loopNodeAttempt.id,
      },
    })]);

    return {
      status: "waiting_tui_interaction" as const,
      loopRunId: agentRun.loopRunId,
      loopNodeRunId: agentRun.loopNodeRunId,
    };
  }, { isolationLevel: "Serializable" });
}

/**
 * Restores the exact Attempt that opened the page interaction. The callback is
 * accepted only from the same AgentRun and lease generation, so a stale Worker
 * cannot resume a node another execution now owns.
 */
export async function acknowledgeTuiPageInteractionCallback(
  input: AcknowledgeTuiPageInteractionCallbackInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<{ status: "running" | "duplicate"; loopRunId: string; loopNodeRunId: string }> {
  assertBoundedText(input.interactionId, "TUI page interaction id", 96);
  assertBoundedText(input.submissionId, "TUI page submission id", 128);
  assertBoundedText(input.agentRunId, "TUI page AgentRun id", 96);
  if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
    throw validationError("TUI page lease generation is invalid");
  }
  assertValidDate(input.occurredAt, "TUI page callback time");

  return dependencies.db.$transaction(async (tx) => {
    const agentRun = await tx.agentRun.findUnique({
      where: { id: input.agentRunId },
      select: {
        id: true,
        status: true,
        attempt: true,
        loopRunId: true,
        loopNodeRunId: true,
        leaseGeneration: true,
        leaseExpiresAt: true,
        loopNodeAttempt: { select: { id: true, status: true, version: true } },
        loopNodeRun: {
          select: {
            id: true,
            status: true,
            version: true,
            waitingReason: true,
            loopRun: { select: { id: true, status: true, version: true, projectionVersion: true } },
          },
        },
      },
    });
    if (
      !agentRun
      || !agentRun.loopRunId
      || !agentRun.loopNodeRunId
      || !agentRun.loopNodeAttempt
      || !agentRun.loopNodeRun
      || agentRun.leaseGeneration !== input.leaseGeneration
      || !agentRun.leaseExpiresAt
      || agentRun.leaseExpiresAt <= input.occurredAt
    ) throw staleLeaseError();

    const expectedReason = `tui_page_interaction:${input.interactionId}`;
    if (
      agentRun.status === "running"
      && agentRun.loopNodeAttempt.status === "running"
      && agentRun.loopNodeRun.status === "running"
    ) {
      // A retried acknowledgement still has to finish bookkeeping: the Attempt
      // is already restored, but the interaction may never have been closed.
      await closeTuiPageInteraction(tx, {
        interactionId: input.interactionId,
        loopNodeRunId: agentRun.loopNodeRunId,
        submissionId: input.submissionId,
        occurredAt: input.occurredAt,
      });
      return {
        status: "duplicate" as const,
        loopRunId: agentRun.loopRunId,
        loopNodeRunId: agentRun.loopNodeRunId,
      };
    }
    if (
      agentRun.status !== "waiting_tui_interaction"
      || agentRun.loopNodeAttempt.status !== "waiting_tui_interaction"
      || agentRun.loopNodeRun.status !== "waiting_tui_interaction"
      || agentRun.loopNodeRun.waitingReason !== expectedReason
      || agentRun.loopNodeRun.loopRun.status !== "waiting"
    ) throw staleLeaseError();

    const resumedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: agentRun.loopNodeAttempt.id,
        loopNodeRunId: agentRun.loopNodeRunId,
        status: "waiting_tui_interaction",
        version: agentRun.loopNodeAttempt.version,
      },
      data: { status: "running", version: { increment: 1 } },
    });
    if (resumedAttempt.count !== 1) throw staleLeaseError();

    const resumedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: agentRun.loopNodeRunId,
        loopRunId: agentRun.loopRunId,
        status: "waiting_tui_interaction",
        waitingReason: expectedReason,
        version: agentRun.loopNodeRun.version,
      },
      data: { status: "running", waitingReason: null, version: { increment: 1 } },
    });
    if (resumedNode.count !== 1) throw staleLeaseError();

    const resumedRun = await tx.loopRun.updateMany({
      where: {
        id: agentRun.loopRunId,
        status: "waiting",
        version: agentRun.loopNodeRun.loopRun.version,
        projectionVersion: agentRun.loopNodeRun.loopRun.projectionVersion,
      },
      data: {
        status: "running",
        statusReason: null,
        version: { increment: 1 },
        projectionVersion: { increment: 1 },
      },
    });
    if (resumedRun.count !== 1) throw staleLeaseError();

    const resumedAgentRun = await tx.agentRun.updateMany({
      where: {
        id: agentRun.id,
        loopRunId: agentRun.loopRunId,
        loopNodeRunId: agentRun.loopNodeRunId,
        attempt: agentRun.attempt,
        leaseGeneration: agentRun.leaseGeneration,
        status: "waiting_tui_interaction",
        leaseExpiresAt: { gt: input.occurredAt },
      },
      data: { status: "running", version: { increment: 1 } },
    });
    if (resumedAgentRun.count !== 1) throw staleLeaseError();

    await closeTuiPageInteraction(tx, {
      interactionId: input.interactionId,
      loopNodeRunId: agentRun.loopNodeRunId,
      submissionId: input.submissionId,
      occurredAt: input.occurredAt,
    });

    await appendRuntimeEvents(tx, [runtimeEvent({
      eventType: "loop.node.tui_page_interaction.acknowledged",
      aggregateType: "loop_node",
      aggregateId: agentRun.loopNodeRunId,
      aggregateVersion: agentRun.loopNodeRun.version + 1,
      sequence: agentRun.loopNodeRun.version + 1,
      correlationId: `loop:${agentRun.loopRunId}`,
      commandId: `tui-page-ack:${input.submissionId}`,
      actor: { type: "agent", id: "worker:tui-page", runId: agentRun.id },
      occurredAt: input.occurredAt,
      payload: {
        loopRunId: agentRun.loopRunId,
        interactionId: input.interactionId,
        submissionId: input.submissionId,
      },
    })]);

    return {
      status: "running" as const,
      loopRunId: agentRun.loopRunId,
      loopNodeRunId: agentRun.loopNodeRunId,
    };
  }, { isolationLevel: "Serializable" });
}

/**
 * Marks the page interaction as submitted only once the TUI accepted the
 * callback. The submission is bound to the recorded submission id so a stale or
 * mismatched acknowledgement cannot close another interaction.
 */
async function closeTuiPageInteraction(
  tx: {
    workflowInteraction: {
      findUnique(input: unknown): Promise<unknown>;
      updateMany(input: unknown): Promise<{ count: number }>;
    };
  },
  input: { interactionId: string; loopNodeRunId: string; submissionId: string; occurredAt: Date },
): Promise<void> {
  const interaction = await tx.workflowInteraction.findUnique({
    where: { id: input.interactionId },
    select: { id: true, loopNodeRunId: true, status: true, policySnapshot: true },
  });
  const record = recordValue(interaction);
  if (
    record.id !== input.interactionId
    || record.loopNodeRunId !== input.loopNodeRunId
  ) throw staleLeaseError();
  if (record.status !== "open") return;
  const policy = recordValue(record.policySnapshot);
  const acknowledgedSubmissionId = typeof policy.submissionId === "string" ? policy.submissionId : null;
  if (acknowledgedSubmissionId !== input.submissionId) {
    throw staleLeaseError();
  }
  const { submissionPayload: consumedPayload, ...policyWithoutPayload } = policy;
  void consumedPayload;
  const closed = await tx.workflowInteraction.updateMany({
    where: { id: input.interactionId, status: "open", loopNodeRunId: input.loopNodeRunId },
    data: {
      status: "submitted",
      closedAt: input.occurredAt,
      // Keep the consumed answer in a recovery handoff: if the ACK response
      // is lost, the same Attempt can read it again. Opening the next review
      // revision replaces this handoff and the previous submission metadata.
      policySnapshot: {
        ...policyWithoutPayload,
        submissionStatus: "submitted",
        ...(consumedPayload === undefined ? {} : {resumedHandoff: {
          submissionId: input.submissionId,
          answers: recordValue(recordValue(consumedPayload).answers),
          body: typeof recordValue(consumedPayload).body === "string" ? recordValue(consumedPayload).body : "",
          submittedAt: typeof policy.submittedAt === "string" ? policy.submittedAt : input.occurredAt.toISOString(),
          consumedByAttemptKey: null,
        }}),
      },
    },
  });
  if (closed.count !== 1) throw staleLeaseError();
}

interface ChildLoopResumeLookupDb {
  loopRun: Pick<PrismaClient["loopRun"], "findUnique">;
  loopNodeAttempt: Pick<PrismaClient["loopNodeAttempt"], "findUnique">;
  artifact: Pick<PrismaClient["artifact"], "findMany">;
}

export async function resumeParentAfterChildLoop(
  input: {
    childLoopRunId: string;
    occurredAt: Date;
    correlationId: string;
    actor: OrchestrationActor;
  },
  dependencies: {
    db: ChildLoopResumeLookupDb;
    resume: (input: ResumeWaitingLoopNodeInput) => Promise<{ completed: boolean; duplicate: boolean }>;
  } = {
    db: prisma,
    resume: (resumeInput) => resumeWaitingLoopNode(resumeInput),
  },
): Promise<{ resumed: boolean; duplicate: boolean }> {
  assertBoundedText(input.childLoopRunId, "Child LoopRun id", 96);
  assertValidDate(input.occurredAt, "Child Loop terminal time");
  const child = await dependencies.db.loopRun.findUnique({
    where: { id: input.childLoopRunId },
    select: {
      id: true,
      status: true,
      parentLoopRunId: true,
      parentNodeRunId: true,
      parentAttemptId: true,
    },
  });
  if (!child) throw validationError("Child LoopRun does not exist");
  const outcome = childLoopTerminalOutcome(child.status);
  if (!outcome) return { resumed: false, duplicate: false };
  const parentIdentity = [child.parentLoopRunId, child.parentNodeRunId, child.parentAttemptId];
  if (parentIdentity.every((value) => value === null)) return { resumed: false, duplicate: false };
  if (parentIdentity.some((value) => typeof value !== "string" || !value)) {
    throw validationError("Child LoopRun parent identity is incomplete");
  }
  const parentLoopRunId = child.parentLoopRunId as string;
  const parentNodeRunId = child.parentNodeRunId as string;
  const parentAttemptId = child.parentAttemptId as string;
  const attempt = await dependencies.db.loopNodeAttempt.findUnique({
    where: { id: parentAttemptId },
    select: {
      id: true,
      attempt: true,
      version: true,
      status: true,
      checkpoint: true,
      loopNodeRun: { select: { id: true, loopRunId: true, version: true, status: true } },
    },
  });
  if (
    !attempt
    || attempt.id !== parentAttemptId
    || attempt.status !== "waiting"
    || attempt.loopNodeRun.id !== parentNodeRunId
    || attempt.loopNodeRun.loopRunId !== parentLoopRunId
    || attempt.loopNodeRun.status !== "waiting_input"
    || !isPlainObject(attempt.checkpoint)
    || attempt.checkpoint.waitingReason !== "child_loop"
    || attempt.checkpoint.childLoopRunId !== child.id
  ) throw staleLeaseError();

  const reviewArtifacts = projectChildReviewArtifacts(await dependencies.db.artifact.findMany({
    where: {
      type: "review_html",
      mimeType: "text/html",
      loopNodeRun: { loopRunId: child.id },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
    select: {
      id: true,
      storageKey: true,
      mimeType: true,
      byteSize: true,
      metadata: true,
    },
  }));

  const resumed = await dependencies.resume({
    loopRunId: parentLoopRunId,
    nodeRunId: parentNodeRunId,
    nodeRunVersion: attempt.loopNodeRun.version,
    attemptId: parentAttemptId,
    attemptNo: attempt.attempt,
    attemptVersion: attempt.version,
    commandId: `child-loop:${child.id}:${child.status}`,
    waitingReason: "child_loop",
    childLoopRunId: child.id,
    result: {
      outcome,
      output: {
        childLoopRunId: child.id,
        childStatus: child.status,
        ...(reviewArtifacts.length === 0 ? {} : {
          reviewArtifacts: reviewArtifacts.map((artifact) => ({
            artifactId: artifact.id,
            fileName: artifact.fileName,
            mimeType: artifact.mimeType,
            byteSize: artifact.byteSize,
            checksum: artifact.checksum,
          })),
        }),
      },
      artifactRefs: reviewArtifacts.map((artifact) => artifact.storageKey),
      effectReceipts: [],
    },
    occurredAt: input.occurredAt,
    correlationId: input.correlationId,
    actor: input.actor,
  });
  return { resumed: resumed.completed, duplicate: resumed.duplicate };
}

function projectChildReviewArtifacts(rows: Array<{
  id: string;
  storageKey: string;
  mimeType: string;
  byteSize: bigint | number;
  metadata: unknown;
}>): Array<{
  id: string;
  storageKey: string;
  fileName: string;
  mimeType: "text/html";
  byteSize: number;
  checksum: string;
}> {
  const projected: Array<{
    id: string;
    storageKey: string;
    fileName: string;
    mimeType: "text/html";
    byteSize: number;
    checksum: string;
  }> = [];
  const seenPaths = new Set<string>();
  for (const row of rows) {
    if (!isPlainObject(row.metadata)) continue;
    const relativePath = row.metadata.relativePath;
    const fileName = row.metadata.fileName;
    const checksum = row.metadata.checksum;
    const byteSize = typeof row.byteSize === "bigint" ? Number(row.byteSize) : row.byteSize;
    if (
      row.mimeType !== "text/html"
      || !/^[a-f0-9]{32}$/u.test(row.id)
      || typeof checksum !== "string"
      || !/^[a-f0-9]{64}$/u.test(checksum)
      || typeof relativePath !== "string"
      || !relativePath.startsWith("generated/reviews/")
      || typeof fileName !== "string"
      || !fileName
      || !Number.isSafeInteger(byteSize)
      || byteSize < 0
      || seenPaths.has(relativePath)
    ) continue;
    seenPaths.add(relativePath);
    projected.push({
      id: row.id,
      storageKey: row.storageKey,
      fileName,
      mimeType: "text/html",
      byteSize,
      checksum,
    });
  }
  return projected;
}

export async function retryFailedChildLoop(
  input: {
    childLoopRunId: string;
    commandId: string;
    targetNodeId?: string;
    occurredAt: Date;
    correlationId: string;
    actor: OrchestrationActor;
  },
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<{ parentLoopRunId: string; childLoopRunId: string; nodeRunId: string; activationNo: number; duplicate: boolean }> {
  assertBoundedText(input.childLoopRunId, "Child LoopRun id", 96);
  assertBoundedText(input.commandId, "Child Loop retry command id", 128);
  if (input.targetNodeId !== undefined) assertBoundedText(input.targetNodeId, "Child Loop recovery node id", 96);
  assertBoundedText(input.correlationId, "Child Loop retry correlation id", 128);
  assertValidDate(input.occurredAt, "Child Loop retry time");

  type RetryResult = Awaited<ReturnType<typeof retryFailedChildLoop>>;
  const readPersistedRetry = async (tx: RuntimeTx): Promise<RetryResult | null> => {
    const existing = await tx.orchestrationEvent.findUnique({
      where: { commandId_eventType: { commandId: input.commandId, eventType: "loop.child.retry_requested" } },
      select: { payload: true },
    });
    if (existing && isPlainObject(existing.payload)) {
      const parentLoopRunId = existing.payload.parentLoopRunId;
      const childLoopRunId = existing.payload.childLoopRunId ?? existing.payload.failedChildLoopRunId;
      const nodeRunId = existing.payload.nodeRunId;
      const activationNo = existing.payload.activationNo;
      const nodeKey = existing.payload.nodeKey;
      assertBoundedText(parentLoopRunId, "Retry parent LoopRun id", 96);
      assertBoundedText(childLoopRunId, "Retry child LoopRun id", 96);
      assertBoundedText(nodeRunId, "Retry node Run id", 96);
      if (nodeKey !== undefined) assertBoundedText(nodeKey, "Retry node key", 96);
      if (childLoopRunId !== input.childLoopRunId) {
        throw validationError("Child Loop retry command belongs to another LoopRun");
      }
      if (input.targetNodeId !== undefined && nodeKey !== undefined && nodeKey !== input.targetNodeId) {
        throw validationError("Child Loop retry command belongs to another recovery node");
      }
      if (input.targetNodeId !== undefined && nodeKey === undefined) {
        throw validationError("Legacy child Loop retry cannot verify its requested recovery node");
      }
      if (!Number.isInteger(activationNo) || (activationNo as number) < 1) {
        throw validationError("Retry activation number must be a positive integer");
      }
      return {
        parentLoopRunId,
        childLoopRunId,
        nodeRunId,
        activationNo: activationNo as number,
        duplicate: true,
      };
    }
    return null;
  };

  const execute = () => dependencies.db.$transaction(async (tx) => {
    const existing = await readPersistedRetry(tx);
    if (existing) return existing;

    const child = await tx.loopRun.findUnique({
      where: { id: input.childLoopRunId },
      select: {
        id: true,
        status: true,
        version: true,
        projectionVersion: true,
        finishedAt: true,
        loopVersionId: true,
        inputSnapshot: true,
        runGraphSnapshot: true,
        parentLoopRunId: true,
        parentNodeRunId: true,
        parentAttemptId: true,
      },
    });
    if (!child) throw validationError("Child LoopRun does not exist");
    if (!["failed", "exhausted", "cancelled"].includes(child.status)) {
      throw validationError("Only a stopped child LoopRun can be recovered");
    }
    if (!child.finishedAt) throw staleLeaseError();
    const parentIdentity = [child.parentLoopRunId, child.parentNodeRunId, child.parentAttemptId];
    if (parentIdentity.some((value) => typeof value !== "string" || !value)) {
      throw validationError("Child LoopRun parent identity is incomplete");
    }
    const parentLoopRunId = child.parentLoopRunId as string;
    const parentNodeRunId = child.parentNodeRunId as string;
    const parentAttemptId = child.parentAttemptId as string;
    const parentAttempt = await tx.loopNodeAttempt.findUnique({
      where: { id: parentAttemptId },
      select: {
        id: true,
        attempt: true,
        status: true,
        version: true,
        checkpoint: true,
        loopNodeRun: {
          select: {
            id: true,
            loopRunId: true,
            nodeKey: true,
            activationNo: true,
            status: true,
            version: true,
            inputSnapshot: true,
            loopRun: {
              select: {
                id: true,
                engineKind: true,
                status: true,
                version: true,
                projectionVersion: true,
              },
            },
          },
        },
      },
    });
    if (
      !parentAttempt
      || parentAttempt.status !== "waiting"
      || parentAttempt.loopNodeRun.id !== parentNodeRunId
      || parentAttempt.loopNodeRun.loopRunId !== parentLoopRunId
      || parentAttempt.loopNodeRun.status !== "waiting_input"
      || parentAttempt.loopNodeRun.loopRun.engineKind !== "graph_v1"
      || parentAttempt.loopNodeRun.loopRun.status !== "waiting"
      || !isPlainObject(parentAttempt.checkpoint)
      || parentAttempt.checkpoint.waitingReason !== "child_loop"
      || parentAttempt.checkpoint.childLoopRunId !== child.id
    ) throw staleLeaseError();

    const stoppedChildNode = await tx.loopNodeRun.findFirst({
      where: child.status === "failed"
        ? { loopRunId: child.id, status: "failed", finishedAt: child.finishedAt }
        : { loopRunId: child.id },
      orderBy: [{ activationNo: "desc" }, { id: "desc" }],
      select: {
        id: true,
        loopRunId: true,
        nodeKey: true,
        activationNo: true,
        status: true,
        finishedAt: true,
        inputSnapshot: true,
      },
    });
    if (!stoppedChildNode || stoppedChildNode.loopRunId !== child.id) throw staleLeaseError();
    const snapshot = parseChildRecoveryRunGraphSnapshot(child.runGraphSnapshot);
    if (!child.loopVersionId) throw validationError("Child Loop recovery graph snapshot is invalid");
    const childLoop = snapshot.loopVersions.find((version) => version.loopVersionId === child.loopVersionId);
    if (!childLoop) throw validationError("Child Loop recovery graph is absent from the run snapshot");
    const requestedNodeId = input.targetNodeId ?? stoppedChildNode.nodeKey;
    const targetNode = childLoop.graph.nodes.find((node) => node.key === requestedNodeId || stableNodeId(node) === requestedNodeId);
    if (!targetNode || targetNode.type === "start") throw validationError("Child Loop recovery node is outside the run snapshot");
    const targetNodeKey = targetNode.key;
    const latestTarget = targetNodeKey === stoppedChildNode.nodeKey
      ? stoppedChildNode
      : await tx.loopNodeRun.findFirst({
          where: { loopRunId: child.id, nodeKey: targetNodeKey },
          orderBy: [{ activationNo: "desc" }, { id: "desc" }],
          select: { activationNo: true, inputSnapshot: true },
        });
    const activationNo = (latestTarget?.activationNo ?? 0) + 1;
    const incomingEdgeIds = childLoop.graph.edges
      .filter((edge) => edge.target === targetNodeKey)
      .map((edge) => edge.id);
    const routedSource = incomingEdgeIds.length === 0
      ? null
      : await tx.loopNodeRun.findFirst({
          where: {
            loopRunId: child.id,
            status: "succeeded",
            selectedEdgeId: { in: incomingEdgeIds },
          },
          orderBy: [{ finishedAt: "desc" }, { activationNo: "desc" }, { id: "desc" }],
          select: { structuredOutput: true },
        });
    const recoveryInputSnapshot = routedSource?.structuredOutput
      ?? latestTarget?.inputSnapshot
      ?? child.inputSnapshot;
    const nodeRunId = buildNodeRunId(child.id, targetNodeKey, activationNo);
    const resumedRun = await tx.loopRun.updateMany({
      where: {
        id: child.id,
        engineKind: "graph_v1",
        status: child.status,
        version: child.version,
        projectionVersion: child.projectionVersion,
      },
      data: {
        status: "running",
        statusReason: null,
        stopReason: null,
        finishedAt: null,
        projectionVersion: { increment: 1 },
        version: { increment: 1 },
      },
    });
    if (resumedRun.count !== 1) throw staleLeaseError();
    await tx.loopNodeRun.create({
      data: {
        id: nodeRunId,
        loopRunId: child.id,
        nodeKey: targetNodeKey,
        activationNo,
        status: "ready",
        inputSnapshot: toPrismaJson(recoveryInputSnapshot),
        attemptCount: 0,
        version: 1,
        readyAt: input.occurredAt,
      },
    });
    const retryPayload = {
      parentLoopRunId,
      childLoopRunId: child.id,
      failedChildLoopRunId: child.id,
      previousNodeRunId: stoppedChildNode.id,
      nodeRunId,
      nodeKey: targetNodeKey,
      requestedNodeId,
      activationNo,
    };
    await appendRuntimeEvents(tx, [
      runtimeEvent({
        eventType: "loop.child.retry_requested",
        aggregateType: "run",
        aggregateId: child.id,
        aggregateVersion: child.version + 1,
        sequence: child.version + 1,
        correlationId: input.correlationId,
        commandId: input.commandId,
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: retryPayload,
      }),
      runtimeEvent({
        eventType: "loop.node.ready",
        aggregateType: "loop_node",
        aggregateId: nodeRunId,
        aggregateVersion: 1,
        sequence: 1,
        correlationId: input.correlationId,
        commandId: input.commandId,
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: { loopRunId: child.id, nodeKey: targetNodeKey, activationNo, recoveryOfNodeRunId: stoppedChildNode.id },
      }),
    ]);
    return { parentLoopRunId, childLoopRunId: child.id, nodeRunId, activationNo, duplicate: false };
  }, { isolationLevel: "Serializable" });

  try {
    return await execute();
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : null;
    if (code !== "stale_lease" && code !== "P2002" && code !== "P2034") throw error;
    const replay = await dependencies.db.$transaction((tx) => readPersistedRetry(tx), { isolationLevel: "Serializable" });
    if (replay) return replay;
    throw error;
  }
}

function childLoopTerminalOutcome(status: string): "success" | "failure" | null {
  if (status === "completed" || status === "succeeded") return "success";
  if (["failed", "exhausted", "cancelled", "rejected"].includes(status)) return "failure";
  return null;
}

interface LoopCallbackLookupDb {
  loopNodeAttempt: Pick<PrismaClient["loopNodeAttempt"], "findUnique">;
}

export async function resumeLoopCallback(
  input: {
    loopRunId: string;
    callbackId: string;
    commandId: string;
    secretHash: string;
    result: LoopNodeResult;
    occurredAt: Date;
    correlationId: string;
    actor: OrchestrationActor;
  },
  dependencies: {
    db: LoopCallbackLookupDb;
    resume: (input: ResumeWaitingLoopNodeInput) => Promise<{ completed: boolean; duplicate: boolean }>;
  } = {
    db: prisma,
    resume: (resumeInput) => resumeWaitingLoopNode(resumeInput),
  },
): Promise<{ completed: boolean; duplicate: boolean }> {
  assertBoundedText(input.loopRunId, "Callback LoopRun id", 96);
  assertBoundedText(input.callbackId, "Callback id", 128);
  const attempt = await dependencies.db.loopNodeAttempt.findUnique({
    where: { id: input.callbackId },
    select: {
      id: true,
      attempt: true,
      version: true,
      loopNodeRun: { select: { id: true, loopRunId: true, version: true } },
    },
  });
  if (!attempt || attempt.loopNodeRun.loopRunId !== input.loopRunId) {
    throw policyDenied("Loop callback credential is invalid");
  }
  return dependencies.resume({
    loopRunId: input.loopRunId,
    nodeRunId: attempt.loopNodeRun.id,
    nodeRunVersion: attempt.loopNodeRun.version,
    attemptId: attempt.id,
    attemptNo: attempt.attempt,
    attemptVersion: attempt.version,
    commandId: input.commandId,
    waitingReason: "callback",
    callbackId: input.callbackId,
    secretHash: input.secretHash,
    result: input.result,
    occurredAt: input.occurredAt,
    correlationId: input.correlationId,
    actor: input.actor,
  });
}

async function completeLoopNodeInternal(
  input: InternalCompleteLoopNodeInput,
  dependencies: RuntimeDependencies,
): Promise<boolean> {
  const result = parseLoopNodeResult(input.result);
  const gateDecision = input.gateDecision === undefined ? undefined : parseGateDecision(input.gateDecision);
  const localLease = input.agentRunId === undefined ? null : resolveLocalAgentRunLease(input);
  return dependencies.db.$transaction(async (tx) => {
    const serverNow = dependencies.now?.() ?? new Date();
    const attempt = await tx.loopNodeAttempt.findUnique({
      where: { id: input.attemptId },
      select: {
        id: true,
        loopNodeRunId: true,
        attempt: true,
        executorType: true,
        inputFingerprint: true,
        version: true,
        status: true,
        checkpoint: true,
        error: true,
        claimToken: true,
        claimExpiresAt: true,
        agentRunId: true,
        agentRun: { select: { checkpoint: true, lastEventSequence: true } },
        loopNodeRun: {
          select: {
            loopRunId: true,
            nodeKey: true,
            activationNo: true,
            version: true,
            status: true,
            waitingReason: true,
          },
        },
      },
    });
    const isLocalAttempt = input.agentRunId !== undefined;
    const waitingResume = input.waitingResume;
    const localResultFingerprint = input.commandId === undefined
      ? undefined
      : fingerprintJsonValue(result);
    const isLocalCompletedReplay = (
      isLocalAttempt
      && input.commandId !== undefined
      && attempt
      && attempt.loopNodeRunId === input.nodeRunId
      && attempt.loopNodeRun.loopRunId === input.loopRunId
      && attempt.attempt === input.attemptNo
      && attempt.executorType === "local"
      && attempt.agentRunId === input.agentRunId
      && (attempt.status === "succeeded" || attempt.status === "failed" || attempt.status === "blocked")
      && isPlainObject(attempt.checkpoint)
      && attempt.checkpoint.completedCommandId === input.commandId
    );
    // After an abandoned Attempt's late result is recovered, the AgentRun is
    // already terminal and no longer matches an active lease. The completed
    // command id on the Attempt is the idempotency identity for that replay.
    const isRecoveredAbandonedReplay = (
      isLocalAttempt
      && input.commandId !== undefined
      && attempt !== null
      && attempt.loopNodeRunId === input.nodeRunId
      && attempt.loopNodeRun.loopRunId === input.loopRunId
      && attempt.attempt === input.attemptNo
      && attempt.executorType === "local"
      && attempt.agentRunId === input.agentRunId
      && (attempt.status === "succeeded" || attempt.status === "failed")
      && isPlainObject(attempt.error)
      && attempt.error.code === WORKER_ATTEMPT_ABANDONED_REASON
      && isPlainObject(attempt.checkpoint)
      && attempt.checkpoint.completedCommandId === input.commandId
      && (attempt.loopNodeRun.status === "succeeded" || attempt.loopNodeRun.status === "failed")
    );
    if (isRecoveredAbandonedReplay) {
      const recoveredCheckpoint = attempt.checkpoint;
      if (!isPlainObject(recoveredCheckpoint)) throw staleLeaseError();
      if (recoveredCheckpoint.resultFingerprint !== localResultFingerprint) {
        throw validationError("Local result command was already completed with different content");
      }
      return false;
    }
    if (isLocalCompletedReplay) {
      const completedAgentRunId = input.agentRunId;
      const completedCheckpoint = attempt.checkpoint;
      if (completedAgentRunId === undefined || !isPlainObject(completedCheckpoint)) {
        throw staleLeaseError();
      }
      const completedRun = await tx.agentRun.findUnique({
        where: { id: completedAgentRunId },
        select: {
          id: true,
          taskId: true,
          loopRunId: true,
          loopNodeRunId: true,
          attempt: true,
          workerId: true,
          linuxWorkerPoolSessionId: true,
          leaseGeneration: true,
          status: true,
        },
      });
      if (
        !completedRun
        || completedRun.taskId !== null
        || completedRun.loopRunId !== input.loopRunId
        || completedRun.loopNodeRunId !== input.nodeRunId
        || completedRun.attempt !== input.attemptNo
        || !matchesLocalAgentRunLease(completedRun, localLease)
        || completedRun.leaseGeneration !== input.leaseGeneration
        || completedRun.status !== (attempt.status === "blocked" ? "failed" : attempt.status)
      ) throw staleLeaseError();
      if (completedCheckpoint.resultFingerprint !== localResultFingerprint) {
        throw validationError("Local result command was already completed with different content");
      }
      if (result.outcome === "failure") {
        const duplicateDecision = decideLoopFailure({ result, attemptNo: input.attemptNo });
        (dependencies.recordFailureDecision ?? console.info)("loop_failure_decision", {
          loopRunId: input.loopRunId,
          loopNodeRunId: input.nodeRunId,
          attemptId: input.attemptId,
          commandId: input.commandId,
          failureFingerprint: localResultFingerprint,
          category: duplicateDecision.category,
          code: duplicateDecision.code,
          proposedDisposition: duplicateDecision.disposition,
          appliedDisposition: duplicateDecision.disposition,
          duplicateSuppressed: true,
        });
      }
      return false;
    }
    const isCompletedReplay = (
      waitingResume
      && attempt
      && attempt.loopNodeRunId === input.nodeRunId
      && attempt.loopNodeRun.loopRunId === input.loopRunId
      && attempt.attempt === input.attemptNo
      && attempt.executorType === "platform"
      && attempt.agentRunId === null
      && (attempt.status === "succeeded" || attempt.status === "failed")
      && isPlainObject(attempt.checkpoint)
      && attempt.checkpoint.completedCommandId === waitingResume.commandId
      && attempt.checkpoint.waitingReason === waitingResume.waitingReason
    );
    if (isCompletedReplay) {
      if (!isValidWaitingResume(attempt.checkpoint, waitingResume, serverNow)) throw staleLeaseError();
      return false;
    }
    // A Worker that already emitted its terminal stage event is reclaimed as a
    // technical abandonment so the node does not stay leased forever. Its
    // terminal result can still arrive afterwards: the attempt identity and
    // the untouched lease-recovery wait prove the result belongs to this node,
    // so it is persisted once and routed normally instead of being discarded.
    const isLateAbandonedResult = (
      isLocalAttempt
      && input.commandId !== undefined
      && attempt !== null
      && attempt.loopNodeRunId === input.nodeRunId
      && attempt.loopNodeRun.loopRunId === input.loopRunId
      && attempt.attempt === input.attemptNo
      && attempt.executorType === "local"
      && attempt.agentRunId === input.agentRunId
      && attempt.status === "failed"
      && isPlainObject(attempt.error)
      && attempt.error.code === WORKER_ATTEMPT_ABANDONED_REASON
      && attempt.loopNodeRun.status === "ready"
      && attempt.loopNodeRun.waitingReason === "lease_recovery"
    );
    const hasValidCompletionAuthority = (() => {
      if (!attempt) return false;
      if (isLateAbandonedResult) return true;
      if (waitingResume) {
        return !isLocalAttempt
          && attempt.executorType === "platform"
          && attempt.agentRunId === null
          && isValidWaitingResume(attempt.checkpoint, waitingResume, serverNow);
      }
      if (isLocalAttempt) {
        return attempt.executorType === "local" && attempt.agentRunId === input.agentRunId;
      }
      return attempt.executorType === "platform"
        && attempt.agentRunId === null
        && input.claimToken !== undefined
        && attempt.claimToken === input.claimToken
        && attempt.claimExpiresAt !== null
        && attempt.claimExpiresAt > serverNow;
    })();
    if (
      !attempt
      || attempt.loopNodeRunId !== input.nodeRunId
      || attempt.loopNodeRun.loopRunId !== input.loopRunId
      || attempt.loopNodeRun.version !== input.nodeRunVersion
      || attempt.loopNodeRun.status !== (
        isLateAbandonedResult ? "ready" : waitingResume ? "waiting_input" : "running"
      )
      || attempt.attempt !== input.attemptNo
      || attempt.version !== input.attemptVersion
      || attempt.status !== (isLateAbandonedResult ? "failed" : waitingResume ? "waiting" : "running")
      || !hasValidCompletionAuthority
    ) throw staleLeaseError();

    const run = await tx.loopRun.findUnique({
      where: { id: input.loopRunId },
      select: {
        id: true,
        projectId: true,
        taskId: true,
        policySnapshot: true,
        engineKind: true,
        loopVersionId: true,
        status: true,
        version: true,
        projectionVersion: true,
        transitionCount: true,
        repeatCount: true,
        usageAggregate: true,
        budgetSnapshot: true,
        runGraphSnapshot: true,
        graphDigest: true,
        snapshotVersion: true,
        loopVersion: {
          select: {
            id: true,
            graph: true,
            maxStages: true,
            maxRepeatCount: true,
            platformMaxTransitions: true,
          },
        },
        task: { select: { assigneeUserId: true, createdById: true } },
      },
    });
    if (
      !run
      || run.engineKind !== "graph_v1"
      || run.status !== (waitingResume ? "waiting" : "running")
      || !run.loopVersionId
      || run.loopVersion?.id !== run.loopVersionId
    ) throw staleLeaseError();

    const graph = parsePublishedLoopVersionGraph(run.loopVersion.graph);
    const currentNode = graph.nodes.find((node) => node.key === attempt.loopNodeRun.nodeKey);
    if (!currentNode) throw validationError("Persisted NodeRun is not present in its immutable LoopVersion graph");
    const counters = parseTransitionCounters(run.usageAggregate);
    if (counters.transitions !== run.transitionCount || counters.repeats !== run.repeatCount) {
      throw validationError("Persisted LoopRun counters disagree with the usage snapshot");
    }
    const budget = parseRuntimeBudget(run.budgetSnapshot);
    const limits = {
      maxRepeatCount: Math.min(
        budget.maxRepeatCount,
        run.loopVersion.maxRepeatCount,
        graph.limits.maxRepeatCount,
        20,
      ),
      maxTransitions: Math.min(
        budget.maxTransitions,
        run.loopVersion.platformMaxTransitions,
        calculateMaxTransitions(graph),
        1_024,
      ),
    };
    let agentRoutedTransition: CalculatedNodeTransition | undefined;
    if (input.routeDecision !== undefined) {
      try {
        agentRoutedTransition = deriveAgentRouteTransition({
          graph,
          node: currentNode,
          loopVersionId: run.loopVersionId,
          routeDecision: input.routeDecision,
          result,
          runGraphSnapshot: run.runGraphSnapshot,
          graphDigest: run.graphDigest,
          counters,
          limits,
        });
      } catch (error) {
        if (result.outcome !== "failure") throw error;
      }
    }
    // Attempt numbers remain monotonic lease identities. Human-input pauses
    // end a turn but do not consume the execution failure budget.
    const requirementInputPauseCount = result.outcome === "failure"
      ? (await tx.loopNodeAttempt.findMany({
          where: { loopNodeRunId: input.nodeRunId, attempt: { lt: input.attemptNo } },
          select: { status: true, error: true },
        })).filter((candidate) => isRequirementInputPause(candidate)).length
      : 0;
    const retryBudgetAttemptNo = Math.max(1, input.attemptNo - requirementInputPauseCount);
    let failureDecision: FailureDecision | null = null;
    let proposedFailureDecision: FailureDecision | null = null;
    let shadowFailureDecision = false;
    const failureRollout = dependencies.failureDecisionRollout ?? getLoopFailureDecisionRollout();
    const nodeRetryPolicy = recordValue(currentNode).retryPolicy;
    const nodeMaxRetries = isPlainObject(nodeRetryPolicy) && typeof nodeRetryPolicy.maxRetries === "number"
      ? nodeRetryPolicy.maxRetries
      : undefined;
    if (result.outcome === "failure" && agentRoutedTransition === undefined) {
      const feedbackEdge = graph.edges.find((edge) => (
        edge.source === currentNode.key
        && edge.kind === "feedback"
        && edge.outcome === "rework"
        && edge.target !== currentNode.key
      ));
      /*
       * A stage that has already diagnosed which node produced the bad input
       * returns there directly. The authored line is the default forward path,
       * not a return allow-list, so a missing feedback edge must not degrade an
       * explicit AI decision into a human intervention.
       */
      const suggestedRoute = suggestedRouteTarget(graph, currentNode, result);
      if (suggestedRoute !== null) {
        const virtualEdge = {
          id: virtualDecisionEdgeId(suggestedRoute),
          source: currentNode.key,
          target: suggestedRoute,
          kind: "feedback" as const,
          outcome: "rework" as const,
        };
        const budget = applyTransitionBudget({
          counters,
          edge: virtualEdge,
          limits,
          progressFingerprint: fingerprintJsonValue({
            targetNodeId: suggestedRoute,
            reasonCode: result.failure?.code ?? "stage_suggested_route",
            output: result.output,
            failure: result.failure ?? null,
          }),
        });
        agentRoutedTransition = budget.ok
          ? { status: "routed", edge: virtualEdge, targetNodeKey: suggestedRoute, counters: budget.counters }
          : { status: "exhausted", edge: virtualEdge, targetNodeKey: suggestedRoute, reason: budget.reason };
      }
      if (agentRoutedTransition === undefined) {
        proposedFailureDecision = decideLoopFailure({
          result,
          attemptNo: input.attemptNo,
          retryBudgetAttemptNo,
          ...(graph.retryPolicy?.maxRetries === undefined ? {} : { loopMaxRetries: graph.retryPolicy.maxRetries }),
          ...(nodeMaxRetries === undefined ? {} : { nodeMaxRetries }),
          ...(feedbackEdge === undefined ? {} : {
            feedbackRoute: {
              edgeId: feedbackEdge.id,
              targetNodeId: feedbackEdge.target,
              currentNodeId: currentNode.key,
            },
          }),
        });
        /*
         * The rollout gate governs the broad retry/intervention classifier. An
         * explicit task-level return is an executed AI decision and is already
         * accepted above, so it must never be converted into `legacy_retry`.
         * Only use the gated decision when no return was produced.
         */
        if (agentRoutedTransition === undefined) {
          const rolledOut = rolledOutFailureDecision(proposedFailureDecision, failureRollout);
          const appliedDecision = rolledOut.applied;
          failureDecision = appliedDecision;
          shadowFailureDecision = rolledOut.shadow;
          if (appliedDecision.disposition === "route_rework" && feedbackEdge) {
            const budget = applyTransitionBudget({
              counters,
              edge: feedbackEdge,
              limits,
              progressFingerprint: fingerprintJsonValue({
                targetNodeId: feedbackEdge.target,
                reasonCode: appliedDecision.reasonCode,
                code: appliedDecision.code,
                output: result.output,
                failure: result.failure ?? null,
              }),
            });
            agentRoutedTransition = budget.ok
              ? { status: "routed", edge: feedbackEdge, targetNodeKey: feedbackEdge.target, counters: budget.counters }
              : { status: "exhausted", edge: feedbackEdge, targetNodeKey: feedbackEdge.target, reason: budget.reason };
          }
        }
      }
    }
    const routedFailure = result.outcome === "failure"
      && agentRoutedTransition !== undefined
      && agentRoutedTransition.status !== "completed"
      && agentRoutedTransition.targetNodeKey !== currentNode.key;

    // Dynamic checklists are execution evidence, not a second execution
    // authority. A provider can finish a turn before it has made its final
    // MCP checklist calls. In that case, close only the unresolved items as
    // skipped in this same transaction, rather than rejecting the terminal
    // result and letting a healthy Worker lease expire.
    let checklistSuccessEndSequence: number | undefined;
    if (result.outcome === "success" && !routedFailure && input.agentRunId !== undefined && input.leaseGeneration !== undefined) {
      const checklist = await loadLoopChecklistState(tx, input.nodeRunId, {
        loopRunId: input.loopRunId,
        loopNodeRunId: input.nodeRunId,
        loopNodeAttemptId: input.attemptId,
        attemptNo: input.attemptNo,
        leaseGeneration: input.leaseGeneration,
      });
      if (checklist) {
        const closure = evaluateLoopChecklistClosure([...checklist.values()]);
        if (!closure.closed) {
          const updates = buildChecklistSuccessFinalizationUpdates([...checklist.values()]);
          // A malformed historic checklist with terminal items lacking a
          // reason is still a data-validation issue; only unfinished work is
          // safe to finalize automatically.
          if (closure.reason === "missing_reason") {
            throw validationError(
              `Loop checklist has terminal items without reasons (${closure.incompleteItemIds.join(", ")})`,
            );
          }
          const baseSequence = attempt.agentRun?.lastEventSequence ?? 0;
          if (updates.length > 0) {
            await appendRuntimeEvents(tx, updates.map((update, index) => runtimeEvent({
              eventType: "loop.checklist.updated",
              aggregateType: "loop_node",
              aggregateId: input.nodeRunId,
              aggregateVersion: input.nodeRunVersion + index + 1,
              sequence: input.nodeRunVersion + index + 1,
              correlationId: input.correlationId,
              causationId: input.attemptId,
              actor: input.actor,
              occurredAt: input.occurredAt,
              payload: {
                clientSequence: baseSequence + index + 1,
                payloadSummary: {
                  loopRunId: input.loopRunId,
                  loopNodeRunId: input.nodeRunId,
                  loopNodeAttemptId: input.attemptId,
                  attemptNo: input.attemptNo,
                  leaseGeneration: input.leaseGeneration,
                  itemId: update.itemId,
                  status: update.status,
                  reason: update.reason,
                  evidenceRefs: update.evidenceRefs,
                },
              },
            })));
            checklistSuccessEndSequence = baseSequence + updates.length;
          }
        }
      }
    }

    if (result.outcome === "failure" && !routedFailure) {
      const decision = failureDecision ?? decideLoopFailure({
        result,
        attemptNo: input.attemptNo,
        retryBudgetAttemptNo,
        ...(graph.retryPolicy?.maxRetries === undefined ? {} : { loopMaxRetries: graph.retryPolicy.maxRetries }),
        ...(nodeMaxRetries === undefined ? {} : { nodeMaxRetries }),
      });
      const intervention = decision.disposition === "open_intervention";
      const terminate = decision.disposition === "terminate";
      const proposedDecision = proposedFailureDecision ?? decision;
      let checklistFailureEndSequence: number | undefined;

      // A terminal Worker failure must close any provider-created checklist
      // items that were left in progress. Persist these synthetic updates
      // before releasing the lease so the run viewer has a truthful terminal
      // state even when Codex never called the final MCP update.
      if (input.agentRunId !== undefined && input.leaseGeneration !== undefined) {
        const checklist = await loadLoopChecklistState(tx, input.nodeRunId, {
          loopRunId: input.loopRunId,
          loopNodeRunId: input.nodeRunId,
          loopNodeAttemptId: input.attemptId,
          attemptNo: input.attemptNo,
          leaseGeneration: input.leaseGeneration,
        });
        if (checklist) {
          const updates = buildChecklistFailureUpdates(
            [...checklist.values()],
            result.failure?.code ?? proposedDecision.code,
          );
          const baseSequence = attempt.agentRun?.lastEventSequence ?? 0;
          if (updates.length > 0) {
            await appendRuntimeEvents(tx, updates.map((update, index) => runtimeEvent({
              eventType: "loop.checklist.updated",
              aggregateType: "loop_node",
              aggregateId: input.nodeRunId,
              aggregateVersion: input.nodeRunVersion + index + 1,
              sequence: input.nodeRunVersion + index + 1,
              correlationId: input.correlationId,
              causationId: input.attemptId,
              actor: input.actor,
              occurredAt: input.occurredAt,
              payload: {
                clientSequence: baseSequence + index + 1,
                payloadSummary: {
                  loopRunId: input.loopRunId,
                  loopNodeRunId: input.nodeRunId,
                  loopNodeAttemptId: input.attemptId,
                  attemptNo: input.attemptNo,
                  leaseGeneration: input.leaseGeneration,
                  itemId: update.itemId,
                  status: update.status,
                  reason: update.reason,
                  evidenceRefs: update.evidenceRefs,
                },
              },
            })));
            checklistFailureEndSequence = baseSequence + updates.length;
          }
        }
      }

      if (input.agentRunId !== undefined) {
        if (!localLease || input.leaseGeneration === undefined) throw staleLeaseError();
        const agentRun = await tx.agentRun.updateMany({
          where: {
            id: input.agentRunId,
            loopRunId: input.loopRunId,
            loopNodeRunId: input.nodeRunId,
            attempt: input.attemptNo,
            ...localLease.where,
            leaseGeneration: input.leaseGeneration,
            status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
            leaseExpiresAt: { gt: serverNow },
          },
          data: {
            status: "failed",
            structuredResult: toPrismaJson(result),
            finishedAt: input.occurredAt,
            ...(checklistFailureEndSequence === undefined ? {} : { lastEventSequence: checklistFailureEndSequence }),
            version: { increment: 1 },
          },
        });
        if (agentRun.count !== 1) throw staleLeaseError();
        if (localLease.desktopWorkerId) {
          const releasedCapacity = await tx.agentWorker.updateMany({
            where: { id: localLease.desktopWorkerId, activeRunCount: { gt: 0 } },
            data: { activeRunCount: { decrement: 1 } },
          });
          if (releasedCapacity.count !== 1) throw staleLeaseError();
        }
      }

      const failedAttempt = await tx.loopNodeAttempt.updateMany({
        where: {
          id: input.attemptId,
          loopNodeRunId: input.nodeRunId,
          attempt: input.attemptNo,
          version: input.attemptVersion,
          status: waitingResume ? "waiting" : "running",
          ...(waitingResume
            ? { executorType: "platform", agentRunId: null }
            : input.agentRunId === undefined
            ? { claimToken: input.claimToken ?? "", claimExpiresAt: { gt: serverNow } }
            : { agentRunId: input.agentRunId }),
        },
        data: {
          status: intervention ? "blocked" : "failed",
          ...((input.commandId === undefined && waitingResume === undefined)
            ? {}
            : {
                checkpoint: toPrismaJson({
                  ...(isPlainObject(attempt.checkpoint) ? attempt.checkpoint : {}),
                  completedCommandId: input.commandId ?? waitingResume?.commandId,
                  ...(input.commandId === undefined ? {} : { resultFingerprint: localResultFingerprint }),
                  completedAt: input.occurredAt.toISOString(),
                }),
              }),
          result: toPrismaJson(result),
          error: toPrismaJson(result.output),
          outputFingerprint: fingerprintJsonValue(result.output),
          finishedAt: input.occurredAt,
          version: { increment: 1 },
        },
      });
      if (failedAttempt.count !== 1) throw staleLeaseError();

      const failedNode = await tx.loopNodeRun.updateMany({
        where: {
          id: input.nodeRunId,
          loopRunId: input.loopRunId,
          version: input.nodeRunVersion,
          status: waitingResume ? "waiting_input" : "running",
        },
        data: {
          status: intervention ? "waiting_intervention" : terminate ? "failed" : "ready",
          selectedExecutionTarget: null,
          waitingReason: intervention ? `runtime_intervention:${decision.code}` : terminate ? null : "retry_scheduled",
          selectedEdgeId: null,
          ...(intervention || terminate
            ? { structuredOutput: toPrismaJson(result.output), finishedAt: input.occurredAt }
            : { readyAt: input.occurredAt, startedAt: null, finishedAt: null }),
          version: { increment: 1 },
        },
      });
      if (failedNode.count !== 1) throw staleLeaseError();

      const retryContinuation = decision.disposition === "retry_attempt"
        ? {
            id: buildLoopNodeAttemptId(input.nodeRunId, decision.nextAttemptNo),
            attemptNo: decision.nextAttemptNo,
          }
        : null;
      if (retryContinuation) {
        await tx.loopNodeAttempt.create({
          data: {
            id: retryContinuation.id,
            loopNodeRunId: input.nodeRunId,
            attempt: retryContinuation.attemptNo,
            executorType: attempt.executorType,
            status: SCHEDULED_ATTEMPT_STATUS,
            inputFingerprint: attempt.inputFingerprint,
            checkpoint: toPrismaJson({
              scheduledBy: input.attemptId,
              reasonCode: decision.reasonCode,
              failureFingerprint: localResultFingerprint ?? fingerprintJsonValue(result),
            }),
            version: 1,
          },
        });
      }

      const failedRun = await tx.loopRun.updateMany({
        where: {
          id: run.id,
          engineKind: "graph_v1",
          loopVersionId: run.loopVersionId,
          status: run.status,
          version: run.version,
          projectionVersion: run.projectionVersion,
          transitionCount: run.transitionCount,
          repeatCount: run.repeatCount,
        },
        data: {
          ...(intervention
            ? {
                status: "waiting",
                statusReason: `intervention:${decision.code}`,
              }
            : terminate
            ? {
                status: "failed",
                statusReason: decision.reasonCode,
                stopReason: decision.reasonCode,
                finishedAt: input.occurredAt,
              }
            : { status: "running" }),
          projectionVersion: { increment: 1 },
          version: { increment: 1 },
        },
      });
      if (failedRun.count !== 1) throw staleLeaseError();

      await appendRuntimeEvents(tx, [runtimeEvent({
        eventType: "loop.failure.classified",
        aggregateType: "loop_node",
        aggregateId: input.nodeRunId,
        aggregateVersion: input.nodeRunVersion + 1,
        sequence: input.nodeRunVersion + 1,
        correlationId: input.correlationId,
        causationId: input.attemptId,
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: {
          loopRunId: input.loopRunId,
          nodeKey: attempt.loopNodeRun.nodeKey,
          activationNo: attempt.loopNodeRun.activationNo,
          attemptId: input.attemptId,
          code: proposedDecision.code,
          category: proposedDecision.category,
          disposition: decision.disposition,
          proposedDisposition: proposedDecision.disposition,
          shadow: shadowFailureDecision,
          reasonCode: decision.reasonCode,
          attemptNo: decision.attemptNo,
          maxRetries: decision.maxRetries,
          ...(decision.disposition === "retry_attempt"
            ? { nextAttemptNo: retryContinuation?.attemptNo, nextAttemptId: retryContinuation?.id }
            : {}),
        },
      }), runtimeEvent({
        eventType: intervention ? "loop.node.waiting_intervention" : terminate ? "loop.node.failed" : "loop.node.ready",
        aggregateType: "loop_node",
        aggregateId: input.nodeRunId,
        aggregateVersion: input.nodeRunVersion + 1,
        sequence: input.nodeRunVersion + 1,
        correlationId: input.correlationId,
        causationId: input.attemptId,
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: {
          loopRunId: input.loopRunId,
          nodeKey: attempt.loopNodeRun.nodeKey,
          activationNo: attempt.loopNodeRun.activationNo,
          attemptId: input.attemptId,
          reason: intervention ? `intervention:${decision.code}` : terminate ? decision.reasonCode : "retry_scheduled",
        },
      })]);

      if (decision.disposition === "retry_attempt") {
        await tx.outboxMessage.createMany({
          data: [{
            id: boundedPersistenceId("loop-retry", [input.nodeRunId, String(decision.nextAttemptNo)], 128),
            topic: "loop.node.retry",
            aggregateType: "loop_node",
            aggregateId: input.nodeRunId,
            payload: toPrismaJson({
              loopRunId: input.loopRunId,
              nodeRunId: input.nodeRunId,
              nodeKey: attempt.loopNodeRun.nodeKey,
              activationNo: attempt.loopNodeRun.activationNo,
              failedAttemptId: input.attemptId,
              nextAttemptNo: decision.nextAttemptNo,
              nextAttemptId: retryContinuation?.id,
              reasonCode: decision.reasonCode,
            }),
            availableAt: input.occurredAt,
          }],
        });
      }

      let interventionInteractionId: string | null = null;
      if (intervention && run.projectId) {
        const interactionKind = "runtime_intervention" as const;
        const existingInteraction = await tx.workflowInteraction.findUnique({
          where: {
            loopNodeRunId_activationNo_attemptKey_kind: {
              loopNodeRunId: input.nodeRunId,
              activationNo: attempt.loopNodeRun.activationNo,
              attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL,
              kind: interactionKind,
            },
          },
          select: { id: true },
        });
        interventionInteractionId = existingInteraction?.id ?? null;
        if (!existingInteraction) {
          const opened = await createWorkflowInteractionRecord({
            command: {
              commandId: input.commandId ?? `failure:${input.attemptId}`,
              correlationId: input.correlationId,
              causationId: input.attemptId,
              actor: input.actor,
              payload: { decision },
              issuedAt: input.occurredAt,
            },
            projectId: run.projectId,
            taskId: run.taskId ?? null,
            loopRunId: input.loopRunId,
            loopNodeRunId: input.nodeRunId,
            activationNo: attempt.loopNodeRun.activationNo,
            kind: interactionKind,
            policySnapshot: { failureCode: decision.code, category: decision.category },
          }, tx as never);
          interventionInteractionId = opened.result.id;
          await appendRuntimeEvents(tx, opened.events);
        }
        const recipientUserId = run.task?.assigneeUserId
          ?? run.task?.createdById
          ?? (input.actor.type === "user" ? input.actor.id : null);
        if (recipientUserId) {
          await createLoopNotificationIntentInTransaction({
            projectId: run.projectId,
            loopRunId: input.loopRunId,
            loopNodeRunId: input.nodeRunId,
            recipientUserId,
            eventType: "loop.intervention.required",
            title: "Loop 需要人工介入",
            description: decision.reasonCode,
            occurredAt: input.occurredAt,
            dedupeKey: `loop-intervention:${input.nodeRunId}:${attempt.loopNodeRun.activationNo}:${decision.code}`,
            templateData: { code: decision.code, category: decision.category },
          }, tx as never);
        }
      }
      (dependencies.recordFailureDecision ?? console.info)("loop_failure_decision", {
        loopRunId: input.loopRunId,
        loopNodeRunId: input.nodeRunId,
        attemptId: input.attemptId,
        ...(interventionInteractionId ? { interactionId: interventionInteractionId } : {}),
        ...(input.commandId ? { commandId: input.commandId } : {}),
        failureFingerprint: localResultFingerprint ?? fingerprintJsonValue(result),
        category: proposedDecision.category,
        code: proposedDecision.code,
        proposedDisposition: proposedDecision.disposition,
        appliedDisposition: decision.disposition,
        duplicateSuppressed: false,
      });
      return true;
    }
    if (!routedFailure) {
      const outputValidation = validateJsonSchemaValue(currentNode.outputSchema, result.output);
      if (!outputValidation.ok) {
        throw validationError(`Loop node result output does not match outputSchema: ${outputValidation.errors.join("; ")}`);
      }
    }
    const routedTransition = agentRoutedTransition
      ?? deriveNodeTransition({
          graph,
          node: currentNode,
          result,
          ...(gateDecision === undefined ? {} : { gateDecision }),
          counters,
          limits,
        });
    let transition: DerivedNodeTransition;
    if (routedTransition.status === "routed") {
      const latestTarget = await tx.loopNodeRun.findFirst({
        where: { loopRunId: run.id, nodeKey: routedTransition.targetNodeKey },
        orderBy: { activationNo: "desc" },
        select: { activationNo: true },
      });
      transition = { ...routedTransition, targetActivationNo: (latestTarget?.activationNo ?? 0) + 1 };
    } else {
      transition = routedTransition;
    }

    // A late result from an abandoned Attempt no longer owns the AgentRun
    // lease: the platform already marked it orphaned and released the pool
    // capacity. Only the NodeRun/Attempt take the recovered result, so the
    // AgentRun update is skipped instead of failing its lease predicate.
    if (input.agentRunId !== undefined && !isLateAbandonedResult) {
      if (!localLease || input.leaseGeneration === undefined) throw staleLeaseError();
      const agentRun = await tx.agentRun.updateMany({
        where: {
          id: input.agentRunId,
          loopRunId: input.loopRunId,
          loopNodeRunId: input.nodeRunId,
          attempt: input.attemptNo,
          ...localLease.where,
          leaseGeneration: input.leaseGeneration,
          status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
          leaseExpiresAt: { gt: serverNow },
        },
        data: {
          status: routedFailure ? "failed" : "succeeded",
          structuredResult: toPrismaJson(result),
          ...(input.routeDecision === undefined ? {} : {
            checkpoint: toPrismaJson({
              ...recordValue(attempt.agentRun?.checkpoint),
              routeDecisionId: localRouteDecisionId(input.routeDecision),
            }),
          }),
          finishedAt: input.occurredAt,
          ...(checklistSuccessEndSequence === undefined ? {} : { lastEventSequence: checklistSuccessEndSequence }),
          version: { increment: 1 },
        },
      });
      if (agentRun.count !== 1) throw staleLeaseError();
      if (localLease.desktopWorkerId) {
        const releasedCapacity = await tx.agentWorker.updateMany({
          where: {
            id: localLease.desktopWorkerId,
            activeRunCount: { gt: 0 },
          },
          data: { activeRunCount: { decrement: 1 } },
        });
        if (releasedCapacity.count !== 1) throw staleLeaseError();
      }
    }
    const updatedAttempt = await tx.loopNodeAttempt.updateMany({
      where: {
        id: input.attemptId,
        loopNodeRunId: input.nodeRunId,
        attempt: input.attemptNo,
        version: input.attemptVersion,
        status: isLateAbandonedResult ? "failed" : waitingResume ? "waiting" : "running",
        ...(waitingResume
          ? { executorType: "platform", agentRunId: null }
          : input.agentRunId === undefined
          ? { claimToken: input.claimToken ?? "", claimExpiresAt: { gt: serverNow } }
          : { agentRunId: input.agentRunId }),
      },
      data: {
        status: routedFailure ? "failed" : "succeeded",
        ...(input.commandId === undefined
          ? {}
          : {
              checkpoint: toPrismaJson({
                ...(isPlainObject(attempt.checkpoint) ? attempt.checkpoint : {}),
                completedCommandId: input.commandId,
                resultFingerprint: localResultFingerprint,
                ...(input.routeDecision === undefined ? {} : { routeDecisionId: localRouteDecisionId(input.routeDecision) }),
                completedAt: input.occurredAt.toISOString(),
              }),
            }),
        ...(waitingResume
          ? {
              checkpoint: toPrismaJson({
                ...(isPlainObject(attempt.checkpoint) ? attempt.checkpoint : {}),
                completedCommandId: waitingResume.commandId,
                completedAt: input.occurredAt.toISOString(),
              }),
            }
          : {}),
        result: toPrismaJson(result),
        ...(isLateAbandonedResult
          ? {
              error: toPrismaJson({
                ...recordValue(attempt.error),
                recoveredCommandId: input.commandId,
                recoveredAt: input.occurredAt.toISOString(),
              }),
            }
          : routedFailure ? { error: toPrismaJson(result.output) } : {}),
        outputFingerprint: fingerprintJsonValue(result.output),
        finishedAt: input.occurredAt,
        version: { increment: 1 },
      },
    });
    if (updatedAttempt.count !== 1) throw staleLeaseError();

    const updatedNode = await tx.loopNodeRun.updateMany({
      where: {
        id: input.nodeRunId,
        loopRunId: input.loopRunId,
        version: input.nodeRunVersion,
        status: isLateAbandonedResult ? "ready" : waitingResume ? "waiting_input" : "running",
      },
      data: {
        status: routedFailure ? "failed" : "succeeded",
        ...(input.linuxWorkerPoolSessionId === undefined
          ? {}
          : { selectedExecutionTarget: "linux_worker_pool" }),
        ...(isLateAbandonedResult ? { waitingReason: null } : {}),
        structuredOutput: toPrismaJson(result.output),
        ...(gateDecision === undefined ? {} : { gateDecision: toPrismaJson(gateDecision) }),
        ...(transition.status === "completed" ? {} : { selectedEdgeId: transition.edge?.id ?? null }),
        finishedAt: input.occurredAt,
        version: { increment: 1 },
      },
    });
    if (updatedNode.count !== 1) throw staleLeaseError();

    const updatedRun = await tx.loopRun.updateMany({
      where: {
        id: run.id,
        engineKind: "graph_v1",
        loopVersionId: run.loopVersionId,
        status: run.status,
        version: run.version,
        projectionVersion: run.projectionVersion,
        transitionCount: run.transitionCount,
        repeatCount: run.repeatCount,
      },
      data: {
        ...(transition.status === "routed"
          ? {
              status: "running",
              transitionCount: transition.counters.transitions,
              repeatCount: transition.counters.repeats,
              usageAggregate: toPrismaJson(transition.counters),
            }
          : transition.status === "exhausted"
            ? {
                status: "exhausted",
                statusReason: transition.reason,
                stopReason: transition.reason,
                finishedAt: input.occurredAt,
              }
            : { status: "completed", finishedAt: input.occurredAt }),
        projectionVersion: { increment: 1 },
        version: { increment: 1 },
      },
    });
    if (updatedRun.count !== 1) throw staleLeaseError();
    if (transition.status === "routed") {
      await tx.loopNodeRun.create({
        data: {
          id: buildNodeRunId(input.loopRunId, transition.targetNodeKey, transition.targetActivationNo),
          loopRunId: input.loopRunId,
          nodeKey: transition.targetNodeKey,
          activationNo: transition.targetActivationNo,
          status: "ready",
          inputSnapshot: toPrismaJson(result.output),
          attemptCount: 0,
          version: 1,
          readyAt: input.occurredAt,
        },
      });
    }
    const completionEvents = [runtimeEvent({
      eventType: routedFailure ? "loop.node.failed" : "loop.node.completed",
      aggregateType: "loop_node",
      aggregateId: input.nodeRunId,
      aggregateVersion: input.nodeRunVersion + 1,
      sequence: input.nodeRunVersion + 1,
      correlationId: input.correlationId,
      actor: input.actor,
      occurredAt: input.occurredAt,
      payload: { loopRunId: input.loopRunId, attemptId: input.attemptId, transition },
    })];
    if (input.routeDecision !== undefined) {
      const routeDecision = localRouteDecisionSchema.parse(input.routeDecision);
      completionEvents.push(runtimeEvent({
        eventType: "loop.agent.route_decided",
        aggregateType: "loop_node",
        aggregateId: input.nodeRunId,
        aggregateVersion: input.nodeRunVersion + 1,
        sequence: input.nodeRunVersion + 1,
        correlationId: input.correlationId,
        causationId: input.attemptId,
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: {
          loopRunId: input.loopRunId,
          loopNodeRunId: input.nodeRunId,
          sourceNodeId: routeDecision.fromNodeId,
          targetNodeId: routeDecision.nextNodeId,
          decisionId: routeDecision.decisionId,
          reasonCode: routeDecision.reasonCode,
          summary: routeDecision.summary,
          evidence: routeDecision.evidence,
          confidence: routeDecision.confidence,
          routerContractVersion: routeDecision.routerContractVersion,
          routerContractDigest: routeDecision.routerContractDigest,
          selectedEdgeId: transition.status === "routed" ? transition.edge?.id ?? null : null,
        },
      }));
    }
    await appendRuntimeEvents(tx, completionEvents);
    return true;
  });
}

type LocalAgentRunLease = {
  desktopWorkerId?: string;
  linuxWorkerPoolSessionId?: string;
  where: { workerId: string | null; linuxWorkerPoolSessionId?: string };
};

function resolveLocalAgentRunLease(input: Pick<CompleteLoopNodeInput, "workerId" | "linuxWorkerPoolSessionId">): LocalAgentRunLease {
  const workerId = input.workerId?.trim();
  const sessionId = input.linuxWorkerPoolSessionId?.trim();
  if (Boolean(workerId) === Boolean(sessionId)) throw staleLeaseError();
  if (sessionId) {
    if (!/^[a-f0-9]{32}$/u.test(sessionId)) throw staleLeaseError();
    return {
      linuxWorkerPoolSessionId: sessionId,
      where: { workerId: null, linuxWorkerPoolSessionId: sessionId },
    };
  }
  return {
    desktopWorkerId: workerId as string,
    where: { workerId: workerId as string },
  };
}

function matchesLocalAgentRunLease(
  run: { workerId: string | null; linuxWorkerPoolSessionId: string | null },
  lease: LocalAgentRunLease | null,
): boolean {
  if (!lease) return false;
  return lease.linuxWorkerPoolSessionId !== undefined
    ? run.workerId === null && run.linuxWorkerPoolSessionId === lease.linuxWorkerPoolSessionId
    : run.workerId === lease.desktopWorkerId && run.linuxWorkerPoolSessionId === null;
}

export async function appendLoopAttemptEvents(
  input: {
    agentRunId: string;
    attemptId: string;
    workerId?: string;
    linuxWorkerPoolSessionId?: string;
    leaseGeneration: number;
    events: LoopAgentEvent[];
  },
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<void> {
  const leaseOwner = resolveLoopAttemptLeaseOwner(input);
  const batch = parseLoopEventBatchIngress({
    agentRunId: input.agentRunId,
    attemptId: input.attemptId,
    workerId: leaseOwner.auditWorkerId,
    leaseGeneration: input.leaseGeneration,
    events: input.events,
  });
  await dependencies.db.$transaction(async (tx) => {
    const serverNow = dependencies.now?.() ?? new Date();
    let checklistState: Map<string, LoopChecklistItem> | null | undefined;
    let phaseState: { phase: string | null; status: string | null } | undefined;
    for (const event of batch.events) {
      const eventRecordId = boundedPersistenceId("agent-event", [event.eventId]);
      const eventFingerprint = sha256Canonical({
        agentRunId: batch.agentRunId,
        attemptId: batch.attemptId,
        workerId: batch.workerId,
        event,
      });
      if (event.loopNodeAttemptId !== batch.attemptId || event.leaseGeneration !== batch.leaseGeneration) throw staleLeaseError();
      const [attempt, agentRun] = await Promise.all([
        tx.loopNodeAttempt.findUnique({
          where: { id: batch.attemptId },
          select: {
            id: true,
            loopNodeRunId: true,
            attempt: true,
            executorType: true,
            version: true,
            status: true,
            claimToken: true,
            claimExpiresAt: true,
            agentRunId: true,
            executionPhase: true,
            executionPhaseStatus: true,
            loopNodeRun: { select: { loopRunId: true } },
          },
        }),
        tx.agentRun.findUnique({
          where: { id: batch.agentRunId },
          select: {
            id: true,
            taskId: true,
            loopRunId: true,
            loopNodeRunId: true,
            attempt: true,
            workerId: true,
            linuxWorkerPoolSessionId: true,
            leaseGeneration: true,
            leaseExpiresAt: true,
            status: true,
          },
        }),
      ]);
      if (
        !attempt
        || attempt.status !== "running"
        || attempt.executorType !== "local"
        || attempt.agentRunId !== batch.agentRunId
        || attempt.loopNodeRunId !== event.loopNodeRunId
        || attempt.loopNodeRun.loopRunId !== event.loopRunId
        || attempt.attempt !== event.attemptNo
      ) throw staleLeaseError();
      if (
        !agentRun
        || agentRun.taskId !== null
        || agentRun.loopRunId !== event.loopRunId
        || agentRun.loopNodeRunId !== event.loopNodeRunId
        || agentRun.attempt !== event.attemptNo
        || !matchesLoopAttemptLeaseOwner(agentRun, leaseOwner)
        || agentRun.leaseGeneration !== batch.leaseGeneration
        || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
        || !agentRun.leaseExpiresAt
        || agentRun.leaseExpiresAt <= serverNow
      ) throw staleLeaseError();
      // App-server transport notifications can arrive once per token or
      // output chunk. They are intentionally not durable orchestration
      // events. Do not advance AgentRun.lastEventSequence here either:
      // doing so turns protocol chatter into a database write per token.
      // Durable lifecycle events use a monotonic `lastEventSequence < N`
      // fence below, so they can safely skip these discarded sequences.
      if (isHighFrequencyLoopAgentEventType(event.eventType)) continue;

      const existingEvent = await tx.orchestrationEvent.findUnique({
        where: { id: eventRecordId },
        select: { payload: true },
      });
      if (existingEvent) {
        if (readEventFingerprint(existingEvent.payload) === eventFingerprint) continue;
        throw validationError(`eventId was already accepted with different content: ${event.eventId}`);
      }
      if (event.eventType === "loop.checklist.created" || event.eventType === "loop.checklist.updated") {
        const payload = parseAndValidateChecklistEvent(event, {
          agentRunId: batch.agentRunId,
          attemptId: batch.attemptId,
          workerId: batch.workerId,
          leaseGeneration: batch.leaseGeneration,
        });
        checklistState ??= await loadLoopChecklistState(tx, event.loopNodeRunId, {
          loopRunId: event.loopRunId,
          loopNodeRunId: event.loopNodeRunId,
          loopNodeAttemptId: batch.attemptId,
          attemptNo: event.attemptNo,
          leaseGeneration: batch.leaseGeneration,
        });
        if (!checklistState) {
          if (event.eventType === "loop.checklist.updated") {
            throw validationError("Checklist update requires a prior checklist.created event");
          }
          checklistState = new Map();
        }
        applyLoopChecklistEvent(checklistState, event.eventType, payload);
      }
      const phaseTransition = event.eventType === EXECUTION_PHASE_EVENT_TYPE
        ? parseExecutionPhaseEvent(event)
        : null;
      const accepted = await tx.agentRun.updateMany({
        where: {
          id: batch.agentRunId,
          loopRunId: event.loopRunId,
          loopNodeRunId: event.loopNodeRunId,
          attempt: event.attemptNo,
          ...leaseOwner.where,
          leaseGeneration: batch.leaseGeneration,
          status: { in: ["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"] },
          leaseExpiresAt: { gt: serverNow },
          lastEventSequence: { lt: event.sequence },
        },
        data: { lastEventSequence: event.sequence },
      });
      if (accepted.count !== 1) throw staleLeaseError();

      // The attempt snapshot is the authoritative phase state after reload or
      // Relay restart. A repeat of the same phase/status only refreshes the
      // sample time; only a distinct transition appends durable history.
      if (phaseTransition) {
        phaseState ??= { phase: attempt.executionPhase, status: attempt.executionPhaseStatus };
        const isDistinctTransition = phaseState.phase !== phaseTransition.phase
          || phaseState.status !== phaseTransition.status;
        const persistedPhase = await tx.loopNodeAttempt.updateMany({
          where: {
            id: batch.attemptId,
            loopNodeRunId: event.loopNodeRunId,
            executorType: "local",
            agentRunId: batch.agentRunId,
            status: "running",
            version: attempt.version,
            executionPhase: phaseState.phase,
            executionPhaseStatus: phaseState.status,
          },
          data: {
            executionPhase: phaseTransition.phase,
            executionPhaseStatus: phaseTransition.status,
            executionPhaseStartedAt: phaseTransition.startedAt === null
              ? null
              : new Date(phaseTransition.startedAt),
            executionPhaseFinishedAt: phaseTransition.finishedAt === null
              ? null
              : new Date(phaseTransition.finishedAt),
            executionPhaseCode: phaseTransition.code,
            executionPhaseSummary: phaseTransition.summary,
            executionPhaseUpdatedAt: serverNow,
          },
        });
        if (persistedPhase.count !== 1) throw staleLeaseError();
        phaseState = { phase: phaseTransition.phase, status: phaseTransition.status };
        if (!isDistinctTransition) continue;
      }

      await appendRuntimeEvents(tx, [runtimeEvent({
        id: eventRecordId,
        eventType: event.eventType,
        aggregateType: "loop_node",
        aggregateId: event.loopNodeRunId,
        aggregateVersion: event.sequence,
        sequence: event.sequence,
        correlationId: event.loopRunId,
        causationId: batch.attemptId,
        actor: { type: "worker", id: batch.workerId },
        occurredAt: new Date(event.occurredAt),
        payload: {
          eventId: event.eventId,
          eventFingerprint,
          agentRunId: batch.agentRunId,
          attemptId: batch.attemptId,
          loopRunId: event.loopRunId,
          loopNodeRunId: event.loopNodeRunId,
          attemptNo: event.attemptNo,
          leaseGeneration: event.leaseGeneration,
          clientSequence: event.sequence,
          payloadSummary: event.payloadSummary,
          artifactRefs: event.artifactRefs,
        },
      })], { preserveEventIds: true, outboxAvailableAt: serverNow });
    }
  });
}

type ChecklistEventBinding = {
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
};

const EXECUTION_PHASE_EVENT_TYPE = "loop.node.execution_phase_changed";

function parseExecutionPhaseEvent(event: LoopAgentEvent) {
  const parsed = loopExecutionPhaseSchema.safeParse(event.payloadSummary);
  if (!parsed.success) throw schemaValidationError("Execution phase payload", parsed.error.issues);
  return parsed.data;
}

function assertChecklistBinding(payload: ChecklistEventBinding, expected: ChecklistEventBinding): void {
  if (
    payload.loopRunId !== expected.loopRunId
    || payload.loopNodeRunId !== expected.loopNodeRunId
    || payload.loopNodeAttemptId !== expected.loopNodeAttemptId
    || payload.attemptNo !== expected.attemptNo
    || payload.leaseGeneration !== expected.leaseGeneration
  ) throw staleLeaseError();
}

function parseAndValidateChecklistEvent(
  event: LoopAgentEvent,
  expected: { attemptId: string; agentRunId: string; workerId: string; leaseGeneration: number },
) {
  if (event.eventType === "loop.checklist.created") {
    const parsed = loopChecklistCreatedPayloadSchema.safeParse(event.payloadSummary);
    if (!parsed.success) throw schemaValidationError("Checklist created payload", parsed.error.issues);
    assertChecklistBinding(parsed.data, {
      loopRunId: event.loopRunId,
      loopNodeRunId: event.loopNodeRunId,
      loopNodeAttemptId: expected.attemptId,
      attemptNo: event.attemptNo,
      leaseGeneration: expected.leaseGeneration,
    });
    return parsed.data;
  }
  const parsed = loopChecklistUpdatedPayloadSchema.safeParse(event.payloadSummary);
  if (!parsed.success) throw schemaValidationError("Checklist updated payload", parsed.error.issues);
  assertChecklistBinding(parsed.data, {
    loopRunId: event.loopRunId,
    loopNodeRunId: event.loopNodeRunId,
    loopNodeAttemptId: expected.attemptId,
    attemptNo: event.attemptNo,
    leaseGeneration: expected.leaseGeneration,
  });
  return parsed.data;
}

async function loadLoopChecklistState(
  tx: RuntimeTx,
  nodeRunId: string,
  expected: ChecklistEventBinding,
): Promise<Map<string, LoopChecklistItem> | null> {
  const rows = await tx.orchestrationEvent.findMany({
    where: { aggregateType: "loop_node", aggregateId: nodeRunId },
    select: { eventType: true, payload: true },
    orderBy: { sequence: "asc" },
  });
  const relevant = rows
    .filter((row) => row.eventType === "loop.checklist.created" || row.eventType === "loop.checklist.updated")
    .filter((row) => recordValue(recordValue(row.payload).payloadSummary).loopNodeAttemptId === expected.loopNodeAttemptId)
    .sort((a, b) => Number(recordValue(a.payload).clientSequence ?? 0) - Number(recordValue(b.payload).clientSequence ?? 0));
  if (relevant.length === 0) return null;
  const state = new Map<string, LoopChecklistItem>();
  for (const row of relevant) {
    const envelope = recordValue(row.payload);
    const summary = envelope.payloadSummary;
    if (row.eventType === "loop.checklist.created") {
      const parsed = loopChecklistCreatedPayloadSchema.safeParse(summary);
      if (!parsed.success) throw validationError("Persisted checklist.created payload is invalid");
      assertChecklistBinding(parsed.data, expected);
      applyLoopChecklistEvent(state, "loop.checklist.created", parsed.data);
    } else {
      const parsed = loopChecklistUpdatedPayloadSchema.safeParse(summary);
      if (!parsed.success) throw validationError("Persisted checklist.updated payload is invalid");
      assertChecklistBinding(parsed.data, expected);
      applyLoopChecklistEvent(state, "loop.checklist.updated", parsed.data);
    }
  }
  return state;
}

function applyLoopChecklistEvent(
  state: Map<string, LoopChecklistItem>,
  eventType: "loop.checklist.created" | "loop.checklist.updated",
  payload: LoopChecklistCreatedPayload | LoopChecklistUpdatedPayload,
): void {
  if (eventType === "loop.checklist.created") {
    if (state.size > 0) throw validationError("Checklist can only be created once for a node Attempt");
    for (const item of (payload as LoopChecklistCreatedPayload).checklist) {
      if (state.has(item.id)) throw validationError(`Duplicate checklist item: ${item.id}`);
      state.set(item.id, item);
    }
    return;
  }
  const update = payload as LoopChecklistUpdatedPayload;
  const current = state.get(update.itemId);
  if (!current) throw validationError(`Checklist item does not exist: ${update.itemId}`);
  try {
    validateLoopChecklistTransition(current.status, update.status);
  } catch (error) {
    throw validationError(error instanceof Error ? error.message : "Invalid checklist status transition");
  }
  state.set(update.itemId, {
    ...current,
    status: update.status,
    ...(update.reason === undefined ? { reason: undefined } : { reason: update.reason }),
    evidenceRefs: update.evidenceRefs,
  });
}

/**
 * Convert a provider/Worker terminal failure into explicit terminal checklist
 * updates. This keeps a failed attempt from leaving its last item visually
 * stuck in `in_progress` after the Worker has already been released.
 */
export function buildChecklistFailureUpdates(
  checklist: readonly LoopChecklistItem[],
  reason: string,
): Array<Pick<LoopChecklistUpdatedPayload, "itemId" | "status" | "reason" | "evidenceRefs">> {
  const boundedReason = reason.trim().slice(0, 4_000) || "node_failed";
  return checklist
    .filter((item) => item.status === "not_started" || item.status === "in_progress")
    .map((item) => ({
      itemId: item.id,
      status: "failed" as const,
      reason: boundedReason,
      evidenceRefs: item.evidenceRefs,
    }));
}

/**
 * A completed provider turn is authoritative evidence that its execution has
 * ended, but the provider can still omit one or more low-frequency checklist
 * tool calls.  Do not leave that lease alive until it expires merely because
 * an observability update was missed.  Close only the unresolved items as
 * `skipped` and make the omission explicit in the durable reason.
 */
export function buildChecklistSuccessFinalizationUpdates(
  checklist: readonly LoopChecklistItem[],
): Array<Pick<LoopChecklistUpdatedPayload, "itemId" | "status" | "reason" | "evidenceRefs">> {
  return checklist
    .filter((item) => item.status === "not_started" || item.status === "in_progress")
    .map((item) => ({
      itemId: item.id,
      status: "skipped" as const,
      reason: "Worker completed the node before the AI reported this checklist item terminal.",
      evidenceRefs: item.evidenceRefs,
    }));
}

type LoopAttemptLeaseOwner = {
  auditWorkerId: string;
  where: { workerId: string | null; linuxWorkerPoolSessionId?: string };
  linuxWorkerPoolSessionId?: string;
};

function resolveLoopAttemptLeaseOwner(input: {
  workerId?: string;
  linuxWorkerPoolSessionId?: string;
}): LoopAttemptLeaseOwner {
  const workerId = input.workerId?.trim();
  const sessionId = input.linuxWorkerPoolSessionId?.trim();
  if (Boolean(workerId) === Boolean(sessionId)) {
    throw validationError("Loop event batch must identify exactly one Worker lease owner");
  }
  if (sessionId) {
    if (!/^[a-f0-9]{32}$/u.test(sessionId)) {
      throw validationError("Loop event batch Linux Worker session is invalid");
    }
    return {
      auditWorkerId: `linux-worker:${sessionId}`,
      where: { workerId: null, linuxWorkerPoolSessionId: sessionId },
      linuxWorkerPoolSessionId: sessionId,
    };
  }
  return {
    auditWorkerId: workerId as string,
    where: { workerId: workerId as string },
  };
}

function matchesLoopAttemptLeaseOwner(
  agentRun: { workerId: string | null; linuxWorkerPoolSessionId: string | null },
  leaseOwner: LoopAttemptLeaseOwner,
): boolean {
  return leaseOwner.linuxWorkerPoolSessionId !== undefined
    ? agentRun.workerId === null && agentRun.linuxWorkerPoolSessionId === leaseOwner.linuxWorkerPoolSessionId
    : agentRun.workerId === leaseOwner.auditWorkerId && agentRun.linuxWorkerPoolSessionId === null;
}

export interface ReserveEffectInput {
  id: string;
  loopRunId: string;
  nodeRunId: string;
  attemptId?: string | null;
  operationType: string;
  requestFingerprint: string;
  providerIdempotencyKey?: string | null;
  workerId?: string;
  leaseGeneration?: number;
  claimToken?: string;
  occurredAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export async function reserveEffectExecution(
  input: ReserveEffectInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<unknown> {
  assertEffectReservationInput(input);
  const effectKey = buildEffectKey(input);
  try {
    return await dependencies.db.$transaction(async (tx) => {
      await assertEffectIdentity(tx, input, dependencies.now?.() ?? new Date());
      const existing = await tx.effectExecution.findUnique({ where: { effectKey } });
      if (existing) {
        assertMatchingEffectReservation(existing, input);
        return existing;
      }

      const effect = await tx.effectExecution.create({
        data: {
          id: input.id,
          effectKey,
          loopRunId: input.loopRunId,
          nodeRunId: input.nodeRunId,
          ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
          operationType: input.operationType,
          requestFingerprint: input.requestFingerprint,
          ...(input.providerIdempotencyKey === undefined
            ? {}
            : { providerIdempotencyKey: input.providerIdempotencyKey }),
          status: "prepared",
        },
      });
      await appendRuntimeEvents(tx, [runtimeEvent({
        eventType: "loop.effect.reserved",
        aggregateType: "loop_effect",
        aggregateId: input.id,
        aggregateVersion: 1,
        sequence: 1,
        correlationId: input.correlationId,
        causationId: input.attemptId ?? input.nodeRunId,
        actor: input.actor,
        occurredAt: input.occurredAt,
        payload: {
          effectKey,
          loopRunId: input.loopRunId,
          nodeRunId: input.nodeRunId,
          attemptId: input.attemptId ?? null,
          operationType: input.operationType,
          requestFingerprint: input.requestFingerprint,
          status: "prepared",
        },
      })]);
      return effect;
    });
  } catch (error) {
    if (!isUniqueConstraint(error)) throw error;
    return dependencies.db.$transaction(async (tx) => {
      await assertEffectIdentity(tx, input, dependencies.now?.() ?? new Date());
      const existing = await tx.effectExecution.findUnique({ where: { effectKey } });
      if (!existing) throw error;
      assertMatchingEffectReservation(existing, input);
      return existing;
    });
  }
}

export interface ResolveEffectInput {
  effectKey: string;
  loopRunId: string;
  nodeRunId: string;
  attemptId?: string | null;
  operationType?: string;
  requestFingerprint?: string;
  status: "succeeded" | "failed" | "reconciliation_required";
  providerReceipt?: unknown;
  resultFingerprint?: string;
  workerId?: string;
  leaseGeneration?: number;
  claimToken?: string;
  resolvedAt: Date;
  correlationId: string;
  actor: OrchestrationActor;
}

export async function resolveEffectExecution(
  input: ResolveEffectInput,
  dependencies: RuntimeDependencies = DEFAULTS,
): Promise<void> {
  assertEffectResolutionInput(input);
  try {
    await dependencies.db.$transaction(async (tx) => {
      await assertEffectIdentity(tx, input, dependencies.now?.() ?? new Date());
      const effect = await tx.effectExecution.findUnique({ where: { effectKey: input.effectKey } });
      if (!effect) throw staleEffectError();
      assertEffectIdentityMatches(effect, input);
      if (isTerminalEffectStatus(effect.status)) {
        if (isIdenticalEffectResolution(effect, input)) return;
        throw validationError("Effect was already resolved with different result content");
      }

      const resolved = await tx.effectExecution.updateMany({
        where: {
          effectKey: input.effectKey,
          status: { in: ["prepared", "executing"] },
        },
        data: {
          status: input.status,
          ...(input.providerReceipt === undefined ? {} : { providerReceipt: toPrismaJson(input.providerReceipt) }),
          ...(input.resultFingerprint === undefined ? {} : { resultFingerprint: input.resultFingerprint }),
          resolvedAt: input.resolvedAt,
        },
      });
      if (resolved.count !== 1) throw staleEffectError();
      await appendRuntimeEvents(tx, [runtimeEvent({
        eventType: "loop.effect.resolved",
        aggregateType: "loop_effect",
        aggregateId: String(effect.id),
        aggregateVersion: 2,
        sequence: 2,
        correlationId: input.correlationId,
        causationId: input.attemptId ?? input.nodeRunId,
        actor: input.actor,
        occurredAt: input.resolvedAt,
        payload: {
          effectKey: input.effectKey,
          loopRunId: input.loopRunId,
          nodeRunId: input.nodeRunId,
          attemptId: input.attemptId ?? null,
          status: input.status,
          resultFingerprint: input.resultFingerprint ?? null,
        },
      })]);
    });
  } catch (error) {
    if (
      typeof error !== "object"
      || error === null
      || !("code" in error)
      || error.code !== "stale_effect"
      || !dependencies.db.effectExecution
    ) throw error;

    const committed = await dependencies.db.effectExecution.findUnique({
      where: { effectKey: input.effectKey },
    });
    if (!committed) throw error;
    assertEffectIdentityMatches(committed, input);
    if (!isTerminalEffectStatus(committed.status)) throw error;
    if (isIdenticalEffectResolution(committed, input)) return;
    throw validationError("Effect was already resolved with different result content");
  }
}

export async function readLoopRunProjection(
  loopRunId: string,
  dependencies: { db: RuntimeDb } = DEFAULTS,
): Promise<unknown> {
  return dependencies.db.loopRun.findUnique({
    where: { id: loopRunId, engineKind: "graph_v1" },
    include: {
      nodeRuns: { include: { attempts: true, effects: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      effects: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
}

export function buildEffectKey(input: Pick<ReserveEffectInput, "id" | "loopRunId" | "nodeRunId" | "attemptId" | "operationType">): string {
  return `effect:${sha256Canonical([
    input.loopRunId,
    input.nodeRunId,
    input.attemptId ?? null,
    input.operationType,
    input.id,
  ])}`;
}

type EffectIdentityInput = {
  loopRunId: string;
  nodeRunId: string;
  attemptId?: string | null;
  operationType?: string;
  requestFingerprint?: string;
  workerId?: string;
  leaseGeneration?: number;
  claimToken?: string;
};

async function assertEffectIdentity(
  tx: RuntimeTx,
  input: EffectIdentityInput,
  serverNow: Date,
): Promise<void> {
  const nodeRun = await tx.loopNodeRun.findUnique({
    where: { id: input.nodeRunId },
    select: { id: true, loopRunId: true },
  });
  if (!nodeRun || nodeRun.loopRunId !== input.loopRunId) throw staleLeaseError();
  if (input.attemptId === undefined || input.attemptId === null) return;

  const attempt = await tx.loopNodeAttempt.findUnique({
    where: { id: input.attemptId },
    select: {
      id: true,
      loopNodeRunId: true,
      executorType: true,
      status: true,
      agentRunId: true,
      claimToken: true,
      claimExpiresAt: true,
    },
  });
  if (!attempt || attempt.loopNodeRunId !== input.nodeRunId) throw staleLeaseError();
  if (attempt.executorType === "local") {
    if (
      attempt.status !== "running"
      || !attempt.agentRunId
      || input.workerId === undefined
      || input.leaseGeneration === undefined
    ) throw staleLeaseError();
    const agentRun = await tx.agentRun.findUnique({
      where: { id: attempt.agentRunId },
      select: {
        id: true,
        taskId: true,
        loopRunId: true,
        loopNodeRunId: true,
        workerId: true,
        leaseGeneration: true,
        leaseExpiresAt: true,
        status: true,
      },
    });
    if (
      !agentRun
      || agentRun.taskId !== null
      || agentRun.loopRunId !== input.loopRunId
      || agentRun.loopNodeRunId !== input.nodeRunId
      || agentRun.workerId !== input.workerId
      || agentRun.leaseGeneration !== input.leaseGeneration
      || !["claimed", "starting", "running", "waiting_approval", "waiting_tui_interaction"].includes(agentRun.status)
      || !agentRun.leaseExpiresAt
      || agentRun.leaseExpiresAt <= serverNow
    ) throw staleLeaseError();
  }
  if (
    attempt.executorType === "platform"
    && (
      attempt.status !== "running"
      || attempt.agentRunId !== null
      || input.claimToken === undefined
      || attempt.claimToken !== input.claimToken
      || !attempt.claimExpiresAt
      || attempt.claimExpiresAt <= serverNow
    )
  ) throw staleLeaseError();
}

function assertEffectReservationInput(input: ReserveEffectInput): void {
  assertBoundedText(input.id, "Effect id", 128);
  assertBoundedText(input.loopRunId, "Effect LoopRun id", 96);
  assertBoundedText(input.nodeRunId, "Effect NodeRun id", 96);
  if (input.attemptId !== undefined && input.attemptId !== null) {
    assertBoundedText(input.attemptId, "Effect attempt id", 128);
  }
  assertBoundedText(input.operationType, "Effect operation type", 96);
  assertBoundedText(input.requestFingerprint, "Effect request fingerprint", 128);
  if (input.providerIdempotencyKey !== undefined && input.providerIdempotencyKey !== null) {
    assertBoundedText(input.providerIdempotencyKey, "Effect provider idempotency key", 191);
  }
  assertOptionalEffectLease(input);
  if (input.claimToken !== undefined) assertBoundedText(input.claimToken, "Effect claim token", 128);
  assertValidDate(input.occurredAt, "Effect reservation occurredAt");
}

function assertEffectResolutionInput(input: ResolveEffectInput): void {
  assertBoundedText(input.effectKey, "Effect key", 191);
  assertBoundedText(input.loopRunId, "Effect LoopRun id", 96);
  assertBoundedText(input.nodeRunId, "Effect NodeRun id", 96);
  if (
    input.status !== "succeeded"
    && input.status !== "failed"
    && input.status !== "reconciliation_required"
  ) {
    throw validationError("Effect resolution status is invalid");
  }
  if (input.attemptId !== undefined && input.attemptId !== null) {
    assertBoundedText(input.attemptId, "Effect attempt id", 128);
  }
  if (input.operationType !== undefined) assertBoundedText(input.operationType, "Effect operation type", 96);
  if (input.requestFingerprint !== undefined) {
    assertBoundedText(input.requestFingerprint, "Effect request fingerprint", 128);
  }
  if (input.resultFingerprint !== undefined) {
    assertBoundedText(input.resultFingerprint, "Effect result fingerprint", 128);
  }
  assertOptionalEffectLease(input);
  if (input.claimToken !== undefined) assertBoundedText(input.claimToken, "Effect claim token", 128);
  if (input.providerReceipt !== undefined) toPrismaJson(input.providerReceipt);
  assertValidDate(input.resolvedAt, "Effect resolution resolvedAt");
}

function assertOptionalEffectLease(input: { workerId?: string; leaseGeneration?: number }): void {
  if (input.workerId !== undefined) assertBoundedText(input.workerId, "Effect worker id", 96);
  if (
    input.leaseGeneration !== undefined
    && (!Number.isInteger(input.leaseGeneration) || input.leaseGeneration <= 0)
  ) throw validationError("Effect lease generation is invalid");
}

function assertMatchingEffectReservation(effect: Record<string, unknown>, input: ReserveEffectInput): void {
  if (
    effect.id !== input.id
    || effect.loopRunId !== input.loopRunId
    || effect.nodeRunId !== input.nodeRunId
    || normalizeNullable(effect.attemptId) !== normalizeNullable(input.attemptId)
    || effect.operationType !== input.operationType
    || effect.requestFingerprint !== input.requestFingerprint
    || normalizeNullable(effect.providerIdempotencyKey) !== normalizeNullable(input.providerIdempotencyKey)
  ) {
    throw validationError("Effect reservation conflicts with its persisted logical identity or request fingerprint");
  }
}

function assertEffectIdentityMatches(effect: Record<string, unknown>, input: EffectIdentityInput): void {
  if (
    effect.loopRunId !== input.loopRunId
    || effect.nodeRunId !== input.nodeRunId
    || normalizeNullable(effect.attemptId) !== normalizeNullable(input.attemptId)
  ) throw staleLeaseError();
  if (
    (input.operationType !== undefined && effect.operationType !== input.operationType)
    || (input.requestFingerprint !== undefined && effect.requestFingerprint !== input.requestFingerprint)
  ) throw validationError("Effect receipt conflicts with its reserved operation or request fingerprint");
}

function isTerminalEffectStatus(value: unknown): boolean {
  return value === "succeeded" || value === "failed" || value === "reconciliation_required";
}

function isIdenticalEffectResolution(effect: Record<string, unknown>, input: ResolveEffectInput): boolean {
  return effect.status === input.status
    && normalizeNullable(effect.resultFingerprint) === normalizeNullable(input.resultFingerprint)
    && canonicalJson(effect.providerReceipt ?? null) === canonicalJson(input.providerReceipt ?? null);
}

function normalizeNullable(value: unknown): unknown {
  return value === undefined ? null : value;
}

function assertBoundedText(value: unknown, name: string, maxLength: number): asserts value is string {
  if (typeof value !== "string" || !value || value.length > maxLength) {
    throw validationError(`${name} is invalid`);
  }
}

function parseParentLoopIdentity(value: unknown): CreateGraphLoopRunInput["parent"] {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw validationError("Parent Loop identity is invalid");
  assertBoundedText(value.loopRunId, "Parent LoopRun id", 96);
  assertBoundedText(value.nodeRunId, "Parent NodeRun id", 96);
  assertBoundedText(value.attemptId, "Parent attempt id", 128);
  return {
    loopRunId: value.loopRunId,
    nodeRunId: value.nodeRunId,
    attemptId: value.attemptId,
  };
}

function parseScheduledTaskRunId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[a-f0-9]{32}$/u.test(value)) {
    throw validationError("Scheduled task Run id is invalid");
  }
  return value;
}

function parseChildScheduledTaskRunId(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const scheduledTaskRunId = value.scheduledTaskRunId;
  if (scheduledTaskRunId === undefined) return undefined;
  if (typeof scheduledTaskRunId !== "string" || !/^[a-f0-9]{32}$/u.test(scheduledTaskRunId)) {
    throw validationError("Child scheduled task Run reference is invalid");
  }
  return scheduledTaskRunId;
}

function parseRunBindingSnapshot(value: unknown): {
  id: string;
  projectId: string;
  loopDefinitionId: string;
  activeVersionId: string;
  versionPolicy: "latest" | "pinned";
  version: number;
} {
  if (!isPlainObject(value)) throw validationError("Loop binding snapshot is invalid");
  assertBoundedText(value.id, "Loop binding snapshot id", 96);
  assertBoundedText(value.projectId, "Loop binding snapshot project id", 64);
  assertBoundedText(value.loopDefinitionId, "Loop binding snapshot definition id", 96);
  assertBoundedText(value.activeVersionId, "Loop binding snapshot active version id", 96);
  const parameterOverrides = isPlainObject(value.parameterOverrides) ? value.parameterOverrides : {};
  const versionPolicyValue = value.versionPolicy ?? parameterOverrides.versionPolicy;
  const versionPolicy = versionPolicyValue === undefined
    ? "latest"
    : versionPolicyValue === "latest" || versionPolicyValue === "pinned"
      ? versionPolicyValue
      : (() => { throw validationError("Loop binding snapshot version policy is invalid"); })();
  if (value.status !== "enabled" || !Number.isInteger(value.version) || (value.version as number) < 1) {
    throw validationError("Loop binding snapshot state is invalid");
  }
  return {
    id: value.id,
    projectId: value.projectId,
    loopDefinitionId: value.loopDefinitionId,
    activeVersionId: value.activeVersionId,
    versionPolicy,
    version: value.version as number,
  };
}

function assertValidDate(value: Date, name: string): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw validationError(`${name} is invalid`);
}

function deriveNodeTransition(input: {
  graph: LoopGraph;
  node: LoopNodeDefinition;
  result: LoopNodeResult;
  gateDecision?: GateDecision;
  counters: TransitionCounters;
  limits: { maxRepeatCount: number; maxTransitions: number };
}): CalculatedNodeTransition {
  const isGateNode = input.node.type === "policy_gate" || input.node.type === "human_gate";
  if (input.gateDecision && !isGateNode) {
    throw validationError("Only gate nodes accept a GateDecision");
  }
  if (input.node.type === "end") {
    if (input.graph.edges.some((edge) => edge.source === input.node.key)) {
      throw validationError("End nodes cannot have outgoing transitions");
    }
    return { status: "completed" };
  }

  if (input.gateDecision) {
    if (input.result.outcome !== input.gateDecision.outcome) {
      throw validationError("Gate result outcome does not match its decision");
    }
    const transition = transitionLoopNode({
      graph: input.graph,
      nodeKey: input.node.key,
      decision: input.gateDecision,
      counters: input.counters,
      limits: input.limits,
    });
    return { ...transition, targetNodeKey: transition.edge.target };
  }
  if (isGateNode) {
    throw validationError("Gate nodes require a deterministic GateDecision");
  }

  const edge = selectNextEdge({
    graph: input.graph,
    nodeKey: input.node.key,
    outcome: input.result.outcome,
    data: input.result.output,
  });
  const budget = applyTransitionBudget({
    counters: input.counters,
    edge,
    limits: input.limits,
    progressFingerprint: fingerprintJsonValue({
      targetNodeId: edge.target,
      outcome: input.result.outcome,
      reasonCode: edge.outcome,
      output: input.result.output,
      failure: input.result.failure ?? null,
    }),
  });
  return budget.ok
    ? { status: "routed", edge, targetNodeKey: edge.target, counters: budget.counters }
    : { status: "exhausted", edge, targetNodeKey: edge.target, reason: budget.reason };
}

/** Resolve authored identities first; accept a display label only when unambiguous. */
function resolveSuggestedRouteNode(graph: LoopGraph, requested: string): LoopNodeDefinition | null {
  const identity = graph.nodes.find((node) => node.key === requested || stableNodeId(node) === requested);
  if (identity) return identity;
  const labels = graph.nodes.filter((node) => node.label === requested);
  return labels.length === 1 ? labels[0]! : null;
}

/**
 * Resolves the node a failed stage asked to return to.
 *
 * The drawn edges are the default forward path, not a whitelist, so any
 * non-start node in the frozen snapshot is a legal destination. Only an
 * explicit, non-self suggestion produces a route; anything missing, unknown or
 * pointing back at the current node keeps the Run in the ordinary
 * retry/intervention path so a garbled stage result cannot silently re-loop.
 */
function suggestedRouteTarget(
  graph: LoopGraph,
  currentNode: LoopNodeDefinition,
  result: LoopNodeResult,
): string | null {
  const requested = result.failure?.suggestedRoute?.trim();
  if (!requested) return null;
  const target = resolveSuggestedRouteNode(graph, requested);
  if (!target || target.type === "start" || target.key === currentNode.key) return null;
  return target.key;
}

/**
 * Counter and `selectedEdgeId` columns cap identifiers at 96 characters. Node
 * keys may be nearly that long on their own, so an over-long virtual route is
 * folded into a stable digest instead of being written through and rejected by
 * the database. Short keys keep the readable `decision:<node>` form.
 */
function virtualDecisionEdgeId(targetNodeKey: string): string {
  const direct = `decision:${targetNodeKey}`;
  if (direct.length <= 96) return direct;
  const digest = createHash("sha256").update(targetNodeKey).digest("hex").slice(0, 32);
  return `decision:${digest}`;
}

function deriveAgentRouteTransition(input: {
  graph: LoopGraph;
  node: LoopNodeDefinition;
  loopVersionId: string;
  routeDecision: unknown;
  result: LoopNodeResult;
  runGraphSnapshot: unknown;
  graphDigest: string | null;
  counters: TransitionCounters;
  limits: { maxRepeatCount: number; maxTransitions: number };
}): CalculatedNodeTransition {
  const decision = localRouteDecisionSchema.parse(input.routeDecision);
  const v2Snapshot = runGraphSnapshotV2Schema.safeParse(input.runGraphSnapshot);
  const v1Snapshot = runGraphSnapshotSchema.safeParse(input.runGraphSnapshot);
  const snapshot = v2Snapshot.success ? v2Snapshot.data : v1Snapshot.success ? v1Snapshot.data : null;
  if (!snapshot || input.graphDigest !== snapshot.graphDigest || decision.snapshotDigest !== snapshot.graphDigest) {
    throw Object.assign(new Error("Route decision snapshot digest does not match the persisted run snapshot"), { code: "route_decision_invalid" });
  }
  const snapshotLoop = snapshot.loopVersions.find((version) => version.loopVersionId === input.loopVersionId);
  const snapshotNode = snapshotLoop?.graph.nodes.find((node) => node.key === input.node.key);
  if (!snapshotNode || stableNodeId(snapshotNode) !== decision.fromNodeId) {
    throw Object.assign(new Error("Route decision source node does not match the persisted run snapshot"), { code: "route_decision_invalid" });
  }
  const snapshotTarget = snapshotLoop?.graph.nodes.find((node) => stableNodeId(node) === decision.nextNodeId);
  if (!snapshotTarget || snapshotTarget.type === "start") {
    throw Object.assign(new Error("Route decision target is outside the current Loop snapshot"), { code: "route_decision_invalid" });
  }
  const target = input.graph.nodes.find((node) => stableNodeId(node) === decision.nextNodeId);
  if (!target || target.type === "start") {
    throw Object.assign(new Error("Route decision target is absent from the current Loop graph"), { code: "route_decision_invalid" });
  }
  const edge = input.graph.edges.find((candidate) => candidate.source === input.node.key && candidate.target === target.key);
  const decisionKey = edge?.id ?? `decision:${target.key}`;
  const targetTraversals = input.counters.edgeTraversals[decisionKey] ?? 0;
  const previousProgress = input.counters.progressFingerprints?.[decisionKey];
  const legacyRepeatBudget = input.counters.progressFingerprints === undefined;
  const progressFingerprint = fingerprintJsonValue({
    targetNodeId: target.key,
    reasonCode: decision.reasonCode,
    summary: decision.summary,
    output: input.result.output,
    failure: input.result.failure ?? null,
  });
  const noProgress = legacyRepeatBudget
    || (previousProgress !== undefined && previousProgress === progressFingerprint);
  if (input.counters.transitions + 1 >= input.limits.maxTransitions) {
    return { status: "exhausted", edge: edge ?? null, targetNodeKey: target.key, reason: "max_transitions_exhausted" };
  }
  if (targetTraversals >= input.limits.maxRepeatCount && noProgress) {
    return { status: "exhausted", edge: edge ?? null, targetNodeKey: target.key, reason: "max_repeat_count_exhausted" };
  }
  if (edge?.maxTraversals !== undefined && targetTraversals + 1 > edge.maxTraversals && noProgress) {
    return { status: "exhausted", edge, targetNodeKey: target.key, reason: "edge_max_traversals_exhausted" };
  }
  return {
    status: "routed",
    edge: edge ?? null,
    targetNodeKey: target.key,
    counters: {
      transitions: input.counters.transitions + 1,
      repeats: input.counters.repeats + (targetTraversals > 0 && noProgress ? 1 : 0),
      edgeTraversals: { ...input.counters.edgeTraversals, [decisionKey]: targetTraversals + 1 },
      progressFingerprints: {
        ...input.counters.progressFingerprints,
        [decisionKey]: progressFingerprint,
      },
    },
  };
}

function nodeSupportsExecutionTarget(
  node: LoopNodeDefinition,
  executionTarget: "platform" | "local",
): boolean {
  if (node.type === "platform_action" && node.executionTarget === "worker") return executionTarget === "local";
  if (node.type === "extension_action") return executionTarget === "local";
  if (node.type === "agent_action" || node.type === "platform_action") {
    return node.executionTarget === "either" || node.executionTarget === executionTarget;
  }
  return executionTarget === "platform";
}

function assertExecutorAgentRunPair(input: ActivateLoopNodeInput): void {
  if (input.executionTarget !== "platform" && input.executionTarget !== "local") {
    throw validationError("Activation execution target must be platform or local");
  }
  const hasAgentRun = isPlainObject(input.agentRun);
  if (input.agentRun !== undefined && !hasAgentRun) {
    throw validationError("AgentRun specification must be an object");
  }
  if ((input.executionTarget === "local") !== hasAgentRun) {
    throw validationError("Local activation requires one AgentRun and platform activation forbids it");
  }
  if (!Number.isInteger(input.nodeRunVersion) || input.nodeRunVersion <= 0) {
    throw validationError("NodeRun version must be a positive integer");
  }
  if (!hasAgentRun) return;
  const agentRun = input.agentRun as NonNullable<ActivateLoopNodeInput["agentRun"]>;
  for (const [name, value, maxLength] of [
    ["AgentRun id", agentRun.id, 96],
    ["Agent profile id", agentRun.agentProfileId, 96],
  ] as const) {
    assertBoundedText(value, name, maxLength);
  }
  if (agentRun.projectId !== undefined && agentRun.projectId !== null) {
    assertBoundedText(agentRun.projectId, "AgentRun project id", 64);
  }
  fingerprintJsonValue(agentRun.inputSnapshot);
}

export function parsePublishedLoopVersionGraph(value: unknown): LoopGraph {
  try {
    return parsePublishedLoopGraph(value);
  } catch {
    const legacy = loopGraphSchema.safeParse(value);
    if (!legacy.success) throw schemaValidationError("LoopVersion graph", legacy.error.issues);
    throw validationError("LoopVersion graph is invalid");
  }
}

function parseLoopNodeResult(value: unknown): LoopNodeResult {
  const parsed = loopNodeResultSchema.safeParse(value);
  if (!parsed.success) throw schemaValidationError("Loop node result", parsed.error.issues);
  return parsed.data;
}

function parseGateDecision(value: unknown): GateDecision {
  const parsed = gateDecisionSchema.safeParse(value);
  if (!parsed.success) throw schemaValidationError("Gate decision", parsed.error.issues);
  return parsed.data;
}

function localRouteDecisionId(value: unknown): string {
  const parsed = localRouteDecisionSchema.parse(value);
  return parsed.decisionId;
}

function parseTransitionCounters(value: unknown): TransitionCounters {
  const parsed = loopTransitionCountersSchema.safeParse(value);
  if (!parsed.success) throw schemaValidationError("LoopRun transition counters", parsed.error.issues);
  return {
    transitions: parsed.data.transitions,
    repeats: parsed.data.repeats,
    edgeTraversals: parsed.data.edgeTraversals,
    ...(parsed.data.progressFingerprints === undefined
      ? {}
      : { progressFingerprints: parsed.data.progressFingerprints }),
  };
}

function parseRuntimeBudget(value: unknown) {
  const parsed = loopRuntimeBudgetSchema.safeParse(value);
  if (!parsed.success) throw schemaValidationError("LoopRun budget snapshot", parsed.error.issues);
  return parsed.data;
}

function parseLoopEventBatchIngress(input: {
  agentRunId: string;
  attemptId: string;
  workerId: string;
  leaseGeneration: number;
  events: LoopAgentEvent[];
}) {
  const allowedKeys = new Set(["agentRunId", "attemptId", "workerId", "leaseGeneration", "events"]);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw validationError("Loop event batch contains unknown fields");
  }
  if (!input.attemptId || input.attemptId.length > 128) {
    throw validationError("Loop event batch attemptId is invalid");
  }
  const parsed = loopAgentEventBatchSchema.safeParse({
    agentRunId: input.agentRunId,
    workerId: input.workerId,
    leaseGeneration: input.leaseGeneration,
    events: input.events,
  });
  if (!parsed.success) throw schemaValidationError("Loop event batch", parsed.error.issues);
  return { ...parsed.data, attemptId: input.attemptId };
}

function schemaValidationError(
  name: string,
  issues: readonly { path: PropertyKey[]; message: string }[],
): Error & { code: "validation_failed" } {
  const details = issues.map((issue) => `${issue.path.map(String).join(".") || name}: ${issue.message}`).join("; ");
  return validationError(`${name} is invalid: ${details}`);
}

function buildNodeRunId(loopRunId: string, nodeKey: string, activationNo: number): string {
  return boundedPersistenceId("loop-node", [loopRunId, nodeKey, String(activationNo)], 96);
}

function toWorkflowDecisionActor(actor: OrchestrationActor): Extract<OrchestrationActor, { type: "user" | "agent" | "system" }> {
  return actor.type === "worker" ? { type: "system", id: `worker:${actor.id}` } : actor;
}

function runtimeEvent(input: {
  id?: string;
  eventType: string;
  aggregateType: "run" | "loop_node" | "loop_effect" | "workflow_interaction" | "worker_pool_session";
  aggregateId: string;
  aggregateVersion: number;
  sequence: number;
  correlationId: string;
  causationId?: string;
  commandId?: string;
  actor: OrchestrationActor;
  occurredAt: Date;
  payload: JsonRecord;
}) {
  return createEventEnvelope({
    id: input.id ?? boundedPersistenceId("event", [input.eventType, input.aggregateId, String(input.sequence), input.correlationId]),
    eventType: input.eventType,
    aggregate: { type: input.aggregateType, id: input.aggregateId, version: input.aggregateVersion },
    sequence: input.sequence,
    correlationId: input.correlationId,
    ...(input.causationId === undefined ? {} : { causationId: input.causationId }),
    ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
    actor: input.actor,
    occurredAt: input.occurredAt,
    payload: input.payload,
  });
}

async function appendRuntimeEvents(
  tx: RuntimeTx,
  events: readonly OrchestrationEventEnvelope[],
  options: { preserveEventIds?: boolean; outboxAvailableAt?: Date } = {},
): Promise<void> {
  const sequencedEvents: OrchestrationEventEnvelope[] = [];
  for (const event of events) {
    const sequence = await tx.orchestrationAggregateSequence.upsert({
      where: { aggregateType_aggregateId: { aggregateType: event.aggregateType, aggregateId: event.aggregateId } },
      create: { aggregateType: event.aggregateType, aggregateId: event.aggregateId, sequence: 1 },
      update: { sequence: { increment: 1 } },
    });
    sequencedEvents.push({
      ...event,
      id: options.preserveEventIds
        ? event.id
        : boundedPersistenceId("event", [event.eventType, event.aggregateId, String(sequence.sequence), event.correlationId]),
      sequence: sequence.sequence,
    });
  }
  if (sequencedEvents.length === 0) return;

  const eventRows: Prisma.OrchestrationEventCreateManyInput[] = sequencedEvents.map((event) => ({
    id: event.id,
    eventType: event.eventType,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    aggregateVersion: event.aggregateVersion,
    sequence: event.sequence,
    correlationId: event.correlationId,
    ...(event.causationId === undefined ? {} : { causationId: event.causationId }),
    ...(event.commandId === undefined ? {} : { commandId: event.commandId }),
    actorType: event.actorType,
    actorId: event.actorId,
    occurredAt: event.occurredAt.toISOString(),
    payload: toPrismaJson(event.payload),
  }));
  await tx.orchestrationEvent.createMany({ data: eventRows });

  const outboxRows: Prisma.OutboxMessageCreateManyInput[] = sequencedEvents.map((event) => ({
    id: boundedPersistenceId("outbox", [event.id]),
    topic: "orchestration.event",
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    payload: toPrismaJson({ ...event, occurredAt: event.occurredAt.toISOString() }),
    availableAt: options.outboxAvailableAt ?? event.occurredAt,
  }));
  await tx.outboxMessage.createMany({ data: outboxRows });
}

function isValidWaitingResume(checkpointValue: unknown, resume: WaitingResume, serverNow: Date): boolean {
  if (!isPlainObject(checkpointValue) || checkpointValue.waitingReason !== resume.waitingReason) return false;
  if (resume.waitingReason === "timer") {
    if (typeof checkpointValue.wakeAt !== "string") return false;
    const wakeAt = new Date(checkpointValue.wakeAt);
    return Number.isFinite(wakeAt.getTime()) && wakeAt <= serverNow;
  }
  if (resume.waitingReason === "child_loop") {
    return typeof resume.childLoopRunId === "string"
      && checkpointValue.childLoopRunId === resume.childLoopRunId;
  }
  if (
    checkpointValue.callbackId !== resume.callbackId
    || typeof checkpointValue.secretHash !== "string"
    || checkpointValue.secretHash.length !== 64
    || resume.secretHash === undefined
  ) return false;
  const storedHash = Buffer.from(checkpointValue.secretHash, "hex");
  const providedHash = Buffer.from(resume.secretHash, "hex");
  if (
    storedHash.length !== 32
    || providedHash.length !== 32
    || !timingSafeEqual(storedHash, providedHash)
  ) throw policyDenied("Loop callback credential is invalid");
  return true;
}

function graphRunResult(run: { id: string; engineKind: string | null }): { id: string; engineKind: "graph_v1" } {
  if (run.engineKind !== "graph_v1") throw Object.assign(new Error("Trigger receipt is not associated with a graph run"), { code: "validation_failed" });
  return { id: run.id, engineKind: "graph_v1" };
}

export function fingerprintJsonValue(value: unknown): string {
  return `fingerprint:${sha256Canonical(value)}`;
}

function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw validationError("JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((child) => child === undefined ? "null" : canonicalJson(child)).join(",")}]`;
  }
  if (!isPlainObject(value)) throw validationError("Value must be JSON serializable");
  return `{${Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(",")}}`;
}

function toPrismaJson(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  if (value === null) return Prisma.JsonNull;
  const nested = toNestedPrismaJson(value);
  return nested === null ? Prisma.JsonNull : nested;
}

function toNestedPrismaJson(value: unknown): Prisma.InputJsonValue | null {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw validationError("JSON numbers must be finite");
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((child) => child === undefined ? null : toNestedPrismaJson(child));
  }
  if (!isPlainObject(value)) throw validationError("Value must be JSON serializable");
  const result: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child !== undefined) result[key] = toNestedPrismaJson(child);
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export interface ResumedPageHandoff {
  interactionId: string;
  submissionId: string;
  answers: Record<string, unknown>;
  body: string;
  submittedAt: string;
  /** Attempt that owned the page and could not confirm the callback. */
  supersededAttemptKey: string | null;
  /** Attempt that already took the answer; null while it is still available. */
  consumedByAttemptKey: string | null;
}

/**
 * Reads the one-shot answer handoff stored on an expired page interaction. The
 * record shape is owned together with the writer above so the claiming side can
 * never drift from what was persisted.
 */
export function readResumedPageHandoff(
  interactionId: string,
  policySnapshot: unknown,
): ResumedPageHandoff | null {
  const handoff = recordValue(recordValue(policySnapshot).resumedHandoff);
  const submissionId = typeof handoff.submissionId === "string" && handoff.submissionId.length > 0
    ? handoff.submissionId
    : null;
  if (submissionId === null) return null;
  return {
    interactionId,
    submissionId,
    answers: recordValue(handoff.answers),
    body: typeof handoff.body === "string" ? handoff.body : "",
    submittedAt: typeof handoff.submittedAt === "string" ? handoff.submittedAt : "",
    supersededAttemptKey: typeof handoff.supersededAttemptKey === "string"
      ? handoff.supersededAttemptKey
      : null,
    consumedByAttemptKey: typeof handoff.consumedByAttemptKey === "string"
      ? handoff.consumedByAttemptKey
      : null,
  };
}

function hasStatus(statuses: readonly string[], status: string): boolean {
  return statuses.includes(status);
}

/**
 * Failure code stamped on the Attempt a recovery path gives up on. The reason
 * is carried through so "the process was replaced" and "the process abandoned
 * this Attempt" stay distinguishable in the Attempt record.
 */
function recoveryReason(exitReason: string | null | undefined): string {
  if (exitReason === WORKER_PROCESS_REPLACED_REASON) return WORKER_PROCESS_REPLACED_REASON;
  if (exitReason === WORKER_ATTEMPT_ABANDONED_REASON) return WORKER_ATTEMPT_ABANDONED_REASON;
  return "lease_expired";
}

/** Interaction id carried by a `tui_page_interaction:<id>` waiting reason. */
function parseTuiPageInteractionId(waitingReason: unknown): string | null {
  if (typeof waitingReason !== "string") return null;
  if (!waitingReason.startsWith(TUI_PAGE_INTERACTION_WAITING_REASON_PREFIX)) return null;
  const interactionId = waitingReason.slice(TUI_PAGE_INTERACTION_WAITING_REASON_PREFIX.length);
  return interactionId.length > 0 && interactionId.length <= 96 ? interactionId : null;
}

function recordValue(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function readEventFingerprint(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const fingerprintValue = (payload as { eventFingerprint?: unknown }).eventFingerprint;
  return typeof fingerprintValue === "string" ? fingerprintValue : null;
}

function staleLeaseError(): Error & { code: "stale_lease" } {
  return Object.assign(new Error("Stale or expired loop attempt lease"), { code: "stale_lease" as const });
}

function staleEffectError(): Error & { code: "stale_effect" } {
  return Object.assign(new Error("Effect has already been resolved or is stale"), { code: "stale_effect" as const });
}

function validationError(message: string): Error & { code: "validation_failed" } {
  return Object.assign(new Error(message), { code: "validation_failed" as const });
}

function preparationLeaseLostError(): Error & { code: "preparation_lease_lost" } {
  return Object.assign(new Error("Scheduled task preparation lease was lost"), {
    code: "preparation_lease_lost" as const,
  });
}

function loopBindingUnavailableError(): Error & { code: "loop_binding_unavailable" } {
  return Object.assign(new Error("Loop definition is archived"), {
    code: "loop_binding_unavailable" as const,
  });
}

function policyDenied(message: string): Error & { code: "policy_denied" } {
  return Object.assign(new Error(message), { code: "policy_denied" as const });
}

function isUniqueConstraint(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2002";
}

function isSerializationConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2034";
}
