import type { LeaderCriticalOperation } from "../ha/leader";

export type CompletionGate = "ok" | "failed";

export interface CompletionCheck {
  delivery: CompletionGate;
  artifacts: CompletionGate;
  receipts: CompletionGate;
  cleanup: CompletionGate;
}

/**
 * 预算结算入口的 leader fence：有 HA 配置时由调用方注入当前 leader 校验，
 * 无 HA 配置或单机模式下不传，保持既有行为。
 */
export interface CompletionLeaderGuard {
  assertLeader(operation: LeaderCriticalOperation): Promise<void>;
}

export async function confirmTaskCompletion(
  check: CompletionCheck,
  leaderGuard?: CompletionLeaderGuard,
): Promise<{
  state: "succeeded" | "cleanup_pending" | "failed";
  canSucceed: boolean;
  failedGates: Array<keyof CompletionCheck>;
}> {
  await leaderGuard?.assertLeader("budget-settle");
  const failedGates = (Object.entries(check) as Array<[keyof CompletionCheck, CompletionGate]>)
    .filter(([, status]) => status !== "ok")
    .map(([gate]) => gate)
    .sort(gateOrder);
  if (failedGates.length === 0) return { state: "succeeded", canSucceed: true, failedGates };
  return {
    state: failedGates.length === 1 && failedGates[0] === "cleanup" ? "cleanup_pending" : "failed",
    canSucceed: false,
    failedGates,
  };
}

function gateOrder(left: keyof CompletionCheck, right: keyof CompletionCheck): number {
  return ["delivery", "artifacts", "receipts", "cleanup"].indexOf(left)
    - ["delivery", "artifacts", "receipts", "cleanup"].indexOf(right);
}

/**
 * 结果报告不直接释放槽位：完成判定经调度状态机。
 * 目前四门禁由 Worker 上报的最终结果驱动；Git/制品/回执的独立校验由后续产物与清理任务补齐。
 */
export function completionCheckForOutcome(outcome: "success" | "failure"): CompletionCheck {
  const gate: CompletionGate = outcome === "success" ? "ok" : "failed";
  return { delivery: gate, artifacts: gate, receipts: gate, cleanup: gate };
}
