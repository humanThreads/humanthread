import { describe, expect, it } from "vitest";

import { freezeRecoveryPolicy, getRecoveryState } from "./recovery";

describe("getRecoveryState", () => {
  it("returns empty state without policy", async () => {
    const state = await getRecoveryState({ projectId: "p", db: { recoveryPolicy: { findFirst: async () => null } } });
    expect(state.policy).toBeNull();
    expect(state.remaining.cost).toBe("未接入");
  });

  it("maps frozen policy, decisions and side-effect blocking", async () => {
    const state = await getRecoveryState({ projectId: "p", db: { recoveryPolicy: { findFirst: async () => ({
      id: "r".repeat(32), version: "rp-1", frozenAt: new Date("2026-11-07T00:00:00Z"), levels: ["L1", "L2"],
      allowedReworkRoutes: ["rework"], fallbackCapabilities: [], maxAttempts: 2, maxCost: "20 元", maxDurationMinutes: 30, manualApprovalRequired: true,
      decisions: [{ id: "d", createdAt: new Date("2026-11-07T01:00:00Z"), disposition: "side-effect-blocked", level: "L2", reasonCode: "non_idempotent", evidence: ["e"], nextStep: "人工处理", actor: "automatic" }],
    }) } } });
    expect(state.policy?.version).toBe("rp-1");
    expect(state.sideEffectBlocked).toBe(true);
    expect(state.decisions[0]?.actor).toBe("automatic");
  });
});

describe("freezeRecoveryPolicy", () => {
  it("rejects empty levels and invalid budgets", async () => {
    const db = { recoveryPolicy: { create: async () => ({}) } };
    await expect(freezeRecoveryPolicy({ projectId: "p", levels: [], allowedReworkRoutes: [], fallbackCapabilities: [], maxAttempts: 1, maxCost: "1", maxDurationMinutes: 1, manualApprovalRequired: true, db }))
      .rejects.toMatchObject({ code: "recovery_levels_required" });
    await expect(freezeRecoveryPolicy({ projectId: "p", levels: ["L1"], allowedReworkRoutes: [], fallbackCapabilities: [], maxAttempts: 0, maxCost: "1", maxDurationMinutes: 1, manualApprovalRequired: true, db }))
      .rejects.toMatchObject({ code: "recovery_attempts_invalid" });
  });

  it("freezes a policy and returns it", async () => {
    const db = { recoveryPolicy: { create: async ({ data }: any) => ({ ...data, frozenAt: new Date("2026-11-07T00:00:00Z") }) } };
    const result = await freezeRecoveryPolicy({ projectId: "p", levels: ["L1", "L2"], allowedReworkRoutes: ["rework"], fallbackCapabilities: [], maxAttempts: 2, maxCost: "20 元", maxDurationMinutes: 30, manualApprovalRequired: true, db });
    expect(result.policy?.levels).toEqual(["L1", "L2"]);
    expect(result.policy?.manualApprovalRequired).toBe(true);
  });
});
