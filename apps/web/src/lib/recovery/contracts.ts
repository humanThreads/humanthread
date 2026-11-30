/** Loop 恢复策略前端契约 v1；后端 HT100107 接入前只用于 UI 与测试。 */
export type RecoveryLevel = "L0" | "L1" | "L2" | "L3" | "L4";
export type RecoveryDisposition = "auto-recover" | "manual-required" | "side-effect-blocked" | "terminated" | "recovered";

export interface RecoveryPolicyView {
  version: string;
  frozenAt: string;
  levels: string[];
  allowedReworkRoutes: string[];
  fallbackCapabilities: string[];
  maxAttempts: number;
  maxCost: string;
  maxDurationMinutes: number;
  manualApprovalRequired: boolean;
}

export interface RecoveryDecisionView {
  id: string;
  at: string;
  disposition: RecoveryDisposition;
  level: string;
  reasonCode: string;
  evidence: string[];
  nextStep: string;
  actor: "automatic" | "human";
}

export interface RecoveryStateView {
  backend: "connected" | "pending";
  policy: RecoveryPolicyView | null;
  decisions: RecoveryDecisionView[];
  remaining: { attempts: number; cost: string; durationMinutes: number };
  sideEffectBlocked: boolean;
}

export const DISPOSITION_LABEL: Record<RecoveryDisposition, string> = {
  "auto-recover": "自动恢复",
  "manual-required": "需要人工",
  "side-effect-blocked": "副作用阻断",
  terminated: "已终止",
  recovered: "已恢复",
};
