import { describe, expect, it } from "vitest";
import { buildTeamPickerOptions, describeTeamPickerPrecondition } from "./team-picker";
import type { SpaceOrganizationView } from "./space-organization-view";

const teamA = "a".repeat(32);
const teamB = "b".repeat(32);

const view: SpaceOrganizationView = {
  tree: [{
    id: teamA, parentId: null, name: "研发中心", path: `/${teamA}/`, depth: 0,
    humanCount: 2, agentCount: 1, projectCount: 0, projectNames: [], projectIds: [],
    members: [
      { type: "human", id: "u1", name: "张三" },
      { type: "human", id: "u2", name: "李四" },
      { type: "agent", id: "a1", name: "Codex" },
    ],
    children: [{
      id: teamB, parentId: teamA, name: "前端组", path: `/${teamA}/${teamB}/`, depth: 1,
      humanCount: 1, agentCount: 0, projectCount: 0, projectNames: [], projectIds: [],
      members: [{ type: "human", id: "u1", name: "张三" }],
      children: [],
    }],
  }],
  summary: { teams: 2, humans: 2, agents: 1, projects: 0 },
  free: { humans: [{ id: "u9", name: "游离的人" }], agents: [{ id: "a9", name: "游离的智能体" }] },
  unassignedProjects: [],
};

describe("项目内按团队树选人", () => {
  it("自上而下按树展开，保留层级路径便于辨识", () => {
    const options = buildTeamPickerOptions({ view, subjectType: "human" });
    expect(options.map((option) => [option.teamPath, option.name])).toEqual([
      ["研发中心", "张三"],
      ["研发中心", "李四"],
      ["研发中心 / 前端组", "张三"],
    ]);
  });

  it("同一人在多个团队出现多次，但默认去重，避免重复添加", () => {
    const deduped = buildTeamPickerOptions({ view, subjectType: "human", dedupe: true });
    expect(deduped.map((option) => option.id)).toEqual(["u1", "u2"]);
  });

  it("已在项目中的对象标记为不可选，而不是隐藏", () => {
    const options = buildTeamPickerOptions({ view, subjectType: "human", alreadyInProject: ["u1"] });
    expect(options.filter((option) => option.id === "u1").every((option) => option.disabled)).toBe(true);
    expect(options.filter((option) => option.id === "u2").every((option) => !option.disabled)).toBe(true);
  });

  it("区分人与智能员工，两种选择不串台", () => {
    expect(buildTeamPickerOptions({ view, subjectType: "human" }).map((option) => option.id)).not.toContain("a1");
    expect(buildTeamPickerOptions({ view, subjectType: "agent" }).map((option) => option.id)).toEqual(["a1"]);
  });

  it("游离主体也能被选中，并标注其不属于任何团队", () => {
    const options = buildTeamPickerOptions({ view, subjectType: "human", includeFree: true });
    const free = options.find((option) => option.id === "u9");
    expect(free?.teamPath).toBe("未归属团队");
    expect(free?.free).toBe(true);
  });
});

describe("选择器的前置条件", () => {
  it("空间还没有团队时说明原因并给出下一步，不渲染空树", () => {
    const empty = { ...view, tree: [], summary: { teams: 0, humans: 0, agents: 0, projects: 0 } };
    expect(describeTeamPickerPrecondition(empty)).toEqual({
      available: false,
      reason: "当前空间还没有团队；先在「团队 → 组织架构」建立团队，或直接添加单人。",
    });
  });

  it("有团队时可用，且提示归属不授予项目权限", () => {
    expect(describeTeamPickerPrecondition(view)).toEqual({
      available: true,
      reason: "",
      notice: "团队归属只表示组织关系，不会授予项目权限。",
    });
  });
});
