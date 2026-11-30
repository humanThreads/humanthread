import type { SmartTeamAttemptExecutor } from "./smart-team-attempt-poller";
import type { SmartTeamAttemptView } from "./smart-team-attempt-client";
import { dispatchSmartTeamAttemptToWorker } from "./smart-team-worker-bridge";

/**
 * 真实 Worker 执行器：把 attempt 交给 Kubernetes Worker 执行，网关只负责
 * 预留槽位、写分配、签发会话和拉起 Worker。
 *
 * 与 CLI 执行器的区别是执行归属：这里网关**不**代替 Worker 上报结果。
 * Worker 通过 `/worker/reports` 交回结果后，由执行报告链路回报平台。
 */
export interface SmartTeamWorkerExecutorDependencies {
  companyId: string;
  /** 公司引用：只用于 Worker 日志目录摘要，不写入日志正文。 */
  companyRef?: string;
  gatewayId: string;
  haGroupId: string;
  resolveModelRoute(input: { attempt: SmartTeamAttemptView }): Promise<{
    endpoint: string; model: string; provider: "codex" | "deepseek" | "claude";
    reasoningEffort: string; apiKeyReference: string;
    siteId: string; routeId?: string;
  } | null>;
  /** 负责人规划：产出角色分工，用于生成多轮执行计划。 */
  planTurns?(input: {
    attempt: SmartTeamAttemptView;
    objective: string;
    roles: readonly { key: string; name: string }[];
  }): Promise<readonly { roleKey: string; roleName: string; task: string }[]>;
  /** 负责人路由决策：判断本轮由负责人自己答还是交给角色。 */
  decideLeadRoute?(input: {
    attempt: SmartTeamAttemptView;
    message: string;
    roles: readonly { key: string; name: string; description?: string }[];
    mentionedRoleKeys?: readonly string[];
  }): Promise<{ kind: "lead" } | { kind: "roles"; roleKeys: string[] }>;
  reserveSlot(input: { attempt: SmartTeamAttemptView; taskShortId: string; projectSlug: string }): Promise<{
    slotId: string; taskPath: string; fencingEpoch: number;
  }>;
  registerExecutionAssignment(input: { taskId: string; slotId: string; assignment: Record<string, unknown> }): Promise<void>;
  issueWorkerSession(input: { taskId: string; attemptId: string; projectId: string; slotId: string }): Promise<{ token: string; endpoint: string }>;
  startWorker(input: { taskId: string; fencingEpoch: number; gatewaySession: { token: string; endpoint: string } }): Promise<void>;
  /** 读取 Worker 已回报的结果；未回报时返回 null。 */
  readWorkerResult?(input: { taskId: string; slotId: string }): Promise<{
    status: "succeeded" | "failed"; artifactVersion: string; fingerprint: string;
    /** 模型真实输出文本，回传平台后写进会话。 */
    outputText?: string;
    /** 多轮执行的分轮产出，平台据此分条写回会话。 */
    turns?: unknown[];
  } | null>;
  /**
   * 把 Worker 终态上报平台。dispatch 模式必须在后台完成这一步，
   * 否则 attempt 永远停在 active，平台看不到真实执行结果。
   */
  reportWorkerResult?(input: {
    attempt: SmartTeamAttemptView;
    workerId: string;
    leaseGeneration: number;
    status: "succeeded" | "failed";
    artifactVersion: string;
    fingerprint: string;
    /** 模型真实输出文本，平台据此写回会话。 */
    outputText?: string;
    /** 多轮执行的分轮产出。 */
    turns?: unknown[];
    budgetSpentMicroUsd?: number;
  }): Promise<void>;
  now?: () => Date;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  sleep?(ms: number): Promise<void>;
}

export function createSmartTeamWorkerExecutorAdapter(
  dependencies: SmartTeamWorkerExecutorDependencies,
): SmartTeamAttemptExecutor {
  const now = dependencies.now ?? (() => new Date());
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = dependencies.pollIntervalMs ?? 5_000;
  const waitTimeoutMs = dependencies.waitTimeoutMs ?? 30 * 60_000;
  return {
    async ready() {
      return { ok: true };
    },
    // Worker 模式：派发后不阻塞轮询，但要在后台等 Worker 终态并回报平台。
    async dispatch({ attempt, workerId, leaseGeneration }) {
      const dispatched = await dispatchSmartTeamAttemptToWorker({ attempt }, dependencies);
      if (!dependencies.readWorkerResult || !dependencies.reportWorkerResult) return;
      void (async () => {
        const deadline = now().getTime() + waitTimeoutMs;
        while (now().getTime() < deadline) {
          const reported = await dependencies.readWorkerResult!({ taskId: dispatched.taskId, slotId: dispatched.slotId })
            .catch(() => null);
          if (reported) {
            await dependencies.reportWorkerResult!({
              attempt, workerId, leaseGeneration, ...reported, budgetSpentMicroUsd: 0,
            }).catch(() => undefined);
            return;
          }
          await sleep(pollIntervalMs);
        }
      })();
    },
    async execute({ attempt }) {
      const dispatched = await dispatchSmartTeamAttemptToWorker({ attempt }, dependencies);
      const deadline = now().getTime() + waitTimeoutMs;
      if (!dependencies.readWorkerResult) {
        // 没有结果读取端口时不假装成功：交给平台租约超时处理。
        return { artifactVersion: `sha256:${"0".repeat(64)}`, fingerprint: "0".repeat(64), status: "failed" as const, budgetSpentMicroUsd: 0 };
      }
      while (now().getTime() < deadline) {
        const reported = await dependencies.readWorkerResult({ taskId: dispatched.taskId, slotId: dispatched.slotId });
        if (reported) {
          return { ...reported, budgetSpentMicroUsd: 0 };
        }
        await sleep(pollIntervalMs);
      }
      return { artifactVersion: `sha256:${"0".repeat(64)}`, fingerprint: "0".repeat(64), status: "failed" as const, budgetSpentMicroUsd: 0 };
    },
  };
}
