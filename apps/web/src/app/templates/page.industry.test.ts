import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { TEMPLATES_PAGE_SECTION_TITLES } from "./page";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const navigation = readFileSync(new URL("../components/team-smart-team-navigation.tsx", import.meta.url), "utf8");

describe("模板一级菜单承接行业模板", () => {
  it("模板菜单只保留行业团队模板，Loop 市场已退役", () => {
    expect(TEMPLATES_PAGE_SECTION_TITLES).toEqual([]);
  });

  it("行业模板在一级模板页加载，而不是只在项目内嵌页出现", () => {
    expect(page).toContain("listSmartTeamTemplates");
    expect(page).toContain("createSmartTeamTemplateDraft");
    expect(page).toContain("SmartTeamTemplates");
  });

  it("项目子导航不再重复嵌套行业模板入口", () => {
    expect(navigation).not.toContain("行业模板");
  });

  it("模板菜单仍是一级导航项", () => {
    expect(WORKBENCH_NAV_ITEMS.find((item) => item.key === "templates")).toMatchObject({ href: "/templates" });
  });
});
