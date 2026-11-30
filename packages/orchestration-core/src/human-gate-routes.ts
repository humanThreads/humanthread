import type { LoopAuthoringGraph, LoopEdgeDefinition } from "@humanthread/shared";

export type HumanGateRoutes = {
  pass: string[];
  rework: string[];
  reject: string[];
};

/**
 * Sentinel edge id used when a recommendation names a target node directly.
 * The persisted GateDecision still requires a non-empty `selectedEdgeId`, but
 * routing uses `targetNodeId`, so the value only has to be stable and
 * recognisable in audit trails.
 */
export const humanGateAutoAdoptEdgeId = "auto-adopt" as const;

export type HumanGateRecommendation = {
  outcome: keyof HumanGateRoutes;
  selectedEdgeId: string;
  targetNodeId?: string;
  reasonCode: string;
  summary: string;
};

const HUMAN_GATE_OUTCOMES = ["pass", "rework", "reject"] as const;

/**
 * Reads the single platform recommendation attached to a Human Gate's input.
 * A recommendation is adopted only when it is unambiguous: exactly one
 * candidate, a declared outcome, and a destination that exists in the frozen
 * Run snapshot. Anything else returns null so the gate stays with a person.
 */
export function readHumanGateRecommendation(input: {
  value: unknown;
  graph: LoopAuthoringGraph;
  nodeKey: string;
}): HumanGateRecommendation | null {
  const source = recommendationSource(input.value);
  if (!source) return null;
  const outcome = HUMAN_GATE_OUTCOMES.find((candidate) => candidate === source.outcome);
  if (!outcome) return null;

  const reasonCode = text(source.reasonCode) ?? "auto_adopt_recommendation";
  const summary = text(source.summary) ?? "采用上游节点的推荐方案";
  const targetNodeId = text(source.recommendedTargetNodeId) ?? text(source.targetNodeId);
  const recommendedEdgeId = text(source.recommendedEdgeId) ?? text(source.edgeId);

  if (targetNodeId) {
    const target = input.graph.nodes.find((node) => node.key === targetNodeId);
    if (!target || target.type === "start") return null;
    const declared = deriveHumanGateRoutes(input.graph, input.nodeKey)[outcome];
    // An authored edge that also names a target must agree with it; a
    // conflicting pair is ambiguous and must not be adopted automatically.
    if (recommendedEdgeId) {
      const authored = input.graph.edges.find((edge) => edge.id === recommendedEdgeId);
      if (!authored || !declared.includes(recommendedEdgeId) || authored.target !== targetNodeId) return null;
    }
    return {
      outcome,
      selectedEdgeId: recommendedEdgeId ?? humanGateAutoAdoptEdgeId,
      targetNodeId,
      reasonCode,
      summary,
    };
  }

  if (!recommendedEdgeId) return null;
  if (!deriveHumanGateRoutes(input.graph, input.nodeKey)[outcome].includes(recommendedEdgeId)) return null;
  return { outcome, selectedEdgeId: recommendedEdgeId, reasonCode, summary };
}

function recommendationSource(value: unknown): Record<string, unknown> | null {
  const record = asRecord(value);
  if (!record) return null;
  if (Array.isArray(record.recommendations)) {
    const candidates = record.recommendations.filter(asRecord);
    // Two or more recommendations are a choice, not an instruction.
    return candidates.length === 1 ? candidates[0] as Record<string, unknown> : null;
  }
  const nested = asRecord(record.recommendation);
  return nested ?? record;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value.length <= 4_000 ? value.trim() : null;
}

/**
 * Synthetic edge id used when a Human Gate routes to a node that exists in the
 * frozen Run snapshot but has no authored edge from the gate. Keeping the id
 * deterministic lets budgeting, auditing and duplicate replay treat the
 * virtual route exactly like a physical one.
 */
export function humanGateDecisionTarget(decision: {
  selectedEdgeId: string;
  targetNodeId?: string;
}): string | null {
  return decision.targetNodeId?.trim() || null;
}

export function humanGateVirtualEdgeId(targetNodeId: string): string {
  return `decision:${targetNodeId}`;
}

/**
 * Builds the synthetic edge used for a virtual Human Gate route. It is never
 * persisted into the authored graph; it only carries the target so budgeting
 * and activation reuse the same counter keys as authored feedback routes.
 */
export function humanGateVirtualEdge(input: {
  sourceNodeKey: string;
  targetNodeId: string;
  outcome: keyof HumanGateRoutes;
}): LoopEdgeDefinition {
  return {
    id: humanGateVirtualEdgeId(input.targetNodeId),
    source: input.sourceNodeKey,
    target: input.targetNodeId,
    kind: "feedback",
    outcome: input.outcome,
  };
}

/**
 * Resolves the node a Human Gate decision must route to. A physical, authored
 * edge keeps absolute priority: only when the decision carries an explicit
 * `targetNodeId` that is absent from the gate's authored routes does the
 * platform synthesize a virtual decision route to that node. The caller is
 * responsible for verifying the target exists in the frozen Run snapshot.
 */
export function resolveHumanGateDecisionTarget(input: {
  graph: LoopAuthoringGraph;
  nodeKey: string;
  outcome: keyof HumanGateRoutes;
  decision: { selectedEdgeId: string; targetNodeId?: string };
}): { edgeId: string; targetNodeId: string } {
  const targetNodeId = humanGateDecisionTarget(input.decision);
  if (targetNodeId !== null) {
    return { edgeId: humanGateVirtualEdgeId(targetNodeId), targetNodeId };
  }
  const edge = selectHumanGateDecisionEdge(
    input.graph,
    input.nodeKey,
    input.outcome,
    input.decision.selectedEdgeId,
  );
  return { edgeId: edge.id, targetNodeId: edge.target };
}

export function deriveHumanGateRoutes(graph: LoopAuthoringGraph, nodeKey: string): HumanGateRoutes {
  const outgoing = graph.edges.filter((edge) => edge.source === nodeKey);
  const routes: HumanGateRoutes = {
    pass: routeIds(outgoing, "pass"),
    rework: routeIds(outgoing, "rework"),
    reject: routeIds(outgoing, "reject"),
  };
  if (routes.pass.length > 0) return routes;

  const legacy = outgoing.filter((edge) => edge.outcome === "success");
  if (legacy.length > 1) {
    throw validationError("Human Gate requires one unique success edge for legacy pass routing");
  }
  return { ...routes, pass: legacy.map((edge) => edge.id) };
}

export function selectHumanGateDecisionEdge(
  graph: LoopAuthoringGraph,
  nodeKey: string,
  outcome: keyof HumanGateRoutes,
  selectedEdgeId: string,
): LoopEdgeDefinition {
  const routes = deriveHumanGateRoutes(graph, nodeKey);
  if (!routes[outcome].includes(selectedEdgeId)) {
    throw validationError("Human Gate selectedEdgeId is not valid for the requested outcome");
  }
  const edge = graph.edges.find((candidate) => candidate.source === nodeKey && candidate.id === selectedEdgeId);
  if (!edge) throw validationError("Human Gate selectedEdgeId does not belong to the node");
  return edge;
}

function routeIds(edges: LoopEdgeDefinition[], outcome: keyof HumanGateRoutes): string[] {
  return edges.filter((edge) => edge.outcome === outcome).map((edge) => edge.id);
}

function validationError(message: string): Error {
  return Object.assign(new Error(message), { code: "validation_failed" });
}
