import { describe, expect, it } from "vitest";
import { planProjectRetirement, type ProjectRetirementInput } from "./project-retirement";

const input = (overrides: Partial<ProjectRetirementInput> = {}): ProjectRetirementInput => ({
  projectId: "project_1",
  pilotAccepted: true,
  blockers: [],
  currentPercent: 1,
  rollbackRequested: false,
  metrics: { legacySuccessRate: 0.98, targetSuccessRate: 0.98, targetErrorRate: 0.01, errorRateLimit: 0.05 },
  ...overrides,
});

describe("项目灰度与退役策略", () => {
  it("试点验收且指标健康时按阶段扩大灰度，最终退役", () => {
    expect(planProjectRetirement(input())).toMatchObject({ decision: "gray", nextPercent: 5, rollback: false });
    expect(planProjectRetirement(input({ currentPercent: 50 }))).toMatchObject({ decision: "gray", nextPercent: 100 });
    expect(planProjectRetirement(input({ currentPercent: 100 }))).toMatchObject({ decision: "full", nextPercent: 100, legacyWriteDisabled: true });
  });

  it("试点未验收或存在阻断项时停在 blocked", () => {
    expect(planProjectRetirement(input({ pilotAccepted: false }))).toMatchObject({ decision: "blocked", nextPercent: 0 });
    expect(planProjectRetirement(input({ blockers: ["macos_verification_blocked"] })))
      .toMatchObject({ decision: "blocked", nextPercent: 0, blockers: ["macos_verification_blocked"] });
  });

  it("指标恶化或显式回滚请求时回滚到 0 并保留快照", () => {
    const degraded = planProjectRetirement(input({ currentPercent: 25, metrics: { legacySuccessRate: 0.99, targetSuccessRate: 0.90, targetErrorRate: 0.20, errorRateLimit: 0.05 } }));
    expect(degraded).toMatchObject({ decision: "rollback", nextPercent: 0, rollback: true });
    expect(degraded.snapshot).toMatchObject({ previousPercent: 25, projectId: "project_1" });
    expect(planProjectRetirement(input({ currentPercent: 25, rollbackRequested: true }))).toMatchObject({ decision: "rollback", nextPercent: 0 });
  });
});
