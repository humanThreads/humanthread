import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readLoopRunProjection } from "@/lib/orchestration/loop-read-model";
import { readLoopRunDetailFacts } from "@/lib/orchestration/loop-run-list";
import { requireWorkbenchSession } from "@/lib/workbench/workbench-route-auth";
import LoopRunPage, { LOOP_RUN_CONTENT_MODE } from "./page";

vi.mock("@/lib/orchestration/loop-read-model", () => ({ readLoopRunProjection: vi.fn() }));
vi.mock("@/lib/orchestration/loop-product-read-model", () => ({ listLoopDefinitionsForUser: vi.fn().mockResolvedValue([{ id: "loop_1" }]) }));
vi.mock("@/lib/orchestration/loop-run-list", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orchestration/loop-run-list")>()),
  readLoopRunDetailFacts: vi.fn().mockResolvedValue(null),
  summarizeLoopRunsForSpaces: vi.fn().mockResolvedValue({ total: 0, running: 0, succeeded: 0, failed: 0, waiting: 0, averageDurationMs: null }),
}));
const readLoopRunDetailFactsMock = vi.mocked(readLoopRunDetailFacts);
vi.mock("@/lib/workbench/workbench-route-auth", () => ({ requireWorkbenchSession: vi.fn() }));
vi.mock("@/lib/workbench/workbench-companies", () => ({ getWorkbenchCompanyFilters: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/workbench/workbench-avatar", () => ({ getWorkbenchShellLoginProps: vi.fn().mockReturnValue({}) }));

describe("Loop run page", () => {
  it("authenticates the run route and renders the reviewed node execution list", async () => {
    vi.mocked(requireWorkbenchSession).mockResolvedValue({ session: { loginEmail: "owner@example.com", context: { userId: "user_1" } } } as never);
    const projection = {
      definitionVersion: 3,
      projectionVersion: 1,
      eventCursor: 0,
      run: { id: "run_1", status: "running", repeatCount: 1, transitionCount: 2, stopReason: null },
      parentRun: { id: "parent_run_1", status: "waiting" },
      childRuns: [],
      nodes: [{
        nodeKey: "start",
        label: "Start",
        type: "start",
        status: "completed",
        currentNodeRunId: "node_run_1",
        attemptNo: 1,
        waitingReason: null,
        attempts: [{
          attemptId: "attempt_1",
          attempt: 1,
          status: "completed",
          executorType: "platform",
          startedAt: "2026-10-09T10:00:00.000Z",
          finishedAt: "2026-10-09T10:00:01.000Z",
          result: { ok: true },
          error: null,
          executionPhase: null,
        }],
      }],
      edges: [],
      activities: [],
    } as never;
    vi.mocked(readLoopRunProjection).mockResolvedValue(projection);

    const element = await LoopRunPage({ params: Promise.resolve({ loopRunId: "run_1" }) });
    const markup = renderToStaticMarkup(element);

    expect(LOOP_RUN_CONTENT_MODE).toBe("page");
    expect(requireWorkbenchSession).toHaveBeenCalledWith("/loop-runs/run_1");
    expect(readLoopRunProjection).toHaveBeenCalledWith({ userId: "user_1", loopRunId: "run_1" });
    expect(element).toBeTruthy();
    expect(markup).toContain('class="dashboard-view-panel dashboard-loop-runs"');
    expect(markup).toContain('class="dashboard-loop-facts"');
    expect(markup).toContain('class="dashboard-loop-block"');
    expect(markup).toContain("关联任务");
    expect(markup).toContain("执行目标");
    expect(markup).toContain("触发方式");
    expect(markup).toContain("发起人");
    expect(markup).toContain("开始时间");
    expect(markup).toContain("总耗时");
    expect(markup).toContain("节点执行");
    expect(markup).toContain('class="dashboard-loop-node-list"');
    expect(markup).toContain(">Start<");
    expect(markup).not.toContain("dashboard-loop-run-canvas");
    expect(markup).toContain("审批");
    expect(markup).toContain("产物");
  });

  it("offers the failed-node continuation entry point on a failed task run", async () => {
    vi.mocked(requireWorkbenchSession).mockResolvedValue({ session: { loginEmail: "owner@example.com", context: { userId: "user_1" } } } as never);
    vi.mocked(readLoopRunProjection).mockResolvedValue({
      definitionVersion: 3,
      projectionVersion: 1,
      eventCursor: 0,
      run: {
        id: "loop_run:failed",
        taskId: "task:space:company:1:jt-1",
        status: "failed",
        statusReason: "subloop_attempt_limit_exceeded",
        repeatCount: 1,
        transitionCount: 2,
        stopReason: null,
      },
      parentRun: null,
      nodes: [{
        nodeKey: "agent-action-7",
        label: "WRITE",
        type: "agent_action",
        status: "failed",
        currentNodeRunId: "node_run_7",
        attemptNo: 3,
        waitingReason: null,
        attempts: [],
      }],
      edges: [],
      activities: [],
    } as never);
    readLoopRunDetailFactsMock.mockResolvedValue(null);

    const element = await LoopRunPage({ params: Promise.resolve({ loopRunId: "loop_run%3Afailed" }) });
    const markup = renderToStaticMarkup(element);

    expect(markup).toContain("执行次数超限，已自动创建修复子任务");
    expect(markup).toContain("从失败节点继续");
    expect(markup).toContain("继续操作仅从失败节点重新执行");
  });

  it("does not offer failed-node continuation for a nested child run", async () => {
    vi.mocked(requireWorkbenchSession).mockResolvedValue({ session: { loginEmail: "owner@example.com", context: { userId: "user_1" } } } as never);
    vi.mocked(readLoopRunProjection).mockResolvedValue({
      definitionVersion: 3,
      projectionVersion: 1,
      eventCursor: 0,
      run: {
        id: "loop_run:child",
        taskId: "task:space:company:1:jt-1",
        status: "failed",
        statusReason: "subloop_attempt_limit_exceeded",
        repeatCount: 0,
        transitionCount: 0,
        stopReason: null,
      },
      parentRun: { id: "loop_run:parent", status: "waiting" },
      nodes: [],
      edges: [],
      activities: [],
    } as never);
    readLoopRunDetailFactsMock.mockResolvedValue(null);

    const element = await LoopRunPage({ params: Promise.resolve({ loopRunId: "loop_run%3Achild" }) });
    const markup = renderToStaticMarkup(element);

    expect(markup).not.toContain("从失败节点继续");
  });

  it("guides a member to the task Loop tab when the run is parked on a human intervention", async () => {
    vi.mocked(requireWorkbenchSession).mockResolvedValue({ session: { loginEmail: "owner@example.com", context: { userId: "user_1" } } } as never);
    vi.mocked(readLoopRunProjection).mockResolvedValue({
      definitionVersion: 3,
      projectionVersion: 1,
      eventCursor: 0,
      run: {
        id: "loop_run:abc",
        status: "waiting",
        statusReason: "intervention:manual_request",
        repeatCount: 1,
        transitionCount: 2,
        stopReason: null,
      },
      nodes: [{
        nodeKey: "agent-action-3",
        label: "GIT CHECK",
        type: "agent_action",
        status: "waiting",
        currentNodeRunId: "node_run_3",
        attemptNo: 1,
        waitingReason: "runtime_intervention:manual_request",
        attempts: [],
      }],
      edges: [],
      activities: [],
    } as never);
    readLoopRunDetailFactsMock.mockResolvedValue({
      taskId: "task:space:company:1:jt-1",
      taskShortId: "JT100032",
      taskTitle: "修复禁庭春寒",
      definitionName: "章节修复 Loop",
      definitionVersion: "v3",
      targetLabel: "Linux Worker Pool",
      targetDetail: "yunmeng",
      triggerLabel: "手动触发",
      actorName: "曹",
      startedAt: new Date("2026-10-17T10:00:00.000Z"),
      finishedAt: null,
      createdAt: new Date("2026-10-17T10:00:00.000Z"),
      durationMs: null,
      openIntervention: {
        interactionId: "workflow-interaction:03e6",
        kind: "runtime_intervention",
        nodeKey: "agent-action-3",
        nodeLabel: "GIT CHECK",
        statusReason: "intervention:manual_request",
      },
    });

    const element = await LoopRunPage({ params: Promise.resolve({ loopRunId: "loop_run%3Aabc" }) });
    const markup = renderToStaticMarkup(element);

    // A waiting Run must not look like an unexplained failure, and the member
    // must get a link that can actually resolve it.
    expect(markup).toContain("等待人工介入：Agent 已提交需要人决策的问题");
    expect(markup).toContain("去任务页处理这项介入");
    expect(markup).toContain("/tasks/task%3Aspace%3Acompany%3A1%3Ajt-1?section=Loop");
    expect(markup).toContain("dashboard-loop-intervention");
    // A Run parked on human intervention has no live executor. Continuing is
    // the automation recovery path and must be available here, not only for
    // terminal failed Runs.
    expect(markup).toContain("从失败节点继续");
    expect(markup).toContain("继续操作仅从失败节点重新执行");
  });
});
