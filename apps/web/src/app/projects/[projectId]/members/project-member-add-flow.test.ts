import { describe, expect, it } from "vitest";
import { describeMemberAddFlow, groupCandidatesByTeam, planMemberAddBatch } from "./project-member-add-flow";

describe("添加项目成员的流程判定", () => {
  it("已拥有该项目的人不出现在候选里，避免重复添加后失败", () => {
    const plan = planMemberAddBatch({
      candidates: [{ id: "u1", name: "已在项目", role: "contributor" }, { id: "u2", name: "新人", role: null }],
      existing: [{ userId: "u1" }],
    });
    expect(plan.selectable.map((candidate) => candidate.id)).toEqual(["u2"]);
    expect(plan.alreadyInProject).toEqual(["u1"]);
  });

  it("没有候选时说明是权限结果而不是加载失败", () => {
    const flow = describeMemberAddFlow({ candidateCount: 0, alreadyInProjectCount: 0, companyId: "c1", canManage: true });
    expect(flow.emptyReason).toContain("公司 owner / admin");
    expect(flow.emptyReason).not.toContain("失败");
  });

  it("个人空间项目不给添加入口，而是说明不需要成员", () => {
    const flow = describeMemberAddFlow({ candidateCount: 3, alreadyInProjectCount: 0, companyId: null, canManage: true });
    expect(flow.canAdd).toBe(false);
    expect(flow.emptyReason).toContain("个人空间");
  });

  it("无管理权限时说明需要的角色，而不是静默隐藏", () => {
    const flow = describeMemberAddFlow({ candidateCount: 3, alreadyInProjectCount: 0, companyId: "c1", canManage: false });
    expect(flow.canAdd).toBe(false);
    expect(flow.emptyReason).toContain("负责人");
  });

  it("有候选且可管理时才允许添加", () => {
    const flow = describeMemberAddFlow({ candidateCount: 2, alreadyInProjectCount: 1, companyId: "c1", canManage: true });
    expect(flow.canAdd).toBe(true);
    expect(flow.emptyReason).toBe("");
  });
});

describe("候选人按空间团队分组", () => {
  it("按团队路径分组，未归属的人单独成组并排在最后", () => {
    const groups = groupCandidatesByTeam([
      { id: "u1", teams: [{ teamId: "t1", teamPath: "Gelsang 团队" }] },
      { id: "u2", teams: [] },
      { id: "u3", teams: [{ teamId: "t2", teamPath: "研发中心 / 前端组" }] },
    ]);
    // 中文拼音序：「研」排在拉丁字母之后由 localeCompare 决定，这里只固定「未归属」在末尾
    expect(groups.map((group) => group.teamPath)).toEqual(["研发中心 / 前端组", "Gelsang 团队", "未归属团队"]);
    expect(groups.at(-1)?.candidates.map((item) => item.id)).toEqual(["u2"]);
  });

  it("同属多个团队的人在每个团队下都出现，便于按架构挑选", () => {
    const groups = groupCandidatesByTeam([
      { id: "u1", teams: [{ teamId: "t1", teamPath: "A" }, { teamId: "t2", teamPath: "B" }] },
    ]);
    expect(groups.map((group) => group.teamPath)).toEqual(["A", "B"]);
  });

  it("没有团队信息时整体归入未归属组，不丢失候选", () => {
    const groups = groupCandidatesByTeam<{ id: string; teams?: { teamPath: string }[] }>([{ id: "u1" }, { id: "u2" }]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.teamPath).toBe("未归属团队");
    expect(groups[0]?.candidates).toHaveLength(2);
  });
});
