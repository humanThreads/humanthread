export const PLATFORM_TASK_STATES = [
  "starting",
  "queued",
  "resource_requested",
  "dispatching",
  "dispatched",
  "running",
  "blocked",
  "approval_pending",
  "syncing",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export const WORKER_EXECUTION_STATES = [
  "queued",
  "slot_reserved",
  "dispatching",
  "preparing",
  "running",
  "blocked",
  "awaiting_approval",
  "resuming",
  "cleanup_pending",
  "succeeded",
  "failed",
  "cancelled",
  "released",
] as const;

export type PlatformTaskState = (typeof PLATFORM_TASK_STATES)[number];
export type WorkerExecutionState = (typeof WORKER_EXECUTION_STATES)[number];

const platformTransitions: Record<PlatformTaskState, readonly PlatformTaskState[]> = {
  starting: ["queued", "failed", "cancelled"],
  queued: ["resource_requested", "blocked", "failed", "cancelled"],
  resource_requested: ["dispatching", "queued", "blocked", "failed", "cancelled"],
  dispatching: ["dispatched", "blocked", "approval_pending", "failed", "cancelled"],
  dispatched: ["running", "blocked", "approval_pending", "failed", "cancelled"],
  running: ["blocked", "approval_pending", "syncing", "failed", "cancelled"],
  blocked: ["queued", "dispatching", "running", "approval_pending", "syncing", "failed", "cancelled"],
  approval_pending: ["queued", "dispatching", "running", "blocked", "syncing", "failed", "cancelled"],
  syncing: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

const executionTransitions: Record<WorkerExecutionState, readonly WorkerExecutionState[]> = {
  queued: ["slot_reserved", "blocked", "cancelled"],
  slot_reserved: ["dispatching", "blocked", "cancelled"],
  dispatching: ["preparing", "blocked", "cancelled"],
  preparing: ["running", "blocked", "cancelled"],
  running: ["blocked", "awaiting_approval", "cleanup_pending", "failed", "cancelled"],
  blocked: ["resuming", "awaiting_approval", "cleanup_pending", "failed", "cancelled"],
  awaiting_approval: ["resuming", "running", "blocked", "cancelled"],
  resuming: ["running", "blocked", "failed", "cancelled"],
  cleanup_pending: ["succeeded", "failed", "cancelled"],
  succeeded: ["released"],
  failed: ["released"],
  cancelled: ["released"],
  released: [],
};

export function transitionPlatform(from: PlatformTaskState, to: PlatformTaskState): PlatformTaskState {
  if (!platformTransitions[from].includes(to)) throw stateError("invalid_platform_transition", from, to);
  return to;
}

export function transitionExecution(from: WorkerExecutionState, to: WorkerExecutionState): WorkerExecutionState {
  if (!executionTransitions[from].includes(to)) throw stateError("invalid_execution_transition", from, to);
  return to;
}

function stateError(code: string, from: string, to: string): Error & { code: string } {
  return Object.assign(new Error(`Invalid task transition: ${from} -> ${to}`), { code });
}
