import { describe, expect, it } from "vitest";
import { describeSmartTeamActions, resolveSmartTeamCreateTarget } from "./smart-team-entry-actions";

const projects = [
  { id: "read_only", name: "只读项目" },
  { id: "manageable", name: "可管理项目" },
];

describe("团队一级入口的行动指引", () => {
  it("没有团队时明确告诉用户如何创建，不只显示项目列表", () => {
    const actions = describeSmartTeamActions({ teamCount: 0, mayManageAnyProject: true, createProjectId: "manageable" });
    expect(actions.showCreate).toBe(true);
    expect(actions.createHref).toBe("/templates#industry-team-templates");
    expect(actions.emptyHint).toContain("行业团队模板");
    expect(actions.emptyHint).toContain("新建团队");
  });

  it("已有团队时仍保留创建入口，并说明 AI 员工在哪里添加", () => {
    const actions = describeSmartTeamActions({ teamCount: 2, mayManageAnyProject: true, createProjectId: "manageable" });
    expect(actions.showCreate).toBe(true);
    expect(actions.aiStaffHint).toContain("成员与角色");
    expect(actions.aiStaffHint).toContain("添加智能体");
  });

  it("没有可管理项目时不显示可点击的创建入口，而是说明需要的权限", () => {
    const actions = describeSmartTeamActions({ teamCount: 0, mayManageAnyProject: false, createProjectId: null });
    expect(actions.showCreate).toBe(false);
    expect(actions.blockedHint).toContain("项目负责人");
  });

  it("选择用户可管理的项目作为新建目标，不猜第一个项目", async () => {
    expect(await resolveSmartTeamCreateTarget({
      projects, userId: "u1",
      resolvePermission: async ({ projectId }) => (projectId === "manageable" ? "manage" : "read"),
    })).toBe("manageable");
    expect(await resolveSmartTeamCreateTarget({
      projects, userId: "u1", resolvePermission: async () => "read",
    })).toBeNull();
    expect(await resolveSmartTeamCreateTarget({
      projects: [], userId: "u1", resolvePermission: async () => "manage",
    })).toBeNull();
  });
});
