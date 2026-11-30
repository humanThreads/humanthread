import { describe, expect, it } from "vitest";
import { buildSpaceOrganizationView } from "./space-organization-view";

const teamA = "a".repeat(32);
const teamB = "b".repeat(32);
const teamC = "c".repeat(32);

describe("空间组织架构视图", () => {
  it("把团队按树展开，并统计每个团队的成员与项目数", () => {
    const view = buildSpaceOrganizationView({
      teams: [
        { id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 },
        { id: teamB, parentId: teamA, name: "前端组", path: `/${teamA}/${teamB}/`, depth: 1 },
      ],
      memberships: [
        { teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
        { teamId: teamB, subjectType: "human", subjectKey: "k2", subjectId: "u2" },
        { teamId: teamB, subjectType: "agent", subjectKey: "k3", subjectId: "a1" },
      ],
      projects: [
        { id: "p1", name: "项目一", spaceTeamId: teamA },
        { id: "p2", name: "项目二", spaceTeamId: teamB },
      ],
      subjects: {
        humans: [{ id: "u1", name: "张三" }, { id: "u2", name: "李四" }, { id: "u3", name: "游离的人" }],
        agents: [{ id: "a1", name: "Codex" }, { id: "a2", name: "游离的智能体" }],
      },
    });
    expect(view.tree.map((node) => node.name)).toEqual(["研发中心"]);
    expect(view.tree[0]?.children.map((node) => node.name)).toEqual(["前端组"]);

    const root = view.tree[0];
    expect(root?.humanCount).toBe(1);
    expect(root?.agentCount).toBe(0);
    expect(root?.projectCount).toBe(1);

    const child = root?.children[0];
    expect(child?.humanCount).toBe(1);
    expect(child?.agentCount).toBe(1);
    expect(child?.projectCount).toBe(1);
    expect(child?.projectNames).toEqual(["项目二"]);
  });

  it("汇总空间资产：团队数、人数、智能员工数、项目数", () => {
    const view = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 }],
      memberships: [{ teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" }],
      projects: [{ id: "p1", name: "项目一", spaceTeamId: teamA }],
      subjects: { humans: [{ id: "u1", name: "张三" }], agents: [] },
    });
    expect(view.summary).toEqual({ teams: 1, humans: 1, agents: 0, projects: 1 });
  });

  it("游离的人与智能员工单独列出，不隐藏也不报错", () => {
    const view = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 }],
      memberships: [{ teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" }],
      projects: [],
      subjects: {
        humans: [{ id: "u1", name: "张三" }, { id: "u9", name: "游离的人" }],
        agents: [{ id: "a9", name: "游离的智能体" }],
      },
    });
    expect(view.free.humans.map((item) => item.name)).toEqual(["游离的人"]);
    expect(view.free.agents.map((item) => item.name)).toEqual(["游离的智能体"]);
    expect(view.summary.humans).toBe(2);
    expect(view.summary.agents).toBe(1);
  });

  it("多归属成员在每个所属团队都出现，且成员清单可区分人与智能员工", () => {
    const view = buildSpaceOrganizationView({
      teams: [
        { id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 },
        { id: teamB, parentId: null, name: "内容中心", path: `/${teamB}/`, depth: 0 },
      ],
      memberships: [
        { teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
        { teamId: teamB, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
      ],
      projects: [],
      subjects: { humans: [{ id: "u1", name: "张三" }], agents: [] },
    });
    for (const node of view.tree) {
      expect(node.members).toEqual([{ type: "human", id: "u1", name: "张三" }]);
    }
    // 资产汇总按人不按归属行计，避免多归属被算两次
    expect(view.summary.humans).toBe(1);
  });

  it("项目未归属任何团队时计入未分配，不静默丢失", () => {
    const view = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 }],
      memberships: [],
      projects: [
        { id: "p1", name: "已归属", spaceTeamId: teamA },
        { id: "p2", name: "未归属", spaceTeamId: null },
      ],
      subjects: { humans: [], agents: [] },
    });
    expect(view.unassignedProjects.map((project) => project.name)).toEqual(["未归属"]);
    expect(view.summary.projects).toBe(2);
  });

  it("成员无法解析到主体时标记为未知而不是丢弃", () => {
    const view = buildSpaceOrganizationView({
      teams: [{ id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0 }],
      memberships: [{ teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "ghost" }],
      projects: [],
      subjects: { humans: [], agents: [] },
    });
    expect(view.tree[0]?.members).toEqual([{ type: "human", id: "ghost", name: "未知成员" }]);
  });

  it("空空间返回空树与零汇总，不抛错", () => {
    const view = buildSpaceOrganizationView({ teams: [], memberships: [], projects: [], subjects: { humans: [], agents: [] } });
    expect(view.tree).toEqual([]);
    expect(view.summary).toEqual({ teams: 0, humans: 0, agents: 0, projects: 0 });
    expect(view.free).toEqual({ humans: [], agents: [] });
  });

  it("嵌套更深的团队也按路径正确归属", () => {
    const view = buildSpaceOrganizationView({
      teams: [
        { id: teamA, parentId: null, name: "L0", path: `/${teamA}/`, depth: 0 },
        { id: teamB, parentId: teamA, name: "L1", path: `/${teamA}/${teamB}/`, depth: 1 },
        { id: teamC, parentId: teamB, name: "L2", path: `/${teamA}/${teamB}/${teamC}/`, depth: 2 },
      ],
      memberships: [{ teamId: teamC, subjectType: "agent", subjectKey: "k", subjectId: "a1" }],
      projects: [{ id: "p1", name: "深层项目", spaceTeamId: teamC }],
      subjects: { humans: [], agents: [{ id: "a1", name: "深层智能体" }] },
    });
    const l2 = view.tree[0]?.children[0]?.children[0];
    expect(l2?.name).toBe("L2");
    expect(l2?.agentCount).toBe(1);
    expect(l2?.depth).toBe(2);
  });
});
