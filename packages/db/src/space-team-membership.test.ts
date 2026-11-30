import { describe, expect, it } from "vitest";
import {
  assignSpaceTeamSubject,
  findFreeSubjects,
  listSubjectTeams,
  removeSpaceTeamSubject,
  type SpaceTeamMembershipRecord,
  type SpaceTeamMembershipStore,
} from "./space-team-membership";
import { spaceTeamSubjectKey } from "./space-team";

const space = "space:company:c1";
const teamA = "a".repeat(32);
const teamB = "b".repeat(32);

function store(initial: SpaceTeamMembershipRecord[] = []): SpaceTeamMembershipStore & { rows: SpaceTeamMembershipRecord[] } {
  const rows = [...initial];
  return {
    rows,
    async listByTeam(spaceId, teamId) { return rows.filter((row) => row.spaceId === spaceId && row.teamId === teamId); },
    async listBySubject(spaceId, type, key) { return rows.filter((row) => row.spaceId === spaceId && row.subjectType === type && row.subjectKey === key); },
    async listBySpace(spaceId) { return rows.filter((row) => row.spaceId === spaceId); },
    async assertTeamInSpace(input) { return input.teamId === teamA || input.teamId === teamB; },
    async insert(row) { rows.push(row); },
    async remove(input) {
      const index = rows.findIndex((row) => row.id === input.id && row.teamId === input.teamId && row.spaceId === input.spaceId);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
}

describe("团队归属：多归属", () => {
  it("同一个人可以同时属于多个团队", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_1" }, db);
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamB, subjectType: "human", subjectId: "user_1" }, db);
    expect(await listSubjectTeams({ spaceId: space, subjectType: "human", subjectId: "user_1" }, db)).toHaveLength(2);
  });

  it("同一智能员工也可以同时属于多个团队", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "agent", subjectId: "agent_1" }, db);
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamB, subjectType: "agent", subjectId: "agent_1" }, db);
    expect(await listSubjectTeams({ spaceId: space, subjectType: "agent", subjectId: "agent_1" }, db)).toHaveLength(2);
  });

  it("重复加入同一团队是幂等的，不产生第二行", async () => {
    const db = store();
    const first = await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_1" }, db);
    const second = await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_1" }, db);
    expect(second.id).toBe(first.id);
    expect(db.rows).toHaveLength(1);
  });

  it("团队成员列表区分人与智能员工", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_1" }, db);
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "agent", subjectId: "agent_1" }, db);
    const members = await listSubjectTeams({ spaceId: space, subjectType: "human", subjectId: "user_1" }, db);
    expect(members.map((row) => row.subjectType)).toEqual(["human"]);
  });

  it("跨空间的团队不接受归属写入", async () => {
    const db = store();
    await expect(assignSpaceTeamSubject({ spaceId: space, teamId: "f".repeat(32), subjectType: "human", subjectId: "user_1" }, db))
      .rejects.toThrow(/team not found in this space/u);
  });

  it("非法主体类型被拒绝", async () => {
    const db = store();
    await expect(assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "robot" as never, subjectId: "x" }, db))
      .rejects.toThrow(/unsupported subject type/u);
  });

  it("移除归属只影响指定团队，其他团队保留", async () => {
    const db = store();
    const inA = await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_1" }, db);
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamB, subjectType: "human", subjectId: "user_1" }, db);
    await removeSpaceTeamSubject({ spaceId: space, membershipId: inA.id }, db);
    const remaining = await listSubjectTeams({ spaceId: space, subjectType: "human", subjectId: "user_1" }, db);
    expect(remaining.map((row) => row.teamId)).toEqual([teamB]);
  });
});

describe("团队归属：游离人员", () => {
  it("不属于任何团队的人与智能员工出现在游离清单中", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_in" }, db);
    const free = await findFreeSubjects({
      spaceId: space,
      humans: [{ id: "user_in" }, { id: "user_free" }],
      agents: [{ id: "agent_free" }],
    }, db);
    expect(free.humans).toEqual(["user_free"]);
    expect(free.agents).toEqual(["agent_free"]);
  });

  it("没有人游离时返回空清单，不报错", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "user_in" }, db);
    const free = await findFreeSubjects({ spaceId: space, humans: [{ id: "user_in" }], agents: [] }, db);
    expect(free).toEqual({ humans: [], agents: [] });
  });

  it("人的键与智能员工的键互不串扰，同名 id 不会误判为已归属", async () => {
    const db = store();
    await assignSpaceTeamSubject({ spaceId: space, teamId: teamA, subjectType: "human", subjectId: "same_id" }, db);
    const free = await findFreeSubjects({
      spaceId: space,
      humans: [{ id: "same_id" }],
      agents: [{ id: "same_id" }],
    }, db);
    expect(free.humans).toEqual([]);
    expect(free.agents).toEqual(["same_id"]);
    expect(spaceTeamSubjectKey("human", "same_id")).not.toBe(spaceTeamSubjectKey("agent", "same_id"));
  });
});
