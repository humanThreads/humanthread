// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSmartTeamNavigation } from "./team-smart-team-navigation";

afterEach(cleanup);

const projects = [{ id: "p1", name: "隔离支付项目", smartTeamCount: 1 }, { id: "p2", name: "订单项目", smartTeamCount: 0 }];

describe("团队子导航按职责划分", () => {
  it("「团队工作台」与「派发任务」不再占用子导航：它们属于首页工作台一类", () => {
    render(<TeamSmartTeamNavigation projects={projects} selectedProjectId="p1" teamId={"a".repeat(32)} />);
    const nav = screen.getByRole("navigation", { name: "智能团队页面" });
    const labels = Array.from(nav.querySelectorAll("a")).map((link) => link.textContent);
    expect(labels).not.toContain("团队工作台");
    expect(labels).not.toContain("派发任务");
  });

  it("子导航只保留团队配置相关项", () => {
    render(<TeamSmartTeamNavigation projects={projects} selectedProjectId="p1" teamId={"a".repeat(32)} />);
    const nav = screen.getByRole("navigation", { name: "智能团队页面" });
    expect(Array.from(nav.querySelectorAll("a")).map((link) => link.textContent)).toEqual([
      "团队设计",
      "成员与角色",
      "返回项目",
    ]);
  });

  it("「返回项目」与「切换项目」合并为一个「返回项目」，不再暗示项目所有权", () => {
    render(<TeamSmartTeamNavigation projects={projects} selectedProjectId="p1" teamId={"a".repeat(32)} />);
    const nav = screen.getByRole("navigation", { name: "智能团队页面" });
    const labels = Array.from(nav.querySelectorAll("a")).map((link) => link.textContent);
    expect(labels).not.toContain("负责项目");
    expect(labels).not.toContain("切换项目");
    const ownerLink = nav.querySelector('a[href="/projects/p1"]');
    expect(ownerLink?.textContent).toBe("返回项目");
  });
});
