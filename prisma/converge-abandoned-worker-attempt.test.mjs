import { describe, expect, it } from "vitest";

import {
  convergenceDecision,
  parseConvergenceArgs,
} from "./converge-abandoned-worker-attempt.mjs";

const NOW = new Date("2026-10-14T08:45:00.000Z");
const SESSION = {
  id: "2c5ef71d022b23983b90d8637105a740",
  processEpoch: "eb5981f27ef71a6c756a1f3f5b2bc1dc",
  status: "active",
  revokedAt: null,
  expiresAt: new Date("2026-10-14T09:22:09.511Z"),
};
const RUN = {
  id: "agent_run_0d5e",
  status: "claimed",
  loopRunId: "loop_run_1",
  loopNodeRunId: "loop-node:loop_run_1:page-smoke:1",
  linuxWorkerPoolSessionId: SESSION.id,
  workerProcessEpoch: SESSION.processEpoch,
  leaseExpiresAt: new Date("2026-10-14T08:43:24.600Z"),
  loopNodeAttemptId: "attempt_2",
};

describe("converge-abandoned-worker-attempt", () => {
  it("converges a leased run whose live worker already ended the attempt", () => {
    const decision = convergenceDecision({
      run: RUN,
      session: SESSION,
      terminalAttemptEventAt: new Date(NOW.getTime() - 3 * 60_000),
      now: NOW,
    });

    // 进程还活着、会话还在续期，但它早已结束这次 Attempt：这正是要靠
    // 「终止事件」判据收敛的形态。
    expect(decision).toMatchObject({
      converge: true,
      reason: "worker_attempt_abandoned",
      exitReason: "worker_attempt_abandoned",
    });
  });

  it("refuses to converge a result that may still be in flight", () => {
    expect(convergenceDecision({
      run: RUN,
      session: SESSION,
      terminalAttemptEventAt: new Date(NOW.getTime() - 1_000),
      now: NOW,
    })).toMatchObject({ converge: false });

    expect(convergenceDecision({
      run: RUN,
      session: SESSION,
      terminalAttemptEventAt: null,
      now: NOW,
    })).toMatchObject({ converge: false });
  });

  it("refuses to converge a lease that is still valid or a session that moved on", () => {
    expect(convergenceDecision({
      run: { ...RUN, leaseExpiresAt: new Date(NOW.getTime() + 30_000) },
      session: SESSION,
      terminalAttemptEventAt: new Date(NOW.getTime() - 3 * 60_000),
      now: NOW,
    })).toMatchObject({ converge: false, reason: "lease_still_valid" });

    // 换了进程世代时不属于本脚本的处理范围：那由注册路径的 supersede 逻辑接管。
    expect(convergenceDecision({
      run: RUN,
      session: { ...SESSION, processEpoch: "f".repeat(32) },
      terminalAttemptEventAt: new Date(NOW.getTime() - 3 * 60_000),
      now: NOW,
    })).toMatchObject({ converge: false });
  });

  it("requires an explicit agent run id", () => {
    expect(() => parseConvergenceArgs([])).toThrow(/--agent-run/u);
    expect(parseConvergenceArgs(["--agent-run", "agent_run_1"])).toEqual({
      agentRunId: "agent_run_1",
      apply: false,
    });
    expect(parseConvergenceArgs(["--agent-run", "agent_run_1", "--apply"])).toEqual({
      agentRunId: "agent_run_1",
      apply: true,
    });
  });
});
