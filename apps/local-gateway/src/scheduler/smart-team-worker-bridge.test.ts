import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchSmartTeamAttemptToWorker,
  normalizeWorkerShortId,
  resetSmartTeamWorkerDispatchState,
  smartTeamAgentRunId,
  smartTeamAttemptTaskId,
} from "./smart-team-worker-bridge";
import type { SmartTeamAttemptView } from "./smart-team-attempt-client";

const attempt: SmartTeamAttemptView = {
  attemptId: "a".repeat(32),
  requestId: "b".repeat(32),
  attemptNo: 1,
  leaseGeneration: 2,
  capabilityVersionId: "c".repeat(32),
  executionTarget: "local_gateway",
  objective: "给 HumanThread 做一支宣传片",
  capabilityId: "d".repeat(32),
  workerExecutionContext: {
    taskShortId: "HT100183",
    title: "宣传片",
    project: { productionBranch: "main" },
  },
};

function deps() {
  return {
    companyId: "company_1",
    gatewayId: "g".repeat(32),
    haGroupId: "f".repeat(32),
    resolveModelRoute: vi.fn(async () => ({
      endpoint: "http://gateway.svc/v1",
      model: "deepseek-v4.1-flash",
      provider: "codex" as const,
      reasoningEffort: "high",
      apiKeyReference: "0".repeat(32),
    })),
    reserveSlot: vi.fn(async () => ({ slotId: "e".repeat(32), taskPath: "/data/humanthread/HT100183", fencingEpoch: 2 })),
    registerExecutionAssignment: vi.fn(async () => undefined),
    issueWorkerSession: vi.fn(async () => ({ token: `htws_${"A".repeat(43)}`, endpoint: "http://gateway.svc:43180" })),
    startWorker: vi.fn(async () => undefined),
  };
}

beforeEach(() => { resetSmartTeamWorkerDispatchState(); });

describe("智能团队 → Worker 桥接", () => {
  it("写入 Worker 执行分配并拉起 Worker，不使用 CLI 执行", async () => {
    const d = deps();
    await expect(dispatchSmartTeamAttemptToWorker({ attempt }, d)).resolves.toEqual({
      slotId: "e".repeat(32),
      taskId: smartTeamAttemptTaskId(attempt.attemptId),
    });
    expect(d.registerExecutionAssignment).toHaveBeenCalledTimes(1);
    const registered = d.registerExecutionAssignment.mock.calls[0]![0] as {
      taskId: string; slotId: string; assignment: Record<string, unknown>;
    };
    expect(registered.taskId).toBe(smartTeamAttemptTaskId(attempt.attemptId));
    expect(registered.assignment.agentRunId).toBe(smartTeamAgentRunId(attempt.attemptId, 2));
    expect(registered.assignment.leaseGeneration).toBe(2);
    expect(registered.assignment.smartTeamAttempt).toMatchObject({ attemptId: attempt.attemptId });
    expect(d.issueWorkerSession).toHaveBeenCalledWith(expect.objectContaining({ attemptId: attempt.attemptId }));
    expect(d.startWorker).toHaveBeenCalledWith(expect.objectContaining({ gatewaySession: expect.any(Object) }));
  });

  it("模型路由不可用时失败关闭，不写分配也不拉起 Worker", async () => {
    const d = deps(); d.resolveModelRoute = vi.fn(async () => null);
    await expect(dispatchSmartTeamAttemptToWorker({ attempt }, d))
      .rejects.toMatchObject({ code: "smart_team_model_route_unavailable" });
    expect(d.registerExecutionAssignment).not.toHaveBeenCalled();
    expect(d.startWorker).not.toHaveBeenCalled();
  });

  it("同一 attempt 不同租约生成不同的 Worker 运行身份", () => {
    expect(smartTeamAgentRunId(attempt.attemptId, 2)).not.toBe(smartTeamAgentRunId(attempt.attemptId, 3));
  });


  it("短号不合法时派生合法 Worker 短号", () => {
    expect(normalizeWorkerShortId("HT100049", "a".repeat(32))).toBe("HT100049");
    expect(normalizeWorkerShortId(undefined, "a".repeat(32))).toMatch(/^[A-Z][A-Z0-9]{1,31}\d+$/u);
    expect(normalizeWorkerShortId("bad-id", "a".repeat(32))).toMatch(/^[A-Z][A-Z0-9]{1,31}\d+$/u);
  });

  it("同一 attempt 同一租约重复派发是幂等的，不撤销正在使用的会话", async () => {
    const d = deps();
    const first = await dispatchSmartTeamAttemptToWorker({ attempt }, d);
    const second = await dispatchSmartTeamAttemptToWorker({ attempt }, d);
    expect(second).toEqual(first);
    expect(d.issueWorkerSession).toHaveBeenCalledTimes(1);
    expect(d.startWorker).toHaveBeenCalledTimes(1);
  });
});

describe("负责人路由接入桥接", () => {
  const withLead = (workerExecutionContext: Record<string, unknown>) => ({
    ...attempt,
    workerExecutionContext: { ...(attempt.workerExecutionContext as object ?? {}), ...workerExecutionContext },
  });
  const promptOf = (d: ReturnType<typeof deps>) => {
    const registered = d.registerExecutionAssignment.mock.calls[0]![0] as { assignment: { prompt: string } };
    return registered.assignment.prompt;
  };

  it("平台已给出 lead 路由时，prompt 出现负责人承接协议", async () => {
    const d = deps();
    await dispatchSmartTeamAttemptToWorker({
      attempt: withLead({
        leadAgentId: "agent_1",
        leadRoute: { kind: "lead" },
        roleCatalog: [{ key: "planner", name: "品牌策划", kind: "agent" }],
      }),
    }, d);
    const prompt = promptOf(d);
    expect(prompt).toContain("## 团队角色");
    expect(prompt).toContain("团队负责人（主会话）");
    expect(prompt).toContain("等待汇总");
  });

  it("平台未给路由但团队有负责人时，用一次模型调用做决策", async () => {
    const d = deps();
    d.decideLeadRoute = vi.fn(async () => ({ kind: "roles" as const, roleKeys: ["copywriter"] }));
    await dispatchSmartTeamAttemptToWorker({
      attempt: withLead({
        leadAgentId: "agent_1",
        roleCatalog: [{ key: "copywriter", name: "文案", kind: "agent" }],
      }),
    }, d);
    expect(d.decideLeadRoute).toHaveBeenCalledOnce();
    expect(promptOf(d)).toContain("本轮由这些角色承接：copywriter");
  });

  it("路由决策抛错时回退负责人承接，不让会话沉默", async () => {
    const d = deps();
    d.decideLeadRoute = vi.fn(async () => { throw new Error("provider down"); });
    await dispatchSmartTeamAttemptToWorker({
      attempt: withLead({
        leadAgentId: "agent_1",
        roleCatalog: [{ key: "copywriter", name: "文案", kind: "agent" }],
      }),
    }, d);
    expect(promptOf(d)).toContain("团队负责人（主会话）");
  });

  it("团队没配负责人时不调用路由决策", async () => {
    const d = deps();
    d.decideLeadRoute = vi.fn();
    await dispatchSmartTeamAttemptToWorker({ attempt: withLead({ roleCatalog: [{ key: "a", name: "A", kind: "agent" }] }) }, d);
    expect(d.decideLeadRoute).not.toHaveBeenCalled();
    expect(promptOf(d)).not.toContain("团队负责人（主会话）");
  });
});

describe("多轮计划必须落到 assignment 顶层", () => {
  it("负责人规划出的轮次出现在 smartTeamAttempt.turns（Worker 从这里读）", async () => {
    const d = deps();
    d.planTurns = vi.fn(async () => [
      { roleKey: "copywriter", roleName: "文案", task: "写主标题" },
    ]);
    await dispatchSmartTeamAttemptToWorker({
      attempt: {
        ...attempt,
        workerExecutionContext: {
          ...(attempt.workerExecutionContext as object ?? {}),
          leadAgentId: "agent_1",
          leadRoute: { kind: "lead" },
          roleCatalog: [{ key: "copywriter", name: "文案", kind: "agent" }],
        },
      },
    }, d);
    const registered = d.registerExecutionAssignment.mock.calls[0]![0] as {
      assignment: { smartTeamAttempt?: { turns?: Array<{ kind: string }> } };
    };
    // Worker 侧读的是 assignment.smartTeamAttempt.turns，不是 workerExecutionContext。
    const turns = registered.assignment.smartTeamAttempt?.turns;
    expect(turns).toBeDefined();
    expect(turns!.length).toBe(3);
    expect(turns![0]?.kind).toBe("lead_plan");
    expect(turns!.at(-1)?.kind).toBe("lead_summary");
  });
});
