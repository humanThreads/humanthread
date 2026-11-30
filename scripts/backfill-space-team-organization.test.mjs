import assert from "node:assert/strict";
import test from "node:test";
import { defaultTeamName, planBackfill } from "./backfill-space-team-organization.mjs";

const spaces = [
  { id: "space:company:c1", name: "Gelsang", companyId: "c1", ownerUserId: null },
  { id: "space:personal:u1", name: "caoty 的个人空间", companyId: null, ownerUserId: "u1" },
];

test("每个活跃空间生成一个默认团队，命名不与已有后缀重复", () => {
  const plan = planBackfill({ spaces, projects: [], humans: [], agents: [] });
  assert.equal(plan.teams, 2);
  assert.deepEqual(plan.operations.map((op) => op.name), ["Gelsang 团队", "caoty 的个人空间 团队"]);
  assert.equal(defaultTeamName({ id: "x", name: "研发中心团队" }), "研发中心团队");
});

test("团队标识为 32 位小写十六进制，路径只含自身", () => {
  const plan = planBackfill({ spaces, projects: [], humans: [], agents: [] });
  for (const op of plan.operations) {
    assert.match(op.id, /^[a-f0-9]{32}$/u);
    assert.equal(op.path, `/${op.id}/`);
    assert.equal(op.depth, 0);
  }
});

test("项目只回填没有空间团队归属的那些，已有归属不覆盖", () => {
  const plan = planBackfill({
    spaces,
    projects: [
      { id: "p1", spaceKey: "space:company:c1", spaceTeamId: null },
      { id: "p2", spaceKey: "space:company:c1", spaceTeamId: "e".repeat(32) },
    ],
    humans: [],
    agents: [],
  });
  assert.equal(plan.projects, 1);
  assert.equal(plan.operations.find((op) => op.type === "project")?.projectId, "p1");
});

test("公司成员与所有者都写入人工归属，且不重复", () => {
  const plan = planBackfill({
    spaces,
    projects: [],
    humans: [
      { userId: "u1", spaceKey: "space:company:c1" },
      { userId: "u2", spaceKey: "space:company:c1" },
    ],
    agents: [{ id: "agent_1", spaceKey: "space:company:c1" }],
  });
  assert.equal(plan.memberships, 3);
  const types = plan.operations.filter((op) => op.type === "membership").map((op) => op.subjectType);
  assert.deepEqual(types, ["human", "human", "agent"]);
});

test("只处理属于该空间的成员，跨空间不串写", () => {
  const plan = planBackfill({
    spaces,
    projects: [],
    humans: [{ userId: "u9", spaceKey: "space:other" }],
    agents: [],
  });
  assert.equal(plan.memberships, 0);
});

test("重复执行产生完全相同的计划，符合幂等要求", () => {
  const input = {
    spaces,
    projects: [{ id: "p1", spaceKey: "space:company:c1", spaceTeamId: null }],
    humans: [{ userId: "u1", spaceKey: "space:company:c1" }],
    agents: [{ id: "agent_1", spaceKey: "space:company:c1" }],
  };
  const a = planBackfill(input);
  const b = planBackfill(input);
  assert.deepEqual(a.operations, b.operations);
});

test("归属标识由团队与主体共同决定，同一主体在不同团队得不同行", () => {
  const plan = planBackfill({
    spaces,
    projects: [],
    humans: [{ userId: "u1", spaceKey: "space:company:c1" }],
    agents: [],
  });
  const membership = plan.operations.find((op) => op.type === "membership");
  assert.match(membership.id, /^[a-f0-9]{32}$/u);
  assert.match(membership.subjectKey, /^[a-f0-9]{32}$/u);
  assert.notEqual(membership.id, membership.subjectKey);
});

test("公司空间的项目也能归属：空间键必须是 Space.id，而不是 companyId", () => {
  // 回归：原实现用 COALESCE(companyId, spaceId)，公司项目算出 company_1，
  // 与 SpaceTeam.spaceId（space:company:company_1）不一致，导致全部漏填。
  const plan = planBackfill({
    spaces: [{ id: "space:company:company_1", name: "HumanThread Company", companyId: "company_1", ownerUserId: null }],
    projects: [{ id: "p1", spaceKey: "space:company:company_1", spaceTeamId: null }],
    humans: [{ userId: "u1", spaceKey: "space:company:company_1" }],
    agents: [{ id: "a1", spaceKey: "space:company:company_1" }],
  });
  const team = plan.operations.find((op) => op.type === "team");
  const project = plan.operations.find((op) => op.type === "project");
  assert.equal(team?.spaceId, "space:company:company_1");
  assert.equal(project?.teamId, team?.id);
  assert.equal(project?.spaceId, "space:company:company_1");
});

test("以 companyId 作为空间键的旧数据不会被误判为同空间", () => {
  const plan = planBackfill({
    spaces: [{ id: "space:company:company_1", name: "C", companyId: "company_1", ownerUserId: null }],
    // 旧口径传来的 companyId 键不应匹配到 space:company:company_1
    projects: [{ id: "p1", spaceKey: "company_1", spaceTeamId: null }],
    humans: [{ userId: "u1", spaceKey: "company_1" }],
    agents: [],
  });
  assert.equal(plan.projects, 0);
  assert.equal(plan.memberships, 0);
});

test("空输入不产生任何操作", () => {
  const plan = planBackfill({ spaces: [], projects: [], humans: [], agents: [] });
  assert.deepEqual({ teams: plan.teams, projects: plan.projects, memberships: plan.memberships }, { teams: 0, projects: 0, memberships: 0 });
  assert.deepEqual(plan.operations, []);
});
