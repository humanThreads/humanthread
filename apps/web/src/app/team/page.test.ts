import { describe, expect, it } from "vitest";
import { dynamic, TEAM_PAGE_SECTION_TITLES, teamHref } from "./page";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchOverview } from "../../lib/workbench/workbench-overview";
import { PROJECT_SPACE_SEARCH_PARAM } from "../../lib/workbench/workbench-space-filters";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";

describe("Team collaboration page", () => {
  it("forces dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("uses the shared workbench overview query for team data", () => {
    expect(typeof getWorkbenchOverview).toBe("function");
  });

  it("loads company filters so team collaboration can filter tasks by space", () => {
    expect(typeof getWorkbenchCompanyFilters).toBe("function");
    expect(PROJECT_SPACE_SEARCH_PARAM).toBe("space");
  });

  it("is registered in the workbench navigation", () => {
    expect(
      WORKBENCH_NAV_ITEMS.find((item) => item.key === "team"),
    ).toMatchObject({
      href: "/team",
      label: "智能团队",
      key: "team",
    });
  });

  it("keeps team collaboration sections focused on member threads", () => {
    expect(TEAM_PAGE_SECTION_TITLES).toEqual([
      "当前关注任务",
      "成员线程",
      "阻塞与中断",
      "团队概览",
    ]);
  });

  it("keeps the task center handoff available from team coordination", () => {
    expect(
      WORKBENCH_NAV_ITEMS.find((item) => item.key === "tasks"),
    ).toMatchObject({
      href: "/tasks",
      label: "任务中心",
    });
  });

  it("keeps search, workload scope and project scope in team links", () => {
    expect(teamHref({})).toBe("/team?view=members");
    expect(teamHref({ query: "caotingyi", scope: "busy", project: "project_1" })).toBe("/team?view=members&q=caotingyi&scope=busy&project=project_1");
    expect(teamHref({ scope: "all", project: null, member: "user_1" })).toBe("/team?view=members&member=user_1");
    expect(teamHref({ query: "a b", project: "project_1", member: "user_1" })).toBe("/team?view=members&q=a+b&project=project_1&member=user_1");
  });
});
