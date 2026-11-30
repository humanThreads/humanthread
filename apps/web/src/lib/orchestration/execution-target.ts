export type GatewayExecutionTarget = {
  type: "execution_gateway";
  /** Frozen at trigger time; only present when the trigger resolved a binding. */
  companyId?: string;
  haGroupId?: string;
  installationId?: string;
};

export type LoopExecutionTarget =
  | GatewayExecutionTarget
  | { type: "local_agent"; agentProfileId: string }
  | {
      type: "linux_worker_pool";
      workerPoolId: string;
      poolDisplayName?: string;
      pool?: {
        id: string;
        ownerType: "personal" | "company";
        displayName: string;
        status: string;
        health: string;
        maxConcurrentRuns: number;
        currentRuns: number;
        capacity: number;
      };
    };

export function parseLoopExecutionTarget(value: unknown): LoopExecutionTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  if (target.type === "execution_gateway") {
    // Optional identity fields only travel with frozen snapshots. Malformed
    // extras are dropped instead of failing dispatch, because the signed
    // gateway route is re-resolved server-side at trigger time.
    const companyId = typeof target.companyId === "string" && target.companyId.trim()
      && target.companyId.trim().length <= 64
      ? target.companyId.trim()
      : undefined;
    const haGroupId = typeof target.haGroupId === "string" && /^[a-f0-9]{32}$/u.test(target.haGroupId)
      ? target.haGroupId
      : undefined;
    const installationId = typeof target.installationId === "string" && target.installationId.trim()
      && target.installationId.trim().length <= 191
      ? target.installationId.trim()
      : undefined;
    return {
      type: "execution_gateway",
      ...(companyId === undefined ? {} : { companyId }),
      ...(haGroupId === undefined ? {} : { haGroupId }),
      ...(installationId === undefined ? {} : { installationId }),
    };
  }
  if (target.type === "local_agent" && typeof target.agentProfileId === "string" && target.agentProfileId.trim()) {
    return { type: "local_agent", agentProfileId: target.agentProfileId.trim() };
  }
  if (
    target.type === "linux_worker_pool"
    && typeof target.workerPoolId === "string"
    && /^[a-f0-9]{32}$/u.test(target.workerPoolId)
  ) {
    return { type: "linux_worker_pool", workerPoolId: target.workerPoolId };
  }
  return null;
}

export function serializeLoopExecutionOption(option: {
  type: "execution_gateway" | "local_agent" | "linux_worker_pool";
  id: string;
}): LoopExecutionTarget {
  if (option.type === "execution_gateway") return { type: "execution_gateway" };
  if (option.type === "linux_worker_pool") {
    return { type: "linux_worker_pool", workerPoolId: option.id };
  }
  return { type: "local_agent", agentProfileId: option.id };
}
