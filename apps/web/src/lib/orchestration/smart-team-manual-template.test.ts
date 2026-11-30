import { describe, expect, it } from "vitest";
import { validateSmartTeamDefinition } from "@humanthread/orchestration-core";
import { createManualSmartTeamTrial, manualTrialRolesAreSeparated, smartTeamManualTrialEnabled } from "./smart-team-manual-template";

describe("人工带证据试点模板", () => {
  it("是明确的用户选择，不改变 SaaS，约束执行与终审职责在两个角色", () => {
    const template = createManualSmartTeamTrial();
    expect(template.name).toBe("人工证据验收（试点）");
    expect(template.roles.map((role) => [role.key, role.kind, role.memberIds])).toEqual([["contributor", "human", []], ["reviewer", "human", []]]);
    expect(template.steps.map((entry) => entry.kind)).toEqual(["human", "gate", "handoff"]);
    template.roles[0]!.memberIds.push("operator");
    template.roles[1]!.memberIds.push("reviewer");
    expect(validateSmartTeamDefinition(template, { eligibleHumanIds: new Set(["operator", "reviewer"]), readyExecutorIds: new Set() })).toEqual([]);
    expect(createManualSmartTeamTrial().roles.every((role) => !role.memberIds.length)).toBe(true);
    expect(manualTrialRolesAreSeparated(template)).toBe(true);
    template.roles[1]!.memberIds.push("operator");
    expect(manualTrialRolesAreSeparated(template)).toBe(false);
  });
  it("仅按项目精确启用试点入口", () => {
    expect(smartTeamManualTrialEnabled("p1", "")).toBe(false);
    expect(smartTeamManualTrialEnabled("p11", "p1, other")).toBe(false);
    expect(smartTeamManualTrialEnabled("p1", "p1, other")).toBe(true);
  });
});
