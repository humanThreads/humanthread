import { describe, expect, it, vi } from "vitest";
import { readTaskDocumentLinksPage } from "./task-document-links-reader";

describe("文档关联SQL分页reader", () => {
  const base = { userId: "u", spaceId: "s", taskId: "t", limit: 1 };
  const date = new Date("2026-01-01T00:00:00Z");
  const row = { id: "link_1", createdAt: date, documentId: "doc_1", title: "文档", path: "a.md", version: 2 };
  it("先验证完整性再读limit+1页，游标不污染总量查询", async () => {
    const $queryRaw = vi.fn().mockResolvedValueOnce([{ total: 5n, incompleteAncestors: 0n }]).mockResolvedValueOnce([row, { ...row, id: "link_2" }]);
    const result = await readTaskDocumentLinksPage({ ...base, tx: { $queryRaw }, cursor: { createdAt: date, id: "older" } });
    expect(result).toEqual({ items: [{ id: row.id, createdAt: date, document: { id: "doc_1", title: "文档", path: "a.md", version: 2 } }], total: 5, hasMore: true, nextPosition: { createdAt: date, id: "link_1" } });
    const [count] = $queryRaw.mock.calls[0]!; const [page] = $queryRaw.mock.calls[1]!;
    expect(count.values).not.toContain("older");
    expect(page.values).toContain("older");
    expect(page.values.at(-1)).toBe(2);
    expect(page.sql).toContain("ORDER BY createdAt ASC, id ASC");
    expect(page.sql).toContain(count.sql.slice(0, count.sql.indexOf("SELECT COUNT(*)")));
  });
  it("闭包截断立即失败且不返回部分数据", async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ total: 1n, incompleteAncestors: 1n }]);
    await expect(readTaskDocumentLinksPage({ ...base, tx: { $queryRaw } })).rejects.toMatchObject({ code: "document_ancestor_traversal_incomplete" });
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });
  it("参数非法不执行SQL，数据库错误原样传播", async () => {
    const $queryRaw = vi.fn();
    for (const limit of [0, 101, 1.5]) await expect(readTaskDocumentLinksPage({ ...base, limit, tx: { $queryRaw } })).rejects.toThrow();
    await expect(readTaskDocumentLinksPage({ ...base, cursor: { createdAt: new Date("invalid"), id: "x" }, tx: { $queryRaw } })).rejects.toThrow();
    expect($queryRaw).not.toHaveBeenCalled();
    const error = new Error("CTE engine failure"); $queryRaw.mockRejectedValue(error);
    await expect(readTaskDocumentLinksPage({ ...base, tx: { $queryRaw } })).rejects.toBe(error);
  });
});
