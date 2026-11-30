// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { RecoveryStateView } from "../../../lib/recovery/contracts";
import { RecoveryPanel } from "./recovery-panel";

afterEach(cleanup);

describe("RecoveryPanel", () => {
  it("shows pending backend and no force-recovery entry", () => {
    render(<RecoveryPanel state={{ backend: "pending", policy: null, decisions: [], remaining: { attempts: 0, cost: "未接入", durationMinutes: 0 }, sideEffectBlocked: false }} />);
    expect(screen.getByRole("status").textContent).toContain("后端尚未接入");
    expect(screen.getByText(/尚未配置恢复策略/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /强行/u })).toBeNull();
  });

  it("exposes a labeled policy form for managers", () => {
    render(<RecoveryPanel projectId="project-a" canManage state={{ backend: "connected", policy: null, decisions: [], remaining: { attempts: 0, cost: "未接入", durationMinutes: 0 }, sideEffectBlocked: false }} />);
    expect(screen.getByRole("heading", { name: "冻结恢复策略" })).toBeTruthy();
    expect(screen.getByLabelText("最大尝试")).toBeTruthy();
    expect(screen.getByLabelText("费用预算")).toBeTruthy();
    expect(screen.getByLabelText(/高风险动作必须人工批准/u)).toBeTruthy();
    expect(screen.getByRole("button", { name: "冻结策略" })).toBeTruthy();
  });

  it("renders frozen policy, budget and side-effect blocking", () => {
    const state: RecoveryStateView = {
      backend: "connected",
      policy: { version: "rp-3", frozenAt: "2026-11-07T00:00:00.000Z", levels: ["L1", "L2"], allowedReworkRoutes: ["rework"], fallbackCapabilities: [], maxAttempts: 2, maxCost: "20 元", maxDurationMinutes: 30, manualApprovalRequired: true },
      decisions: [{ id: "d", at: "2026-11-07T01:00:00.000Z", disposition: "manual-required", level: "L2", reasonCode: "approval_required", evidence: ["run:1"], nextStep: "等待人工批准", actor: "automatic" }],
      remaining: { attempts: 1, cost: "10 元", durationMinutes: 15 },
      sideEffectBlocked: true,
    };
    render(<RecoveryPanel state={state} />);
    expect(screen.getByText(/rp-3/u)).toBeTruthy();
    expect(screen.getByText(/不可自动重试/u)).toBeTruthy();
    expect(screen.getByText("需要人工")).toBeTruthy();
  });
});
