export interface GatewayTaskIntent {
  taskId: string;
  projectId: string;
  projectSlug: string;
  loopRunId: string;
  haGroupId: string;
  budgetVersion: number;
  modelRouteRef: string;
  modelPolicy: {
    provider: string;
    model: string;
    fallback: "compatible_channel_only";
  };
  workflowVersionRef: string;
  pluginVersionRefs: readonly string[];
  credentialRequirements: readonly string[];
  taskShortId: string;
  priority: number;
  idempotencyKey: string;
}

export function createIntentSync() {
  const tasks = new Map<string, GatewayTaskIntent & { state: "queued" | "running" }>();
  return {
    apply(intent: GatewayTaskIntent) {
      const existing = tasks.get(intent.taskId);
      if (existing) return { ...existing, outcome: "unchanged" as const };
      const stored = { ...intent, state: "queued" as const };
      tasks.set(intent.taskId, stored);
      return { ...stored, outcome: "queued" as const };
    },
    transition(taskId: string, state: "running") {
      const task = tasks.get(taskId);
      if (!task) throw new Error("task_not_found");
      task.state = state;
      return { ...task };
    },
    list() {
      return [...tasks.values()].map((task) => ({ ...task }));
    },
  };
}
