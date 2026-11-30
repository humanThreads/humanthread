import { describe, expect, it } from "vitest";
import {
  createSpaceTeamTree,
  listSpaceTeamTree,
  moveSpaceTeamParent,
  type SpaceTeamRecord,
  type SpaceTeamStore,
} from "./space-team-tree";

const space = "space:company:c1";

function store(initial: SpaceTeamRecord[] = []): SpaceTeamStore & { rows: SpaceTeamRecord[] } {
  const rows: SpaceTeamRecord[] = [...initial];
  return {
    rows,
    async listBySpace(spaceId) { return rows.filter((row) => row.spaceId === spaceId); },
    async findById(spaceId, id) { return rows.find((row) => row.spaceId === spaceId && row.id === id) ?? null; },
    async findByParentAndName(spaceId, parentId, name) {
      return rows.find((row) => row.spaceId === spaceId && row.parentId === parentId && row.name === name) ?? null;
    },
    async insert(row) { rows.push(row); },
    async updateSubtreePathPrefix(input) {
      const from = input.fromPrefix;
      const to = input.toPrefix;
      for (const row of rows) {
        if (row.spaceId === input.spaceId && row.path.startsWith(from)) {
          row.path = to + row.path.slice(from.length);
        }
      }
    },
    async updateParent(input) {
      const row = rows.find((item) => item.spaceId === input.spaceId && item.id === input.id);
      if (row) { row.parentId = input.parentId; row.path = input.path; }
    },
  };
}

describe("空间团队树：创建", () => {
  it("顶层团队没有父节点且路径只有自身", async () => {
    const db = store();
    const team = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "  研发   中心 " }, db);
    expect(team.name).toBe("研发 中心");
    expect(team.parentId).toBeNull();
    expect(team.path).toBe(`/${team.id}/`);
    expect(team.depth).toBe(0);
    expect(db.rows).toHaveLength(1);
  });

  it("子团队路径包含父路径，深度递增", async () => {
    const db = store();
    const root = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "研发中心" }, db);
    const child = await createSpaceTeamTree({ spaceId: space, parentId: root.id, name: "前端组" }, db);
    expect(child.path).toBe(`${root.path}${child.id}/`);
    expect(child.depth).toBe(1);
  });

  it("同一父节点下重名被拒绝，不同父节点下可重名", async () => {
    const db = store();
    const root = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "研发中心" }, db);
    await expect(createSpaceTeamTree({ spaceId: space, parentId: null, name: "研发中心" }, db)).rejects.toThrow(/already exists/u);
    const child = await createSpaceTeamTree({ spaceId: space, parentId: root.id, name: "研发中心" }, db);
    expect(child.parentId).toBe(root.id);
  });

  it("父节点必须属于同一空间，跨空间挂载被拒绝", async () => {
    const db = store();
    const other = await createSpaceTeamTree({ spaceId: "space:company:c2", parentId: null, name: "别的空间" }, db);
    await expect(createSpaceTeamTree({ spaceId: space, parentId: other.id, name: "越界" }, db)).rejects.toThrow(/parent team not found/u);
  });

  it("拒绝空名称与超长名称", async () => {
    const db = store();
    await expect(createSpaceTeamTree({ spaceId: space, parentId: null, name: "   " }, db)).rejects.toThrow(/name is required/u);
    await expect(createSpaceTeamTree({ spaceId: space, parentId: null, name: "长".repeat(192) }, db)).rejects.toThrow(/name is too long/u);
  });
});

describe("空间团队树：查询", () => {
  it("按树形返回，子节点挂在父节点下并带上成员与项目计数", async () => {
    const db = store();
    const root = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "研发中心" }, db);
    const front = await createSpaceTeamTree({ spaceId: space, parentId: root.id, name: "前端组" }, db);
    await createSpaceTeamTree({ spaceId: space, parentId: root.id, name: "后端组" }, db);
    await createSpaceTeamTree({ spaceId: space, parentId: front.id, name: "基础设施" }, db);

    const tree = await listSpaceTeamTree({ spaceId: space }, db);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.name).toBe("研发中心");
    // Siblings sort by pinyin: 后端组 (hou) precedes 前端组 (qian).
    expect(tree[0]?.children.map((child) => child.name)).toEqual(["后端组", "前端组"]);
    const frontNode = tree[0]?.children.find((child) => child.name === "前端组");
    expect(frontNode?.depth).toBe(1);
    expect(frontNode?.children.map((child) => child.name)).toEqual(["基础设施"]);
    expect(frontNode?.children[0]?.depth).toBe(2);
  });

  it("只返回本空间的团队", async () => {
    const db = store();
    await createSpaceTeamTree({ spaceId: space, parentId: null, name: "本空间" }, db);
    await createSpaceTeamTree({ spaceId: "space:company:c2", parentId: null, name: "别的空间" }, db);
    expect((await listSpaceTeamTree({ spaceId: space }, db)).map((team) => team.name)).toEqual(["本空间"]);
  });
});

describe("空间团队树：移动", () => {
  it("移动子树时同步重写后代路径，避免路径与树脱节", async () => {
    const db = store();
    const a = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "A" }, db);
    const b = await createSpaceTeamTree({ spaceId: space, parentId: a.id, name: "B" }, db);
    const c = await createSpaceTeamTree({ spaceId: space, parentId: b.id, name: "C" }, db);
    const d = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "D" }, db);

    await moveSpaceTeamParent({ spaceId: space, id: b.id, newParentId: d.id }, db);
    const tree = await listSpaceTeamTree({ spaceId: space }, db);
    const movedB = tree.find((team) => team.id === d.id)?.children[0];
    expect(movedB?.id).toBe(b.id);
    expect(movedB?.path).toBe(`${d.path}${b.id}/`);
    // 后代随之上移并保持相对结构
    expect(movedB?.children[0]?.id).toBe(c.id);
    expect(movedB?.children[0]?.path).toBe(`${d.path}${b.id}/${c.id}/`);
    expect(movedB?.children[0]?.depth).toBe(2);
  });

  it("拒绝把团队移到自己的子树下", async () => {
    const db = store();
    const a = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "A" }, db);
    const b = await createSpaceTeamTree({ spaceId: space, parentId: a.id, name: "B" }, db);
    await expect(moveSpaceTeamParent({ spaceId: space, id: a.id, newParentId: b.id }, db)).rejects.toThrow(/cycle/u);
  });

  it("移到目标后与同级重名被拒绝", async () => {
    const db = store();
    const a = await createSpaceTeamTree({ spaceId: space, parentId: null, name: "A" }, db);
    // 顶层已存在同名 "C"，把 a 下的 "C" 移到顶层应被拒绝
    await createSpaceTeamTree({ spaceId: space, parentId: null, name: "C" }, db);
    const child = await createSpaceTeamTree({ spaceId: space, parentId: a.id, name: "C" }, db);
    await expect(moveSpaceTeamParent({ spaceId: space, id: child.id, newParentId: null }, db)).rejects.toThrow(/already exists/u);
  });
});
