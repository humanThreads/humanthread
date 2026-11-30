import { describe, expect, it } from "vitest";
import { buildSmartTeamWorkerAssignment, buildWorkerPayloadFromSmartTeamAssignment } from "./smart-team-worker-assignment";
import type { SmartTeamAttemptView } from "./smart-team-attempt-client";

const attempt: SmartTeamAttemptView = {
  attemptId: "a".repeat(32),
  requestId: "b".repeat(32),
  attemptNo: 2,
  leaseGeneration: 3,
  capabilityVersionId: "c".repeat(32),
  executionTarget: "local_gateway",
  objective: "为 HumanThread 做一支宣传片",
  capabilityId: "d".repeat(32),
  workerExecutionContext: {
    taskShortId: "HT100183",
    title: "宣传片",
    description: "15 秒",
    contentMarkdown: "面向内部员工",
    project: { productionBranch: "main", stagingBranch: "staging" },
  },
};

const input = {
  attempt,
  taskPath: "/data/humanthread/HT100183",
  haGroupId: "f".repeat(32),
  workerSessionId: "session-1",
  slotId: "e".repeat(32),
  modelEndpoint: "http://gateway.svc/v1",
  modelId: "deepseek-v4.1-flash",
  modelApiKeyReference: "0".repeat(32),
  modelProvider: "codex" as const,
  reasoningEffort: "high",
};

describe("智能团队 Worker 执行分配", () => {
  it("用 attempt 身份构造执行分配，不依赖 Loop 记录", () => {
    const assignment = buildSmartTeamWorkerAssignment(input);
    expect(assignment.attemptId).toBe(attempt.attemptId);
    expect(assignment.leaseGeneration).toBe(3);
    expect(assignment.idempotencyKey).toContain(attempt.attemptId);
    expect(assignment.prompt).toContain("不是旧 Loop 节点");
    expect(assignment.prompt).toContain(attempt.attemptId);
  });

  it("Worker 载荷带 attempt 身份并且不伪造 Loop 主键", () => {
    const assignment = buildSmartTeamWorkerAssignment(input);
    const payload = buildWorkerPayloadFromSmartTeamAssignment({
      assignment,
      agentRunId: "run-1",
      taskPath: "/data/humanthread/HT100183",
      executionSnapshot: { version: 1 },
    });
    expect(payload.smartTeamAttempt).toMatchObject({ attemptId: attempt.attemptId });
    expect(payload.loopRunId).toBe(attempt.attemptId);
    expect(payload.leaseGeneration).toBe(3);
  });

  it("不同 attempt 生成不同幂等键，避免被旧租约抢占", () => {
    const first = buildSmartTeamWorkerAssignment(input);
    const second = buildSmartTeamWorkerAssignment({
      ...input,
      attempt: { ...attempt, leaseGeneration: 4 },
    });
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
  });
describe("会话附件随执行分配下发", () => {
  it("上下文里带 attachmentContents 时写进执行分配与 Worker 载荷", async () => {
    const { buildSmartTeamWorkerAssignment, buildWorkerPayloadFromSmartTeamAssignment } = await import("./smart-team-worker-assignment");
    const assignment = buildSmartTeamWorkerAssignment({
      attempt: {
        attemptId: "a".repeat(32),
        requestId: "b".repeat(32),
        capabilityVersionId: "c".repeat(32),
        attemptNo: 1,
        leaseGeneration: 1,
        objective: "读取附件",
        workerExecutionContext: {
          title: "附件任务",
          attachmentContents: [
            { name: "说明.txt", mimeType: "text/plain", contentBase64: Buffer.from("内容").toString("base64") },
          ],
        },
      },
      taskPath: "/tmp/task",
      haGroupId: "d".repeat(64),
      workerSessionId: "e".repeat(32),
      slotId: "f".repeat(32),
      modelEndpoint: "https://example.test",
      modelId: "m",
      modelApiKeyReference: "ref",
      modelProvider: "codex",
      reasoningEffort: "medium",
    } as never);
    expect(assignment.attachmentContents).toHaveLength(1);
    expect(assignment.attachmentContents?.[0]?.name).toBe("说明.txt");
    const payload = buildWorkerPayloadFromSmartTeamAssignment({
      assignment, agentRunId: "run_1", taskPath: "/tmp/task", executionSnapshot: {},
    });
    expect(payload.attachmentContents).toHaveLength(1);
  });
});
});

describe("负责人承接的 prompt 协议", () => {
  const baseAttempt = {
    attemptId: "a".repeat(32), requestId: "b".repeat(32), capabilityVersionId: "c".repeat(32),
    attemptNo: 1, leaseGeneration: 1, objective: "描述这个任务在做什么",
  };
  const build = (workerExecutionContext: unknown) => buildSmartTeamWorkerAssignment({
    attempt: { ...baseAttempt, workerExecutionContext },
    taskPath: "/tmp/task", haGroupId: "d".repeat(64), workerSessionId: "e".repeat(32), slotId: "f".repeat(32),
    modelEndpoint: "https://example.test", modelId: "m", modelApiKeyReference: "ref",
    modelProvider: "codex", reasoningEffort: "medium",
  } as never);

  it("负责人承接时列出团队角色并禁止空话", () => {
    const assignment = build({
      title: "任务",
      leadAgentId: "agent_1",
      leadRoute: { kind: "lead" },
      roleCatalog: [
        { key: "planner", name: "品牌策划", kind: "agent" },
        { key: "owner", name: "品牌负责人", kind: "human" },
      ],
    });
    expect(assignment.prompt).toContain("## 团队角色");
    expect(assignment.prompt).toContain("品牌策划");
    expect(assignment.prompt).toContain("品牌负责人");
    expect(assignment.prompt).toContain("团队负责人（主会话）");
    // 关键：不允许只回空话。
    expect(assignment.prompt).toContain("等待汇总");
    expect(assignment.prompt).toContain("人类成员负责审批与兜底");
  });

  it("指定角色承接时只输出该角色内容", () => {
    const assignment = build({
      title: "任务",
      leadRoute: { kind: "roles", roleKeys: ["copywriter"] },
      roleCatalog: [{ key: "copywriter", name: "文案", kind: "agent" }],
    });
    expect(assignment.prompt).toContain("本轮由这些角色承接：copywriter");
    expect(assignment.prompt).not.toContain("团队负责人（主会话）");
  });

  it("没有路由信息时保持原有执行要求", () => {
    const assignment = build({ title: "任务" });
    expect(assignment.prompt).toContain("## 执行要求");
    expect(assignment.prompt).not.toContain("团队负责人（主会话）");
  });
});
