import { describe, expect, it } from "vitest";

import { planTuiPageInteractionRecoveryRearm } from "./rearm-tui-page-interaction-recovery.mjs";

const pageWaitRun = {
  agentRunId: "agent_run_page",
  loopRunId: "loop_run_page",
  agentRunStatus: "orphaned",
  loopRunStatus: "waiting",
  loopRunStatusReason: "tui_page_interaction:" + "b".repeat(32),
  outboxId: "recover:agent_run_page",
  outboxPublishedAt: "2026-10-09T07:15:49.000Z",
  outboxDeadLetteredAt: null,
};

describe("planTuiPageInteractionRecoveryRearm", () => {
  it("re-arms the consumed recovery message of a Run parked on a dead page wait", () => {
    // 旧代码把 run.recover 消费掉却只返回 recovered:false，消息已 published，
    // 没有这一步这个 Run 会永久停在 waiting。
    expect(planTuiPageInteractionRecoveryRearm({ runs: [pageWaitRun] })).toEqual({
      requeue: [{ agentRunId: "agent_run_page", loopRunId: "loop_run_page", outboxId: "recover:agent_run_page" }],
      create: [],
    });
  });

  it("creates the message when it is missing entirely", () => {
    expect(planTuiPageInteractionRecoveryRearm({
      runs: [{ ...pageWaitRun, outboxId: null, outboxPublishedAt: null }],
    })).toEqual({
      requeue: [],
      create: [{ agentRunId: "agent_run_page", loopRunId: "loop_run_page", outboxId: "recover:agent_run_page" }],
    });
  });

  it("leaves a pending message, a non-orphaned run, and an intervention wait alone", () => {
    expect(planTuiPageInteractionRecoveryRearm({
      runs: [
        { ...pageWaitRun, outboxPublishedAt: null },
        { ...pageWaitRun, agentRunId: "agent_run_live", outboxId: "recover:agent_run_live", agentRunStatus: "running" },
        { ...pageWaitRun, agentRunId: "agent_run_intervention", outboxId: "recover:agent_run_intervention", loopRunStatusReason: "intervention:manual_request" },
        { ...pageWaitRun, agentRunId: "agent_run_running", outboxId: "recover:agent_run_running", loopRunStatus: "running" },
      ],
    })).toEqual({ requeue: [], create: [] });
  });

  it("re-arms a dead-lettered message", () => {
    expect(planTuiPageInteractionRecoveryRearm({
      runs: [{ ...pageWaitRun, outboxId: "recover:agent_run_page", outboxPublishedAt: null, outboxDeadLetteredAt: "2026-10-09T07:20:00.000Z" }],
    })).toEqual({
      requeue: [{ agentRunId: "agent_run_page", loopRunId: "loop_run_page", outboxId: "recover:agent_run_page" }],
      create: [],
    });
  });
});
