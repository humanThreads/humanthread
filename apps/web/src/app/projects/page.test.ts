import { describe, expect, it, vi } from "vitest";
import {
  dynamic,
  PROJECTS_CONTENT_MODE,
  PROJECTS_PAGE_SECTION_TITLES,
  projectsFiltersHref,
} from "./page";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  selectWorkbenchProjectSpaceFilter,
} from "../../lib/workbench/workbench-space-filters";
import {
  DEFAULT_HIDDEN_PROJECT_STATUSES,
  getProjectListPage,
  getWorkbenchProjects,
} from "../../lib/workbench/workbench-projects";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";

describe("Project space page", () => {
  it("展开筛选时保留空间和当前分页", () => {
    expect(projectsFiltersHref({ search: "项目", status: "active", health: "healthy", space: "company_1", page: 2, open: true })).toBe("/projects?search=%E9%A1%B9%E7%9B%AE&status=active&health=healthy&filters=1&space=company_1&page=2");
  });

  it("forces dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("uses the workspace shell without a duplicate page title bar", () => {
    expect(PROJECTS_CONTENT_MODE).toBe("workspace");
  });

  it("uses the shared project overview query", () => {
    expect(typeof getWorkbenchProjects).toBe("function");
  });

  it("defines the project-center default view as non-terminal", () => {
    expect(DEFAULT_HIDDEN_PROJECT_STATUSES).toEqual(["completed", "cancelled", "archived"]);
    expect(typeof getProjectListPage).toBe("function");
  });

  it("uses a stable query parameter for company and personal project filters", () => {
    expect(PROJECT_SPACE_SEARCH_PARAM).toBe("space");
  });

  it("selects only an accessible company or personal project filter", () => {
    const filters = [
      {
        key: "all",
        label: "全部",
        companyId: null,
        ownerType: null,
      },
      {
        key: "personal",
        label: "个人空间",
        companyId: null,
        ownerType: "personal" as const,
      },
      {
        key: "company_1",
        label: "Alpha",
        companyId: "company_1",
        ownerType: "company" as const,
      },
    ];

    expect(selectWorkbenchProjectSpaceFilter(filters, "company_1")).toEqual(
      filters[2],
    );
    expect(selectWorkbenchProjectSpaceFilter(filters, "company_hidden")).toEqual(
      filters[0],
    );
  });

  it("is registered in the workbench navigation", () => {
    expect(
      WORKBENCH_NAV_ITEMS.find((item) => item.key === "projects"),
    ).toMatchObject({
      href: "/projects",
      label: "项目空间",
      key: "projects",
    });
  });

  it("keeps project space sections stable", () => {
    expect(PROJECTS_PAGE_SECTION_TITLES).toEqual([
      "项目列表",
      "项目概览",
      "项目入口",
    ]);
  });
});

vi.mock("../../lib/workbench/workbench-route-auth", () => ({ requireWorkbenchIdentity: vi.fn() }));

import { getDatabaseRoute as routeContext } from "@humanthread/db";
import { requireWorkbenchIdentity as contextSession } from "../../lib/workbench/workbench-route-auth";

it("固定页面模板贯穿异步鉴权并原样抛出异常，结束恢复background", async () => {
  const seen: string[] = [];
  const sentinel = new Error("页面上下文哨兵");
  vi.mocked(contextSession).mockImplementationOnce(async () => {
    seen.push(routeContext()); await Promise.resolve(); seen.push(routeContext()); throw sentinel;
  });
  const page = (await import("./page")).default;
  const props = {};
  await expect(page(props)).rejects.toBe(sentinel);
  expect(seen).toEqual(["page:/projects", "page:/projects"]);
  expect(routeContext()).toBe("background");
});
