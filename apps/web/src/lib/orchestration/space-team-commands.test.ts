import { describe, expect, it } from "vitest";
import {
  createSpaceTeamCommand,
  moveSpaceTeamCommand,
  type SpaceTeamCommandStore,
} from "./space-team-commands";

const space = "space:company:c1";

function store(existing: { id: string; parentId: string | null; name: string; path: string; depth: number }[] = []) {
  const rows = [...existing];
  const s: SpaceTeamCommandStore & { rows: typeof rows } = {
    rows,
    async findById(input) { return rows.find((row) => row.id === input.id) ?? null; },
    async findByParentAndName(input) {
      return rows.find((row) => row.parentId === input.parentId && row.name === input.name) ?? null;
    },
    async insert(row) { rows.push(row); },
    async updateSubtreePathPrefix(input) {
      for (const row of rows) if (row.path.startsWith(input.fromPrefix)) row.path = input.toPrefix + row.path.slice(input.fromPrefix.length);
    },
    async updateParent(input) {
      const row = rows.find((item) => item.id === input.id);
      if (row) { row.parentId = input.parentId; row.path = input.path; row.depth = input.path.split("/").filter(Boolean).length - 1; }
    },
    async deleteById(input) {
      const index = rows.findIndex((row) => row.id === input.id);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
    async countChildren(input) { return rows.filter((row) => row.parentId === input.id).length; },
    async countMembers(input) { return input.teamId ? 0 : 0; },
    async countProjects(input) { return input.teamId ? 0 : 0; },
  };
  return s;
}

describe("空间团队命令", () => {
  it("新建顶层团队返回生成的标识与路径", async () => {
    const db = store();
    const team = await createSpaceTeamCommand({ spaceId: space, parentId: null, name: " 研发中心 ", actorUserId: "u1" }, db);
    expect(team.name).toBe("研发中心");
    expect(team.path).toBe(`/${team.id}/`);
    expect(db.rows).toHaveLength(1);
  });

  it("拒绝同父同名与空名称", async () => {
    const db = store();
    await createSpaceTeamCommand({ spaceId: space, parentId: null, name: "研发", actorUserId: "u1" }, db);
    await expect(createSpaceTeamCommand({ spaceId: space, parentId: null, name: "研发", actorUserId: "u1" }, db)).rejects.toThrow(/already exists/u);
    await expect(createSpaceTeamCommand({ spaceId: space, parentId: null, name: "  ", actorUserId: "u1" }, db)).rejects.toThrow(/name is required/u);
  });

  it("移动团队时拒绝移入自己的子树", async () => {
    const db = store();
    const a = await createSpaceTeamCommand({ spaceId: space, parentId: null, name: "A", actorUserId: "u1" }, db);
    const b = await createSpaceTeamCommand({ spaceId: space, parentId: a.id, name: "B", actorUserId: "u1" }, db);
    await expect(moveSpaceTeamCommand({ spaceId: space, id: a.id, newParentId: b.id }, db)).rejects.toThrow(/cycle/u);
  });

  it("删除有子团队或仍有成员/项目的团队被拒绝，并说明原因", async () => {
    const db = store();
    const a = await createSpaceTeamCommand({ spaceId: space, parentId: null, name: "A", actorUserId: "u1" }, db);
    await createSpaceTeamCommand({ spaceId: space, parentId: a.id, name: "B", actorUserId: "u1" }, db);
    await expect(deleteSpaceTeamCommandForTest({ spaceId: space, id: a.id }, db)).rejects.toThrow(/子团队/u);
  });

  it("删除空团队成功", async () => {
    const db = store();
    const a = await createSpaceTeamCommand({ spaceId: space, parentId: null, name: "空团队", actorUserId: "u1" }, db);
    await deleteSpaceTeamCommandForTest({ spaceId: space, id: a.id }, db);
    expect(db.rows).toHaveLength(0);
  });
});

async function deleteSpaceTeamCommandForTest(input: { spaceId: string; id: string }, db: SpaceTeamCommandStore) {
  const { deleteSpaceTeamCommand } = await import("./space-team-commands");
  return deleteSpaceTeamCommand(input, db);
}
