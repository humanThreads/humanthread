import { describe, expect, it } from "vitest";
import { parseTaskCollectionRequest, encodeTaskCollectionCursor } from "./task-detail-pagination";

describe("任务详情分页合同", () => {
  it("文档关联v2使用createdAt并拒绝v1与提醒排序键", () => {
    const cursor = encodeTaskCollectionCursor({ taskId: "t", spaceId: "s", collection: "documentLinks", createdAt: new Date("2026-01-01Z"), id: "link" });
    expect(parseTaskCollectionRequest("documentLinks", new URLSearchParams({ cursor })).cursor).toMatchObject({ version: 2, sortField: "createdAt", id: "link" });
    const raw = JSON.parse(Buffer.from(cursor, "base64url").toString());
    for (const bad of [{ ...raw, sortField: "remindAt" }, { version: 1, taskId: "t", spaceId: "s", collection: "documentLinks", includeArchived: false, createdAt: raw.sortValue, id: "link" }]) expect(() => parseTaskCollectionRequest("documentLinks", new URLSearchParams({ cursor: Buffer.from(JSON.stringify(bad)).toString("base64url") }))).toThrow();
  });
  it("四集合可解析，提醒v2游标只能使用remindAt排序键", () => {
    for (const collection of ["predecessorDependencies", "successorDependencies", "attachments", "reminders"]) expect(parseTaskCollectionRequest(collection, new URLSearchParams()).collection).toBe(collection);
    const cursor = encodeTaskCollectionCursor({ taskId: "t", spaceId: "s", collection: "reminders", remindAt: new Date("2026-01-02Z"), id: "r" });
    expect(parseTaskCollectionRequest("reminders", new URLSearchParams({ cursor })).cursor).toMatchObject({ version: 2, sortField: "remindAt", sortValue: "2026-01-02T00:00:00.000Z" });
    const invalid = Buffer.from(JSON.stringify({ version: 2, taskId: "t", spaceId: "s", collection: "reminders", includeArchived: false, sortField: "createdAt", sortValue: "2026-01-02T00:00:00.000Z", id: "r" })).toString("base64url");
    expect(() => parseTaskCollectionRequest("reminders", new URLSearchParams({ cursor: invalid }))).toThrow();
  });
  it("v1仅兼容原三集合并归一到createdAt排序键", () => {
    const legacy = { version: 1, taskId: "t", spaceId: "s", collection: "comments", includeArchived: false, createdAt: "2026-01-01T00:00:00.000Z", id: "c" };
    const cursor = Buffer.from(JSON.stringify(legacy)).toString("base64url");
    expect(parseTaskCollectionRequest("comments", new URLSearchParams({ cursor })).cursor).toMatchObject({ sortField: "createdAt", sortValue: legacy.createdAt });
    expect(() => parseTaskCollectionRequest("reminders", new URLSearchParams({ cursor: Buffer.from(JSON.stringify({ ...legacy, collection: "reminders" })).toString("base64url") }))).toThrow();
  });
  it("仅接受已批准集合与有界整数页大小", () => {
    expect(parseTaskCollectionRequest("comments", new URLSearchParams()).limit).toBe(20);
    for (const limit of ["0", "101", "1.5", "NaN", ""]) {
      expect(() => parseTaskCollectionRequest("comments", new URLSearchParams({ limit }))).toThrow();
    }
    expect(() => parseTaskCollectionRequest("documents", new URLSearchParams())).toThrow();
  });
  it("游标绑定任务、空间与集合并校验时间", () => {
    const cursor = encodeTaskCollectionCursor({ taskId: "t", spaceId: "s", collection: "comments", createdAt: new Date("2026-01-01Z"), id: "c" });
    expect(parseTaskCollectionRequest("comments", new URLSearchParams({ cursor })).cursor).toMatchObject({ taskId: "t", spaceId: "s", id: "c" });
    expect(() => parseTaskCollectionRequest("activities", new URLSearchParams({ cursor }))).toThrow();
    expect(() => parseTaskCollectionRequest("comments", new URLSearchParams({ cursor: "bad" }))).toThrow();
  });
});
