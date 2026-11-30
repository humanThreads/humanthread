import type { LeaderGuard } from "../ha/leader";
import { transitionExecution, type WorkerExecutionState } from "./state-machine";
import { createMemoryTaskStore, type TaskStore } from "./store";
import { confirmTaskCompletion, type CompletionCheck } from "./completion";
import { createDispatchQueue, type DispatchQueue, type QueueCredentialRequirement, type QueueEntry } from "./queue";

export interface DispatchTask {
  taskId: string;
  taskShortId: string;
  projectId: string;
  projectSlug: string;
  haGroupId: string;
  attemptId: string;
  gatewayEpoch: number;
  sequence: number;
  priority: number;
  budgetVersion: number;
  budgetLimitMicroUsd: number;
  modelRouteRef: string;
  modelPolicy: QueueEntry["modelPolicy"];
  workflowVersionRef: string;
  pluginVersionRefs: readonly string[];
  credentialRequirements: readonly QueueCredentialRequirement[];
  capabilities: readonly string[];
  resources: {
    cpu: number;
    memoryMb: number;
    diskMb: number;
    network: "none" | "allowlisted" | "internet";
  };
  idempotencyKey: string;
}

export interface DispatchedTask extends DispatchTask {
  slotId: string;
  taskPath: string;
  state: WorkerExecutionState;
  blockReason?: string;
  manualPause: boolean;
}

export function createTaskDispatcher(dependencies: {
  reserveTask(input: DispatchTask): Promise<{ taskId: string; slotId: string; taskPath: string; fencingEpoch: number }>;
  releaseTask(input: { taskId: string; fencingEpoch: number; reason: string }): Promise<void>;
  /** Resolve the execution blueprint before reserving resources; bind it to the actual slot after reservation. */
  prepareTask?(task: DispatchTask): Promise<((lease: { slotId: string; fencingEpoch: number }) => Promise<void>) | undefined>;
  startWorker(input: {
    taskId: string;
    fencingEpoch: number;
    projectId: string;
    attemptId: string;
    slotId: string;
  }): Promise<void>;
  currentBudgetVersion(taskId: string): Promise<number>;
  routeAvailable(routeRef: string): Promise<boolean>;
  credentialAvailable(input: {
    projectId: string;
    name: string;
    purpose: QueueCredentialRequirement["purpose"];
    version: number;
  }): Promise<
    | { ok: true }
    | { ok: false; reason: "credential_missing" | "credential_purpose_mismatch" | "credential_version_stale" }
  >;
  workerAvailable(haGroupId: string): Promise<boolean>;
  capabilityAvailable?(input: { capability: string; task: DispatchTask }): Promise<boolean>;
  store?: TaskStore;
  queue?: DispatchQueue;
  /** 有 HA 配置时注入；缺省为单机行为。 */
  leaderGuard?: LeaderGuard;
  /** HA 模式下由入口提供当前 leader epoch；单机缺省为 1。 */
  currentLeaderEpoch?: () => number;
}) {
  const store = dependencies.store ?? createMemoryTaskStore();
  const queue = dependencies.queue ?? createDispatchQueue();
  let dispatchQueue = Promise.resolve();
  const serializedDispatch = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = dispatchQueue;
    let release!: () => void;
    dispatchQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const start = (candidate: DispatchTask): Promise<DispatchedTask> => {
    return serializedDispatch(async () => {
      for (const existing of await store.list()) {
        if (existing.taskId === candidate.taskId) {
          if (existing.haGroupId !== candidate.haGroupId) throw dispatcherError("task_ha_group_immutable");
          return { ...existing };
        }
      }
      const duplicateIntent = (await store.list()).find((existing) => existing.idempotencyKey === candidate.idempotencyKey);
      if (duplicateIntent && duplicateIntent.taskId !== candidate.taskId) throw dispatcherError("task_identity_conflict");
      // 派发是关键写入：旧主在切主后必须在此被 fence 拦住。
      await dependencies.leaderGuard?.assertLeader({
        groupId: candidate.haGroupId,
        epoch: candidate.gatewayEpoch,
        operation: "dispatch",
      });
      if (await dependencies.currentBudgetVersion(candidate.taskId) !== candidate.budgetVersion) {
        throw dispatcherError("gateway_budget_version_stale");
      }
      if (!await dependencies.routeAvailable(candidate.modelRouteRef)) throw dispatcherError("gateway_upstream_unavailable");
      if (!await dependencies.workerAvailable(candidate.haGroupId)) throw dispatcherError("gateway_worker_unavailable");
      for (const capability of candidate.capabilities) {
        if (dependencies.capabilityAvailable
          && !await dependencies.capabilityAvailable({ capability, task: candidate })) {
          throw dispatcherError("gateway_capability_unavailable");
        }
      }
      const finishPreparation = await dependencies.prepareTask?.(candidate);
      const lease = await dependencies.reserveTask(candidate);
      try {
        await finishPreparation?.(lease);
        await dependencies.startWorker({
          taskId: candidate.taskId,
          fencingEpoch: lease.fencingEpoch,
          projectId: candidate.projectId,
          attemptId: candidate.attemptId,
          slotId: lease.slotId,
        });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error
          && typeof error.code === "string"
          ? error.code
          : "worker_start_failed";
        await dependencies.releaseTask({
          taskId: candidate.taskId,
          fencingEpoch: lease.fencingEpoch,
          reason: code,
        });
        throw error;
      }
      const task: DispatchedTask = {
        ...candidate,
        slotId: lease.slotId,
        taskPath: lease.taskPath,
        state: "slot_reserved",
        manualPause: false,
      };
      await store.put(task);
      return { ...task };
    });
  };

  return {
    enqueue(candidate: QueueEntry): Promise<QueueEntry> {
      return queue.enqueue(candidate);
    },
    async dispatchNext(input: {
      companyId: string;
      haGroupId: string;
      now: Date;
    }): Promise<DispatchDecision> {
      if (!await dependencies.workerAvailable(input.haGroupId)) {
        return { status: "not_dispatched", reason: "worker_unavailable" };
      }
      const entry = await queue.peek({ haGroupId: input.haGroupId, now: input.now });
      if (!entry) return { status: "not_dispatched", reason: "queue_empty" };
      if (!input.companyId.trim() || entry.haGroupId !== input.haGroupId) {
        return { status: "blocked", taskId: entry.taskId, reason: "scope_mismatch" };
      }
      if (!await dependencies.routeAvailable(entry.modelRouteRef)) {
        return { status: "blocked", taskId: entry.taskId, reason: "route_unavailable" };
      }
      for (const requirement of entry.credentialRequirements) {
        const availability = await dependencies.credentialAvailable({
          projectId: entry.projectId,
          name: requirement.name,
          purpose: requirement.purpose,
          version: requirement.version,
        });
        if (!availability.ok) {
          return { status: "blocked", taskId: entry.taskId, reason: availability.reason };
        }
      }
      try {
        const task = await start({
          ...entry,
          budgetLimitMicroUsd: entry.budgetLimitMicroUsd ?? 0,
          attemptId: `${entry.taskId}:attempt:${entry.budgetVersion}`,
          gatewayEpoch: dependencies.currentLeaderEpoch?.() ?? 1,
          sequence: 1,
          capabilities: ["command.execute"],
          resources: { cpu: 1, memoryMb: 512, diskMb: 1024, network: "none" },
        });
        await queue.remove(entry.idempotencyKey);
        return { status: "dispatched", task };
      } catch (error) {
        return {
          status: "blocked",
          taskId: entry.taskId,
          reason: dispatchBlockReason(error),
        };
      }
    },
    start,
    async block(taskId: string, reason: "budget_exhausted" | "waiting_resume"): Promise<DispatchedTask> {
      const task = await requireTask(store, taskId);
      task.state = transitionExecution(task.state, "blocked");
      task.blockReason = reason;
      task.manualPause = reason === "waiting_resume";
      await store.put(task);
      return { ...task };
    },
    async applyApproval(input: {
      taskId: string;
      kind: "budget";
      status: "approved";
      budgetVersion: number;
    }): Promise<DispatchedTask> {
      const task = await requireTask(store, input.taskId);
      if (!task.manualPause) {
        task.state = transitionExecution(task.state, "resuming");
        delete task.blockReason;
        task.budgetVersion = input.budgetVersion;
      }
      await store.put(task);
      return { ...task };
    },
    async resume(taskId: string, reason: string): Promise<DispatchedTask> {
      const task = await requireTask(store, taskId);
      if (task.manualPause) throw dispatcherError("task_requires_manual_resume");
      void reason;
      task.state = transitionExecution(task.state, "resuming");
      await store.put(task);
      return { ...task };
    },
    async transition(taskId: string, next: WorkerExecutionState): Promise<DispatchedTask> {
      const task = await requireTask(store, taskId);
      task.state = transitionExecution(task.state, next);
      await store.put(task);
      return { ...task };
    },
    async complete(taskId: string, check: CompletionCheck): Promise<DispatchedTask & {
      canSucceed: boolean;
      failedGates: Array<keyof CompletionCheck>;
    }> {
      const task = await requireTask(store, taskId);
      const decision = await confirmTaskCompletion(
        check,
        dependencies.leaderGuard
          ? {
              assertLeader: (operation) => dependencies.leaderGuard!.assertLeader({
                groupId: task.haGroupId,
                epoch: task.gatewayEpoch,
                operation,
              }),
            }
          : undefined,
      );
      const cleanupGate = task.state === "cleanup_pending"
        ? "cleanup_pending"
        : task.state === "running"
        ? transitionExecution("running", "cleanup_pending")
        : task.state === "blocked"
          ? transitionExecution("blocked", "cleanup_pending")
          : task.state;
      if (cleanupGate !== "cleanup_pending") throw dispatcherError("invalid_execution_transition");
      task.state = cleanupGate;
      if (decision.state === "succeeded") {
        task.state = transitionExecution("cleanup_pending", "succeeded");
        await dependencies.releaseTask({
          taskId: task.taskId,
          fencingEpoch: task.gatewayEpoch,
          reason: "succeeded",
        });
        task.state = transitionExecution("succeeded", "released");
      } else if (decision.state === "cleanup_pending") {
        task.state = cleanupGate;
      } else {
        task.state = transitionExecution("cleanup_pending", "failed");
      }
      await store.put(task);
      return { ...task, ...decision, state: task.state };
    },
    async get(taskId: string): Promise<DispatchedTask | null> {
      return store.get(taskId);
    },
  };
}

export type DispatchDecision =
  | { status: "dispatched"; task: DispatchedTask }
  | { status: "blocked"; taskId: string; reason: string }
  | { status: "not_dispatched"; reason: "queue_empty" | "worker_unavailable" };

async function requireTask(store: TaskStore, taskId: string): Promise<DispatchedTask> {
  const task = await store.get(taskId);
  if (!task) throw dispatcherError("task_not_found");
  return task;
}

function dispatcherError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function dispatchBlockReason(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "dispatch_failed";
  return code === "gateway_budget_missing"
    ? "budget_missing"
    : code === "gateway_budget_version_stale"
      ? "budget_version_stale"
      : code === "gateway_upstream_unavailable"
        ? "route_unavailable"
        : code === "gateway_worker_unavailable"
          ? "worker_unavailable"
          : code === "gateway_capability_unavailable"
            ? "capability_unavailable"
            : code;
}
