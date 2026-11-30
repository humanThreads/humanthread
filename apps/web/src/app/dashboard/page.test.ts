import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { getWorkbenchDashboardHomeData } from "../../lib/workbench/workbench-dashboard";
import { getWorkbenchNotificationSummary } from "../../lib/workbench/workbench-notification-summary";
import DashboardPage, { DASHBOARD_PRIMARY_SECTION_ORDER } from "./page";

vi.mock("../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchSession: vi.fn().mockResolvedValue({
    session: {
      context: {
        userId: "user_owner",
        teamId: "team_1",
      },
      loginEmail: "caoty@luckydcms.com",
    },
    cookieStore: {
      get: vi.fn().mockReturnValue(undefined),
    },
  }),
}));

vi.mock("../../lib/workbench/workbench-companies", () => ({
  getWorkbenchCompanyFilters: vi.fn().mockResolvedValue([
    { key: "all", label: "全部", companyId: null, ownerType: null },
  ]),
}));

vi.mock("../../lib/workbench/workbench-dashboard", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/workbench/workbench-dashboard")>(),
  getWorkbenchDashboardHomeData: vi.fn().mockResolvedValue({
    currentTask: null,
    queueTasks: [],
    totalInboxCount: 0,
    filteredInboxCount: 0,
    relatedDocumentTotal: 0,
    stats: [],
    activeFilter: "all",
    activeView: "time",
    selectedTaskId: null,
    actionSignals: [{ key: "assigned", label: "待我处理", count: 1, description: "需要确认、推进或重新安排的事项。" }, { key: "blocked", label: "已阻塞", count: 0, description: "等待人工解除或补充关键上下文。" }],
    detail: null,
    team: { id: "team_1", name: "Team" },
    members: [],
    devices: [],
    quickCreateProjects: [],
  }),
}));

vi.mock("../../lib/workbench/workbench-projects", () => ({
  getProjectListItems: vi.fn().mockResolvedValue([]),
  getWorkbenchProjects: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../lib/orchestration/agent-read-model", () => ({
  getAgentControlPlane: vi.fn().mockResolvedValue({ approvals: [], loops: [], runs: [] }),
  listRecentFailedLoopRuns: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../lib/workbench/workbench-delivery-health-report", () => ({ countAccessibleTasksAwaitingAcceptance: vi.fn().mockResolvedValue(0) }));
vi.mock("../../lib/live-session/live-session-store", () => ({
  getLiveSessionControl: () => ({ list: vi.fn().mockResolvedValue([]) }),
}));

vi.mock("../../lib/workbench/workbench-notification-summary", () => ({
  getWorkbenchNotificationSummary: vi.fn().mockResolvedValue({
    unreadCount: 4,
    todayCount: 4,
  }),
  summarizeWorkbenchNotifications: vi.fn().mockReturnValue({
    unreadCount: 4,
    todayCount: 4,
  }),
}));


describe("Dashboard page", () => {
  it("keeps the reviewed workbench body order", () => {
    expect(DASHBOARD_PRIMARY_SECTION_ORDER).toEqual([
      "queue", "running", "confirmation", "secondary",
    ]);
  });

  it("新home模拟使用有限queueTasks与独立总数，不伪装完整allTasks", async () => {
    const data = await getWorkbenchDashboardHomeData({ teamId: "team_1", userId: "user_owner" });
    expect(data.queueTasks).toEqual([]);
    expect(data.totalInboxCount).toBe(0);
    expect(data.filteredInboxCount).toBe(0);
    expect(data).not.toHaveProperty("allTasks");
    expect(data).not.toHaveProperty("inboxGroups");
    await DashboardPage({});
    const first = vi.mocked(getWorkbenchDashboardHomeData).mock.calls.at(-1)![1]?.listAccessibleProjectDocuments;
    await DashboardPage({});
    const second = vi.mocked(getWorkbenchDashboardHomeData).mock.calls.at(-1)![1]?.listAccessibleProjectDocuments;
    expect(first).toEqual(expect.any(Function));
    expect(first).not.toBe(second);
  });

  it("exports the dashboard route component", () => {
    expect(typeof DashboardPage).toBe("function");
  });

  it("passes the real unread count into the shell notification badge", async () => {
    const markup = renderToStaticMarkup(await DashboardPage({}));

    expect(markup).toContain('data-notification-count="4"');
  });

  it("drills action signals into blocked tasks and the approval inbox", async () => {
    const markup = renderToStaticMarkup(await DashboardPage({}));

    // Tasks reads `spaceKey`; Agent and the other routes read `space`.
    expect(markup).toContain("/tasks?spaceKey=all&amp;relation=blocked");
    expect(markup).toContain("/agents?space=all#approvals");
  });

  it("renders the reviewed workbench composition", async () => {
    const markup = renderToStaticMarkup(await DashboardPage({}));

    expect(markup).toContain("dashboard-workbench-layout");
    expect(markup).toContain("当前焦点");
    // Queue and Loop are separate tabs: a task filter cannot express "等待人工
    // 介入" or "失败待重试", and mixing them hid the waiting Loops.
    expect(markup).toContain("我的队列");
    expect(markup).not.toContain("Loop 运行");
    expect(markup).not.toContain("队列与 Loop");
    expect(markup).toContain("项目与团队");
    expect(markup).toContain("行动信号");
    expect(markup).toContain("在线会话");
    expect(markup).toContain("dashboard-signal-row");
  });

  it("reads the shared notification feed so the badge matches /notifications", async () => {
    // A partial local summary (task timeline only, no documents, no Loop
    // notifications, no read state) made the bell disagree with the
    // notifications page.
    await DashboardPage({});

    expect(getWorkbenchNotificationSummary).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: "team_1", userId: "user_owner" }),
    );
  });

  it("将筛选、视图和焦点传给新home入口且共用同一请求文档loader", async () => {
    await DashboardPage({
      searchParams: Promise.resolve({
        filter: "blocked",
        view: "risk",
        taskId: "task_blocked",
      }),
    });

    expect(getWorkbenchDashboardHomeData).toHaveBeenCalledWith({
      teamId: "team_1",
      userId: "user_owner",
      filterKey: "blocked",
      viewKey: "risk",
      selectedTaskId: "task_blocked",
    }, { listAccessibleProjectDocuments: expect.any(Function) });
    const homeCall = vi.mocked(getWorkbenchDashboardHomeData).mock.calls.at(-1)!;
    const summaryCall = vi.mocked(getWorkbenchNotificationSummary).mock.calls.at(-1)!;
    expect(homeCall[1]?.listAccessibleProjectDocuments).toBe(summaryCall[0].dependencies?.listAccessibleProjectDocuments);
  });
});

import { getDatabaseRoute as routeContext } from "@humanthread/db";
import { requireWorkbenchSession as contextSession } from "../../lib/workbench/workbench-route-auth";

it("固定页面模板贯穿异步鉴权并原样抛出异常，结束恢复background", async () => {
  const seen: string[] = [];
  const sentinel = new Error("页面上下文哨兵");
  vi.mocked(contextSession).mockImplementationOnce(async () => {
    seen.push(routeContext()); await Promise.resolve(); seen.push(routeContext()); throw sentinel;
  });
  const page = (await import("./page")).default;
  const props = {};
  await expect(page(props)).rejects.toBe(sentinel);
  expect(seen).toEqual(["page:/dashboard", "page:/dashboard"]);
  expect(routeContext()).toBe("background");
});
