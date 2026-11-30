import { describe, expect, it, vi } from "vitest";
import { readTaskDetailCollection, type TaskDetailCollectionDb } from "./task-detail-collections";
import { buildAccessibleTaskWhere } from "../../../../../packages/db/src/index";
import { encodeTaskCollectionCursor } from "./task-detail-pagination";

function database(rows: unknown[] = []) {
  const delegate = { findMany: vi.fn().mockResolvedValue(rows), count: vi.fn().mockResolvedValue(45) };
  const tx = { $queryRaw: vi.fn().mockResolvedValueOnce([{ total: 25n, incompleteAncestors: 0n }]).mockResolvedValue(rows), task: { ...delegate, findFirst: vi.fn().mockResolvedValue({ id: "t", spaceId: "s" }) }, taskComment: delegate, taskActivity: delegate, taskDependency: delegate, taskAttachment: delegate, taskReminder: delegate };
  const db = { ...tx, $transaction: vi.fn(async <T,>(read: (value: typeof tx) => Promise<T>) => read(tx)) as unknown as TaskDetailCollectionDb["$transaction"] };
  return { db, delegate, tx };
}

describe("任务详情集合读取", () => {
  it("文档关联在同一RR父授权后委托SQL服务并保留link位置", async () => {
    const createdAt = new Date("2026-01-01Z");
    const { db, tx, delegate } = database(Array.from({ length: 21 }, (_, i) => ({ id: `link${i}`, createdAt, documentId: `doc${i}`, title: "可读文档", path: "需求.md", version: 2 })));
    const page = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "documentLinks", includeArchived: true, db });
    expect(page.items).toHaveLength(20);
    expect(page.items[0]).toEqual({ id: "link0", createdAt, document: { id: "doc0", title: "可读文档", path: "需求.md", version: 2 } });
    expect(page.pageInfo).toMatchObject({ total: 25, hasMore: true });
    expect(tx.task.findFirst.mock.invocationCallOrder[0]).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[0]!);
    expect(delegate.findMany).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
    tx.$queryRaw.mockReset().mockResolvedValueOnce([{ total: 24n, incompleteAncestors: 0n }]).mockResolvedValueOnce([]);
    const next = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "documentLinks", includeArchived: true, cursor: page.pageInfo.nextCursor!, db });
    expect(next.pageInfo).toMatchObject({ total: 24, hasMore: false, nextCursor: null });
    expect(tx.$queryRaw.mock.calls[1]![0].values).toContain("link19");
  });
  it("文档父任务不可读不得执行SQL，遍历不完整不得伪装成功空页", async () => {
    const { db, tx } = database(); tx.task.findFirst.mockResolvedValue(null);
    await expect(readTaskDetailCollection({ userId: "u", taskId: "t", collection: "documentLinks", db })).rejects.toMatchObject({ code: "task_not_found" });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    tx.task.findFirst.mockResolvedValue({ id: "t", spaceId: "s" });
    tx.$queryRaw.mockReset().mockResolvedValue([{ total: 0n, incompleteAncestors: 1n }]);
    await expect(readTaskDetailCollection({ userId: "u", taskId: "t", collection: "documentLinks", db })).rejects.toMatchObject({ code: "document_ancestor_traversal_incomplete" });
  });
  it.each([["predecessorDependencies", "predecessorTaskId", "successorTask"], ["successorDependencies", "successorTaskId", "predecessorTask"]])("%s在分页与计数前筛选目标权限", async (collection, parentField, targetField) => {
    const { db, delegate } = database();
    await readTaskDetailCollection({ userId: "u", taskId: "t", collection: collection!, db });
    const args = delegate.findMany.mock.calls[0]![0];
    expect(args.where[parentField!]).toBe("t");
    expect(args.where[targetField!]).toEqual({ is: buildAccessibleTaskWhere({ userId: "u", spaceId: "s", includeArchived: true }) });
    expect(args.take).toBe(21);
    expect(args.select[targetField!]).toEqual({ select: { id: true, title: true, statusCategory: true } });
    expect(JSON.stringify(args.where[targetField!])).toContain("visibility");
    expect(JSON.stringify(args.where[targetField!])).toContain("s");
    expect(JSON.stringify(args.where[targetField!])).not.toContain('"archivedAt":null');
    expect(delegate.count.mock.calls[0]![0].where).toEqual(args.where);
  });
  it("附件排除软删并以数字输出BigInt大小", async () => {
    const { db, delegate } = database([{ id: "a", createdAt: new Date(), byteSize: 123n }]);
    const page = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "attachments", db });
    expect(page.items[0]?.byteSize).toBe(123);
    expect(() => JSON.stringify(page)).not.toThrow();
    expect(delegate.findMany.mock.calls[0]![0].where).toEqual({ taskId: "t", deletedAt: null });
  });
  it("提醒按remindAt续页而非createdAt，保留pending与failed计数", async () => {
    const { db, delegate } = database(Array.from({ length: 21 }, (_, i) => ({ id: `r${i}`, createdAt: new Date("2026-01-01Z"), remindAt: new Date("2026-02-02Z") })));
    const first = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "reminders", db });
    expect(delegate.findMany.mock.calls[0]![0]).toMatchObject({ where: { taskId: "t", status: { in: ["pending", "failed"] } }, orderBy: [{ remindAt: "asc" }, { id: "asc" }] });
    delegate.findMany.mockResolvedValue([]); delegate.count.mockResolvedValue(44);
    const second = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "reminders", cursor: first.pageInfo.nextCursor!, db });
    expect(delegate.findMany.mock.calls[1]![0].where.AND[1].OR[0]).toEqual({ remindAt: { gt: new Date("2026-02-02Z") } });
    expect(second.pageInfo.total).toBe(44);
  });
  it("归档父任务的下一页游标保留归档开关", async () => {
    const { db, delegate } = database(Array.from({ length: 21 }, (_, i) => ({ id: String(i), createdAt: new Date("2026-01-01Z") })));
    const first = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "comments", includeArchived: true, db });
    delegate.findMany.mockResolvedValue([]);
    await expect(readTaskDetailCollection({ userId: "u", taskId: "t", collection: "comments", includeArchived: true, cursor: first.pageInfo.nextCursor!, db })).resolves.toMatchObject({ pageInfo: { hasMore: false } });
  });
  it("只查页大小加一并提供全量总数与可继续游标", async () => {
    const { db, delegate } = database(Array.from({ length: 21 }, (_, i) => ({ id: `c${i}`, createdAt: new Date("2026-01-01Z") })));
    const result = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "comments", db });
    expect(result.items).toHaveLength(20);
    expect(result.pageInfo).toMatchObject({ total: 45, hasMore: true, limit: 20 });
    expect(result.pageInfo.nextCursor).toBeTruthy();
    expect(delegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 21, where: expect.objectContaining({ deletedAt: null }), orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
  });
  it("子任务可读条件在查询与计数前下推且不加载重型摘要", async () => {
    const { db, tx } = database();
    await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "childTasks", db });
    const args = tx.task.findMany.mock.calls[0]![0];
    expect(JSON.stringify(args.where)).toContain("parentTaskId");
    expect(JSON.stringify(args.where)).toContain("visibility");
    expect(args.select).toEqual({ id: true, title: true, statusCategory: true, createdAt: true });
    expect(tx.task.count.mock.calls[0]![0].where).toEqual(args.where);
  });
  it("无权父任务不查询集合", async () => {
    const { db, delegate, tx } = database();
    tx.task.findFirst.mockResolvedValue(null);
    await expect(readTaskDetailCollection({ userId: "u", taskId: "t", collection: "comments", db })).rejects.toMatchObject({ code: "task_not_found" });
    expect(delegate.findMany).not.toHaveBeenCalled();
  });
  it("游标跨任务或空间不可用，删除游标行不影响tuple续读", async () => {
    const { db, delegate } = database();
    const cursor = encodeTaskCollectionCursor({ taskId: "t", spaceId: "s", collection: "activities", id: "deleted", createdAt: new Date("2026-01-01Z") });
    await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "activities", cursor, db });
    const args = delegate.findMany.mock.calls[0]![0];
    expect(args.cursor).toBeUndefined();
    expect(JSON.stringify(args.where)).toContain('"lt":"deleted"');
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    await expect(readTaskDetailCollection({ userId: "u", taskId: "other", collection: "activities", cursor, db })).rejects.toThrow();
    await expect(readTaskDetailCollection({ userId: "u", taskId: "t", collection: "activities", cursor, includeArchived: true, db })).rejects.toThrow();
  });
  it("空集合和恰好一页没有下一页，归档参数仅用于父授权", async () => {
    for (const length of [0, 20]) {
      const { db, tx } = database(Array.from({ length }, (_, i) => ({ id: String(i), createdAt: new Date() })));
      const result = await readTaskDetailCollection({ userId: "u", taskId: "t", collection: "comments", includeArchived: true, db });
      expect(result.pageInfo).toMatchObject({ hasMore: false, nextCursor: null });
      expect(JSON.stringify(tx.task.findFirst.mock.calls[0]![0])).not.toContain('"archivedAt":null');
    }
  });
});
