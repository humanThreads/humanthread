import {
  createEventEnvelope,
} from "@humanthread/orchestration-core";
import {
  decisionRunGraphSnapshotSchema,
  loopAuthoringGraphSchema,
  type OrchestrationCommand,
  type OrchestrationEventEnvelope,
} from "@humanthread/shared";

import { invalidateLoopRunAgentLeases } from "./agent-orchestration";
import type { Prisma } from "@prisma/client";
import { boundedPersistenceId } from "./bounded-id";
import {
  executeIdempotentCommand,
  OrchestrationPersistenceError,
  type OrchestrationCommandDb,
  type OrchestrationEventsTx,
} from "./orchestration-events";
import { prisma } from "./prisma";

type JsonRecord = Record<string, unknown>;

/**
 * `waiting` is included deliberately: a run parked on human intervention has
 * may retain obsolete executors after a transient upstream failure. Restart
 * atomically fences them before opening a replacement. A `running` Run is
 * accepted only by the orphan recovery check below.
 */
const RESTARTABLE_RUN_STATUSES = new Set(["failed", "exhausted", "cancelled", "completed", "waiting", "running"]);

export interface LoopNodeRestartTx extends OrchestrationEventsTx {
  agentRun: Pick<Prisma.TransactionClient["agentRun"], "findMany" | "updateMany">;
  agentWorker: Pick<Prisma.TransactionClient["agentWorker"], "updateMany">;
  loopNodeAttempt: { updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }> };
  loopRun: {
    findUnique(args: { where: { id: string }; select: JsonRecord }): Promise<JsonRecord | null>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
  };
  loopNodeRun: {
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    findFirst(args: {
      where: JsonRecord;
      orderBy: JsonRecord | JsonRecord[];
      select: JsonRecord;
    }): Promise<JsonRecord | null>;
    create(args: { data: JsonRecord }): Promise<unknown>;
  };
  workflowInteraction: {
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
  };
}

export interface LoopNodeRestartDb extends OrchestrationCommandDb<LoopNodeRestartTx> {}

export interface RestartLoopRunFromNodeInput {
  loopRunId: string;
  /**
   * Explicit recovery node. Omitted by `continueLoopRun`, which resolves the
   * node that actually failed so the loop resumes where it stopped instead of
   * replaying already successful stages.
   */
  targetNodeKey?: string;
  reason?: string;
  actorUserId: string;
  commandId: string;
  occurredAt: Date;
  /**
   * Starts a new optimization budget for this Run. Used by "continue" after a
   * budget exhaustion so previously successful stages are kept while the loop
   * gets a clean transition/repeat/attempt budget.
   */
  resetCounters?: boolean;
}

export interface RestartLoopRunFromNodeResult {
  loopRunId: string;
  nodeKey: string;
  nodeRunId: string;
  activationNo: number;
  loopRunVersion: number;
}

const DEFAULTS: { db: LoopNodeRestartDb } = {
  db: prisma as unknown as LoopNodeRestartDb,
};

export async function restartLoopRunFromNode(
  input: RestartLoopRunFromNodeInput,
  dependencies: { db: LoopNodeRestartDb } = DEFAULTS,
): Promise<RestartLoopRunFromNodeResult> {
  assertText(input.loopRunId, "Loop Run id");
  assertText(input.actorUserId, "Restart actor user id");
  assertText(input.commandId, "Restart command id");
  if (Number.isNaN(input.occurredAt.getTime())) throw validationError("Restart time is invalid");
  const reason = (input.reason ?? "").trim();
  if (reason.length > 2_000) throw validationError("Restart reason is too long");

  const command: OrchestrationCommand<JsonRecord> = {
    commandId: input.commandId,
    correlationId: `loop:${input.loopRunId}`,
    actor: { type: "user", id: input.actorUserId },
    payload: { action: "restart_from_node", ...(input.targetNodeKey ? { nodeKey: input.targetNodeKey } : {}) },
    issuedAt: input.occurredAt,
  };
  return executeIdempotentCommand({
    command,
    aggregate: { type: "run", id: input.loopRunId },
    db: dependencies.db,
    transactionOptions: { isolationLevel: "Serializable" },
    apply: async (tx) => {
      const continueMode = input.targetNodeKey === undefined;
      const run = await tx.loopRun.findUnique({
        where: { id: input.loopRunId },
        select: {
          id: true,
          status: true,
          statusReason: true,
          stopReason: true,
          version: true,
          projectionVersion: true,
          inputSnapshot: true,
          runGraphSnapshot: true,
          loopVersion: { select: { graph: true } },
        },
      });
      if (!run) throw validationError("Loop Run not found");
      const status = requiredText(run.status, "Loop Run status");
      if (!RESTARTABLE_RUN_STATUSES.has(status)) throw validationError("Loop Run is not restartable");
      const resetCounters = input.resetCounters === true;
      const graph = rootGraphFromRun(run);
      const requestedNodeKey = input.targetNodeKey?.trim() || null;
      const resolvedNodeKey = requestedNodeKey === null
        ? await latestFailedNodeKey(tx, input.loopRunId, graph)
        : null;
      if (requestedNodeKey === null && resolvedNodeKey === null) throw validationError("Loop Run has no failed node to continue from");
      if (status === "running") {
        // A live Worker holds the node lease in the normal running case, and
        // restarting it would race the executor. `lease_recovery` means the
        // lease was already lost while the node waits for a late result, so
        // the Run is orphaned and must be recoverable.
        const latestNodeRun = await tx.loopNodeRun.findFirst({
          where: { loopRunId: input.loopRunId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { nodeKey: true, status: true, waitingReason: true },
        });
        // A failed activation has no live executor. `ready + lease_recovery`
        // covers a late result that has not arrived yet; `failed` covers the
        // recovery scan that already marked the result technical. Both are
        // safe to continue because neither owns the node lease any longer.
        const orphaned = latestNodeRun?.nodeKey === resolvedNodeKey
          && (
            latestNodeRun.status === "failed"
            || (latestNodeRun.status === "ready" && latestNodeRun.waitingReason === "lease_recovery")
          );
        if (!orphaned) throw validationError("Loop Run is still actively executing");
      }
      const node = requestedNodeKey === null ? null : graph.nodes.find((candidate) => candidate.key === requestedNodeKey
        || candidate.nodeId === requestedNodeKey);
      if (requestedNodeKey !== null && !node) throw validationError("Restart node does not exist in the Loop graph");
      if (node && (node.type === "start" || node.type === "end")) throw validationError("Loop boundary node cannot be restarted");
      if (requestedNodeKey === null && resolvedNodeKey === null) throw validationError("Loop Run has no failed node to continue from");
      const targetNodeKey = node?.key ?? resolvedNodeKey!;
      const previous = await tx.loopNodeRun.findFirst({
        where: { loopRunId: input.loopRunId, nodeKey: targetNodeKey },
        orderBy: [{ activationNo: "desc" }, { id: "desc" }],
        select: { activationNo: true, inputSnapshot: true },
      });
      const previousActivationNo = previous ? requiredInteger(previous.activationNo, "Restart activation number") : null;
      if (previousActivationNo === null) {
        throw validationError("Restart node has no prior activation");
      }
      const activationNo = previousActivationNo + 1;
      const incomingEdgeIds = graph.edges
        .filter((edge) => edge.target === targetNodeKey)
        .map((edge) => edge.id);
      const routedSource = incomingEdgeIds.length === 0
        ? null
        : await tx.loopNodeRun.findFirst({
            where: {
              loopRunId: input.loopRunId,
              status: "succeeded",
              selectedEdgeId: { in: incomingEdgeIds },
            },
            orderBy: [{ finishedAt: "desc" }, { activationNo: "desc" }, { id: "desc" }],
            select: { structuredOutput: true },
          });
      const recoveryInputSnapshot = routedSource?.structuredOutput
        ?? previous?.inputSnapshot
        ?? run.inputSnapshot;
      const nodeRunId = boundedPersistenceId("loop-node", [input.loopRunId, targetNodeKey, String(activationNo)], 96);
      // Supersession is one transaction with the new activation: no queued or
      // live execution from the old route may survive and acquire its scope.
      await invalidateLoopRunAgentLeases({
        tx: tx as unknown as Parameters<typeof invalidateLoopRunAgentLeases>[0]["tx"],
        loopRunId: input.loopRunId, reason: "superseded", now: input.occurredAt,
      });
      await tx.loopNodeAttempt.updateMany({
        where: { loopNodeRun: { loopRunId: input.loopRunId }, status: { in: ["pending", "queued", "running", "waiting_tui_interaction", "waiting_approval"] } },
        data: { status: "cancelled", claimExpiresAt: input.occurredAt, finishedAt: input.occurredAt, version: { increment: 1 } },
      });
      await tx.loopNodeRun.updateMany({
        where: { loopRunId: input.loopRunId, status: { in: ["pending", "ready", "running", "waiting_input", "waiting_approval", "waiting_tui_interaction", "waiting_intervention"] } },
        data: { status: "cancelled", waitingReason: "execution_superseded", finishedAt: input.occurredAt, version: { increment: 1 } },
      });
      await tx.loopNodeRun.create({
        data: {
          id: nodeRunId,
          loopRunId: input.loopRunId,
          nodeKey: targetNodeKey,
          activationNo,
          status: "ready",
          inputSnapshot: toJson(recoveryInputSnapshot),
          attemptCount: 0,
          version: 1,
          readyAt: input.occurredAt,
        },
      });
      const runVersion = requiredInteger(run.version, "Loop Run version");
      const projectionVersion = requiredInteger(run.projectionVersion, "Loop Run projection version");
      if (status === "waiting") {
        /*
         * A waiting Run may still have an open runtime intervention. The
         * continued activation supersedes it, so close the stale interaction
         * in the same transaction or the page keeps presenting an action that
         * can no longer affect the Run.
         */
        await tx.workflowInteraction.updateMany({
          where: { loopRunId: input.loopRunId, status: "open" },
          data: { status: "cancelled", version: { increment: 1 }, closedAt: input.occurredAt },
        });
      }
      const updated = await tx.loopRun.updateMany({
        where: {
          id: input.loopRunId,
          status,
          version: runVersion,
          projectionVersion,
        },
        data: {
          status: "running",
          statusReason: null,
          stopReason: null,
          finishedAt: null,
          ...(resetCounters
            ? {
                transitionCount: 0,
                repeatCount: 0,
                usageAggregate: { transitions: 0, repeats: 0, edgeTraversals: {} },
              }
            : {}),
          version: { increment: 1 },
          projectionVersion: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw new OrchestrationPersistenceError("version_conflict", "Loop Run changed while restarting the node");
      const result: RestartLoopRunFromNodeResult = {
        loopRunId: input.loopRunId,
        nodeKey: targetNodeKey,
        nodeRunId,
        activationNo,
        loopRunVersion: runVersion + 1,
      };
      return {
        result,
        events: [
          createEventEnvelope({
            /*
             * "Continue" is a Run-level operation so the projection can reset
             * counters; an explicit node restart stays the narrower legacy
             * event. Both still open exactly one new NodeRun activation.
             */
            id: boundedPersistenceId("event", [continueMode ? "loop.run.resumed" : "loop.run.node_restarted", input.loopRunId, input.commandId], 128),
            eventType: continueMode ? "loop.run.resumed" : "loop.run.node_restarted",
            aggregate: { type: "run", id: input.loopRunId, version: runVersion + 1 },
            sequence: runVersion + 1,
            correlationId: command.correlationId,
            commandId: input.commandId,
            actor: command.actor,
            occurredAt: input.occurredAt,
            payload: {
              loopRunId: input.loopRunId,
              nodeKey: targetNodeKey,
              nodeRunId,
              activationNo,
              previousStatus: status,
              attemptCountReset: true,
              ...(resetCounters ? { countersReset: true } : {}),
              ...(reason ? { reason } : {}),
            },
          }),
          createEventEnvelope({
            id: boundedPersistenceId("event", ["loop.node.ready", nodeRunId, input.commandId], 128),
            eventType: "loop.node.ready",
            aggregate: { type: "loop_node", id: nodeRunId, version: 1 },
            sequence: 0,
            correlationId: command.correlationId,
            commandId: input.commandId,
            actor: command.actor,
            occurredAt: input.occurredAt,
            payload: {
              loopRunId: input.loopRunId,
              nodeKey: targetNodeKey,
              activationNo,
              restartOfStatus: status,
            },
          }),
        ],
        persist: async () => updated.count,
      };
    },
  });
}

/**
 * Continues a terminal Run at the node that actually failed. Counter budgets
 * are reset so an exhausted optimization loop can make progress again, while
 * every already successful stage stays completed. This never creates a new
 * task Run: the same LoopRun and its history are kept.
 */
export async function continueLoopRun(
  input: Omit<RestartLoopRunFromNodeInput, "targetNodeKey" | "resetCounters">,
  dependencies: { db: LoopNodeRestartDb } = DEFAULTS,
): Promise<RestartLoopRunFromNodeResult> {
  return restartLoopRunFromNode({ ...input, resetCounters: true }, dependencies);
}

/**
 * The failed node is the most recently activated non-boundary NodeRun whose
 * activation ended in failure, including a failure that only surfaced as the
 * downstream feedback route. The graph lookup lets a NodeRun key be resolved
 * back to its stable authoring key.
 */
async function latestFailedNodeKey(
  tx: LoopNodeRestartTx,
  loopRunId: string,
  graph: ReturnType<typeof normalizeGraph>,
): Promise<string | null> {
  // Creation order is authoritative across nodes. activationNo is scoped to
  // a node, so a historical node can have a larger number than the actual
  // stop point and must not win this lookup.
  const latest = await tx.loopNodeRun.findFirst({
    where: { loopRunId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { nodeKey: true },
  });
  if (!latest || typeof latest.nodeKey !== "string") return null;
  return resolvableNodeKey(graph, latest.nodeKey);
}

/**
 * Maps a persisted NodeRun key back to the authoring key and rejects boundary
 * nodes, which can never be a continuation target.
 */
function resolvableNodeKey(
  graph: ReturnType<typeof normalizeGraph>,
  nodeKey: string,
): string | null {
  const node = graph.nodes.find((candidate) => candidate.key === nodeKey || candidate.nodeId === nodeKey);
  return node && node.type !== "start" && node.type !== "end" ? node.key : null;
}

function rootGraphFromRun(run: JsonRecord): {
  nodes: Array<{ key: string; nodeId?: string; type: string }>;
  edges: Array<{ id: string; target: string }>;
} {
  const snapshot = decisionRunGraphSnapshotSchema.safeParse(run.runGraphSnapshot);
  if (snapshot.success) {
    const root = snapshot.data.loopVersions.find((version) => version.loopVersionId === snapshot.data.rootLoopVersionId)
      ?? snapshot.data.loopVersions[0];
    if (root) return normalizeGraph(root.graph);
  }
  const fallback = loopAuthoringGraphSchema.safeParse(record(run.loopVersion)?.graph);
  if (fallback.success) return normalizeGraph(fallback.data);
  throw validationError("Loop Run graph snapshot is invalid");
}

function normalizeGraph(value: unknown): {
  nodes: Array<{ key: string; nodeId?: string; type: string }>;
  edges: Array<{ id: string; target: string }>;
} {
  const graph = record(value);
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  return {
    nodes: nodes.flatMap((entry) => {
      const node = record(entry);
      if (!node || typeof node.key !== "string" || typeof node.type !== "string") return [];
      return [{
        key: node.key,
        type: node.type,
        ...(typeof node.nodeId === "string" ? { nodeId: node.nodeId } : {}),
      }];
    }),
    edges: edges.flatMap((entry) => {
      const edge = record(entry);
      if (!edge || typeof edge.id !== "string" || typeof edge.target !== "string") return [];
      return [{ id: edge.id, target: edge.target }];
    }),
  };
}

function toJson(value: unknown): unknown {
  return value === undefined ? {} : value;
}

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw validationError(`${field} is invalid`);
  return value;
}

function requiredInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value)) throw validationError(`${field} is invalid`);
  return value as number;
}

function assertText(value: unknown, field: string): void {
  requiredText(value, field);
}

function validationError(message: string): Error {
  return new OrchestrationPersistenceError("validation_failed", message);
}
