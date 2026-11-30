import type { WorkerBlockReason } from "../worker/slot-state";

export interface ConnectivityTask {
  taskId: string;
  haGroupId: string;
  modelRouteRef: string;
  state: "queued" | "running" | "blocked";
  blockReason?: WorkerBlockReason;
}

export function applyConnectivityChange(input: {
  source: "platform" | "worker" | "upstream";
  state: "online" | "offline";
  affectedRouteRefs?: readonly string[];
  tasks: readonly ConnectivityTask[];
  pendingEvents: readonly string[];
}) {
  const taskUpdates = input.tasks.map((task) => {
    if (input.state === "online") {
      return task.state === "blocked" && isConnectivityBlock(task.blockReason)
        ? { ...task, state: "queued" as const, blockReason: undefined }
        : { ...task };
    }
    if (input.source === "worker") {
      return { ...task, state: "blocked" as const, blockReason: "gateway_unreachable" as const };
    }
    if (input.source === "upstream" && input.affectedRouteRefs?.includes(task.modelRouteRef)) {
      return { ...task, state: "blocked" as const, blockReason: "upstream_unavailable" as const };
    }
    return { ...task };
  });

  return {
    newDispatchAllowed: !(input.source === "worker" && input.state === "offline"),
    tasks: taskUpdates,
    pendingEvents: input.state === "online" ? [] : [...input.pendingEvents],
    cachedEventCount: input.state === "online" ? 0 : input.pendingEvents.length,
    flushEvents: input.source === "platform" && input.state === "online" ? [...input.pendingEvents] : [],
  };
}

function isConnectivityBlock(reason: WorkerBlockReason | undefined): boolean {
  return reason === "gateway_unreachable" || reason === "upstream_unavailable" || reason === "platform_unreachable";
}
