import type { GateDecision, LoopEdgeDefinition, LoopGraph } from "@humanthread/shared";
import { createHash } from "node:crypto";
import { humanGateVirtualEdge, selectHumanGateDecisionEdge } from "./human-gate-routes";
import { calculateMaxTransitions, selectNextEdge } from "./loop-graph";

export interface TransitionCounters {
  transitions: number;
  repeats: number;
  edgeTraversals: Record<string, number>;
  /**
   * Progress fingerprint of the last traversal of each decision key. Two
   * traversals with the same fingerprint changed neither the routing, the
   * input, the output, nor the reason, so the second one is a no-progress
   * loop. Any difference means the optimization loop advanced and must not be
   * charged against the repeat budget.
   */
  progressFingerprints?: Record<string, string>;
}

export interface TransitionLimits {
  maxRepeatCount: number;
  maxTransitions: number;
  /**
   * Whether this feedback traversal repeats the exact same (routing, input,
   * output, reason) progress as the previous one. Only exact no-progress
   * loops consume the repeat budget; a revision that changed anything keeps
   * advancing through the optimization loop.
   */
  repeatedProgress?: boolean;
}

export type TransitionExhaustionReason =
  | "max_transitions_exhausted"
  | "max_repeat_count_exhausted"
  | "edge_max_traversals_exhausted";

export type TransitionBudgetResult =
  | { ok: true; counters: TransitionCounters }
  | { ok: false; reason: TransitionExhaustionReason };

export function applyTransitionBudget(input: {
  counters: TransitionCounters;
  edge: LoopEdgeDefinition;
  limits: TransitionLimits;
  /** Fingerprint of routing, input, output and reason for this traversal. */
  progressFingerprint?: string;
}): TransitionBudgetResult {
  if (input.counters.transitions + 1 >= input.limits.maxTransitions) {
    return { ok: false, reason: "max_transitions_exhausted" };
  }

  const isFeedback = input.edge.kind === "feedback";
  const previousProgress = input.counters.progressFingerprints?.[input.edge.id];
  const noProgress = isFeedback
    && input.progressFingerprint !== undefined
    && previousProgress !== undefined
    && previousProgress === input.progressFingerprint;
  const consumesRepeatBudget = isFeedback
    && input.limits.repeatedProgress !== false
    && (input.progressFingerprint === undefined || noProgress);
  if (consumesRepeatBudget && input.counters.repeats + 1 > input.limits.maxRepeatCount) {
    return { ok: false, reason: "max_repeat_count_exhausted" };
  }

  const currentEdgeTraversals = Object.hasOwn(input.counters.edgeTraversals, input.edge.id)
    ? input.counters.edgeTraversals[input.edge.id] ?? 0
    : 0;
  const exceedsAuthoredTraversalCap = input.edge.maxTraversals !== undefined
    && currentEdgeTraversals + 1 > input.edge.maxTraversals;
  if (exceedsAuthoredTraversalCap && (input.progressFingerprint === undefined || noProgress)) {
    return { ok: false, reason: "edge_max_traversals_exhausted" };
  }

  return {
    ok: true,
    counters: {
      transitions: input.counters.transitions + 1,
      repeats: input.counters.repeats + (consumesRepeatBudget ? 1 : 0),
      edgeTraversals: { ...input.counters.edgeTraversals, [input.edge.id]: currentEdgeTraversals + 1 },
      ...(input.progressFingerprint === undefined
        ? (input.counters.progressFingerprints === undefined
            ? {}
            : { progressFingerprints: { ...input.counters.progressFingerprints } })
        : {
            progressFingerprints: {
              ...input.counters.progressFingerprints,
              [input.edge.id]: input.progressFingerprint,
            },
          }),
    },
  };
}

export function transitionLoopNode(input: {
  graph: LoopGraph;
  nodeKey: string;
  decision: GateDecision;
  counters: TransitionCounters;
  limits: TransitionLimits;
}):
  | { status: "routed"; edge: LoopEdgeDefinition; counters: TransitionCounters }
  | { status: "exhausted"; edge: LoopEdgeDefinition; reason: TransitionExhaustionReason } {
  const node = input.graph.nodes.find((candidate) => candidate.key === input.nodeKey);
  const virtualTarget = node?.type === "human_gate" ? input.decision.targetNodeId?.trim() : undefined;
  if (virtualTarget) {
    const target = input.graph.nodes.find((candidate) => candidate.key === virtualTarget);
    if (!target || target.type === "start") {
      throw Object.assign(new Error("Human Gate target is outside the frozen Loop snapshot"), { code: "validation_failed" });
    }
  }
  const edge = node?.type === "human_gate"
    ? virtualTarget
      ? humanGateVirtualEdge({
          sourceNodeKey: input.nodeKey,
          targetNodeId: virtualTarget,
          outcome: input.decision.outcome,
        })
      : selectHumanGateDecisionEdge(
          input.graph,
          input.nodeKey,
          input.decision.outcome,
          input.decision.selectedEdgeId,
        )
    : selectNextEdge({
      graph: input.graph,
      nodeKey: input.nodeKey,
      outcome: input.decision.outcome,
      data: input.decision,
    });
  if (node?.type !== "human_gate" && edge.id !== input.decision.selectedEdgeId) {
    throw Object.assign(new Error("Gate selectedEdgeId does not match deterministic routing"), { code: "validation_failed" });
  }

  const budget = applyTransitionBudget({
    counters: input.counters,
    edge,
    limits: {
      maxRepeatCount: Math.min(input.limits.maxRepeatCount, input.graph.limits.maxRepeatCount),
      maxTransitions: Math.min(input.limits.maxTransitions, calculateMaxTransitions(input.graph)),
    },
    progressFingerprint: decisionProgressFingerprint(input.decision, edge.target),
  });
  return budget.ok
    ? { status: "routed", edge, counters: budget.counters }
    : { status: "exhausted", edge, reason: budget.reason };
}

function decisionProgressFingerprint(decision: GateDecision, targetNodeId: string): string {
  const canonical = JSON.stringify({
    targetNodeId,
    outcome: decision.outcome,
    reasonCode: decision.reasonCode,
    message: decision.message,
    evidenceRefs: [...decision.evidenceRefs].sort(),
  });
  return `fingerprint:${createHash("sha256").update(canonical).digest("hex")}`;
}
