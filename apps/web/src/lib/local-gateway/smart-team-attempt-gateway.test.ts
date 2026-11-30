import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  taskFindFirst: vi.fn(),
  chatAttachmentFindMany: vi.fn(),
  chatMessageFindMany: vi.fn(),
}));

vi.mock("@humanthread/db", () => ({
  prisma: {
    task: { findFirst: mocks.taskFindFirst },
    chatAttachment: { findMany: mocks.chatAttachmentFindMany },
    chatMessageRecord: { findMany: mocks.chatMessageFindMany },
  },
  claimCollaborationAttemptRecord: vi.fn(),
  cancelCollaborationRequestRecord: vi.fn(),
  gatewayProjectDigest: vi.fn(),
  readCollaborationRequestScope: vi.fn(),
  recordCollaborationResultRecord: vi.fn(),
  renewCollaborationAttemptLeaseRecord: vi.fn(),
}));
vi.mock("@/lib/tasks/smart-team-task-attempt", () => ({ reconcileSmartTeamAttemptReport: vi.fn() }));
vi.mock("./platform-auth", () => ({ platformGatewayCompanyDigest: vi.fn() }));

const { buildWorkerExecutionContext } = await import("./smart-team-attempt-gateway");

function stubTaskLookups() {
  mocks.taskFindFirst.mockResolvedValue({
    id: "task_1", shortId: "HT100047", title: "任务", contentMarkdown: "", description: "",
    project: { id: "project_1", name: "humanthread", productionBranch: "main", stagingBranch: null },
  });
  mocks.chatAttachmentFindMany.mockResolvedValue([]);
  mocks.chatMessageFindMany.mockResolvedValue([]);
}

const row = (questionSnapshot: unknown) => ({
  request: { projectRef: "project_1", questionSnapshot },
  id: "attempt_1",
  attemptNo: 1,
});

describe("网关执行上下文：负责人信息", () => {
  it("负责人与角色清单必须进入执行上下文（曾因只进快照而断链）", async () => {
    stubTaskLookups();
    const context = await buildWorkerExecutionContext(row({
      taskId: "task_1",
      leadAgentId: "agent_1",
      leadRoute: { kind: "lead" },
      roleCatalog: [
        { key: "planner", name: "品牌策划", kind: "agent" },
        { key: "owner", name: "品牌负责人", kind: "human" },
      ],
    })) as Record<string, unknown>;
    expect(context.leadAgentId).toBe("agent_1");
    expect(context.leadRoute).toEqual({ kind: "lead" });
    expect(context.roleCatalog).toHaveLength(2);
  });

  it("角色路由同样下发", async () => {
    stubTaskLookups();
    const context = await buildWorkerExecutionContext(row({
      taskId: "task_1",
      leadRoute: { kind: "roles", roleKeys: ["copywriter"] },
      roleCatalog: [{ key: "copywriter", name: "文案", kind: "agent" }],
    })) as Record<string, unknown>;
    expect(context.leadRoute).toEqual({ kind: "roles", roleKeys: ["copywriter"] });
  });

  it("老团队没有负责人字段时不下发，保持原有行为", async () => {
    stubTaskLookups();
    const context = await buildWorkerExecutionContext(row({ taskId: "task_1" })) as Record<string, unknown>;
    expect(context.leadAgentId).toBeUndefined();
    expect(context.leadRoute).toBeUndefined();
    expect(context.roleCatalog).toBeUndefined();
    // 基础上下文仍然完整。
    expect(context.taskId).toBe("task_1");
    expect(context.taskShortId).toBe("HT100047");
  });

  it("角色模型优先级仍然随上下文下发", async () => {
    stubTaskLookups();
    const context = await buildWorkerExecutionContext(row({
      taskId: "task_1",
      roleModelPriorities: [{ roleKey: "planner", modelRefs: ["deepseek-v4.1-flash"] }],
    })) as Record<string, unknown>;
    expect(context.roleModelPriorities).toEqual([{ roleKey: "planner", modelRefs: ["deepseek-v4.1-flash"] }]);
  });
});
