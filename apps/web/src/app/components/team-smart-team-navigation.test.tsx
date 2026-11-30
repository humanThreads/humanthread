// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSmartTeamNavigation } from "./team-smart-team-navigation";

afterEach(cleanup);

const projects = [
  { id: "p1_team", name: "隔离支付项目", smartTeamCount: 2 },
  { id: "p2_team", name: "订单项目", smartTeamCount: 0 },
];

describe("团队页的智能团队子页面导航", () => {
  it("未选项目时显式呈现项目入口，不隐藏智能团队能力", () => {
    render(<TeamSmartTeamNavigation projects={projects} />);
    expect(screen.getByRole("navigation", { name: "智能团队项目入口" })).not.toBeNull();
    expect(screen.getByRole("region", { name: "智能团队" })).not.toBeNull();
    expect(screen.getByRole("link", { name: /隔离支付项目/ }).getAttribute("href")).toBe("/projects/p1_team/smart-teams");
    expect(screen.getByRole("link", { name: /订单项目/ }).getAttribute("href")).toBe("/projects/p2_team/smart-teams");
  });

  it("一级入口直接给出新建团队与添加 AI 员工的动作，而不是只有列表", () => {
    const actions = {
      showCreate: true,
      createHref: "/templates#industry-team-templates",
      emptyHint: "还没有团队。到「模板 → 行业团队模板」选一个模板或「新建团队」。",
      aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。",
      blockedHint: "需要项目负责人权限。",
    };
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.getByRole("link", { name: /新建团队/ }).getAttribute("href")).toBe("/templates#industry-team-templates");
    expect(screen.getByText(/还没有团队/)).not.toBeNull();
  });

  it("没有可管理项目时不渲染新建链接，只说明所需权限", () => {
    const actions = {
      showCreate: false,
      createHref: "/templates#industry-team-templates",
      emptyHint: "还没有团队。创建团队需要至少一个你可管理的项目。",
      aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。",
      blockedHint: "创建团队需要项目负责人或维护者权限。",
    };
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.queryByRole("link", { name: /新建团队/ })).toBeNull();
    expect(screen.getByText(/需要项目负责人或维护者权限/)).not.toBeNull();
  });

  it("每个团队条目可以直接进入成员与角色添加 AI 员工", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[{ id: "t1", name: "SaaS 研发团队", projectId: "p1_team", projectName: "隔离支付项目", publishedVersion: 2, revision: 1 }]} />);
    const nav = screen.getByRole("navigation", { name: "智能团队列表" });
    const memberLink = Array.from(nav.querySelectorAll("a")).find((link) => link.getAttribute("aria-label") === "SaaS 研发团队成员与角色");
    expect(memberLink?.getAttribute("href")).toBe("/projects/p1_team/smart-teams?view=members&team=t1");
    expect(memberLink?.textContent).toContain("成员与角色");
  });


  it("已选项目时显示每个实际存在的子页面，并保留项目作用域", () => {
    render(<TeamSmartTeamNavigation projects={projects} selectedProjectId="p1_team" teamId="team1" />);
    const nav = screen.getByRole("navigation", { name: "智能团队页面" });
    expect(Array.from(nav.querySelectorAll("a")).map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["团队设计", "/projects/p1_team/smart-teams?view=designer&team=team1"],
      ["成员与角色", "/projects/p1_team/smart-teams?view=members&team=team1"],
      ["返回项目", "/projects/p1_team"],
    ]);
    expect(screen.getByRole("link", { name: "团队设计" }).getAttribute("aria-current")).toBe("page");
  });

  it("行业模板由一级模板菜单承载，项目子导航不再重复嵌套模板入口", () => {
    render(<TeamSmartTeamNavigation projects={projects} selectedProjectId="p1_team" teamId="team1" currentView="templates" />);
    const nav = screen.getByRole("navigation", { name: "智能团队页面" });
    expect(Array.from(nav.querySelectorAll("a")).map((link) => link.textContent)).not.toContain("行业模板");
  });

  it("团队一级入口在未选项目时优先展示团队清单，项目入口作为辅助", () => {
    const teams = [
      { id: "t1", name: "SaaS 研发团队", projectId: "p1_team", projectName: "隔离支付项目", publishedVersion: 2, revision: 1 },
      { id: "t2", name: "电商运营团队", projectId: "p2_team", projectName: "订单项目", publishedVersion: 0, revision: 1 },
    ];
    render(<TeamSmartTeamNavigation projects={projects} teams={teams} />);
    const teamList = screen.getByRole("navigation", { name: "智能团队列表" });
    const rows = Array.from(teamList.children) as HTMLElement[];
    expect(rows.map((row) => row.querySelector('a[aria-label^="打开"]')?.getAttribute("href"))).toEqual([
      "/projects/p1_team/smart-teams?view=workbench&team=t1",
      "/projects/p2_team/smart-teams?view=workbench&team=t2",
    ]);
    expect(rows[0]?.textContent).toContain("SaaS 研发团队");
    expect(rows[0]?.textContent).toContain("已发布 v2");
    expect(rows[1]?.textContent).toContain("电商运营团队");
    expect(rows[1]?.textContent).toContain("未发布");
    expect(screen.getByRole("navigation", { name: "智能团队项目入口" })).not.toBeNull();
  });
});
