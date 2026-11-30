import { describe, expect, it, vi } from "vitest";
import type { ProjectListItem } from "./workbench-projects";

const mocks = vi.hoisted(() => ({
  getProjectListItems: vi.fn(),
  findTasks: vi.fn().mockResolvedValue([]),
  findApprovals: vi.fn().mockResolvedValue([]),
  findRuns: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../../../packages/db/src/index", () => ({
  buildAccessibleProjectWhere: vi.fn().mockReturnValue({}),
  buildAccessibleTaskWhere: vi.fn().mockReturnValue({}),
  prisma: {
    task: { findMany: mocks.findTasks },
    approvalRequest: { findMany: mocks.findApprovals },
    agentRun: { findMany: mocks.findRuns },
  },
}));
vi.mock("./workbench-projects", () => ({ getProjectListItems: mocks.getProjectListItems }));

import { getDeliveryHealthReport } from "./workbench-delivery-health-report";

describe("交付健康报告全量项目合同", () => {
  it("超过默认页面容量仍保留尾项并计算目标项目的阻塞洞察", async () => {
    const projects: ProjectListItem[] = Array.from({ length: 125 }, (_, index) => ({
      id: `project_${index}`, spaceId: "space_1", spaceLabel: "Gelsang", name: `项目${index}`,
      objectiveExcerpt: null, owner: null, status: "active", health: index === 124 ? "blocked" : "healthy",
      stageProgress: { completed: 0, total: 0, percent: 0 },
      openTaskCount: 0, overdueTaskCount: 0, blockedTaskCount: index === 124 ? 1 : 0,
      nextMilestone: null, updatedAt: new Date("2026-11-08T00:00:00Z"),
    }));
    mocks.getProjectListItems.mockResolvedValue(projects);
    const report = await getDeliveryHealthReport({ userId: "user_1", spaceId: "space_1", projectId: "project_124", now: new Date("2026-11-08T00:00:00Z") });
    expect(report.availableProjects).toHaveLength(125);
    expect(report.availableProjects.at(-1)?.id).toBe("project_124");
    expect(report.projects.map((project) => project.id)).toEqual(["project_124"]);
    expect(report.insights.find((insight) => insight.label === "解除项目阻塞")?.count).toBe(1);
    expect(mocks.getProjectListItems).toHaveBeenCalledWith({ userId: "user_1", now: new Date("2026-11-08T00:00:00Z") });
    expect(mocks.getProjectListItems.mock.calls[0]![0]).not.toHaveProperty("take");
    expect(mocks.getProjectListItems.mock.calls[0]![0]).not.toHaveProperty("pageSize");
  });
});
