import { describe, expect, it } from "vitest";
import { buildMemberProfileIndex } from "./space-organization-view";
import { buildSpaceOrganizationView } from "./space-organization-view";

const teamA = "a".repeat(32);
const teamB = "b".repeat(32);

const view = buildSpaceOrganizationView({
  teams: [
    { id: teamA, parentId: null, name: "Gelsang 团队", path: `/${teamA}/`, depth: 0 },
    { id: teamB, parentId: teamA, name: "前端组", path: `/${teamA}/${teamB}/`, depth: 1 },
  ],
  memberships: [
    { teamId: teamA, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
    { teamId: teamB, subjectType: "human", subjectKey: "k1", subjectId: "u1" },
    { teamId: teamB, subjectType: "agent", subjectKey: "k2", subjectId: "a1" },
  ],
  projects: [
    { id: "p1", name: "营销平台", spaceTeamId: teamA },
    { id: "p2", name: "前端改版", spaceTeamId: teamB },
  ],
  subjects: {
    humans: [{ id: "u1", name: "caotingyi" }],
    agents: [{ id: "a1", name: "Gelsang Codex" }],
  },
});

describe("成员画像：点击成员能看到所属团队与项目", () => {
  it("人可以看到自己所属的多个团队，以及这些团队下的项目", () => {
    const index = buildMemberProfileIndex(view);
    const profile = index.get("human:u1");
    expect(profile?.name).toBe("caotingyi");
    expect(profile?.teams.map((team) => team.name).sort()).toEqual(["Gelsang 团队", "前端组"]);
    expect(profile?.projects.map((project) => project.name).sort()).toEqual(["前端改版", "营销平台"]);
  });

  it("智能员工同样能反查团队与项目", () => {
    const index = buildMemberProfileIndex(view);
    const profile = index.get("agent:a1");
    expect(profile?.name).toBe("Gelsang Codex");
    expect(profile?.teams.map((team) => team.name)).toEqual(["前端组"]);
    expect(profile?.projects.map((project) => project.name)).toEqual(["前端改版"]);
  });

  it("人与其智能员工身份互不串扰", () => {
    const index = buildMemberProfileIndex(view);
    expect(index.get("human:a1")).toBeUndefined();
    expect(index.get("agent:u1")).toBeUndefined();
  });

  it("团队与项目的名称都带层级路径，便于辨识同名项", () => {
    const index = buildMemberProfileIndex(view);
    const profile = index.get("human:u1");
    expect(profile?.teams.find((team) => team.id === teamB)?.path).toBe("Gelsang 团队 / 前端组");
  });

  it("项目按团队归属反查，不把兄弟团队的项目算进来", () => {
    const index = buildMemberProfileIndex(view);
    const profile = index.get("agent:a1");
    expect(profile?.projects.map((project) => project.id)).toEqual(["p2"]);
  });
});
