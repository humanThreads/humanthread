import { describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  loopRunFindMany: vi.fn(),
  loopRunCount: vi.fn(),
  loopRunGroupBy: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("../../../../../packages/db/src/index", () => ({
  prisma: {
    loopRun: { findMany: dbMocks.loopRunFindMany, count: dbMocks.loopRunCount, groupBy: dbMocks.loopRunGroupBy },
    $queryRaw: dbMocks.queryRaw,
  },
}));

import {
  buildLoopRunListWhere,
  formatLoopRunDuration,
  countActiveLoopRuns,
  listLoopRunsForSpaces,
  LOOP_RUN_PAGE_SIZE,
  loopRunStatusWhere,
  projectLoopRunListItem,
  summarizeLoopRunsForSpaces,
  summarizeLoopRuns,
  type LoopRunSummary,
} from "./loop-run-list";

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "loop_run_1",
    status: "running",
    createdAt: new Date("2026-10-09T03:20:03.000Z"),
    startedAt: new Date("2026-10-09T03:20:03.000Z"),
    finishedAt: null,
    task: { id: "task_1", shortId: "HT100049", title: "补齐帮助中心与 Dashboard" },
    project: { id: "project_1", name: "HumanThread 官网样例" },
    loopVersion: { versionNumber: 12, loopDefinition: { name: "官网页面扩展" } },
    binding: { id: "binding_1" },
    executionSnapshot: { target: "kubernetes", workerName: "k8s-worker-01" },
    inputSnapshot: { trigger: "task_event" },
    ...overrides,
  } as never;
}

describe("Loop run list read model", () => {
  it("keeps the server-side page size bounded", () => {
    expect(LOOP_RUN_PAGE_SIZE).toBeGreaterThan(0);
    expect(LOOP_RUN_PAGE_SIZE).toBeLessThanOrEqual(50);
  });

  it("queries one bounded page and reports the page window", async () => {
    dbMocks.loopRunFindMany.mockReset();
    dbMocks.loopRunCount.mockResolvedValue(120);
    const records = Array.from({ length: 50 }, (_, index) => record({
      id: `loop_run_${50 - index}`,
      createdAt: new Date(Date.UTC(2026, 9, 9, 3, 20, 0) - index * 60_000),
    }));
    dbMocks.loopRunFindMany.mockResolvedValue(records);

    const page = await listLoopRunsForSpaces({ spaceIds: ["space_1"], page: 2, limit: 500 });

    const call = dbMocks.loopRunFindMany.mock.calls[0]?.[0] as { take: number; skip?: number; where: unknown };
    expect(call.take).toBe(50);
    expect(call.skip).toBe(50);
    expect(page.items).toHaveLength(50);
    expect(page).toMatchObject({
      page: 2,
      pageSize: 50,
      total: 120,
      pageCount: 3,
      hasPreviousPage: true,
      hasNextPage: true,
    });
  });

  it("supports paging back to the previous page", async () => {
    dbMocks.loopRunFindMany.mockReset();
    dbMocks.loopRunFindMany.mockResolvedValue([record()]);
    dbMocks.loopRunCount.mockResolvedValue(45);

    const first = await listLoopRunsForSpaces({ spaceIds: ["space_1"], page: 1, limit: 20 });
    expect(first).toMatchObject({ page: 1, pageCount: 3, hasPreviousPage: false, hasNextPage: true });

    dbMocks.loopRunFindMany.mockClear();
    const second = await listLoopRunsForSpaces({ spaceIds: ["space_1"], page: 2, limit: 20 });
    expect(second).toMatchObject({ page: 2, pageCount: 3, hasPreviousPage: true, hasNextPage: true });
    expect((dbMocks.loopRunFindMany.mock.calls[0]?.[0] as { skip?: number }).skip).toBe(20);
  });

  it("summarises the run band from database aggregates, not the current page", async () => {
    dbMocks.loopRunGroupBy.mockReset();
    dbMocks.loopRunGroupBy.mockResolvedValue([
      { status: "running", _count: { _all: 2 } },
      { status: "completed", _count: { _all: 9 } },
      { status: "failed", _count: { _all: 6 } },
      { status: "waiting_approval", _count: { _all: 1 } },
      { status: "paused", _count: { _all: 1 } },
    ]);
    dbMocks.queryRaw.mockReset();
    dbMocks.queryRaw.mockResolvedValue([{ averageDurationMs: 238_000 }]);

    const summary = await summarizeLoopRunsForSpaces({ spaceIds: ["space_1"] });

    expect(summary).toEqual({
      total: 19,
      running: 3,
      succeeded: 9,
      failed: 6,
      waiting: 1,
      averageDurationMs: 238_000,
    });
    expect(dbMocks.loopRunGroupBy).toHaveBeenCalledTimes(1);
    expect(dbMocks.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("counts only in-flight and waiting runs for the activity badge", () => {
    // The badge beside "运行记录" answers "what is still moving?", so finished
    // runs must not inflate it.
    const summary: LoopRunSummary = { total: 183, running: 3, waiting: 2, succeeded: 141, failed: 37, averageDurationMs: null };
    expect(countActiveLoopRuns(summary)).toBe(5);
    expect(countActiveLoopRuns({ ...summary, running: 0, waiting: 0 })).toBe(0);
  });

  it("keeps the running filter strictly in-flight, separate from waiting", () => {
    // The badge sums both buckets, but each filter must match its own label so
    // the number beside "运行中" equals the rows that filter returns.
    expect(loopRunStatusWhere("running")).toEqual({
      status: { in: ["created", "pending", "running", "paused"] },
    });
    expect(loopRunStatusWhere("waiting")).toEqual({
      status: { in: ["waiting", "waiting_approval"] },
    });
    expect(loopRunStatusWhere("all")).toBeNull();
  });

  it("scopes runs to the selected spaces through task or project", () => {
    const where = buildLoopRunListWhere(["space_1", "space_2"]);
    expect(where).toEqual({
      OR: [
        { taskId: { not: null }, task: { project: { spaceId: { in: ["space_1", "space_2"] } } } },
        { taskId: null, project: { spaceId: { in: ["space_1", "space_2"] } } },
      ],
    });
  });

  it("projects a run into the reviewed list shape", () => {
    const item = projectLoopRunListItem(record());
    expect(item).toMatchObject({
      id: "loop_run_1",
      definitionName: "官网页面扩展",
      definitionVersion: "v12",
      taskTitle: "补齐帮助中心与 Dashboard",
      taskShortId: "HT100049",
      projectName: "HumanThread 官网样例",
      status: "running",
      statusLabel: "运行中",
      statusTone: "dashboard-status--blue",
    });
  });

  it("renders an execution-gateway target from the nested run snapshot", () => {
    const item = projectLoopRunListItem(record({
      executionSnapshot: { target: { type: "execution_gateway" }, resolvedAt: "2026-11-03T12:56:12.223Z" },
    }));

    expect(item.targetLabel).toBe("执行网关 · 内网集群");
  });

  it("exposes the waiting page interaction so the runs list can link to it", () => {
    const interactionId = "b".repeat(32);
    const waiting = projectLoopRunListItem(record({
      status: "waiting",
      statusReason: "tui_page_interaction:" + interactionId,
    }));
    expect(waiting.waitingInteractionId).toBe(interactionId);

    // Only an explicit page-interaction wait gets the entry: every other
    // waiting reason (approvals, interventions) keeps its own surface.
    expect(projectLoopRunListItem(record({ status: "waiting", statusReason: "runtime_intervention:x" })).waitingInteractionId).toBeNull();
    expect(projectLoopRunListItem(record({ status: "running", statusReason: "tui_page_interaction:" + interactionId })).waitingInteractionId).toBeNull();
  });

  it("flags a run parked on a human intervention so the row can offer the task Loop tab", () => {
    expect(projectLoopRunListItem(record({ status: "waiting", statusReason: "intervention:manual_request" })).waitingIntervention).toBe(true);
    expect(projectLoopRunListItem(record({ status: "waiting", statusReason: "intervention:provider_error" })).waitingIntervention).toBe(true);
    // A routed-upstream resolution already resumed the Run; anything that is
    // not waiting is not actionable here.
    expect(projectLoopRunListItem(record({ status: "waiting", statusReason: "intervention:routed_upstream" })).waitingIntervention).toBe(false);
    expect(projectLoopRunListItem(record({ status: "running", statusReason: "intervention:manual_request" })).waitingIntervention).toBe(false);
    expect(projectLoopRunListItem(record({ status: "waiting", statusReason: "tui_page_interaction:" + "b".repeat(32) })).waitingIntervention).toBe(false);
    expect(projectLoopRunListItem(record({ status: "waiting" })).waitingIntervention).toBe(false);
  });

  it("maps terminal statuses onto the reviewed tones", () => {
    expect(projectLoopRunListItem(record({ status: "completed" })).statusTone).toBe("dashboard-status--positive");
    expect(projectLoopRunListItem(record({ status: "failed" })).statusTone).toBe("dashboard-status--red");
    expect(projectLoopRunListItem(record({ status: "waiting_approval" })).statusTone).toBe("dashboard-status--amber");
    expect(projectLoopRunListItem(record({ status: "cancelled" })).statusTone).toBe("dashboard-status--neutral");
  });

  it("formats durations and summarises the run band", () => {
    expect(formatLoopRunDuration(new Date("2026-10-09T03:20:03.000Z"), new Date("2026-10-09T03:22:14.000Z"))).toBe("2m 11s");
    expect(formatLoopRunDuration(new Date("2026-10-09T03:20:03.000Z"), null, new Date("2026-10-09T03:22:14.000Z"))).toBe("2m 11s");

    const items = [
      projectLoopRunListItem(record({ id: "run_1", status: "completed", startedAt: new Date("2026-10-09T03:00:00.000Z"), finishedAt: new Date("2026-10-09T03:04:00.000Z") })),
      projectLoopRunListItem(record({ id: "run_2", status: "failed", startedAt: new Date("2026-10-09T03:00:00.000Z"), finishedAt: new Date("2026-10-09T03:02:00.000Z") })),
      projectLoopRunListItem(record({ id: "run_3", status: "waiting_approval" })),
      projectLoopRunListItem(record({ id: "run_4", status: "running" })),
    ];
    expect(summarizeLoopRuns(items)).toMatchObject({
      total: 4,
      running: 1,
      succeeded: 1,
      failed: 1,
      waiting: 1,
    });
  });
});
