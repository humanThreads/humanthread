import { describe, expect, it } from "vitest";
import { createSmartTeamRun, applySmartTeamRunCommand, type SmartTeamRunContext } from "./smart-team-run";
import type { SmartTeamWorkerBinding, SmartTeamWorkerFact } from "./smart-team-worker-proof";
import { reconcileSmartTeamWorkerAttempt } from "./smart-team-worker-reconcile";

const binding: SmartTeamWorkerBinding = { projectId: "project", parentRunId: "a".repeat(32), stepKey: "draft", round: 1, attempt: 1,
  childTaskId: "child", loopRunId: "loop", loopVersionId: "v1", loopNodeRunId: "node", loopNodeKey: "prepare", executorId: "executor",
  agentRunId: "agent-run", leaseGeneration: 1, childAttempt: 1, expectedKeys: ["prd"] };
const context: SmartTeamRunContext = { actor: { kind: "executor", id: "executor" }, canOperate: false, now: "2026-11-18T09:00:00.000Z",
  eligibleHumanIds: new Set(["reviewer"]), readyExecutorIds: new Set(["executor"]) };
const fresh = () => createSmartTeamRun({ version: 1, now: context.now, definition: {
  name: "Worker fixture", roles: [{ key: "product", kind: "agent", name: "产品", memberIds: ["executor"] }, { key: "owner", kind: "human", name: "审批", memberIds: ["reviewer"] }],
  steps: [ { key: "draft", name: "准备 PRD", kind: "agent", roleKey: "product", dependsOn: [], inputs: [], outputs: ["prd"] },
    { key: "final", name: "确认 PRD", kind: "gate", roleKey: "owner", finalAcceptance: true, dependsOn: ["draft"], inputs: ["prd"], outputs: [] } ],
} });
const success: SmartTeamWorkerFact = { projectId: "project", taskId: "child", loopRunId: "loop", loopVersionId: "v1", loopNodeRunId: "node", nodeKey: "prepare",
  agentRunId: "agent-run", leaseGeneration: 1, attempt: 1, status: "succeeded", outcome: "success", verifiedTerminalArtifact: { prd: "# 需求" } };
const args = () => ({ parentRunId: binding.parentRunId, projectId: binding.projectId, binding, expectedTeamVersion: 1, policy: context, state: fresh(), fact: success });

describe("智能团队子运行归并", () => {
  it("可信子运行产物绑定真实版本，推进到指定人工门禁且只产生一次待持久化结果", () => {
    const input = args();
    const res = reconcileSmartTeamWorkerAttempt(input);
    expect(res).toMatchObject({ kind: "apply", previousRevision: 1, state: { revision: 3, steps: [{ status: "succeeded" }, { status: "waiting_gate" }] }, artifacts: [{ key: "prd", checksum: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    if (res.kind !== "apply") throw Error("expected application");
    expect(reconcileSmartTeamWorkerAttempt({ ...input, state: res.state })).toEqual({ kind: "noop", reason: "already_applied" });
  });
  it("明示的非终止事实不更新队列，不就绪、身份或作用域改变一律拒绝", () => {
    const input = args();
    expect(reconcileSmartTeamWorkerAttempt({ ...input, fact: { ...success, status: "running" } })).toEqual({ kind: "noop", reason: "waiting" });
    for (const patch of [{ parentRunId: "b".repeat(32) }, { projectId: "elsewhere" }, { expectedTeamVersion: 2 },
      { policy: { ...context, readyExecutorIds: new Set<string>() } }, { fact: { ...success, leaseGeneration: 2 } }]) {
      expect(reconcileSmartTeamWorkerAttempt({ ...input, ...patch })).toMatchObject({ kind: "rejected" });
    }
  });
  it("证据无效不能放行，可信失败只记失败；已暂停时不把尚未起跑的任务推进", () => {
    const input = args();
    expect(reconcileSmartTeamWorkerAttempt({ ...input, fact: { ...success, verifiedTerminalArtifact: {} } })).toMatchObject({ kind: "rejected", reason: "invalid_proof" });
    expect(reconcileSmartTeamWorkerAttempt({ ...input, fact: { ...success, status: "failed", outcome: "failure" } })).toMatchObject({ kind: "apply", artifacts: [], state: { steps: [{ status: "failed" }, { status: "pending" }] } });
    const paused = applySmartTeamRunCommand(input.state, { type: "pause", expectedRevision: 1, commandId: "hold" }, { ...context, actor: { kind: "human", id: "reviewer" }, canOperate: true }).run;
    expect(reconcileSmartTeamWorkerAttempt({ ...input, state: paused })).toMatchObject({ kind: "rejected", reason: "invalid_transition" });
  });
  it("相同令牌提交不同内容不能冒充成功重放，不变更原状态", () => {
    const input = args();
    const first = reconcileSmartTeamWorkerAttempt(input);
    if (first.kind !== "apply") throw Error("expected application");
    expect(reconcileSmartTeamWorkerAttempt({ ...input, state: first.state, fact: { ...success, verifiedTerminalArtifact: { prd: "不同内容" } } })).toEqual({ kind: "rejected", reason: "command_conflict" });
    expect(input.state.revision).toBe(1);
  });
});
