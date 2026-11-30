import type { SmartTeamAttemptClientResult, SmartTeamAttemptView } from "./smart-team-attempt-client";

export interface SmartTeamAttemptExecutor {
  /** 只在实际执行器可用时认领，避免领到租约后无法执行。 */
  ready(input: { attempt: SmartTeamAttemptView; workerId: string }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * 异步派发：把 attempt 交给外部执行器后立即返回，结果由执行器自己回报。
   * 存在该方法时轮询不再等待执行结果，也不会替执行器上报。
   */
  dispatch?(input: { attempt: SmartTeamAttemptView; workerId: string; leaseGeneration: number }): Promise<void>;
  execute(input: { attempt: SmartTeamAttemptView; workerId: string; leaseGeneration: number }): Promise<{
    artifactVersion: string;
    fingerprint: string;
    status: "succeeded" | "failed";
    budgetSpentMicroUsd?: number;
  }>;
}

export interface SmartTeamAttemptPollerDependencies {
  list(): Promise<SmartTeamAttemptClientResult<SmartTeamAttemptView[]>>;
  claim(input: { requestId: string; attemptId: string; commandId: string; workerId: string; expectedLeaseGeneration: number; leaseDurationMs: number }): Promise<SmartTeamAttemptClientResult<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }>>;
  report(input: {
    requestId: string; attemptId: string; workerId: string; leaseGeneration: number;
    capabilityVersionId: string; authorizedCapabilityVersionId: string;
    capabilityVersionDigest?: string; authorizedCapabilityVersionDigest?: string;
    artifactVersion: string; fingerprint: string; status: "succeeded" | "failed"; budgetSpentMicroUsd?: number;
  }): Promise<SmartTeamAttemptClientResult<{ requestId: string; attemptId: string; duplicate: boolean; taskEffect: "none"; revision: number }>>;
  revoke?(input: { requestId: string; attemptId: string; commandId: string; reason: string }): Promise<SmartTeamAttemptClientResult<unknown>>;
  executor: SmartTeamAttemptExecutor | null;
  workerId: string;
  /**
   * 执行状态回调（认领/执行/终态）。用于写网关侧尝试账本供控制台展示。
   * 回调抛错必须被吞掉：账本只影响可观测性，不能阻断真实执行与回报。
   */
  onAttemptState?: (event: SmartTeamAttemptStateEvent) => void;
  /**
   * 主节点闸门：备节点不得认领执行尝试。
   * 并发的两个节点同时 claim 会各自拿到租约并重复执行同一次尝试。
   */
  isLeader?: () => boolean | Promise<boolean>;
  /** 尝试所属项目 slug（用于日志目录与账本）；缺省 unknown-project。 */
  projectSlug?: string;
  leaseDurationMs?: number;
  now?: () => Date;
}

export type SmartTeamPollOutcome =
  | { status: "idle"; reason: "no_attempts" | "executor_not_configured" | "not_leader" }
  | { status: "skipped"; attemptId: string; reason: string }
  | { status: "dispatched"; attemptId: string; leaseGeneration: number }
  | { status: "completed"; attemptId: string; leaseGeneration: number }
  | { status: "failed"; attemptId: string; reason: string };

/** 执行状态事件：只描述网关侧执行身份，不含父任务业务状态。 */
export interface SmartTeamAttemptStateEvent {
  attemptId: string;
  requestId: string;
  /**
   * Worker 执行器用 `smart-team-attempt:<attemptId>` 作为本地任务号；
   * CLI 执行器没有任务号时退化为 attempt 前 8 位，便于人眼对齐日志。
   */
  taskShortId: string;
  projectSlug: string;
  state: "claimed" | "running" | "succeeded" | "failed" | "cancelled";
  leaseGeneration: number;
  leaseOwner: string;
  startedAt: string | null;
  reason: string | null;
}

/**
 * 产物位置必须真实存在：空 artifactVersion / fingerprint 说明执行器没有产出，
 * 这种情况报“成功”会让平台把空产物当成可验收结果。
 */
function assertArtifactPosition(result: { artifactVersion: string; fingerprint: string }): void {
  if (!result.artifactVersion.trim() || !result.fingerprint.trim()) {
    throw new Error("artifact_position_missing");
  }
}

function emitAttemptState(
  dependencies: SmartTeamAttemptPollerDependencies,
  event: Omit<SmartTeamAttemptStateEvent, "taskShortId" | "projectSlug"> & {
    taskShortId?: string;
    projectSlug?: string;
  },
): void {
  if (!dependencies.onAttemptState) return;
  const projectSlug = event.projectSlug
    ?? readExecutionProjectSlug(dependencies);
  try {
    dependencies.onAttemptState({
      ...event,
      taskShortId: event.taskShortId ?? `smart-team-attempt:${event.attemptId}`,
      projectSlug,
    });
  } catch {
    // 账本写入失败只影响可观测性，绝不能打断执行链路。
  }
}

/** 执行上下文里的项目 slug；拿不到时用固定占位，避免伪造项目名。 */
function readExecutionProjectSlug(dependencies: SmartTeamAttemptPollerDependencies): string {
  const configured = (dependencies as { projectSlug?: unknown }).projectSlug;
  return typeof configured === "string" && configured.trim() ? configured.trim() : "unknown-project";
}

/** 单轮认领：先检查执行器，再 claim；执行后只 report 结果，不推进父任务。 */
export async function pollSmartTeamAttemptOnce(
  dependencies: SmartTeamAttemptPollerDependencies,
): Promise<SmartTeamPollOutcome> {
  if (!dependencies.executor) return { status: "idle", reason: "executor_not_configured" };
  const listed = await dependencies.list();
  if (!listed.ok) throw new Error(`smart_team_attempt_list_failed:${listed.code}`);
  const attempt = listed.value[0];
  if (!attempt) return { status: "idle", reason: "no_attempts" };
  const ready = await dependencies.executor.ready({ attempt, workerId: dependencies.workerId });
  if (!ready.ok) return { status: "skipped", attemptId: attempt.attemptId, reason: ready.reason };
  const commandId = `smart-team-claim:${attempt.attemptId}:${attempt.leaseGeneration}`;
  const claimed = await dependencies.claim({
    requestId: attempt.requestId, attemptId: attempt.attemptId, commandId,
    workerId: dependencies.workerId, expectedLeaseGeneration: attempt.leaseGeneration,
    leaseDurationMs: dependencies.leaseDurationMs ?? 60_000,
  });
  if (!claimed.ok) throw new Error(`smart_team_attempt_claim_failed:${claimed.code}${claimed.detail ? `:${claimed.detail}` : ""}`);
  const startedAt = (dependencies.now ?? (() => new Date))().toISOString();
  emitAttemptState(dependencies, {
    attemptId: attempt.attemptId,
    requestId: attempt.requestId,
    state: "claimed",
    leaseGeneration: claimed.value.leaseGeneration,
    leaseOwner: dependencies.workerId,
    startedAt,
    reason: null,
  });
  // 外部执行器（真实 Worker）自己回报结果：派发完立即返回，不阻塞下一轮认领。
  if (dependencies.executor.dispatch) {
    await dependencies.executor.dispatch({ attempt, workerId: dependencies.workerId, leaseGeneration: claimed.value.leaseGeneration });
    return { status: "dispatched", attemptId: attempt.attemptId, leaseGeneration: claimed.value.leaseGeneration };
  }
  emitAttemptState(dependencies, {
    attemptId: attempt.attemptId,
    requestId: attempt.requestId,
    state: "running",
    leaseGeneration: claimed.value.leaseGeneration,
    leaseOwner: dependencies.workerId,
    startedAt,
    reason: null,
  });
  const result = await dependencies.executor.execute({ attempt, workerId: dependencies.workerId, leaseGeneration: claimed.value.leaseGeneration });
  assertArtifactPosition(result);
  const reported = await dependencies.report({
    requestId: attempt.requestId, attemptId: attempt.attemptId, workerId: dependencies.workerId,
    leaseGeneration: claimed.value.leaseGeneration, capabilityVersionId: attempt.capabilityVersionId,
    authorizedCapabilityVersionId: attempt.capabilityVersionId,
    // 只在平台真的下发摘要时回报；用 ID 冒充摘要会让平台侧比对永远「相等」。
    ...(attempt.capabilityVersionDigest
      ? {
          capabilityVersionDigest: attempt.capabilityVersionDigest,
          authorizedCapabilityVersionDigest: attempt.capabilityVersionDigest,
        }
      : {}),
    artifactVersion: result.artifactVersion, fingerprint: result.fingerprint, status: result.status,
    ...(result.budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd: result.budgetSpentMicroUsd }),
  });
  if (!reported.ok) {
    emitAttemptState(dependencies, {
      attemptId: attempt.attemptId,
      requestId: attempt.requestId,
      state: "failed",
      leaseGeneration: claimed.value.leaseGeneration,
      leaseOwner: dependencies.workerId,
      startedAt,
      reason: `report_failed:${reported.code}`,
    });
    throw new Error(`smart_team_attempt_report_failed:${reported.code}`);
  }
  emitAttemptState(dependencies, {
    attemptId: attempt.attemptId,
    requestId: attempt.requestId,
    state: result.status === "succeeded" ? "succeeded" : "failed",
    leaseGeneration: claimed.value.leaseGeneration,
    leaseOwner: dependencies.workerId,
    startedAt,
    reason: result.status === "succeeded" ? null : "executor_reported_failure",
  });
  return { status: "completed", attemptId: attempt.attemptId, leaseGeneration: claimed.value.leaseGeneration };
}

/**
 * 延迟装配的执行器：轮询可能在 Worker 运行时初始化之前启动。
 * 装配完成前 ready() 返回 false，因此不会认领 attempt，也不会占用租约。
 */
export function createDeferredWorkerExecutor(): SmartTeamAttemptExecutor & {
  wire(executor: SmartTeamAttemptExecutor): void;
} {
  let inner: SmartTeamAttemptExecutor | null = null;
  const requireInner = (): SmartTeamAttemptExecutor => {
    if (!inner) throw Object.assign(new Error("worker_runtime_not_ready"), { code: "worker_runtime_not_ready" });
    return inner;
  };
  return {
    wire(executor) { inner = executor; },
    async ready(input) {
      if (!inner) return { ok: false, reason: "worker_runtime_not_ready" };
      return inner.ready(input);
    },
    async dispatch(input) {
      const executor = requireInner();
      if (!executor.dispatch) throw Object.assign(new Error("worker_dispatch_unavailable"), { code: "worker_dispatch_unavailable" });
      return executor.dispatch(input);
    },
    async execute(input) {
      return requireInner().execute(input);
    },
  };
}

/**
 * 批量轮询：一轮内并行认领并执行多个尝试。
 *
 * 为什么不是简单地循环调用单条版本：单条版本每轮都重新 list，代价高且会把
 * 「本轮该跑哪几条」的判断分散掉。这里一次 list、按上限截取、并行执行，
 * 单条失败只把该条置为 failed，不拖垮同轮其它尝试。
 */
export async function pollSmartTeamAttempts(
  dependencies: SmartTeamAttemptPollerDependencies,
  options: { maxConcurrent?: number } = {},
): Promise<SmartTeamPollOutcome[]> {
  const leader = await (dependencies.isLeader?.() ?? true);
  if (!leader) return [{ status: "idle", reason: "not_leader" }];
  if (!dependencies.executor) return [{ status: "idle", reason: "executor_not_configured" }];
  const listed = await dependencies.list();
  if (!listed.ok) throw new Error(`smart_team_attempt_list_failed:${listed.code}`);
  if (listed.value.length === 0) return [{ status: "idle", reason: "no_attempts" }];
  const maxConcurrent = Math.max(1, Math.min(options.maxConcurrent ?? 2, 16));
  const selected = listed.value.slice(0, maxConcurrent);
  const settled = await Promise.all(selected.map(async (attempt) => {
    try {
      return await runOneAttempt(dependencies, attempt);
    } catch (error: unknown) {
      return {
        status: "failed" as const,
        attemptId: attempt.attemptId,
        reason: error instanceof Error ? error.message.slice(0, 191) : "attempt_failed",
      };
    }
  }));
  return settled;
}

/** 对已选定的单条尝试执行 ready → claim → (dispatch|execute+report)。 */
async function runOneAttempt(
  dependencies: SmartTeamAttemptPollerDependencies,
  attempt: SmartTeamAttemptView,
): Promise<SmartTeamPollOutcome> {
  const ready = await dependencies.executor!.ready({ attempt, workerId: dependencies.workerId });
  if (!ready.ok) return { status: "skipped", attemptId: attempt.attemptId, reason: ready.reason };
  const commandId = `smart-team-claim:${attempt.attemptId}:${attempt.leaseGeneration}`;
  const claimed = await dependencies.claim({
    requestId: attempt.requestId, attemptId: attempt.attemptId, commandId,
    workerId: dependencies.workerId, expectedLeaseGeneration: attempt.leaseGeneration,
    leaseDurationMs: dependencies.leaseDurationMs ?? 60_000,
  });
  if (!claimed.ok) throw new Error(`smart_team_attempt_claim_failed:${claimed.code}${claimed.detail ? `:${claimed.detail}` : ""}`);
  const startedAt = (dependencies.now ?? (() => new Date))().toISOString();
  emitAttemptState(dependencies, {
    attemptId: attempt.attemptId,
    requestId: attempt.requestId,
    state: "claimed",
    leaseGeneration: claimed.value.leaseGeneration,
    leaseOwner: dependencies.workerId,
    startedAt,
    reason: null,
  });
  if (dependencies.executor!.dispatch) {
    await dependencies.executor!.dispatch({ attempt, workerId: dependencies.workerId, leaseGeneration: claimed.value.leaseGeneration });
    return { status: "dispatched", attemptId: attempt.attemptId, leaseGeneration: claimed.value.leaseGeneration };
  }
  const result = await dependencies.executor!.execute({ attempt, workerId: dependencies.workerId, leaseGeneration: claimed.value.leaseGeneration });
  assertArtifactPosition(result);
  const reported = await dependencies.report({
    requestId: attempt.requestId, attemptId: attempt.attemptId, workerId: dependencies.workerId,
    leaseGeneration: claimed.value.leaseGeneration, capabilityVersionId: attempt.capabilityVersionId,
    authorizedCapabilityVersionId: attempt.capabilityVersionId,
    // 只在平台真的下发摘要时回报；用 ID 冒充摘要会让平台侧比对永远「相等」。
    ...(attempt.capabilityVersionDigest
      ? {
          capabilityVersionDigest: attempt.capabilityVersionDigest,
          authorizedCapabilityVersionDigest: attempt.capabilityVersionDigest,
        }
      : {}),
    artifactVersion: result.artifactVersion, fingerprint: result.fingerprint, status: result.status,
    ...(result.budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd: result.budgetSpentMicroUsd }),
  });
  if (!reported.ok) throw new Error(`smart_team_attempt_report_failed:${reported.code}`);
  emitAttemptState(dependencies, {
    attemptId: attempt.attemptId,
    requestId: attempt.requestId,
    state: result.status === "succeeded" ? "succeeded" : "failed",
    leaseGeneration: claimed.value.leaseGeneration,
    leaseOwner: dependencies.workerId,
    startedAt,
    reason: result.status === "succeeded" ? null : "executor_reported_failure",
  });
  return { status: "completed", attemptId: attempt.attemptId, leaseGeneration: claimed.value.leaseGeneration };
}
