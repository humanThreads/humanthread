import { describe, expect, it } from "vitest";
import { smartTeamWorkerAttemptKey, projectSmartTeamWorkerFact, type SmartTeamWorkerBinding, type SmartTeamWorkerFact } from "./smart-team-worker-proof";

const binding: SmartTeamWorkerBinding = { projectId: "test-project", parentRunId: "a".repeat(32), stepKey: "prd", round: 2, attempt: 3,
  childTaskId: "test-task", loopRunId: "test-loop", loopNodeRunId: "node-1", loopNodeKey: "write-prd", loopVersionId: "version-1", executorId: "bound-agent",
  agentRunId: "agent-run", leaseGeneration: 4, childAttempt: 1, expectedKeys: ["prd", "acceptance-checklist"] };
const fact = (): SmartTeamWorkerFact => ({ projectId: binding.projectId, taskId: binding.childTaskId, loopRunId: binding.loopRunId,
  loopNodeRunId: binding.loopNodeRunId, nodeKey: binding.loopNodeKey, loopVersionId: binding.loopVersionId, agentRunId: "agent-run", leaseGeneration: 4,
  attempt: 1, status: "succeeded", outcome: "success", verifiedTerminalArtifact: {
    prd: "# 需求\n\n只读生成内容", "acceptance-checklist": "- 核对验收清单",
  } });

describe("智能团队只读 Agent 测试桥", () => {
  it("为彼此独立的父任务尝试和项目产生确定性的键", () => {
    const key = smartTeamWorkerAttemptKey(binding);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(smartTeamWorkerAttemptKey({ ...binding })).toBe(key);
    for (const change of [{ projectId: "elsewhere" }, { round: 3 }, { attempt: 4 }, { stepKey: "parallel-branch" }]) {
      expect(smartTeamWorkerAttemptKey({ ...binding, ...change })).not.toBe(key);
    }
  });
  it("只接收绑定的子任务、Loop、节点与图版本持久事实", () => {
    for (const change of [{ projectId: "other" }, { taskId: "other" }, { loopRunId: "other" }, { loopNodeRunId: "other" }, { nodeKey: "other" }, { loopVersionId: "other" }]) {
      expect(projectSmartTeamWorkerFact(binding, { ...fact(), ...change })).toEqual({ kind: "rejected", code: "wrong_execution_binding" });
    }
  });
  it("非终态不推进，已失败只产生无敏感日志的失败状态", () => {
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), status: "running" })).toEqual({ kind: "waiting" });
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), status: "failed", outcome: "failed", verifiedTerminalArtifact: { log: "secret" } }))
      .toMatchObject({ kind: "failure", executorId: binding.executorId, reason: "子工序未成功完成" });
  });
  it("成功必须精确包含所有输出，不接受空对象、随意引用或结构注入", () => {
    for (const invalid of [null, {}, { prd: "missing second" }, { prd: "yes", "acceptance-checklist": "yes", deployment: true },
      { prd: "yes", "acceptance-checklist": { artifactRef: "arbitrary" } }, { prd: "x".repeat(70000), "acceptance-checklist": "yes" }]) {
      expect(projectSmartTeamWorkerFact(binding, { ...fact(), verifiedTerminalArtifact: invalid })).toEqual({ kind: "rejected", code: "invalid_proof" });
    }
  });
  it("对相同可信事实生成相同产物版本，换内容、代数或子尝试不复用", () => {
    const original = projectSmartTeamWorkerFact(binding, fact());
    expect(original).toMatchObject({ kind: "success", executorId: "bound-agent", commandId: expect.stringMatching(/^st-worker-[a-f0-9]{64}$/),
      outputs: [{ key: "prd", checksum: expect.stringMatching(/^[a-f0-9]{64}$/), body: "# 需求\n\n只读生成内容" }, { key: "acceptance-checklist" }] });
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), verifiedTerminalArtifact: { "acceptance-checklist": "- 核对验收清单", prd: "# 需求\n\n只读生成内容" } })).toEqual(original);
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), leaseGeneration: 9 })).toEqual({ kind: "rejected", code: "wrong_execution_binding" });
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), attempt: 4 })).toEqual({ kind: "rejected", code: "wrong_execution_binding" });
    expect(projectSmartTeamWorkerFact({ ...binding, leaseGeneration: 9 }, { ...fact(), leaseGeneration: 9 })).not.toEqual(original);
    expect(projectSmartTeamWorkerFact(binding, { ...fact(), verifiedTerminalArtifact: { prd: "其他版本", "acceptance-checklist": "- 核对验收清单" } })).not.toEqual(original);
  });
});
