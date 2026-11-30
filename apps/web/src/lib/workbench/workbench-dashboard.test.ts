import { describe, expect, it, vi } from "vitest";
import {
  createDashboardDocumentsLoader,
  getWorkbenchDashboardData,
  getWorkbenchDashboardHomeData,
  type WorkbenchDashboardTask,
} from "./workbench-dashboard";
import { filterTasksBySavedView } from "./workbench-task-analytics";

function createInboxTask(input: {
  id: string;
  status: "active" | "pending" | "blocked" | "follow_up" | "interrupted" | "verifying";
  title: string;
  workflowTitle: string;
  projectId: string;
  projectName: string;
  queuePosition: number;
  localPath?: string | null;
  defaultCommand?: string | null;
  updatedAt: string;
  ownership?: "mine" | "created" | "unassigned";
  toolSession?: {
    id: string;
    sessionType: string;
    sessionName: string;
    status: string;
    lastOutputSummary: string | null;
  } | null;
}): Omit<
  WorkbenchDashboardTask,
  | "riskIds"
  | "contextMissingKeys"
  | "isToday"
  | "isQueued"
  | "requiresAttention"
  | "timeBucket"
  | "timeBucketLabel"
  | "priority"
  | "displayQueueLabel"
  | "displayQueueOrder"
> {
  return {
    ownership: input.ownership ?? "mine",
    task: {
      id: input.id,
      status: input.status,
      title: input.title,
      queuePosition: input.queuePosition,
      createdAt: new Date("2026-05-28T09:00:00.000Z"),
      updatedAt: new Date(input.updatedAt),
    },
    workflow: {
      id: `${input.id}:workflow`,
      title: input.workflowTitle,
      status: input.status === "blocked" ? "blocked" : "running",
      currentStepKey: input.title,
      matterType: {
        id: "matter_dev",
        name: "开发任务",
        description: "AI 辅助开发流程",
      },
    },
    project: {
      id: input.projectId,
      name: input.projectName,
      spaceLabel: "个人空间",
      description: "Project description",
      localPath: input.localPath ?? null,
      defaultCommand: input.defaultCommand ?? null,
    },
    toolSession: input.toolSession ?? null,
    assignee: {
      id: "user_owner",
      name: "Owner",
      email: "owner@example.com",
      status: "active",
      lastSeenAt: new Date("2026-05-28T09:30:00.000Z"),
    },
  };
}

describe("首页请求内文档loader", () => {
  it("并发消费者仅读一次完整文档且不同用户空间请求互不共享", async () => {
    const documents = Array.from({ length: 12 }, (_, index) => ({ id: `doc_${index}` }));
    const load = vi.fn().mockResolvedValue(documents);
    const firstScope = { userId: "user_1", companyId: "company_1", ownerType: "company" as const };
    const first = createDashboardDocumentsLoader(firstScope, load);
    const secondScope = { userId: "user_2", ownerType: "personal" as const };
    const second = createDashboardDocumentsLoader(secondScope, load);
    const [left, right] = await Promise.all([first(firstScope), first(firstScope)]);
    expect(left).toHaveLength(12);
    expect(left).toBe(right);
    expect(load).toHaveBeenCalledTimes(1);
    await second(secondScope);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenNthCalledWith(1, firstScope);
    expect(load).toHaveBeenNthCalledWith(2, secondScope);
  });
});

describe("首页有界读取与旧完整结果等价", () => {
  it("限量窗口外的旧阻塞原因仍展示，空收件箱不水合或读时间线", async () => {
    const task = createInboxTask({ id: "blocked_task", status: "blocked", title: "阻塞任务", workflowTitle: "旧流程", projectId: "project_1", projectName: "项目", queuePosition: 0, updatedAt: "2026-05-27T08:00:00Z" });
    const oldEvent = { id: "old_event", taskId: task.task.id, type: "task_blocked", message: "八条窗口前的原因" };
    const recentEvents = Array.from({ length: 8 }, (_, index) => ({ id: `new_${index}`, taskId: "other_task", type: "cli_reported", message: "更新" }));
    const deps = {
      listWorkbenchInboxTasks: vi.fn().mockResolvedValue([task]),
      listWorkbenchInboxTaskProjections: vi.fn().mockResolvedValue([task]), hydrateWorkbenchInboxTasks: vi.fn().mockResolvedValue([task]),
      getLatestWorkbenchTaskStatusMessage: vi.fn().mockResolvedValue(oldEvent.message),
      getWorkflowTimeline: vi.fn().mockImplementation(async ({ limit }: { limit?: number }) => ({ workflow: null, events: limit ? recentEvents : [oldEvent, ...recentEvents] })),
      getTeamOverview: vi.fn().mockResolvedValue({ team: null, members: [] }), getWorkbenchDevices: vi.fn().mockResolvedValue([]),
      listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]), listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]), getWorkbenchProjects: vi.fn().mockResolvedValue([]), getNow: () => new Date("2026-05-28T12:00:00Z"),
    };
    const input = { teamId: "team_1", userId: "user_owner" };
    const oracle = await getWorkbenchDashboardData(input, deps);
    const home = await getWorkbenchDashboardHomeData(input, deps);
    expect(home.detail).toEqual(oracle.detail);
    expect(home.detail?.risks.find((risk) => risk.id === "blocked")?.description).toBe(oldEvent.message);
    expect(deps.getLatestWorkbenchTaskStatusMessage).toHaveBeenCalledWith({ workflowId: task.workflow.id, taskId: task.task.id });
    deps.listWorkbenchInboxTaskProjections.mockResolvedValue([]);
    deps.hydrateWorkbenchInboxTasks.mockClear(); deps.getWorkflowTimeline.mockClear();
    const empty = await getWorkbenchDashboardHomeData(input, deps);
    expect(empty.queueTasks).toEqual([]); expect(empty.totalInboxCount).toBe(0); expect(empty.detail).toBeNull();
    expect(deps.getWorkflowTimeline).not.toHaveBeenCalled();
  });
  it("所有筛选和视图保持完整聚合与焦点口径，队列仅八条，队列外显式焦点仍可水合", async () => {
    const tasks = Array.from({ length: 105 }, (_, index) => createInboxTask({ id: `task_${index}`, status: (["active", "pending", "blocked", "follow_up", "interrupted", "verifying"] as const)[index % 6]!, title: `任务${index}`, workflowTitle: "流程", projectId: `project_${index % 3}`, projectName: "项目", queuePosition: index, updatedAt: index % 2 ? "2026-05-27T08:00:00Z" : "2026-05-28T08:00:00Z", ownership: (["mine", "created", "unassigned"] as const)[index % 3]! }));
    const dependencies = {
      listWorkbenchInboxTasks: vi.fn().mockResolvedValue(tasks),
      listWorkbenchInboxTaskProjections: vi.fn().mockResolvedValue(tasks.map(({ ownership, task, project }) => ({ ownership, task, project }))),
      hydrateWorkbenchInboxTasks: vi.fn().mockImplementation(async ({ taskIds }: { taskIds: string[] }) => tasks.filter((task) => taskIds.includes(task.task.id))),
      getLatestWorkbenchTaskStatusMessage: vi.fn().mockResolvedValue("历史阻塞原因"),
      getTeamOverview: vi.fn().mockResolvedValue({ team: null, members: [] }),
      getWorkbenchDevices: vi.fn().mockResolvedValue([]),
      listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
      listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
      getWorkflowTimeline: vi.fn().mockResolvedValue({ workflow: null, events: [] }),
      getWorkbenchProjects: vi.fn().mockResolvedValue([]),
      getNow: () => new Date("2026-05-28T12:00:00Z"),
    };
    for (const filterKey of ["all", "today", "overdue", "blocked", "queue", "context"]) {
      for (const viewKey of ["time", "owner", "phase", "risk"]) {
        for (const selectedTaskId of ["task_104", "不存在"]) {
          const input = { teamId: "team_1", userId: "user_owner", filterKey, viewKey, selectedTaskId };
          const oracle = await getWorkbenchDashboardData(input, dependencies);
          const home = await getWorkbenchDashboardHomeData(input, dependencies);
          expect(home.stats).toEqual(oracle.stats);
          expect(home.actionSignals).toEqual(oracle.actionSignals);
          expect(home.currentTask).toEqual(oracle.currentTask);
          expect(home.selectedTaskId).toEqual(oracle.selectedTaskId);
          expect(home.detail?.task).toEqual(oracle.detail?.task);
          expect(home.queueTasks).toEqual(oracle.allTasks.filter((task) => task.ownership === "mine").slice(0, 8));
          expect(home.totalInboxCount).toBe(105);
          expect(home.filteredInboxCount).toBe(oracle.inboxGroups.flatMap((group) => group.tasks).length);
          expect(home).not.toHaveProperty("allTasks");
          expect(home).not.toHaveProperty("inboxGroups");
        }
      }
    }
    for (const [call] of dependencies.hydrateWorkbenchInboxTasks.mock.calls) expect(call.taskIds.length).toBeLessThanOrEqual(10);
    expect(dependencies.getWorkflowTimeline).toHaveBeenCalledWith(expect.objectContaining({ limit: 8 }));
  });
});

describe("getWorkbenchDashboardData", () => {
  it("builds overdue/blocked stats and falls back to the first visible task for the selected filter", async () => {
    const listWorkbenchInboxTasks = vi.fn().mockResolvedValue([
      createInboxTask({
        id: "task_active",
        status: "active",
        title: "确认需求",
        workflowTitle: "小说后端数据库索引",
        projectId: "project_1",
        projectName: "HumanThread",
        queuePosition: 0,
        localPath: null,
        defaultCommand: null,
        updatedAt: "2026-05-28T08:10:00.000Z",
      }),
      createInboxTask({
        id: "task_queue",
        status: "pending",
        title: "执行索引变更",
        workflowTitle: "站内信同步修复",
        projectId: "project_2",
        projectName: "Message Center",
        queuePosition: 2,
        localPath: "/repo/message-center",
        defaultCommand: "pnpm test",
        updatedAt: "2026-05-27T07:10:00.000Z",
      }),
      createInboxTask({
        id: "task_blocked",
        status: "blocked",
        title: "等待凭据",
        workflowTitle: "支付回调联调",
        projectId: "project_3",
        projectName: "Payments",
        queuePosition: 1,
        localPath: "/repo/payments",
        defaultCommand: "pnpm dev",
        updatedAt: "2026-05-25T07:10:00.000Z",
      }),
    ]);
    const getTeamOverview = vi.fn().mockResolvedValue({
      team: {
        id: "team_1",
        name: "HumanThread Team",
      },
      members: [
        {
          user: {
            id: "user_owner",
            name: "Owner",
            email: "owner@example.com",
            status: "active",
            lastSeenAt: new Date("2026-05-28T09:30:00.000Z"),
          },
          currentTask: null,
          queueLength: 2,
        },
      ],
    });
    const getWorkbenchDevices = vi.fn().mockResolvedValue([
      {
        id: "device_1",
        name: "Owner Mac",
        platform: "macos",
        status: "authorized",
        authorizedAt: new Date("2026-05-28T08:00:00.000Z"),
        revokedAt: null,
        lastSeenAt: new Date("2026-05-28T09:45:00.000Z"),
        user: {
          id: "user_owner",
          name: "Owner",
        },
      },
    ]);
    const listAccessibleProjectDocuments = vi.fn().mockResolvedValue([
      {
        id: "doc_payment",
        projectId: "project_3",
        projectName: "Payments",
        title: "支付联调说明",
        path: "docs/payment-debug.md",
        version: 1,
        updatedAt: new Date("2026-05-28T09:20:00.000Z"),
      },
    ]);
    const listWorkbenchMcpCredentials = vi.fn().mockResolvedValue([
      {
        id: "cred_1",
        name: "Codex",
        status: "active",
        lastUsedAt: null,
        createdAt: new Date("2026-05-28T09:00:00.000Z"),
        revokedAt: null,
      },
    ]);
    const getWorkflowTimeline = vi.fn().mockResolvedValue({
      workflow: {
        id: "task_blocked:workflow",
        projectId: "project_3",
        matterTypeId: "matter_dev",
        workflowTemplateId: "template_dev_v1",
        title: "支付回调联调",
        description: "补齐线上回调验收条件并完成联调。",
        status: "blocked",
        currentStepKey: "等待凭据",
        createdById: "user_owner",
        createdAt: new Date("2026-05-28T07:00:00.000Z"),
        updatedAt: new Date("2026-05-28T09:00:00.000Z"),
      },
      events: [
        {
          id: "task_blocked:event_1",
          taskId: "task_blocked",
          workflowInstanceId: "task_blocked:workflow",
          type: "task_blocked",
          actorType: "human",
          actorUserId: "user_owner",
          message: "等待支付沙箱凭据",
          payload: null,
          createdAt: new Date("2026-05-28T09:00:00.000Z"),
          task: {
            id: "task_blocked",
            title: "等待凭据",
            status: "blocked",
            stepTemplateId: "step_wait_credential",
          },
        },
      ],
    });
    const getWorkbenchProjects = vi.fn().mockResolvedValue([
      {
        id: "project_1",
        name: "HumanThread",
        description: null,
        localPath: null,
        defaultCommand: null,
        updatedAt: new Date("2026-05-28T08:00:00.000Z"),
        activeWorkflowCount: 2,
      },
      {
        id: "project_3",
        name: "Payments",
        description: null,
        localPath: "/repo/payments",
        defaultCommand: "pnpm dev",
        updatedAt: new Date("2026-05-28T07:00:00.000Z"),
        activeWorkflowCount: 1,
      },
    ]);

    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
        filterKey: "blocked",
        selectedTaskId: "task_queue",
      },
      {
        listWorkbenchInboxTasks,
        getTeamOverview,
        getWorkbenchDevices,
        listAccessibleProjectDocuments,
        listWorkbenchMcpCredentials,
        getWorkflowTimeline,
        getWorkbenchProjects,
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.activeFilter).toBe("blocked");
    expect(result.selectedTaskId).toBe("task_blocked");
    expect(result.stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "blocked",
          label: "阻塞",
          count: 1,
        }),
        expect.objectContaining({
          key: "overdue",
          label: "已逾期",
          count: 1,
        }),
        expect.objectContaining({
          key: "devices",
          label: "Agent 可用",
          count: 1,
        }),
      ]),
    );
    expect(result.inboxGroups).toHaveLength(1);
    expect(result.inboxGroups[0]).toMatchObject({
      key: "overdue",
      title: "已逾期",
    });
    expect(result.inboxGroups[0]?.tasks.map((task) => task.task.id)).toEqual(["task_blocked"]);
    expect(result.detail).toMatchObject({
      task: {
        task: {
          id: "task_blocked",
        },
      },
      metadata: {
        ownerLabel: "Owner",
        agentLabel: "待接管",
        priorityLabel: "高",
        dueLabel: "已逾期",
        phaseLabel: "等待凭据",
        projectLabel: "Payments · 个人空间",
      },
      context: {
        complete: 5,
        total: 5,
      },
      nextAction: {
        // Overdue and blocked are both true for this fixture; overdue wins the
        // decision slot because it is the more urgent state.
        label: "优先清理逾期事项",
      },
    });
    expect(result.detail?.risks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "任务已阻塞",
          description: "等待支付沙箱凭据",
        }),
      ]),
    );
  });

  it("groups the inbox by overdue, today, next 7 days, and later windows", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_today",
            status: "active",
            title: "确认需求",
            workflowTitle: "首页路由修复",
            projectId: "project_1",
            projectName: "HumanThread",
            queuePosition: 0,
            localPath: "/repo/humanthread",
            defaultCommand: "pnpm --filter web test",
            updatedAt: "2026-05-28T11:10:00.000Z",
          }),
          createInboxTask({
            id: "task_next_7",
            status: "pending",
            title: "执行索引变更",
            workflowTitle: "站内信同步修复",
            projectId: "project_2",
            projectName: "Message Center",
            queuePosition: 3,
            localPath: "/repo/message-center",
            defaultCommand: "pnpm test",
            updatedAt: "2026-05-27T07:10:00.000Z",
          }),
          createInboxTask({
            id: "task_later",
            status: "pending",
            title: "补充迁移文档",
            workflowTitle: "归档历史报表",
            projectId: "project_4",
            projectName: "Reports",
            queuePosition: 12,
            localPath: "/repo/reports",
            defaultCommand: "pnpm lint",
            updatedAt: "2026-05-26T07:10:00.000Z",
          }),
          createInboxTask({
            id: "task_overdue",
            status: "blocked",
            title: "等待凭据",
            workflowTitle: "支付回调联调",
            projectId: "project_3",
            projectName: "Payments",
            queuePosition: 1,
            localPath: "/repo/payments",
            defaultCommand: "pnpm dev",
            updatedAt: "2026-05-25T07:10:00.000Z",
            toolSession: {
              id: "tool_session_1",
              sessionType: "codex",
              sessionName: "Owner Mac",
              status: "active",
              lastOutputSummary: "waiting for credentials",
            },
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: {
            id: "task_today:workflow",
            projectId: "project_1",
            matterTypeId: "matter_dev",
            workflowTemplateId: "template_dev_v1",
            title: "首页路由修复",
            description: "补齐路由回退逻辑。",
            status: "running",
            currentStepKey: "确认需求",
            createdById: "user_owner",
            createdAt: new Date("2026-05-28T07:00:00.000Z"),
            updatedAt: new Date("2026-05-28T09:00:00.000Z"),
          },
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "today", count: 1 }),
        expect.objectContaining({ key: "overdue", count: 1 }),
        expect.objectContaining({ key: "queue", count: 2 }),
      ]),
    );
    expect(result.inboxGroups.map((group) => group.key)).toEqual([
      "overdue",
      "today",
      "next_7",
      "later",
    ]);
    expect(result.inboxGroups.map((group) => group.title)).toEqual([
      "已逾期",
      "今天",
      "未来 7 天",
      "以后或未安排",
    ]);
  });

  it("treats unscheduled pending tasks as queue work so stats stay aligned with the visible inbox", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_unscheduled_1",
            status: "pending",
            title: "确认需求",
            workflowTitle: "任务一",
            projectId: "project_1",
            projectName: "HumanThread",
            queuePosition: 0,
            updatedAt: "2026-05-20T07:10:00.000Z",
          }),
          createInboxTask({
            id: "task_unscheduled_2",
            status: "pending",
            title: "补充文档",
            workflowTitle: "任务二",
            projectId: "project_2",
            projectName: "Docs",
            queuePosition: 0,
            updatedAt: "2026-05-20T08:10:00.000Z",
          }),
          createInboxTask({
            id: "task_unscheduled_3",
            status: "pending",
            title: "等待反馈",
            workflowTitle: "任务三",
            projectId: "project_3",
            projectName: "Ops",
            queuePosition: 0,
            updatedAt: "2026-05-20T09:10:00.000Z",
          }),
          createInboxTask({
            id: "task_unscheduled_4",
            status: "pending",
            title: "验证回归",
            workflowTitle: "任务四",
            projectId: "project_4",
            projectName: "QA",
            queuePosition: 0,
            updatedAt: "2026-05-20T10:10:00.000Z",
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: null,
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "today", count: 0 }),
        expect.objectContaining({ key: "overdue", count: 0 }),
        expect.objectContaining({ key: "blocked", count: 0 }),
        expect.objectContaining({ key: "queue", count: 4 }),
      ]),
    );
    expect(result.inboxGroups.map((group) => group.key)).toEqual(["later"]);
    expect(result.inboxGroups[0]?.tasks).toHaveLength(4);
  });

  it("groups the inbox by phase when the phase view is selected", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
        viewKey: "phase",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_confirm",
            status: "active",
            title: "确认需求",
            workflowTitle: "小说后端数据库索引",
            projectId: "project_1",
            projectName: "HumanThread",
            queuePosition: 0,
            updatedAt: "2026-05-28T11:10:00.000Z",
          }),
          createInboxTask({
            id: "task_execute",
            status: "pending",
            title: "执行索引变更",
            workflowTitle: "站内信同步修复",
            projectId: "project_2",
            projectName: "Message Center",
            queuePosition: 3,
            updatedAt: "2026-05-27T07:10:00.000Z",
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: null,
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.activeView).toBe("phase");
    expect(result.inboxGroups.map((group) => group.title)).toEqual([
      "确认需求",
      "执行索引变更",
    ]);
  });

  it("groups the inbox by risk when the risk view is selected", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
        viewKey: "risk",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_blocked",
            status: "blocked",
            title: "等待凭据",
            workflowTitle: "支付回调联调",
            projectId: "project_3",
            projectName: "Payments",
            queuePosition: 1,
            localPath: "/repo/payments",
            defaultCommand: "pnpm dev",
            updatedAt: "2026-05-25T07:10:00.000Z",
          }),
          createInboxTask({
            id: "task_missing_path",
            status: "active",
            title: "确认需求",
            workflowTitle: "小说后端数据库索引",
            projectId: "project_1",
            projectName: "HumanThread",
            queuePosition: 0,
            localPath: null,
            defaultCommand: "pnpm dev",
            updatedAt: "2026-05-28T08:10:00.000Z",
          }),
          createInboxTask({
            id: "task_ready",
            status: "pending",
            title: "执行索引变更",
            workflowTitle: "站内信同步修复",
            projectId: "project_2",
            projectName: "Message Center",
            queuePosition: 2,
            localPath: "/repo/message-center",
            defaultCommand: "pnpm test",
            updatedAt: "2026-05-27T07:10:00.000Z",
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([
          {
            id: "doc_1",
            projectId: "project_2",
            projectName: "Message Center",
            title: "站内信联动说明",
            path: "docs/message-center.md",
            version: 1,
            updatedAt: new Date("2026-05-28T09:20:00.000Z"),
          },
        ]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([
          {
            id: "cred_1",
            name: "Codex",
            status: "active",
            lastUsedAt: null,
            createdAt: new Date("2026-05-28T09:00:00.000Z"),
            revokedAt: null,
          },
        ]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: null,
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.activeView).toBe("risk");
    expect(result.inboxGroups.map((group) => group.title)).toEqual([
      "阻塞中",
      "缺少目录",
      "可继续执行",
    ]);
    expect(result.inboxGroups[0]?.tasks.map((task) => task.task.id)).toEqual([
      "task_blocked",
    ]);
  });

  it("clears selected detail when the saved view excludes the selected task", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
        selectedTaskId: "task_missing_context",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_missing_context",
            status: "active",
            title: "确认需求",
            workflowTitle: "小说后端数据库索引",
            projectId: "project_1",
            projectName: "HumanThread",
            queuePosition: 0,
            localPath: null,
            defaultCommand: null,
            updatedAt: "2026-05-28T11:10:00.000Z",
          }),
          createInboxTask({
            id: "task_ready",
            status: "pending",
            title: "执行索引变更",
            workflowTitle: "站内信同步修复",
            projectId: "project_2",
            projectName: "Message Center",
            queuePosition: 2,
            localPath: "/repo/message-center",
            defaultCommand: "pnpm test",
            updatedAt: "2026-05-27T07:10:00.000Z",
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([
          {
            id: "doc_1",
            projectId: "project_2",
            projectName: "Message Center",
            title: "站内信联动说明",
            path: "docs/message-center.md",
            version: 1,
            updatedAt: new Date("2026-05-28T09:20:00.000Z"),
          },
        ]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([
          {
            id: "cred_1",
            name: "Codex",
            status: "active",
            lastUsedAt: null,
            createdAt: new Date("2026-05-28T09:00:00.000Z"),
            revokedAt: null,
          },
        ]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: null,
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    const agentReadyTasks = filterTasksBySavedView(result.allTasks, "agent_ready");

    expect(agentReadyTasks.map((task) => task.task.id)).toEqual(["task_ready"]);
    expect(agentReadyTasks.find((task) => task.task.id === result.selectedTaskId)).toBeUndefined();
  });

  it("returns an empty dashboard safely when the inbox has no tasks", async () => {
    const getWorkflowTimeline = vi.fn();

    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline,
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.selectedTaskId).toBeNull();
    expect(result.detail).toBeNull();
    expect(result.inboxGroups).toEqual([]);
    expect(getWorkflowTimeline).not.toHaveBeenCalled();
  });

  it("assigns a visible 1-based inbox order to pending tasks even when raw queue positions are zero", async () => {
    const result = await getWorkbenchDashboardData(
      {
        teamId: "team_1",
        userId: "user_owner",
      },
      {
        listWorkbenchInboxTasks: vi.fn().mockResolvedValue([
          createInboxTask({
            id: "task_pending_a",
            status: "pending",
            title: "补任务说明",
            workflowTitle: "支付回调联调",
            projectId: "project_1",
            projectName: "Payments",
            queuePosition: 0,
            localPath: "/repo/payments",
            defaultCommand: "pnpm dev",
            updatedAt: "2026-05-28T08:10:00.000Z",
          }),
          createInboxTask({
            id: "task_pending_b",
            status: "pending",
            title: "补 MCP 凭据",
            workflowTitle: "站内信同步修复",
            projectId: "project_2",
            projectName: "Message Center",
            queuePosition: 0,
            localPath: "/repo/message-center",
            defaultCommand: "pnpm test",
            updatedAt: "2026-05-28T07:10:00.000Z",
          }),
          createInboxTask({
            id: "task_blocked",
            status: "blocked",
            title: "等待目录",
            workflowTitle: "首页路由修复",
            projectId: "project_3",
            projectName: "HumanThread",
            queuePosition: 0,
            localPath: null,
            defaultCommand: null,
            updatedAt: "2026-05-27T07:10:00.000Z",
          }),
        ]),
        getTeamOverview: vi.fn().mockResolvedValue({
          team: {
            id: "team_1",
            name: "HumanThread Team",
          },
          members: [],
        }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({
          workflow: null,
          events: [],
        }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    const pendingTasks = result.allTasks.filter(
      (task) => task.task.status === "pending",
    );

    expect(pendingTasks.map((task) => task.displayQueueOrder)).toEqual([1, 2]);
    expect(pendingTasks.map((task) => task.displayQueueLabel)).toEqual([
      "队列 #1",
      "队列 #2",
    ]);
    expect(
      result.allTasks.find((task) => task.task.id === "task_blocked")
        ?.displayQueueLabel,
    ).toBeNull();
  });

  it("keeps the focus card and action signals on my own tasks", async () => {
    const listWorkbenchInboxTasks = vi.fn().mockResolvedValue([
      createInboxTask({
        id: "task_created_only",
        status: "active",
        ownership: "unassigned",
        title: "别人负责的阻塞任务",
        workflowTitle: "disaster 工程搭建",
        projectId: "project_1",
        projectName: "disaster",
        queuePosition: 0,
        localPath: "/repo/disaster",
        defaultCommand: "pnpm build",
        updatedAt: "2026-05-28T08:00:00.000Z",
      }),
      createInboxTask({
        id: "task_mine",
        status: "pending",
        ownership: "mine",
        title: "我负责的验收任务",
        workflowTitle: "seedsea 账户中心",
        projectId: "project_2",
        projectName: "seedsea",
        queuePosition: 0,
        localPath: "/repo/seedsea",
        defaultCommand: "pnpm test",
        updatedAt: "2026-05-28T07:00:00.000Z",
      }),
    ]);

    const result = await getWorkbenchDashboardData(
      { teamId: "team_1", userId: "user_owner" },
      {
        listWorkbenchInboxTasks,
        getTeamOverview: vi.fn().mockResolvedValue({ team: null, members: [] }),
        getWorkbenchDevices: vi.fn().mockResolvedValue([]),
        listAccessibleProjectDocuments: vi.fn().mockResolvedValue([]),
        listWorkbenchMcpCredentials: vi.fn().mockResolvedValue([]),
        getWorkflowTimeline: vi.fn().mockResolvedValue({ workflow: null, events: [] }),
        getWorkbenchProjects: vi.fn().mockResolvedValue([]),
        getNow: () => new Date("2026-05-28T12:00:00.000Z"),
      },
    );

    expect(result.currentTask?.task.id).toBe("task_mine");
    expect(result.detail?.task.task.id).toBe("task_mine");
    expect(result.actionSignals.find((signal) => signal.key === "assigned")?.count).toBe(1);
    expect(result.actionSignals.find((signal) => signal.key === "blocked")?.count).toBe(0);
  });
});
