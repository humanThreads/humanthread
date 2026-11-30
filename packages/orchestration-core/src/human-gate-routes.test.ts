import type { LoopAuthoringGraph } from "@humanthread/shared";
import { describe, expect, it } from "vitest";
import {
  deriveHumanGateRoutes,
  readHumanGateRecommendation,
  resolveHumanGateDecisionTarget,
  selectHumanGateDecisionEdge,
} from "./human-gate-routes";

const legacyGraph: LoopAuthoringGraph = {
  schemaVersion: 1,
  inputSchema: {},
  outputSchema: {},
  limits: { maxStages: 3, maxRepeatCount: 1 },
  nodes: [
    { key: "start", label: "Start", type: "start" },
    { key: "confirm_requirement", label: "Confirm requirement", type: "human_gate", executionTarget: "platform" },
    { key: "write_prd", label: "Write PRD", type: "end" },
  ],
  edges: [
    { id: "confirm_write_prd", source: "confirm_requirement", target: "write_prd", kind: "normal", outcome: "success" },
  ],
};

const ambiguousGraph: LoopAuthoringGraph = {
  ...legacyGraph,
  nodes: [
    { key: "start", label: "Start", type: "start" },
    { key: "review", label: "Review", type: "human_gate", executionTarget: "platform" },
    { key: "accepted", label: "Accepted", type: "end" },
    { key: "rejected", label: "Rejected", type: "end" },
  ],
  edges: [
    { id: "review_accepted", source: "review", target: "accepted", kind: "normal", outcome: "success" },
    { id: "review_rejected", source: "review", target: "rejected", kind: "normal", outcome: "success" },
  ],
};

describe("Human Gate routes", () => {
  it("maps one legacy success edge to pass without changing the graph", () => {
    const routes = deriveHumanGateRoutes(legacyGraph, "confirm_requirement");

    expect(routes).toEqual({ pass: ["confirm_write_prd"], rework: [], reject: [] });
    expect(legacyGraph.edges[0]?.outcome).toBe("success");
  });

  it("keeps standard decision routes unchanged", () => {
    const graph: LoopAuthoringGraph = {
      ...legacyGraph,
      edges: [
        { id: "confirm_pass", source: "confirm_requirement", target: "write_prd", kind: "normal", outcome: "pass" },
        { id: "confirm_rework", source: "confirm_requirement", target: "write_prd", kind: "feedback", outcome: "rework", maxTraversals: 1 },
        { id: "confirm_reject", source: "confirm_requirement", target: "write_prd", kind: "normal", outcome: "reject" },
        { id: "confirm_legacy", source: "confirm_requirement", target: "write_prd", kind: "normal", outcome: "success" },
      ],
    };

    expect(deriveHumanGateRoutes(graph, "confirm_requirement")).toEqual({
      pass: ["confirm_pass"],
      rework: ["confirm_rework"],
      reject: ["confirm_reject"],
    });
  });

  it("rejects ambiguous legacy success routes", () => {
    expect(() => deriveHumanGateRoutes(ambiguousGraph, "review"))
      .toThrowError(/unique success edge/);
  });

  it("returns the exact Human Gate edge selected from a declared outcome", () => {
    expect(selectHumanGateDecisionEdge(legacyGraph, "confirm_requirement", "pass", "confirm_write_prd"))
      .toBe(legacyGraph.edges[0]);
  });

  it("rejects a Human Gate edge selected for the wrong outcome", () => {
    expect(() => selectHumanGateDecisionEdge(legacyGraph, "confirm_requirement", "reject", "confirm_write_prd"))
      .toThrowError(/selectedEdgeId/);
  });

  it("routes a Human Gate to any existing node in the frozen snapshot", () => {
    const result = resolveHumanGateDecisionTarget({
      graph: legacyGraph,
      nodeKey: "confirm_requirement",
      outcome: "rework",
      decision: { selectedEdgeId: "not_authored", targetNodeId: "write_prd" },
    });

    expect(result).toEqual({ edgeId: "decision:write_prd", targetNodeId: "write_prd" });
  });
});

describe("readHumanGateRecommendation", () => {
  const reviewGraph: LoopAuthoringGraph = {
    schemaVersion: 1,
    inputSchema: {},
    outputSchema: {},
    limits: { maxStages: 4, maxRepeatCount: 3 },
    nodes: [
      { key: "start", label: "Start", type: "start" },
      { key: "write", label: "Write", type: "agent_action", executionTarget: "local", promptTemplate: "Write" },
      { key: "audit", label: "Audit", type: "agent_action", executionTarget: "local", promptTemplate: "Audit" },
      { key: "review", label: "Review", type: "human_gate", executionTarget: "platform" },
      { key: "end", label: "End", type: "end" },
    ],
    edges: [
      { id: "start-write", source: "start", target: "write", kind: "normal", outcome: "success" },
      { id: "write-audit", source: "write", target: "audit", kind: "normal", outcome: "success" },
      { id: "audit-review", source: "audit", target: "review", kind: "normal", outcome: "success" },
      { id: "review-pass", source: "review", target: "end", kind: "normal", outcome: "pass" },
      { id: "review-rework", source: "review", target: "write", kind: "feedback", outcome: "rework", maxTraversals: 3 },
    ],
  };

  it("reads one recommendation that selects a declared route", () => {
    expect(readHumanGateRecommendation({
      value: {
        recommendation: {
          outcome: "rework",
          recommendedEdgeId: "review-rework",
          reasonCode: "quality_below_threshold",
          summary: "Audit found quality issues",
        },
      },
      graph: reviewGraph,
      nodeKey: "review",
    })).toEqual({
      outcome: "rework",
      selectedEdgeId: "review-rework",
      reasonCode: "quality_below_threshold",
      summary: "Audit found quality issues",
    });
  });

  it("reads one recommendation that targets any node in the frozen snapshot", () => {
    expect(readHumanGateRecommendation({
      value: { recommendedTargetNodeId: "audit", outcome: "rework" },
      graph: reviewGraph,
      nodeKey: "review",
    })).toEqual({
      outcome: "rework",
      selectedEdgeId: "auto-adopt",
      targetNodeId: "audit",
      reasonCode: "auto_adopt_recommendation",
      summary: "采用上游节点的推荐方案",
    });
  });

  it("ignores a recommendation outside the snapshot, off-outcome, conflicting or missing", () => {
    const cases: unknown[] = [
      { recommendedTargetNodeId: "missing", outcome: "rework" },
      { recommendedTargetNodeId: "start", outcome: "rework" },
      { recommendedEdgeId: "review-pass", outcome: "rework" },
      { recommendedEdgeId: "review-rework", recommendedTargetNodeId: "end", outcome: "rework" },
      { recommendedEdgeId: "review-rework", outcome: "quality" },
      {},
    ];

    for (const value of cases) {
      expect(readHumanGateRecommendation({ value, graph: reviewGraph, nodeKey: "review" })).toBeNull();
    }
  });

  it("keeps the recommendation ambiguous-free by ignoring multiple recommendations", () => {
    expect(readHumanGateRecommendation({
      value: {
        recommendations: [
          { outcome: "pass", recommendedEdgeId: "review-pass" },
          { outcome: "rework", recommendedEdgeId: "review-rework" },
        ],
      },
      graph: reviewGraph,
      nodeKey: "review",
    })).toBeNull();
  });
});
