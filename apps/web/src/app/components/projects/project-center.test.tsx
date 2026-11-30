// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ProjectCenter } from "./project-center";

const projects = [{
  id: "project_1",
  spaceId: "space_company",
  spaceLabel: "Gelsang",
  name: "humanthread",
  objectiveExcerpt: "完整的人机协同工作平台",
  owner: { id: "user_1", name: "caotingyi" },
  status: "draft",
  health: "healthy" as const,
  stageProgress: { completed: 2, total: 4, percent: 50 },
  openTaskCount: 3,
  overdueTaskCount: 0,
  blockedTaskCount: 0,
  nextMilestone: { id: "milestone_1", name: "M09", targetAt: null, status: "planned" },
  updatedAt: new Date("2026-10-10T00:00:00.000Z"),
}];

function projectQueryHref(name: string) {
  const link = screen.queryByRole("link", { name });
  if (!link) throw new Error(`Project filter link not found: ${name}`);
  return link.getAttribute("href");
}

describe("ProjectCenter", () => {
  afterEach(cleanup);

  it("renders each project as one full-row link with no nested action links", () => {
    render(<ProjectCenter projects={projects} spaceLabel="Gelsang" />);

    const row = screen.getByRole("link", { name: /humanthread/u });
    expect(row.classList.contains("dashboard-project-entry")).toBe(true);
    expect(row.getAttribute("href")).toBe("/projects/project_1");
    expect(row.querySelector(".dashboard-project-entry__links")).toBeNull();
    expect(row.querySelectorAll("a")).toHaveLength(0);
  });

  it("keeps quick filters applied to search and hides the advanced panel by default", () => {
    render(<ProjectCenter projects={projects} spaceLabel="Gelsang" search="thread" status="draft" health="healthy" />);

    expect(screen.queryByRole("region", { name: "项目筛选" })).toBeNull();
    expect(screen.getByDisplayValue("thread").getAttribute("maxlength")).toBe("500");
    expect(screen.getByDisplayValue("thread").closest("form")?.querySelector('input[name="status"]')).not.toBeNull();
    expect(screen.getByRole("link", { name: /^风险/u }).getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("link", { name: /^风险/u }).getAttribute("href")).toBe("/projects?search=thread&status=draft&health=at_risk");
    expect(screen.getByRole("link", { name: /^全部 /u }).getAttribute("href")).toBe("/projects?search=thread&status=draft");
  });

  it("renders the advanced filter panel with real status and health links when opened", () => {
    render(<ProjectCenter projects={projects} spaceLabel="Gelsang" search="thread" status="draft" health="at_risk" filtersOpen />);

    const panel = screen.getByRole("region", { name: "项目筛选" });
    expect(panel).not.toBeNull();
    expect(screen.queryByRole("group", { name: "项目范围" })).toBeNull();
    expect(screen.getByRole("link", { name: "进行中" }).getAttribute("href")).toBe("/projects?search=thread&status=active&health=at_risk&filters=1");
    expect(projectQueryHref("已完成")).toBe("/projects?search=thread&status=completed&health=at_risk&filters=1");
    expect(projectQueryHref("已取消")).toBe("/projects?search=thread&status=cancelled&health=at_risk&filters=1");
    expect(screen.getByRole("link", { name: "健康" }).getAttribute("href")).toBe("/projects?search=thread&status=draft&health=healthy&filters=1");
    expect(screen.getByRole("link", { name: "清除筛选" }).getAttribute("href")).toBe("/projects?filters=1");
  });

  it("分页使用总数与保留筛选的导航，不能把当前页数量冒充全量", () => {
    render(<ProjectCenter projects={projects} spaceLabel="Gelsang" search="thread" status="active" health="healthy" spaceKey="company_1" pagination={{ page: 2, pageSize: 24, total: 60 }} />);
    expect(screen.getByRole("navigation", { name: "项目分页" }).textContent).toContain("共60个项目");
    expect(screen.getByRole("link", { name: "上一页" }).getAttribute("href")).toBe("/projects?search=thread&status=active&health=healthy&space=company_1&page=1");
    expect(screen.getByRole("link", { name: "下一页" }).getAttribute("href")).toBe("/projects?search=thread&status=active&health=healthy&space=company_1&page=3");
    expect(screen.getByRole("link", { name: "全部" }).querySelector("em")).toBeNull();
    expect(screen.getByRole("link", { name: "健康" }).getAttribute("href")).toContain("space=company_1");
    expect(screen.getByDisplayValue("thread").closest("form")?.querySelector('input[name="space"]')?.getAttribute("value")).toBe("company_1");
  });

  it("marks the regular all-status view as active when no status filter is set", () => {
    render(<ProjectCenter projects={projects} spaceLabel="Gelsang" filtersOpen />);

    expect(screen.getByRole("link", { name: "全部状态" }).getAttribute("aria-current")).toBe("true");
  });
});
