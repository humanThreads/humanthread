import { describe, expect, it } from "vitest";
import { parseSmartTeamExecutionAssignment, smartTeamLeaseIdentity } from "./smart-team-assignment";

const assignment = {
  schemaVersion: 1 as const,
  attemptId: "a".repeat(32),
  requestId: "b".repeat(32),
  taskId: "task-1",
  projectId: "project-1",
  projectSlug: "humanthread",
  capabilityId: "c".repeat(32),
  capabilityVersionId: "d".repeat(32),
  attemptNo: 1,
  leaseGeneration: 2,
  objective: "核对指标口径",
  prompt: "执行专家任务",
  expectedArtifact: { kind: "report" },
  modelPolicy: { provider: "deepseek", model: "deepseek-chat", fallback: "compatible_channel_only" as const },
  resources: { cpu: 2, memoryMb: 4096, diskMb: 10240, network: "allowlisted" as const },
  idempotencyKey: "intent-1",
};

describe("智能团队执行尝试合同", () => {
  it("按 attemptId 与 leaseGeneration 建立租约身份，不依赖 Task 主键", () => {
    const parsed = parseSmartTeamExecutionAssignment(assignment);
    expect(parsed.attemptId).toBe("a".repeat(32));
    expect(smartTeamLeaseIdentity(parsed)).toBe(`${"a".repeat(32)}:2`);
  });

  it("拒绝旧 Loop 字段和未知字段", () => {
    expect(() => parseSmartTeamExecutionAssignment({ ...assignment, loopRunId: "loop-1" })).toThrow(/合同无效/u);
    expect(() => parseSmartTeamExecutionAssignment({ ...assignment, workflowVersionRef: "loop-v1" })).toThrow(/合同无效/u);
  });

  it("缺少 attemptId、资源或幂等键时失败关闭", () => {
    const { attemptId: _attemptId, ...withoutAttempt } = assignment;
    expect(() => parseSmartTeamExecutionAssignment(withoutAttempt)).toThrow(/合同无效/u);
    expect(() => parseSmartTeamExecutionAssignment({ ...assignment, resources: { ...assignment.resources, network: "public" } })).toThrow(/合同无效/u);
    expect(() => parseSmartTeamExecutionAssignment({ ...assignment, idempotencyKey: "" })).toThrow(/合同无效/u);
  });
});
