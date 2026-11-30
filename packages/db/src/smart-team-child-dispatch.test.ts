import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { createSmartTeamRun, smartTeamWorkerAttemptKey } from "@humanthread/orchestration-core";
import { reserveSmartTeamChildTask, type ReserveSmartTeamChildInput } from "./smart-team-child-dispatch";
import { smartTeamIdentityDigest } from "./smart-team-persistence";

const projectId = "project";
const executorId = smartTeamIdentityDigest("agent", "agent-a");
const definition = { name: "并行交付", roles: [{ key: "dev", name: "开发", kind: "agent" as const, memberIds: [executorId] }, { key: "owner", name: "终审", kind: "human" as const, memberIds: ["reviewer"] }], steps: [
  { key: "c1", name: "开发 C1", kind: "agent" as const, roleKey: "dev", dependsOn: [], inputs: [], outputs: ["change-one"] },
  { key: "c2", name: "开发 C2", kind: "agent" as const, roleKey: "dev", dependsOn: [], inputs: [], outputs: ["change-two"] },
  { key: "accept", name: "验收", kind: "gate" as const, roleKey: "owner", finalAcceptance: true, dependsOn: ["c1", "c2"], inputs: ["change-one", "change-two"], outputs: [] },
] };
const state = createSmartTeamRun({ version: 2, definition, now: "2026-11-19T00:00:00Z" });
const request: ReserveSmartTeamChildInput = { projectId, parentTaskId: "parent", parentRunId: "a".repeat(32), stepKey: "c1", round: 1, attempt: 1,
  executorId, bindingId: "single-step-binding", loopVersionId: "loop-v1", now: new Date("2026-11-19T01:00:00Z") };
const graph = { schemaVersion: 1, inputSchema: { type: "object" }, outputSchema: { type: "object" }, limits: { maxStages: 3, maxRepeatCount: 1 }, nodes: [{ key: "start", type: "start", label: "开始" }, { key: "work", type: "agent_action", executionTarget: "local", label: "产出", promptTemplate: "仅生成任务明确要求的结构化证据，不发布。", outputSchema: { type: "object", properties: { "change-one": { type: "string" } }, required: ["change-one"], additionalProperties: false } }, { key: "end", type: "end", label: "结束" }], edges: [{ id: "e1", source: "start", target: "work", kind: "normal", outcome: "success" }, { id: "e2", source: "work", target: "end", kind: "normal", outcome: "success" }] };

function setup() {
  const parent = { id: "parent", projectId, teamId: "team", spaceId: "space", createdById: "owner", assigneeUserId: "owner", milestoneId: "month", statusCategory: "in_progress", visibility: "participants", version: 4, priority: 1,
    title: "支付治理", contentMarkdown: "目标与验收标准", description: "目标与验收标准", scopePolicy: { smartTeamRunId: request.parentRunId }, dueAt: null, budgetPolicy: null };
  const row = { id: request.parentRunId, definitionId: "d".repeat(32), publishedVersion: 2, stateRevision: state.revision, state: structuredClone(state), taskDigest: smartTeamIdentityDigest("task", parent.id) };
  const binding = { id: request.bindingId, projectId, status: "enabled", version: 3, activeVersionId: request.loopVersionId, allowedAgentProfileIds: ["agent-a"], allowedProviders: ["deepseek"], loopDefinitionId: "single-step", loopDefinition: { id: "single-step", spaceId: "space", status: "active", scope: "task" },
    activeVersion: { id: request.loopVersionId, loopDefinitionId: "single-step", status: "published", checksum: "frozen-graph", graph: structuredClone(graph) } };
  const children = new Map<string, unknown>();
  const tx = {
    task: { findUnique: vi.fn(async (q) => q.where.id === "parent" ? parent : children.get(q.where.id) ?? null), create: vi.fn(async (q) => { children.set(q.data.id, q.data); return q.data; }), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    project: { findUnique: vi.fn().mockResolvedValue({ id: projectId, teamId: "team", spaceId: "space" }), update: vi.fn().mockResolvedValue({ id: projectId, shortCode: "ST", nextTaskNumber: 102 }) },
    smartTeamRunRecord: { findFirst: vi.fn().mockResolvedValue(row), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    projectLoopBinding: { findFirst: vi.fn().mockResolvedValue(binding) },
    agentProfile: { findMany: vi.fn().mockResolvedValue([{ id: "agent-a", spaceId: "space", status: "active", provider: "deepseek" }]) },
    taskMember: { findMany: vi.fn().mockResolvedValue([{ userId: "reviewer", role: "participant" }]), createMany: vi.fn().mockResolvedValue({ count: 2 }) },
    commandReceipt: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
    taskActivity: { create: vi.fn().mockResolvedValue({}) }, orchestrationAggregateSequence: { upsert: vi.fn().mockResolvedValue({ sequence: 8 }) },
    orchestrationEvent: { createMany: vi.fn().mockResolvedValue({ count: 1 }) }, outboxMessage: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const db = { $transaction: vi.fn(async (f) => f(tx)) } as unknown as PrismaClient;
  return { parent, row, binding, children, tx, db };
}

describe("智能团队独立子任务预留", () => {
  it("复制同项目月份/可见性，冻结工序输入和目标版本，子Task/事件/回执同事务；重放不分配新编号", async () => {
    const f = setup();
    const result = await reserveSmartTeamChildTask(request, { db: f.db });
    expect(result).toMatchObject({ reserved: true, duplicate: false, childTaskId: expect.stringMatching(/^[a-f0-9]{32}$/), taskShortId: "ST101" });
    if (!result.reserved) throw new Error("reservation missing");
    expect(f.tx.task.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: result.childTaskId, projectId, parentTaskId: "parent", milestoneId: "month", visibility: "participants", acceptanceMode: "human", executionMode: "manual", publicationStatus: "unreleased",
      scopePolicy: expect.objectContaining({ smartTeamWorkerAttemptKey: smartTeamWorkerAttemptKey(request), smartTeamParentRunId: request.parentRunId, stepKey: "c1", round: 1, attempt: 1, executorId,
        bindingId: request.bindingId, bindingVersion: 3, loopVersionId: request.loopVersionId, nodeKey: "work", expectedKeys: ["change-one"] }) }) });
    const repeat = await reserveSmartTeamChildTask(request, { db: f.db });
    expect(repeat).toMatchObject({ reserved: true, duplicate: true, childTaskId: result.childTaskId });
    expect(f.tx.project.update).toHaveBeenCalledTimes(1); expect(f.tx.task.create).toHaveBeenCalledTimes(1);
    expect(f.tx.orchestrationEvent.createMany.mock.calls[0]?.[0].data[0]).toMatchObject({ eventType: "task.smart_team_child_reserved", actorType: "system", aggregateId: "parent" });
    expect(f.tx.taskMember.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.arrayContaining([expect.objectContaining({ taskId: result.childTaskId, userId: "reviewer", role: "participant" })]) }));
  });
  it("并行分支和父工序重试生成不同子Task，不能相互取消或覆盖", async () => {
    const f = setup();
    const one = await reserveSmartTeamChildTask(request, { db: f.db });
    f.binding.activeVersion.graph.nodes[1]!.outputSchema = { type: "object", properties: { "change-two": { type: "string" } }, required: ["change-two"], additionalProperties: false } as never;
    const two = await reserveSmartTeamChildTask({ ...request, stepKey: "c2" }, { db: f.db });
    expect(one.reserved && two.reserved && one.childTaskId !== two.childTaskId).toBe(true);
    f.binding.activeVersion.graph = structuredClone(graph);
    f.row.state.steps[0]!.attempt = 2;
    const retry = await reserveSmartTeamChildTask({ ...request, attempt: 2 }, { db: f.db });
    expect(retry.reserved && one.reserved && retry.childTaskId !== one.childTaskId).toBe(true);
  });
  it("后继工序冻结当前上游证据引用；旧轮次或缺失输入不能启动新子任务", async () => {
    const f = setup();
    f.row.state.definition.steps[1]!.dependsOn = ["c1"];
    f.row.state.definition.steps[1]!.inputs = ["change-one"];
    f.row.state.steps[0]!.status = "succeeded";
    f.row.state.steps[0]!.attempts = [{ round: 1, attempt: 1, status: "succeeded", openedAt: "2026-11-19T00:00:00Z", inputs: [], outputs: [{ key: "change-one", artifactId: "proof-one", version: "digest-one", environment: "worker_verified", producerStepKey: "c1", producerRound: 1, producerAttempt: 1, recordedAt: "2026-11-19T00:30:00Z" }] }];
    f.binding.activeVersion.graph.nodes[1]!.outputSchema = { type: "object", properties: { "change-two": { type: "string" } }, required: ["change-two"], additionalProperties: false } as never;
    await expect(reserveSmartTeamChildTask({ ...request, stepKey: "c2" }, { db: f.db })).resolves.toMatchObject({ reserved: true });
    expect(f.tx.task.create.mock.calls[0]?.[0].data.scopePolicy.inputReferences).toEqual(f.row.state.steps[0]!.attempts[0]!.outputs);
    const stale = setup(); stale.row.state.definition.steps[0]!.inputs = ["missing"];
    await expect(reserveSmartTeamChildTask(request, { db: stale.db })).resolves.toMatchObject({ reserved: false, reason: "input_evidence_unavailable" });
    expect(stale.tx.task.create).not.toHaveBeenCalled();
  });
  it("暂停、旧token、真人改派、非成员、跨项目/空间、失效绑定不能创建执行子Task", async () => {
    const variants = [(f: ReturnType<typeof setup>) => { f.row.state.phase = "paused"; }, (f: ReturnType<typeof setup>) => { f.row.state.steps[0]!.attempt = 2; },
      (f: ReturnType<typeof setup>) => { f.row.state.steps[0]!.assigneeId = "human"; }, (f: ReturnType<typeof setup>) => { f.row.state.definition.roles[0]!.memberIds = []; },
      (f: ReturnType<typeof setup>) => { f.binding.projectId = "different"; }, (f: ReturnType<typeof setup>) => { f.binding.status = "disabled"; },
      (f: ReturnType<typeof setup>) => { f.tx.agentProfile.findMany.mockResolvedValueOnce([{ id: "agent-a", spaceId: "other-space", status: "active", provider: "deepseek" }]); }];
    for (const change of variants) {
      const f = setup(); change(f);
      await expect(reserveSmartTeamChildTask(request, { db: f.db })).resolves.toMatchObject({ reserved: false });
      expect(f.tx.task.create).not.toHaveBeenCalled(); expect(f.tx.project.update).not.toHaveBeenCalled();
    }
  });
  it("只支持冻结的单Agent线性Loop，多节点、分叉或错误交付键不能预留", async () => {
    for (const kind of ["many", "branch", "wrong-output"]) {
      const f = setup();
      if (kind === "many") f.binding.activeVersion.graph.nodes.push({ ...graph.nodes[1]!, key: "second" });
      if (kind === "branch") f.binding.activeVersion.graph.edges.push({ id: "bypass", source: "start", target: "end", kind: "normal", outcome: "success" });
      if (kind === "wrong-output") f.binding.activeVersion.graph.nodes[1]!.outputSchema = { type: "object", properties: { untrusted: { type: "string" } }, required: ["untrusted"], additionalProperties: false } as never;
      await expect(reserveSmartTeamChildTask(request, { db: f.db })).resolves.toMatchObject({ reserved: false, reason: "invalid_execution_contract" });
      expect(f.tx.task.create).not.toHaveBeenCalled();
    }
  });
  it("关注者不升级为执行参与人；父权限改变后重放不能复用较宽权限的旧子任务", async () => {
    const f = setup();
    f.tx.taskMember.findMany.mockResolvedValue([{ userId: "reviewer", role: "follower" }]);
    await expect(reserveSmartTeamChildTask(request, { db: f.db })).resolves.toMatchObject({ reserved: true });
    expect(f.tx.taskMember.createMany.mock.calls[0]?.[0].data).toContainEqual(expect.objectContaining({ userId: "reviewer", role: "follower" }));
    f.parent.visibility = "private";
    await expect(reserveSmartTeamChildTask(request, { db: f.db })).resolves.toMatchObject({ reserved: false, reason: "reservation_conflict" });
    const revoked = setup(); await reserveSmartTeamChildTask(request, { db: revoked.db });
    revoked.tx.taskMember.findMany.mockResolvedValue([]);
    await expect(reserveSmartTeamChildTask(request, { db: revoked.db })).resolves.toMatchObject({ reserved: false, reason: "reservation_conflict" });
  });
  it("项目、父Task、定义和已发布版本必须属于同一空间和定义", async () => {
    const variants = [(f: ReturnType<typeof setup>) => { f.tx.project.findUnique.mockResolvedValueOnce({ id: projectId, teamId: "team", spaceId: "other" }); },
      (f: ReturnType<typeof setup>) => { f.binding.loopDefinition.spaceId = "other"; }, (f: ReturnType<typeof setup>) => { f.binding.activeVersion.loopDefinitionId = "other-definition"; }];
    for (const change of variants) {
      const f = setup(); change(f);
      await expect(reserveSmartTeamChildTask(request, { db: f.db })).resolves.toMatchObject({ reserved: false });
      expect(f.tx.task.create).not.toHaveBeenCalled();
    }
  });
  it("目标或执行器变化不能复用旧子任务；父run/Task竞争失败整体回滚", async () => {
    const f = setup(); await reserveSmartTeamChildTask(request, { db: f.db });
    await expect(reserveSmartTeamChildTask({ ...request, loopVersionId: "replacement" }, { db: f.db })).resolves.toMatchObject({ reserved: false });
    for (const table of ["smartTeamRunRecord", "task"] as const) {
      const race = setup(); race.tx[table].updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(reserveSmartTeamChildTask(request, { db: race.db })).rejects.toMatchObject({ code: "version_conflict" });
      expect(race.tx.task.create).not.toHaveBeenCalled();
    }
  });
});
