import { describe, expect, it } from "vitest";
import { planLoopContinuation } from "./loop-continuation";

function fixture() {
  return {
    id: "run-1", status: "completed", parentLoopRunId: null,
    bindingSnapshot: { parameterOverrides: { runContinuation: { sourceNodeKey: "deliver", maxRuns: 5 } } },
    inputSnapshot: { taskId: "task-1" },
    nodes: [{ id: "node-1", nodeKey: "deliver", status: "succeeded", activationNo: 1, structuredOutput: {
      appServer: { continuation: { state: "continue", deliveredCursor: "item-a", cursor: "item-b", completedItems: 1, totalItems: 3 } },
    } }],
  };
}

describe("planLoopContinuation", () => {
  it("continues a completed root Run using a generic cursor and bounded chain", () => {
    expect(planLoopContinuation(fixture())).toMatchObject({ kind: "continue", sourceNodeId: "node-1", marker: {
      rootRunId: "run-1", runNumber: 2, expectedCursor: "item-b", visitedCursors: ["item-a"], completedItems: 1, totalItems: 3,
    } });
  });
  it("does nothing for unconfigured projects, unfinished or failed Runs and child Runs", () => {
    for (const status of ["running", "waiting", "failed", "cancelled", "exhausted"]) {
      expect(planLoopContinuation({ ...fixture(), status }).kind).toBe("disabled");
    }
    expect(planLoopContinuation({ ...fixture(), bindingSnapshot: {} }).kind).toBe("disabled");
    expect(planLoopContinuation({ ...fixture(), parentLoopRunId: "parent" }).kind).toBe("disabled");
  });
  it("stops only when every item has been delivered", () => {
    const f = fixture();
    Object.assign(f.nodes[0]!.structuredOutput.appServer.continuation, { state: "complete", cursor: null, completedItems: 3 });
    expect(planLoopContinuation(f)).toEqual({ kind: "complete" });
    f.nodes[0]!.structuredOutput.appServer.continuation.completedItems = 2;
    expect(planLoopContinuation(f)).toMatchObject({ kind: "blocked", reason: "continuation_progress_invalid" });
  });
  it("requires the latest configured delivery activation to succeed with an unambiguous contract", () => {
    const f = fixture();
    f.nodes.push({ ...f.nodes[0]!, id: "node-2", status: "failed", activationNo: 2 });
    expect(planLoopContinuation(f)).toMatchObject({ kind: "blocked" });
    const ambiguous = fixture();
    Object.assign(ambiguous.nodes[0]!.structuredOutput, { provider: ambiguous.nodes[0]!.structuredOutput.appServer });
    expect(planLoopContinuation(ambiguous)).toMatchObject({ kind: "blocked" });
  });
  it("advances exactly one item in subsequent Runs without reusing a delivered cursor", () => {
    const first = planLoopContinuation(fixture());
    if (first.kind !== "continue") throw Error("expected continuation");
    const f = { ...fixture(), id: "run-2", inputSnapshot: { taskId: "task-1", _loopContinuation: first.marker } };
    Object.assign(f.nodes[0]!.structuredOutput.appServer.continuation, { deliveredCursor: "item-b", cursor: "item-c", completedItems: 2 });
    expect(planLoopContinuation(f)).toMatchObject({ kind: "continue", marker: { runNumber: 3 } });
    for (const change of [{ cursor: "item-a" }, { completedItems: 1 }, { deliveredCursor: "item-x" }, { totalItems: 4 }]) {
      const changed = structuredClone(f);
      Object.assign(changed.nodes[0]!.structuredOutput.appServer.continuation, change);
      expect(planLoopContinuation(changed)).toMatchObject({ kind: "blocked" });
    }
  });
  it("enforces a platform cap and the frozen per-chain maximum", () => {
    const f = fixture();
    f.bindingSnapshot.parameterOverrides.runContinuation.maxRuns = 101;
    expect(planLoopContinuation(f)).toMatchObject({ kind: "blocked" });
    const capped = fixture();
    capped.bindingSnapshot.parameterOverrides.runContinuation.maxRuns = 2;
    const result = planLoopContinuation(capped);
    if (result.kind !== "continue") throw Error("expected continuation");
    const second = { ...capped, id: "run-2", inputSnapshot: { _loopContinuation: result.marker } };
    Object.assign(second.nodes[0]!.structuredOutput.appServer.continuation, { deliveredCursor: "item-b", cursor: "item-c", completedItems: 2 });
    expect(planLoopContinuation(second)).toMatchObject({ kind: "blocked", reason: "continuation_limit_exceeded" });
  });
  it("accepts provider and direct structured results without business-specific identifiers", () => {
    for (const key of ["provider", "direct"]) {
      const f = fixture();
      const result = f.nodes[0]!.structuredOutput.appServer;
      Object.assign(f.nodes[0]!, { structuredOutput: key === "direct" ? result : { provider: result } });
      expect(planLoopContinuation(f).kind).toBe("continue");
    }
  });
  it("rejects malformed counters and non-advancing cursor even on the first Run", () => {
    for (const change of [{ completedItems: 0 }, { totalItems: 1 }, { cursor: "item-a" }, { cursor: null }, { state: "unknown" }]) {
      const f = fixture();
      Object.assign(f.nodes[0]!.structuredOutput.appServer.continuation, change);
      expect(planLoopContinuation(f).kind).toBe("blocked");
    }
  });
});
