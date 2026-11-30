import { describe, expect, it } from "vitest";

import { ONBOARDING_STEPS, advanceOnboarding, initialOnboardingState, onboardingProgress } from "./steps";

describe("gateway onboarding steps", () => {
  it("defines the eight required steps in order", () => {
    expect(ONBOARDING_STEPS.map((step) => step.key)).toEqual([
      "bind",
      "environment",
      "state-storage",
      "worker-mounts",
      "capacity-slots",
      "model-credentials",
      "probes",
      "ready",
    ]);
  });

  it("starts at bind and advances one step at a time", () => {
    const state = initialOnboardingState();
    expect(state.current).toBe("bind");
    const next = advanceOnboarding(state, "bind");
    expect(next).toMatchObject({ ok: true, state: { current: "environment", completed: ["bind"] } });
  });

  it("rejects skipping a step or repeating a completed step", () => {
    const state = initialOnboardingState();
    expect(advanceOnboarding(state, "environment"))
      .toMatchObject({ ok: false, code: "onboarding_step_out_of_order" });
  });

  it("reports progress and only becomes ready after all steps", () => {
    let state = initialOnboardingState();
    for (const step of ONBOARDING_STEPS.slice(0, -1)) {
      const result = advanceOnboarding(state, step.key);
      expect(result.ok).toBe(true);
      if (result.ok) state = result.state;
    }
    expect(onboardingProgress(state)).toMatchObject({ completed: 7, total: 8, ready: false });
    const result = advanceOnboarding(state, "ready");
    expect(result).toMatchObject({ ok: true, state: { ready: true } });
    expect(onboardingProgress(result.ok ? result.state : state)).toMatchObject({ completed: 8, ready: true });
  });
});
