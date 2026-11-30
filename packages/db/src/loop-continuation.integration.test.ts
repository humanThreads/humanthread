import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planLoopContinuation } from "@humanthread/orchestration-core";
import { createGraphLoopRun, type CreateGraphLoopRunInput } from "./loop-runtime";
import { createPrismaClient } from "./prisma";

const url = process.env.LOOP_RUNTIME_TEST_DATABASE_URL;
describe.skipIf(!url)("自动续跑 MariaDB 真实锁与幂等", () => {
  const seed = randomUUID();
  const id = (key: string) => createHash("md5").update(`${seed}:${key}`).digest("hex");
  let db: ReturnType<typeof createPrismaClient>;
  let sequence = 0;
  const graph = {
    schemaVersion: 1, inputSchema: {}, outputSchema: {}, limits: { maxStages: 3, maxRepeatCount: 1 },
    nodes: [{ key: "start", label: "开始", type: "start" },
      { key: "deliver", label: "交付", type: "agent_action", executionTarget: "local", promptTemplate: "交付" },
      { key: "end", label: "结束", type: "end" }],
    edges: [{ id: "s-d", source: "start", target: "deliver", kind: "normal", outcome: "success" },
      { id: "d-e", source: "deliver", target: "end", kind: "normal", outcome: "success" }],
  };
  const bindingSnapshot = {
    id: id("binding"), projectId: id("project"), loopDefinitionId: id("definition"), activeVersionId: id("version"),
    status: "enabled", version: 1, createdByUserId: id("user"),
    parameterOverrides: { runContinuation: { sourceNodeKey: "deliver", maxRuns: 5 } },
    allowedAgentProfileIds: [], allowedProviders: [],
  };
  beforeAll(async () => {
    db = createPrismaClient(url!);
    await db.$connect();
    await db.team.create({ data: { id: id("team"), name: "续跑隔离测试团队" } });
    await db.user.create({ data: { id: id("user"), teamId: id("team"), name: "续跑隔离测试用户", status: "active" } });
    await db.space.create({ data: { id: id("space"), type: "personal", ownerUserId: id("user"), name: "续跑隔离测试", status: "active" } });
    await db.project.create({ data: { id: id("project"), teamId: id("team"), spaceId: id("space"), ownerType: "personal", ownerUserId: id("user"), name: "续跑隔离测试" } });
    await db.loopDefinition.create({ data: { id: id("definition"), spaceId: id("space"), name: "续跑隔离测试", ownerUserId: id("user"), draftGraph: graph, status: "draft" } });
    await db.loopVersion.create({ data: { id: id("version"), loopDefinitionId: id("definition"), versionNumber: 1, graphSchemaVersion: 1, graph,
      maxStages: 3, maxRepeatCount: 1, platformMaxTransitions: 12, checksum: id("checksum"), publishedByUserId: id("user"), publishedAt: new Date(), status: "published" } });
    await db.projectLoopBinding.create({ data: { id: id("binding"), projectId: id("project"), loopDefinitionId: id("definition"), activeVersionId: id("version"),
      status: "enabled", triggerPolicy: {}, parameterOverrides: bindingSnapshot.parameterOverrides, notificationPolicy: {}, automationGrantIds: [], createdByUserId: id("user"), version: 1 } });
  }, 30_000);

  afterAll(async () => {
    if (!db) return;
    try {
      const runs = await db.loopRun.findMany({ where: { projectId: id("project") }, select: { id: true, nodeRuns: { select: { id: true } } } });
      const aggregates = runs.flatMap(r => [r.id, ...r.nodeRuns.map(n => n.id)]);
      await db.outboxMessage.deleteMany({ where: { aggregateId: { in: aggregates } } });
      await db.orchestrationEvent.deleteMany({ where: { aggregateId: { in: aggregates } } });
      await db.orchestrationAggregateSequence.deleteMany({ where: { aggregateId: { in: aggregates } } });
      await db.notificationIntent.deleteMany({ where: { loopRunId: { in: runs.map(r => r.id) } } });
      await db.loopNodeRun.deleteMany({ where: { loopRunId: { in: runs.map(r => r.id) } } });
      await db.loopRun.deleteMany({ where: { projectId: id("project") } });
      await db.triggerReceipt.deleteMany({ where: { bindingId: id("binding") } });
      await db.task.deleteMany({ where: { projectId: id("project") } });
      await db.projectLoopBinding.deleteMany({ where: { id: id("binding") } });
      await db.loopVersion.deleteMany({ where: { id: id("version") } });
      await db.loopDefinition.deleteMany({ where: { id: id("definition") } });
      await db.project.deleteMany({ where: { id: id("project") } });
      await db.space.deleteMany({ where: { id: id("space") } });
      await db.user.deleteMany({ where: { id: id("user") } });
      await db.team.deleteMany({ where: { id: id("team") } });
    } finally { await db.$disconnect(); }
  }, 30_000);

  async function task() {
    const taskId = id(`task-${++sequence}`);
    await db.task.create({ data: { id: taskId, teamId: id("team"), projectId: id("project"), spaceId: id("space"), createdById: id("user"),
      statusCategory: "in_progress", visibility: "private", title: "续跑隔离测试", description: "测试", contentMarkdown: "测试", status: "in_progress", executorType: "human", queuePosition: 0, acceptanceMode: "none" } });
    return taskId;
  }
  function input(taskId: string): CreateGraphLoopRunInput {
    const key = `run-${++sequence}`;
    return { id: id(key), triggerReceiptId: id(`${key}-receipt`), bindingId: id("binding"), triggerType: "task_event", sourceEventId: id(`${key}-event`),
      projectId: id("project"), taskId, loopVersionId: id("version"), inputSnapshot: { taskId }, bindingSnapshot,
      executionSnapshot: { target: { type: "local_agent", agentProfileId: "fixture" } }, policySnapshot: {}, grantSnapshot: {}, budgetSnapshot: { maxTransitions: 6, maxRepeatCount: 1 },
      occurredAt: new Date("2026-01-01T00:00:00Z"), correlationId: id("correlation"), actor: { type: "system", id: "continuation-integration" }, supersedeTaskRuns: true };
  }
  async function finish(runId: string, deliveredCursor = "a", cursor: string | null = "b", completedItems = 1) {
    await db.loopRun.update({ where: { id: runId }, data: { status: "completed", version: { increment: 1 } } });
    await db.loopNodeRun.updateMany({ where: { loopRunId: runId }, data: { status: "succeeded" } });
    await db.loopNodeRun.create({ data: { id: id(`deliver-${++sequence}`), loopRunId: runId, nodeKey: "deliver", activationNo: 1, status: "succeeded", inputSnapshot: {},
      structuredOutput: { continuation: { state: cursor ? "continue" : "complete", deliveredCursor, cursor, completedItems, totalItems: 3 } } } });
    return (await db.loopRun.findUniqueOrThrow({ where: { id: runId }, include: { nodeRuns: true } }));
  }
  function next(source: Awaited<ReturnType<typeof finish>>): CreateGraphLoopRunInput {
    const plan = planLoopContinuation(source);
    if (plan.kind !== "continue") throw new Error(JSON.stringify(plan));
    const key = `next-${source.id}`;
    return { ...input(source.taskId!), id: id(key), triggerReceiptId: id(`${key}-receipt`), sourceEventId: id(`${key}-event`), supersedeTaskRuns: false,
      inputSnapshot: { ...(source.inputSnapshot as object), _loopContinuation: plan.marker },
      continuationFence: { loopRunId: source.id, version: source.version, sourceNodeId: plan.sourceNodeId } };
  }
  function lockGate() {
    let acquired!: () => void, release!: () => void, requesting!: () => void;
    const requested = new Promise<void>(resolve => { requesting = resolve; });
    const locked = new Promise<void>(resolve => { acquired = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const boundary = new Proxy(db, { get(target, key) {
      if (key === "$transaction") return (callback: (tx: unknown) => unknown, options: unknown) => db.$transaction(async tx => callback(new Proxy(tx, { get(transaction, property) {
        if (property === "$queryRaw") return async (...args: unknown[]) => {
          requesting();
          const result = await (transaction.$queryRaw as Function).apply(transaction, args);
          if (first) { first = false; acquired(); await released; }
          return result;
        };
        const value = Reflect.get(transaction, property); return typeof value === "function" ? value.bind(transaction) : value;
      } })), options as never);
      const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
    } });
    return { db: boundary, requested, locked, release };
  }

  it.each(["automatic-first", "manual-first"])("%s: 仅一条执行线且人工完成后仍可续跑", async direction => {
    const taskId = await task(), root = input(taskId);
    await createGraphLoopRun(root, { db: db as never });
    const source = await finish(root.id), automatic = next(source), manual = input(taskId);
    const gate = lockGate();
    const firstInput = direction === "automatic-first" ? automatic : manual;
    const secondInput = direction === "automatic-first" ? manual : automatic;
    const first = createGraphLoopRun(firstInput, { db: gate.db as never });
    await gate.locked;
    const secondGate = lockGate();
    const second = createGraphLoopRun(secondInput, { db: secondGate.db as never });
    await secondGate.requested;
    gate.release();
    await secondGate.locked;
    secondGate.release();
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes[0]!.status).toBe("fulfilled");
    if (direction === "manual-first") expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { code: "loop_continuation_superseded" } });
    else expect(outcomes[1]!.status).toBe("fulfilled");
    const active = await db.loopRun.findMany({ where: { taskId, status: "pending" } });
    expect(active.map(r => r.id)).toEqual([manual.id]);
    const manualSource = await finish(manual.id);
    const successor = next(manualSource);
    const [one, duplicate] = await Promise.all([createGraphLoopRun(successor, { db: db as never }), createGraphLoopRun(successor, { db: db as never })]);
    expect(one).toEqual(duplicate);
    expect(await db.loopRun.count({ where: { taskId, status: "pending" } })).toBe(1);
    const persisted = await db.loopRun.findUniqueOrThrow({ where: { id: one.id } });
    expect(persisted.createdAt.getTime()).toBeGreaterThan(manualSource.createdAt.getTime());
    const secondSource = await finish(one.id, "b", "c", 2);
    const third = await createGraphLoopRun(next(secondSource), { db: db as never });
    const final = await finish(third.id, "c", null, 3);
    expect(planLoopContinuation(final)).toEqual({ kind: "complete" });
  }, 30_000);
});
