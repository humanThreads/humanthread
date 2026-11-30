import { describe, expect, it, vi } from "vitest";
import {
  getProjectHubView,
  getProjectListItems,
  getProjectListPage,
  getWorkbenchProjectDetail,
  getWorkbenchProjects,
} from "./workbench-projects";

describe("getWorkbenchProjects", () => {
  it("loads projects for a team with active workflow counts", async () => {
    const updatedAt = new Date("2026-05-19T00:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "project_1",
        spaceId: "space_1",
        name: "HumanThread",
        description: "人机协同工作流",
        localPath: "/Users/caoty/IdeaProjects/humanThread",
        defaultCommand: "codex",
        updatedAt,
        milestones: [{ id: "milestone_1", name: "MVP" }],
        _count: { workflowInstances: 2 },
      },
    ]);

    const result = await getWorkbenchProjects({
      teamId: "team_1",
      db: {
        project: {
          findMany,
        },
      },
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          teamId: "team_1",
        },
      }),
    );
    const query = findMany.mock.calls[0]![0];
    expect(query.select).not.toHaveProperty("workflowInstances");
    expect(query.select).not.toHaveProperty("objective");
    expect(query.select._count.select.workflowInstances.where).toEqual({ status: { in: ["active", "pending"] } });
    expect(query).not.toHaveProperty("take");
    expect(result).toEqual([
      {
        id: "project_1",
        spaceId: "space_1",
        name: "HumanThread",
        description: "人机协同工作流",
        localPath: "/Users/caoty/IdeaProjects/humanThread",
        defaultCommand: "codex",
        updatedAt,
        milestones: [{ id: "milestone_1", name: "MVP" }],
        activeWorkflowCount: 2,
      },
    ]);
  });

  it("loads projects accessible to a user and company filter", async () => {
    const updatedAt = new Date("2026-05-19T00:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "project_1",
        spaceId: "space_1",
        name: "HumanThread",
        description: "人机协同工作流",
        localPath: "/Users/caoty/IdeaProjects/humanThread",
        defaultCommand: "codex",
        updatedAt,
        milestones: [],
        _count: { workflowInstances: 1 },
      },
    ]);

    const result = await getWorkbenchProjects({
      userId: "user_owner",
      companyId: "company_1",
      db: {
        project: {
          findMany,
        },
      },
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({ OR: expect.any(Array) }),
          ]),
        }),
      }),
    );
    expect(result).toEqual([
      {
        id: "project_1",
        spaceId: "space_1",
        name: "HumanThread",
        description: "人机协同工作流",
        localPath: "/Users/caoty/IdeaProjects/humanThread",
        defaultCommand: "codex",
        updatedAt,
        milestones: [],
        activeWorkflowCount: 1,
      },
    ]);
  });

  it("loads a project detail only when the user can access the project", async () => {
    const updatedAt = new Date("2026-05-19T00:00:00.000Z");
    const findFirst = vi.fn().mockResolvedValue({
      id: "project_1",
      name: "HumanThread",
      description: "人机协同工作流",
      ownerType: "company",
      visibility: "private",
      localPath: "/Users/caoty/IdeaProjects/humanThread",
      defaultCommand: "codex",
      updatedAt,
      company: {
        id: "company_1",
        name: "HumanThread Company",
      },
      ownerUser: null,
      workflowInstances: [
        {
          id: "workflow_1",
          title: "交付工作流",
          status: "active",
          currentStepKey: "implementation",
          updatedAt,
        },
      ],
      stages: [{ id: "stage:legacy:project_1", key: "legacy_delivery", name: "Legacy Delivery", status: "active", milestones: [{ status: "active" }] }],
      milestones: [{ id: "milestone:legacy:project_1", name: "Legacy Backlog", status: "active", riskSummary: "待拆分" }],
      tasks: [
        {
          id: "task_1",
          title: "实现文档页",
          status: "pending",
          updatedAt,
          assignee: {
            id: "user_owner",
            name: "Owner",
          },
          workflowInstance: null,
        },
      ],
    });

    const result = await getWorkbenchProjectDetail({
      projectId: "project_1",
      userId: "user_owner",
      db: {
        project: {
          findFirst,
        },
      },
    });

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "project_1",
          AND: expect.any(Array),
        }),
      }),
    );
    expect(result).toMatchObject({
      id: "project_1",
      name: "HumanThread",
      company: {
        id: "company_1",
        name: "HumanThread Company",
      },
      activeWorkflowCount: 1,
      recentTasks: [
        {
          id: "task_1",
          title: "实现文档页",
        },
      ],
      stages: [expect.objectContaining({ name: "当前交付阶段" })],
      milestones: [expect.objectContaining({ name: "待规划工作" })],
    });
    expect(result?.recentTasks[0]).not.toHaveProperty("workflowTitle");
    expect(result?.recentTasks[0]).not.toHaveProperty("workflowId");
  });
});

// Test-only interpreter for heterogeneous Prisma scalar/relation predicates.
/* eslint-disable @typescript-eslint/no-explicit-any */
function matchesWhere(row: Record<string, any>, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "AND") return (Array.isArray(value) ? value : [value]).every((clause) => matchesWhere(row, clause));
    if (key === "OR") return value.some((clause: any) => matchesWhere(row, clause));
    if (key === "NOT") return !(Array.isArray(value) ? value : [value]).some((clause) => matchesWhere(row, clause));
    // Access control is covered by db tests; fixtures here focus on list predicates.
    if (!(key in row)) return true;
    const actual = row[key];
    if (value === null || typeof value !== "object") return actual === value;
    if ("some" in value) return actual.some((item: any) => matchesWhere(item, value.some));
    if ("none" in value) return !actual.some((item: any) => matchesWhere(item, value.none));
    if ("contains" in value) return typeof actual === "string" && actual.toLowerCase().includes(value.contains.toLowerCase());
    if ("startsWith" in value) return typeof actual === "string" && actual.toLowerCase().startsWith(value.startsWith.toLowerCase());
    if ("endsWith" in value) return typeof actual === "string" && actual.toLowerCase().endsWith(value.endsWith.toLowerCase());
    if ("in" in value) return value.in.includes(actual);
    if ("notIn" in value) return actual !== null && !value.notIn.includes(actual);
    if ("not" in value) return actual !== null && actual !== value.not;
    if ("lt" in value) return actual !== null && actual < value.lt;
    return true;
  });
}

function listDb(rows: any[]) {
  const findMany = vi.fn().mockImplementation(async (args: any) => rows.filter((row) => matchesWhere(row, args.where)).slice(args.skip ?? 0, args.take === undefined ? undefined : (args.skip ?? 0) + args.take));
  const count = vi.fn().mockImplementation(async (args: any) => rows.filter((row) => matchesWhere(row, args.where)).length);
  const groupBy = vi.fn().mockImplementation(async (args: any) => rows.flatMap((row) => {
    if (!args.where.projectId.in.includes(row.id)) return [];
    const count = row.tasks.filter((task: any) => matchesWhere(task, args.where)).length;
    return count ? [{ projectId: row.id, _count: { _all: count } }] : [];
  }));
  return { project: { findMany, count }, task: { groupBy } };
}

const listRow = (id: string, overrides: Record<string, any> = {}) => ({
  id, spaceId: "space_1", name: id, description: null, objective: null,
  ownerType: "company", visibility: "project", orchestrationStatus: "active",
  managerUserId: null, space: { name: "Gelsang" }, updatedAt: new Date("2026-11-01T00:00:00Z"),
  stages: [], milestones: [], tasks: [], ...overrides,
});

/* eslint-enable @typescript-eslint/no-explicit-any */

describe("项目列表分页与轻量投影", () => {
  it("健康SQL优先级与投影一致，含空状态及已完成任务的活跃阻塞", async () => {
    const db = listDb([
      listRow("null", { orchestrationStatus: null }),
      listRow("complete", { orchestrationStatus: "completed", tasks: [{ statusCategory: "completed", dueAt: null, blockers: [{ status: "active" }] }] }),
      listRow("blocked", { tasks: [{ statusCategory: "completed", dueAt: null, blockers: [{ status: "active" }] }], milestones: [{ status: "at_risk" }] }),
      listRow("risk", { milestones: [{ status: "at_risk" }] }),
      listRow("healthy"),
      listRow("cancelled", { orchestrationStatus: "cancelled" }),
    ]);
    for (const [health, ids] of [["complete", ["complete"]], ["blocked", ["blocked"]], ["at_risk", ["risk"]], ["healthy", ["null", "healthy", "cancelled"]]] as const) {
      const result = await getProjectListPage({ userId: "user", health, db });
      expect(result.items.map((item) => item.id)).toEqual(ids);
      expect(result.items.every((item) => item.health === health)).toBe(true);
    }
    const result = await getProjectListItems({ userId: "user", excludeStatuses: ["completed", "cancelled", "archived"], db });
    expect(result.map((item) => item.id)).toEqual(["null", "blocked", "risk", "healthy"]);
  });

  it("截止时间恰等于now不算逾期，空页不加载用户或聚合", async () => {
    const now = new Date("2026-11-08T00:00:00Z");
    const db = listDb([listRow("equal", { tasks: [{ statusCategory: "todo", dueAt: now, blockers: [] }] })]);
    const result = await getProjectListPage({ userId: "user", health: "healthy", now, db });
    expect(result.items[0]).toMatchObject({ overdueTaskCount: 0, openTaskCount: 1, health: "healthy" });
    db.task.groupBy.mockClear();
    const empty = await getProjectListPage({ userId: "user", page: 2, now, db });
    expect(empty).toMatchObject({ items: [], total: 1, page: 2 });
    expect(db.task.groupBy).not.toHaveBeenCalled();
  });

  it("整串搜索保留跨字段边界与目标遮蔽语义，不放宽为换序分词", async () => {
    const db = listDb([listRow("match", { name: "项目中心", objective: "显式分页", description: "隐藏文本" }), listRow("fallback", { name: "项目中心", description: "显式分页" }), listRow("empty", { name: "项目中心" })]);
    for (const search of ["中心 显式", "项目中心 显式分页", "项目中心 ", "中心 分页", "分页 中心", "隐藏", "显式分页"]) {
      const expected = (await db.project.findMany({ where: {} })).filter((row: ReturnType<typeof listRow>) => `${row.name} ${row.objective ?? row.description ?? ""}`.toLowerCase().includes(search.toLowerCase())).map((row: ReturnType<typeof listRow>) => row.id);
      expect((await getProjectListPage({ userId: "user", search, db })).items.map((item) => item.id)).toEqual(expected);
    }
  });

  it("超长搜索明确拒绝而非截断或生成无限OR", async () => {
    const db = listDb([]);
    await expect(getProjectListPage({ userId: "user", search: " ".repeat(501), db })).rejects.toThrow("项目搜索不能超过500个字符");
    expect(db.project.findMany).not.toHaveBeenCalled();
    expect(db.project.count).not.toHaveBeenCalled();
  });

  it("空间条件AND权限且拒绝不安全skip乘积", async () => {
    const db = listDb([listRow("one"), listRow("two", { spaceId: "space_2" })]);
    const result = await getProjectListPage({ userId: "user", spaceId: "space_2", page: Number.MAX_SAFE_INTEGER, pageSize: 100, db });
    expect(result).toMatchObject({ page: 1, total: 1, items: [{ id: "two" }] });
    expect(db.project.findMany.mock.calls[0]![0]).toMatchObject({ skip: 0, where: { AND: expect.arrayContaining([{ spaceId: "space_2" }]) } });
  });

  it("先在SQL筛选健康状态和搜索，再分页；仅聚合当前页", async () => {
    const now = new Date("2026-11-08T00:00:00Z");
    const db = listDb([
      listRow("healthy", { name: "目标健康" }),
      listRow("complete", { name: "目标完成", orchestrationStatus: "completed", tasks: [{ statusCategory: "completed", dueAt: null, blockers: [{ status: "active" }] }] }),
      listRow("blocked", { name: "目标受阻", tasks: [{ statusCategory: "completed", dueAt: null, blockers: [{ status: "active" }] }] }),
      listRow("risk1", { name: "目标风险1", milestones: [{ status: "at_risk" }] }),
      listRow("risk2", { name: "目标风险2", tasks: [{ statusCategory: "todo", dueAt: new Date("2026-11-07"), blockers: [] }] }),
    ]);
    const result = await getProjectListPage({ userId: "user", search: "目标", health: "at_risk", page: 2, pageSize: 1, now, db });
    expect(result).toMatchObject({ total: 2, page: 2, pageSize: 1, items: [{ id: "risk2", health: "at_risk", overdueTaskCount: 1 }] });
    const args = db.project.findMany.mock.calls[0]![0];
    expect(args).toMatchObject({ skip: 1, take: 1, orderBy: [{ updatedAt: "desc" }, { name: "asc" }, { id: "asc" }] });
    expect(db.project.count.mock.calls[0]![0].where).toEqual(args.where);
    expect(db.task.groupBy).toHaveBeenCalledTimes(3);
    for (const [query] of db.task.groupBy.mock.calls) expect(query.where.projectId).toEqual({ in: ["risk2"] });
    expect(args.select).not.toHaveProperty("tasks");
    expect(args.select).not.toHaveProperty("repositoryConfiguration");
    expect(args.select).not.toHaveProperty("documents");
    expect(args.select.stages.select.milestones.select).not.toHaveProperty("tasks");
  });

  it("全量helper不默认截断，draft包含null，objective遮蔽description", async () => {
    const db = listDb(Array.from({ length: 125 }, (_, index) => listRow(`project_${index}`, { orchestrationStatus: null, objective: "可见目标", description: "隐藏描述" })));
    expect(await getProjectListItems({ userId: "user", status: "draft", db })).toHaveLength(125);
    expect(db.project.findMany.mock.calls[0]![0]).not.toHaveProperty("take");
    expect(await getProjectListItems({ userId: "user", search: "隐藏描述", db })).toEqual([]);
    const empty = await getProjectListPage({ userId: "user", health: "unknown", page: -1, pageSize: 1000, db });
    expect(empty).toMatchObject({ total: 0, page: 1, pageSize: 100, items: [] });
  });
});

describe("project delivery projections", () => {
  it("can exclude terminal projects from the default project-center list", async () => {
    const updatedAt = new Date("2026-10-26T00:00:00.000Z");
    const row = (id: string, orchestrationStatus: string) => ({
      id,
      spaceId: "space_1",
      name: id,
      description: null,
      objective: null,
      ownerType: "company",
      visibility: "project",
      orchestrationStatus,
      managerUserId: null,
      space: { name: "Gelsang" },
      updatedAt,
      stages: [],
      milestones: [],
      tasks: [],
    });
    const findMany = vi.fn().mockResolvedValue([
      row("project_active", "active"),
      row("project_completed", "completed"),
      row("project_cancelled", "cancelled"),
      row("project_archived", "archived"),
    ]);

    const result = await getProjectListItems({
      userId: "user_manager",
      excludeStatuses: ["completed", "cancelled", "archived"],
      db: listDb(await findMany()),
    });

    expect(result.map((project) => project.id)).toEqual(["project_active"]);
  });

  it("returns a terminal project when it is explicitly selected", async () => {
    const updatedAt = new Date("2026-10-26T00:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "project_active",
        spaceId: "space_1",
        name: "进行中的项目",
        description: null,
        objective: null,
        ownerType: "company",
        visibility: "project",
        orchestrationStatus: "active",
        managerUserId: null,
        space: { name: "Gelsang" },
        updatedAt,
        stages: [],
        milestones: [],
        tasks: [],
      },
      {
        id: "project_cancelled",
        spaceId: "space_1",
        name: "已取消的项目",
        description: null,
        objective: null,
        ownerType: "company",
        visibility: "project",
        orchestrationStatus: "cancelled",
        managerUserId: null,
        space: { name: "Gelsang" },
        updatedAt,
        stages: [],
        milestones: [],
        tasks: [],
      },
    ]);

    const result = await getProjectListItems({
      userId: "user_manager",
      status: "cancelled",
      excludeStatuses: ["completed", "cancelled", "archived"],
      db: listDb(await findMany()),
    });

    expect(result.map((project) => project.id)).toEqual(["project_cancelled"]);
  });

  it("builds a health-first project list without execution-only fields", async () => {
    const updatedAt = new Date("2026-07-23T00:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "project_1",
        spaceId: "space_1",
        name: "文档重构",
        description: "交付文档中心",
        objective: "让团队能快速找到并维护知识",
        ownerType: "company",
        orchestrationStatus: "active",
        managerUserId: "user_manager",
        space: { name: "产品公司空间" },
        updatedAt,
        stages: [
          { id: "stage_1", key: "legacy_delivery", name: "Legacy Delivery", status: "active", sortOrder: 0, milestones: [
            { id: "milestone_done", name: "已完成", status: "completed", sortOrder: 0, targetAt: null },
            { id: "milestone_cancelled", name: "已取消", status: "cancelled", sortOrder: 1, targetAt: new Date("2026-07-25T00:00:00.000Z") },
            { id: "milestone:legacy:project_1", name: "Legacy Backlog", status: "at_risk", sortOrder: 2, targetAt: new Date("2026-07-30T00:00:00.000Z") },
          ] },
          { id: "stage_2", key: "release", name: "发布", status: "planned", sortOrder: 1, milestones: [
            { id: "milestone_early_date", name: "后续发布", status: "planned", sortOrder: 0, targetAt: new Date("2026-07-24T00:00:00.000Z") },
          ] },
        ],
        milestones: [{ id: "milestone:legacy:project_1", name: "Legacy Backlog", status: "at_risk", targetAt: new Date("2026-07-30T00:00:00.000Z") }],
        tasks: [
          { statusCategory: "in_progress", dueAt: new Date("2026-07-20T00:00:00.000Z"), blockers: [{ status: "active" }] },
          { statusCategory: "completed", dueAt: null, blockers: [] },
        ],
      },
    ]);

    const db = { ...listDb(await findMany()), user: { findMany: vi.fn().mockResolvedValue([{ id: "user_manager", name: "项目负责人" }]) } };
    const result = await getProjectListItems({ userId: "user_manager", db });

    expect(result).toEqual([
      expect.objectContaining({
        id: "project_1",
        spaceLabel: "产品公司空间",
        objectiveExcerpt: "让团队能快速找到并维护知识",
        health: "blocked",
        stageProgress: { completed: 1, total: 4, percent: 25 },
        openTaskCount: 1,
        overdueTaskCount: 1,
        blockedTaskCount: 1,
        nextMilestone: expect.objectContaining({ id: "milestone:legacy:project_1", name: "待规划工作" }),
      }),
    ]);
    expect(result[0]).not.toHaveProperty("workflowTitle");
    expect(db.project.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.any(Object) }));
  });

  it("builds a roadmap-centered hub and returns null for an inaccessible project", async () => {
    const updatedAt = new Date("2026-07-23T00:00:00.000Z");
    const findFirst = vi.fn().mockResolvedValueOnce({
      id: "project_1",
      spaceId: "space_1",
      name: "文档重构",
      description: "交付文档中心",
      objective: null,
      ownerType: "personal",
      visibility: "private",
      orchestrationStatus: "active",
      managerUserId: "user_owner",
      space: { name: "个人空间" },
      startAt: null,
      targetAt: new Date("2026-08-01T00:00:00.000Z"),
      updatedAt,
      version: 7,
      repositoryConfiguration: {
        schemaVersion: 1,
        provider: "github",
        creationMode: "existing",
        privateBaseUrl: null,
        privateWebUrl: null,
        privateTokenHelpUrl: null,
        authMode: "project_token",
        verification: { status: "passed", verifiedAt: "2026-09-29T08:54:35.870Z", defaultBranch: "main", headSha: "a".repeat(40), failureCode: null, apiChecked: false },
      },
      stages: [{ id: "stage_1", key: "legacy_delivery", name: "Legacy Delivery", status: "active", sortOrder: 0, startAt: null, targetAt: null, milestones: [{ id: "milestone:legacy:project_1", name: "Legacy Backlog", status: "planned", sortOrder: 0, targetAt: null, tasks: [{ statusCategory: "todo" }] }] }],
      milestones: [{ id: "milestone_1", name: "MVP", status: "planned", targetAt: null, riskSummary: null }],
      tasks: [{ statusCategory: "todo", dueAt: null, blockers: [] }],
      members: [{ id: "member_1" }],
      documents: [{ id: "document_1" }],
      activities: [{ id: "activity_1" }],
    }).mockResolvedValueOnce(null);

    const canWriteProject = vi.fn().mockResolvedValue(false);
    const db = { project: { findFirst }, user: { findMany: vi.fn().mockResolvedValue([{ id: "user_owner", name: "Owner" }]) } };
    const result = await getProjectHubView({ projectId: "project_1", userId: "user_owner", db, canWriteProject });
    const hidden = await getProjectHubView({ projectId: "hidden", userId: "user_owner", db, canWriteProject });

    expect(result).toEqual(expect.objectContaining({
      project: expect.objectContaining({ id: "project_1", version: 7, health: "healthy", owner: { id: "user_owner", name: "Owner" }, repositoryConfiguration: expect.objectContaining({ verification: expect.objectContaining({ status: "passed" }) }), capabilities: { edit: false, manageMembers: false, changeLifecycle: false, manageRoadmap: false }, nextMilestone: expect.objectContaining({ name: "待规划工作" }) }),
      health: expect.objectContaining({ objectiveState: "missing", currentStageName: "当前交付阶段" }),
      roadmap: [expect.objectContaining({ id: "stage_1", name: "当前交付阶段", milestones: [expect.objectContaining({ name: "待规划工作", taskCount: 1 })] })],
      taskSummary: { total: 1, open: 1, overdue: 0, blocked: 0, completed: 0 },
      resources: { documents: 1, members: 1, activities: 0, automationState: "未自动化" },
    }));
    expect(hidden).toBeNull();
    expect(canWriteProject).toHaveBeenCalledWith({ userId: "user_owner", projectId: "project_1" });
  });
});
