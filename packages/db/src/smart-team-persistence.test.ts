import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { smartTeamPersistence, smartTeamIdentityDigest } from "./smart-team-persistence";

const teamId = "a".repeat(32);
const projectId = "project-one";
const definition = { name: "编辑团队", roles: [], steps: [] };
const updated = { ...definition, name: "新标题" };
const dbTeam = { id: teamId, draftRevision: 3, publishedVersion: 1, draft: definition };
const snapshot = { ok: true as const, version: 2, sourceRevision: 3, definition };

function setup() {
  const records = {
    findMany: vi.fn().mockResolvedValue([dbTeam]),
    findFirst: vi.fn().mockResolvedValue(dbTeam),
    create: vi.fn().mockImplementation(async (q) => ({ id: q.data.id, draftRevision: 1, publishedVersion: 0, draft: q.data.draft })),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
  const versions = { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) };
  const transaction = vi.fn(async (operation) => operation({ smartTeamDefinitionRecord: records, smartTeamVersionRecord: versions }));
  const db = { smartTeamDefinitionRecord: records, smartTeamVersionRecord: versions, $transaction: transaction } as unknown as PrismaClient;
  return { records, versions, transaction, store: smartTeamPersistence(db) };
}

describe("智能团队持久化", () => {
  it("按项目摘要读写，未知或无效团队直接返回，不查询跨项目数据", async () => {
    const { records, store } = setup();
    await expect(store.list(projectId)).resolves.toEqual([{ id: teamId, revision: 3, publishedVersion: 1, definition }]);
    await expect(store.find(projectId, "unknown")).resolves.toBeNull();
    expect(records.findFirst).not.toHaveBeenCalled();
    await store.find(projectId, teamId);
    const digest = smartTeamIdentityDigest("project", projectId);
    expect(digest).toMatch(/^[a-f0-9]{32}$/);
    expect(smartTeamIdentityDigest("human", projectId)).not.toBe(digest);
    expect(records.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { projectDigest: digest } }));
    expect(records.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: teamId, projectDigest: digest } }));
  });

  it("新团队采用 MD5 CHAR(32) 标识，草稿不会创建发布版本", async () => {
    const { records, store, versions } = setup();
    const a = await store.create(projectId, definition);
    const b = await store.create(projectId, definition);
    expect(a).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{32}$/), revision: 1, publishedVersion: 0 });
    expect(a.id).not.toBe(b.id);
    expect(records.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: { id: b.id,
      projectDigest: smartTeamIdentityDigest("project", projectId), draft: definition } }));
    expect(versions.create).not.toHaveBeenCalled();
  });

  it("保存按草稿修订号原子比较，不将并发保存误报为成功", async () => {
    const { records, store, transaction } = setup();
    records.findFirst.mockResolvedValueOnce({ ...dbTeam, draftRevision: 4, draft: updated });
    await expect(store.save(projectId, teamId, 3, updated)).resolves.toMatchObject({ revision: 4, definition: updated });
    expect(records.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: teamId, projectDigest: smartTeamIdentityDigest("project", projectId), draftRevision: 3 }, data: { draft: updated, draftRevision: { increment: 1 } } });
    expect(transaction).toHaveBeenCalledTimes(1);
    records.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(store.save(projectId, teamId, 3, updated)).resolves.toBeNull();
    expect(records.findFirst).toHaveBeenCalledTimes(1);
  });

  it("同事务冻结快照并检查上一个发布版本，冲突不写入版本", async () => {
    const { records, store, versions, transaction } = setup();
    await expect(store.publish(projectId, teamId, snapshot)).resolves.toBe(true);
    expect(records.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: teamId, projectDigest: smartTeamIdentityDigest("project", projectId), draftRevision: 3, publishedVersion: 1 }, data: { publishedVersion: 2 } });
    expect(versions.create).toHaveBeenCalledExactlyOnceWith({ data: { id: expect.stringMatching(/^[a-f0-9]{32}$/), definitionId: teamId, version: 2, sourceRevision: 3, snapshot: definition } });
    expect(transaction).toHaveBeenCalledTimes(1);
    records.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(store.publish(projectId, teamId, snapshot)).resolves.toBe(false);
    expect(versions.create).toHaveBeenCalledTimes(1);
  });

  it("只读取指定项目已发布的版本快照，空草稿不可派发", async () => {
    const { store, versions } = setup();
    versions.findFirst.mockResolvedValueOnce({ version: 1, sourceRevision: 2, snapshot: definition });
    await expect(store.getPublished(projectId, teamId, 1)).resolves.toEqual({ version: 1, sourceRevision: 2, definition });
    expect(versions.findFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { definitionId: teamId, version: 1, definition: { projectDigest: smartTeamIdentityDigest("project", projectId) } },
    }));
    await expect(store.getPublished(projectId, teamId, 0)).resolves.toBeNull();
    expect(versions.findFirst).toHaveBeenCalledTimes(1);
  });
});
