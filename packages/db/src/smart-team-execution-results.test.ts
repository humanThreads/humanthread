import { fingerprintJsonValue as fingerprint } from "./loop-runtime";
import type { PrismaClient } from "@prisma/client";
import { createSmartTeamRun, smartTeamWorkerAttemptKey, type SmartTeamRunLivePolicy } from "@humanthread/orchestration-core";
import { describe, expect, it, vi } from "vitest";
import { reconcilePersistedSmartTeamExecution, smartTeamExecutionBindingId, type SmartTeamExecutionReservation } from "./smart-team-execution-results";
import { smartTeamIdentityDigest } from "./smart-team-persistence";

const now = new Date("2026-11-19T01:00:00Z");
const executor = smartTeamIdentityDigest("agent", "agent-profile");
const binding: SmartTeamExecutionReservation = { schemaVersion: 1, projectId: "project", parentTaskId: "parent", parentRunId: "a".repeat(32), definitionId: "d".repeat(32), teamVersion: 2,
  stepKey: "prd", round: 1, attempt: 1, childTaskId: "child", loopRunId: "child-loop", loopVersionId: "loop-version", loopNodeRunId: "child-node", loopNodeKey: "write-prd",
  executorId: executor, agentRunId: "agent-run", loopNodeAttemptId: "child-attempt", leaseGeneration: 3, childAttempt: 1, expectedKeys: ["prd"] };
const live: SmartTeamRunLivePolicy = { eligibleHumanIds: new Set(["reviewer"]), readyExecutorIds: new Set([executor]) };
const definition = { name: "可信子运行", roles: [{ key: "writer", name: "产品", kind: "agent" as const, memberIds: [executor] }, { key: "review", name: "终审", kind: "human" as const, memberIds: ["reviewer"] }],
  steps: [{ key: "prd", name: "写 PRD", kind: "agent" as const, roleKey: "writer", dependsOn: [], inputs: [], outputs: ["prd"] }, { key: "accept", name: "人审", kind: "gate" as const, finalAcceptance: true, roleKey: "review", dependsOn: ["prd"], inputs: ["prd"], outputs: [] }] };

function setup() {
  let state = createSmartTeamRun({ version: 2, definition, now: "2026-11-19T00:00:00Z" });
  const result = { outcome: "success", output: { prd: "# 经过服务端验证的 PRD" }, artifactRefs: [], effectReceipts: [] };
  const agent = { id: binding.agentRunId, projectId: binding.projectId, taskId: null, loopRunId: binding.loopRunId, loopNodeRunId: binding.loopNodeRunId,
    agentProfileId: "agent-profile", attempt: 1, leaseGeneration: 3, status: "succeeded", structuredResult: result, finishedAt: now };
  const child = { id: "child", projectId: "project", parentTaskId: "parent", scopePolicy: { smartTeamWorkerAttemptKey: smartTeamWorkerAttemptKey(binding) } };
  const node = { id: "child-node", loopRunId: "child-loop", nodeKey: "write-prd", status: "succeeded", attemptCount: 1, structuredOutput: result.output, finishedAt: now,
    loopRun: { id: "child-loop", projectId: "project", taskId: "child", loopVersionId: "loop-version", status: "completed", task: child, finishedAt: now } };
  const attempt = { id: "child-attempt", loopNodeRunId: "child-node", attempt: 1, executorType: "local", status: "succeeded", agentRunId: "agent-run", agentRun: agent,
    result, checkpoint: { completedCommandId: "server-result", resultFingerprint: fingerprint(result) }, outputFingerprint: fingerprint(result.output), finishedAt: now, loopNodeRun: node };
  const reservation = { id: smartTeamExecutionBindingId("child-loop"), eventType: "smart_team.execution_bound", aggregateType: "task", aggregateId: "parent",
    actorType: "system", actorId: "smart-team-execution", payload: binding };
  const parent = { id: "parent", projectId: "project", version: 4, statusCategory: "in_progress", scopePolicy: { smartTeamRunId: binding.parentRunId } };
  const tx = {
    commandReceipt: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
    orchestrationEvent: { findUnique: vi.fn().mockResolvedValue(reservation), create: vi.fn().mockResolvedValue({}), createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    orchestrationAggregateSequence: { upsert: vi.fn().mockResolvedValue({ sequence: 5 }) },
    outboxMessage: { create: vi.fn().mockResolvedValue({}), createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    taskActivity: { create: vi.fn().mockResolvedValue({}) },
    loopNodeAttempt: { findUnique: vi.fn().mockResolvedValue(attempt) },
    smartTeamRunRecord: { findFirst: vi.fn(async () => ({ id: binding.parentRunId, definitionId: binding.definitionId, publishedVersion: 2, stateRevision: state.revision, state,
      taskDigest: smartTeamIdentityDigest("task", "parent") })), updateMany: vi.fn(async (query) => { state = query.data.state; return { count: 1 }; }) },
    task: { findUnique: vi.fn().mockResolvedValue(parent), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    artifact: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    projectLoopBinding: { findFirst: vi.fn().mockResolvedValue({ allowedAgentProfileIds: ["agent-profile"], allowedProviders: ["deepseek"] }) },
    agentProfile: { findUnique: vi.fn().mockResolvedValue({ status: "active", provider: "deepseek" }) },
  };
  const db = { $transaction: vi.fn(async (f) => f(tx)) } as unknown as PrismaClient;
  return { db, tx, attempt, agent, child, node, reservation, parent, state: () => state };
}
const input = { loopRunId: "child-loop", attemptId: "child-attempt", now };

describe("智能团队已持久化结果归并", () => {
  it("同事务读取系统绑定与终态，原子写父工序、任务状态、快照、回执和事件；重复无副作用", async () => {
    const f = setup();
    await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toMatchObject({ handled: true, duplicate: false, revision: 3 });
    expect(f.tx.artifact.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ taskId: "parent", projectId: "project", type: "smart_team_worker_proof", checksum: expect.stringMatching(/^[a-f0-9]{64}$/), metadata: expect.objectContaining({ scanStatus: "pending_scan", parentRunId: binding.parentRunId, loopNodeAttemptId: "child-attempt" }) })] });
    expect(f.tx.task.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "parent", projectId: "project", version: 4 }), data: expect.objectContaining({ statusCategory: "in_review", version: { increment: 1 } }) }));
    const count = f.tx.artifact.createMany.mock.calls.length;
    await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toMatchObject({ handled: true, duplicate: true });
    expect(f.tx.artifact.createMany).toHaveBeenCalledTimes(count);
    expect(f.state().steps[1]?.status).toBe("waiting_gate");
  });
  it("没有系统绑定或只有 Gateway intent 事件不做任何写入", async () => {
    for (const patch of [null, { actorType: "user" }, { eventType: "task.completed" }, { actorId: "gateway" }]) {
      const f = setup();
      f.tx.orchestrationEvent.findUnique.mockResolvedValue(patch === null ? null : { ...f.reservation, ...patch });
      await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toEqual({ handled: false, reason: "binding_not_found" });
      expect(f.tx.task.updateMany).not.toHaveBeenCalled();
    }
  });
  it("拒绝异任务、异项目、旧节点尝试与假终态，以及不同结果字节或摘要", async () => {
    const checks = [(f: ReturnType<typeof setup>) => { f.child.projectId = "another"; }, (f: ReturnType<typeof setup>) => { f.agent.taskId = "other" as never; },
      (f: ReturnType<typeof setup>) => { f.node.attemptCount = 2; }, (f: ReturnType<typeof setup>) => { f.agent.leaseGeneration = 4; },
      (f: ReturnType<typeof setup>) => { f.agent.status = "running"; }, (f: ReturnType<typeof setup>) => { f.attempt.outputFingerprint = "wrong"; },
      (f: ReturnType<typeof setup>) => { f.attempt.checkpoint.resultFingerprint = "wrong"; }, (f: ReturnType<typeof setup>) => { f.agent.structuredResult = { ...f.agent.structuredResult, output: { prd: "伪造" } }; }];
    for (const change of checks) {
      const f = setup(); change(f);
      await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toMatchObject({ handled: false });
      expect(f.tx.artifact.createMany).not.toHaveBeenCalled(); expect(f.tx.task.updateMany).not.toHaveBeenCalled();
    }
  });
  it("实际执行器已失去资格、父任务已完成或新一轮到达时不提交", async () => {
    const notReady = setup();
    await expect(reconcilePersistedSmartTeamExecution(input, { db: notReady.db, livePolicy: { ...live, readyExecutorIds: new Set() } })).resolves.toMatchObject({ handled: false, reason: "forbidden" });
    expect(notReady.tx.task.updateMany).not.toHaveBeenCalled();
    const completed = setup(); completed.parent.statusCategory = "completed";
    await expect(reconcilePersistedSmartTeamExecution(input, { db: completed.db, livePolicy: live })).resolves.toMatchObject({ handled: false, reason: "parent_not_active" });
    const stale = setup(); stale.state().steps[0]!.attempt = 2;
    await expect(reconcilePersistedSmartTeamExecution(input, { db: stale.db, livePolicy: live })).resolves.toMatchObject({ handled: false, reason: "stale_attempt" });
  });
  it("未明确传入策略时重新检查项目绑定与 AgentProfile 授权，禁用配置不得推进", async () => {
    const valid = setup();
    await expect(reconcilePersistedSmartTeamExecution(input, { db: valid.db })).resolves.toMatchObject({ handled: true });
    const revoked = setup(); revoked.tx.projectLoopBinding.findFirst.mockResolvedValueOnce(null);
    await expect(reconcilePersistedSmartTeamExecution(input, { db: revoked.db })).resolves.toMatchObject({ handled: false, reason: "forbidden" });
    expect(revoked.tx.artifact.createMany).not.toHaveBeenCalled();
  });
  it("取消、取代或耗尽不确认成功，不静默 ack 为等待；交给 outbox 重试生命周期归并", async () => {
    for (const status of ["exhausted", "cancelled", "superseded"]) {
      const f = setup(); f.node.loopRun.status = status;
      await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).rejects.toMatchObject({ code: "smart_team_terminal_reconciliation_required" });
      expect(f.tx.task.updateMany).not.toHaveBeenCalled(); expect(f.tx.artifact.createMany).not.toHaveBeenCalled();
    }
  });
  it("重试中的失败尝试不会提前结束父工序，已终止的真实失败记录父失败且不造证据", async () => {
    const f = setup();
    const failure = { ...f.attempt.result, outcome: "failure", output: { prd: "失败日志" } };
    f.attempt.result = failure; f.agent.structuredResult = failure; f.node.structuredOutput = failure.output;
    f.attempt.checkpoint.resultFingerprint = fingerprint(failure); f.attempt.outputFingerprint = fingerprint(failure.output);
    f.attempt.status = f.agent.status = f.node.status = "failed";
    f.node.loopRun.status = "running";
    await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toEqual({ handled: false, reason: "waiting" });
    expect(f.tx.task.updateMany).not.toHaveBeenCalled();
    f.attempt.status = "blocked";
    f.node.loopRun.status = "failed";
    await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).resolves.toMatchObject({ handled: true });
    expect(f.state().steps[0]?.status).toBe("failed"); expect(f.tx.artifact.createMany).not.toHaveBeenCalled();
  });
  it("父运行或父任务 CAS 失败时抛冲突给调用者重新读取，不保留产物", async () => {
    for (const delegate of ["smartTeamRunRecord", "task"] as const) {
      const f = setup(); f.tx[delegate].updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(reconcilePersistedSmartTeamExecution(input, { db: f.db, livePolicy: live })).rejects.toMatchObject({ code: "version_conflict" });
      expect(f.tx.artifact.createMany).not.toHaveBeenCalled(); expect(f.tx.commandReceipt.update).not.toHaveBeenCalled();
    }
  });
});
