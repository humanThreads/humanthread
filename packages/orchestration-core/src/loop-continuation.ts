export interface LoopContinuationMarker {
  rootRunId: string;
  runNumber: number;
  expectedCursor: string;
  visitedCursors: string[];
  completedItems: number;
  totalItems: number;
}

export type LoopContinuationPlan =
  | { kind: "disabled" }
  | { kind: "complete" }
  | { kind: "blocked"; reason: string }
  | { kind: "continue"; sourceNodeId: string; marker: LoopContinuationMarker };

/** Business cursor semantics belong to the project, never to the scheduler. */
export function planLoopContinuation(input: unknown): LoopContinuationPlan {
  const run = record(input);
  if (!run || run.status !== "completed" || run.parentLoopRunId) return { kind: "disabled" };
  const policyValue = record(record(run.bindingSnapshot)?.parameterOverrides)?.runContinuation;
  if (policyValue === undefined) return { kind: "disabled" };
  const policy = record(policyValue);
  if (!policy || !text(policy.sourceNodeKey) || !integer(policy.maxRuns, 2, 100)) return blocked("continuation_policy_invalid");
  const nodeValues = run.nodeRuns ?? run.nodes;
  const nodes = Array.isArray(nodeValues) ? nodeValues.map(record).filter((node) => node?.nodeKey === policy.sourceNodeKey) : [];
  const node = nodes.sort((a, b) => Number(b!.activationNo) - Number(a!.activationNo))[0];
  if (!node || node.status !== "succeeded" || !text(node.id)) return blocked("continuation_delivery_missing");
  const output = record(node.structuredOutput);
  const candidates = [output, record(output?.appServer), record(output?.provider)].filter((value) => value?.continuation !== undefined);
  if (candidates.length !== 1) return blocked("continuation_result_missing");
  const progress = record(candidates[0]?.continuation);
  if (!progress || !text(progress.deliveredCursor) || !integer(progress.completedItems, 1, 100_000)
    || !integer(progress.totalItems, 1, 100_000) || Number(progress.completedItems) > Number(progress.totalItems)) return blocked("continuation_progress_invalid");

  const previousValue = record(run.inputSnapshot)?._loopContinuation;
  const previous = record(previousValue);
  let runNumber = 1;
  let visited: string[] = [];
  let rootRunId = run.id;
  if (previousValue !== undefined) {
    if (!previous || !text(previous.rootRunId) || !integer(previous.runNumber, 2, 100)
      || !text(previous.expectedCursor) || !integer(previous.completedItems, 1, 100_000)
      || !integer(previous.totalItems, 1, 100_000) || !Array.isArray(previous.visitedCursors)
      || previous.visitedCursors.length !== Number(previous.runNumber) - 1
      || !previous.visitedCursors.every(text) || new Set(previous.visitedCursors).size !== previous.visitedCursors.length
      || previous.expectedCursor !== progress.deliveredCursor
      || Number(previous.completedItems) + 1 !== progress.completedItems || previous.totalItems !== progress.totalItems) return blocked("continuation_progress_invalid");
    runNumber = Number(previous.runNumber);
    visited = previous.visitedCursors as string[];
    rootRunId = previous.rootRunId;
  }
  if (!text(rootRunId) || visited.includes(progress.deliveredCursor as string)) return blocked("continuation_progress_invalid");
  if (progress.state === "complete") {
    return progress.completedItems === progress.totalItems && progress.cursor === null
      ? { kind: "complete" } : blocked("continuation_progress_invalid");
  }
  if (progress.state !== "continue" || !text(progress.cursor) || progress.cursor === progress.deliveredCursor
    || visited.includes(progress.cursor) || progress.completedItems === progress.totalItems) return blocked("continuation_progress_invalid");
  if (runNumber >= Number(policy.maxRuns)) return blocked("continuation_limit_exceeded");
  return { kind: "continue", sourceNodeId: node.id as string, marker: {
    rootRunId, runNumber: runNumber + 1, expectedCursor: progress.cursor,
    visitedCursors: [...visited, progress.deliveredCursor as string],
    completedItems: progress.completedItems as number, totalItems: progress.totalItems as number,
  } };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim();
}
function integer(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
}
function blocked(reason: string): LoopContinuationPlan { return { kind: "blocked", reason }; }
