// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSmartTeamNavigation } from "./team-smart-team-navigation";

afterEach(cleanup);

const projects = [
  { id: "p1_team", name: "隔离支付项目", smartTeamCount: 2 },
  { id: "p2_team", name: "订单项目", smartTeamCount: 0 },
];
const actions = {
  showCreate: true,
  createHref: "/templates#industry-team-templates",
  emptyHint: "还没有团队。到「模板 → 行业团队模板」选一个模板或「新建团队」。",
  aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。",
  blockedHint: "需要项目负责人权限。",
};

describe("团队一级入口不再重复标题与冗余说明", () => {
  it("卡片不再重复「智能团队」标题，避免与页面标题和标签页三重重复", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    // The page title and the tab already say what this section is.
    expect(screen.queryByRole("heading", { name: "智能团队" })).toBeNull();
  });

  it("不重复渲染同一句说明，AI 员工指引只出现一次", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.queryAllByText(/AI 员工在/)).toHaveLength(0);
    expect(screen.queryByText(/选择要进入的团队，或继续新建/)).toBeNull();
  });

  it("空团队时只保留一条创建指引", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.getAllByText(/还没有团队/)).toHaveLength(1);
  });

  it("保留新建团队动作与项目入口，不因去重丢失功能", () => {
    render(<TeamSmartTeamNavigation projects={projects} teams={[]} actions={actions} />);
    expect(screen.getByRole("link", { name: /新建团队/ }).getAttribute("href")).toBe("/templates#industry-team-templates");
    expect(screen.getByRole("navigation", { name: "智能团队项目入口" })).not.toBeNull();
  });
});
