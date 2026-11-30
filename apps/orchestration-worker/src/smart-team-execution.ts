import { reconcilePersistedSmartTeamExecution } from "@humanthread/db";

interface Dependencies {
  now(): Date;
  reconcile: typeof reconcilePersistedSmartTeamExecution;
}
/** Notifications select a persisted system binding. Callback result payloads are never proof. End-node notifications intentionally recheck the pinned Agent attempt. */
export async function handleSmartTeamExecutionEvent(value: unknown, dependencies: Dependencies = { now: () => new Date(), reconcile: reconcilePersistedSmartTeamExecution }) {
  const event = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (event?.aggregateType !== "loop_node" || !["loop.node.completed", "loop.node.failed"].includes(String(event.eventType))) {
    return { handled: false, reason: "unrelated_event" } as const;
  }
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload as Record<string, unknown> : null;
  const loopRunId = payload?.loopRunId;
  if (typeof loopRunId !== "string" || !loopRunId.trim() || loopRunId.length > 96 || loopRunId.trim() !== loopRunId) throw new Error("智能团队结果通知无效");
  return dependencies.reconcile({ loopRunId, now: dependencies.now() });
}
