export interface ProjectRetirementInput {
  projectId: string;
  pilotAccepted: boolean;
  blockers: readonly string[];
  currentPercent: number;
  rollbackRequested: boolean;
  metrics: { legacySuccessRate: number; targetSuccessRate: number; targetErrorRate: number; errorRateLimit: number };
}

export interface ProjectRetirementPlan {
  projectId: string;
  decision: "blocked" | "rollback" | "gray" | "full";
  nextPercent: number;
  blockers: string[];
  rollback: boolean;
  legacyWriteDisabled: boolean;
  snapshot: { projectId: string; previousPercent: number };
}

const STAGES = [1, 5, 25, 50, 100] as const;

export function planProjectRetirement(input: ProjectRetirementInput): ProjectRetirementPlan {
  const snapshot = { projectId: input.projectId, previousPercent: input.currentPercent };
  const blockers = [...input.blockers];
  if (input.rollbackRequested) {
    return { projectId: input.projectId, decision: "rollback", nextPercent: 0, blockers, rollback: true, legacyWriteDisabled: false, snapshot };
  }
  if (!input.pilotAccepted || blockers.length > 0) {
    return { projectId: input.projectId, decision: "blocked", nextPercent: 0, blockers, rollback: false, legacyWriteDisabled: false, snapshot };
  }
  const degraded = input.metrics.targetSuccessRate < input.metrics.legacySuccessRate - 0.05
    || input.metrics.targetErrorRate > input.metrics.errorRateLimit;
  if (degraded) {
    return { projectId: input.projectId, decision: "rollback", nextPercent: 0, blockers, rollback: true, legacyWriteDisabled: false, snapshot };
  }
  if (input.currentPercent >= 100) {
    return { projectId: input.projectId, decision: "full", nextPercent: 100, blockers, rollback: false, legacyWriteDisabled: true, snapshot };
  }
  const nextPercent = STAGES.find((stage) => stage > input.currentPercent) ?? 100;
  return { projectId: input.projectId, decision: "gray", nextPercent, blockers, rollback: false, legacyWriteDisabled: false, snapshot };
}
