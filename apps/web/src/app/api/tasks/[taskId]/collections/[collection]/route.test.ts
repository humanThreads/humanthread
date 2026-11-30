import { describe, expect, it, vi } from "vitest";
import { GET } from "./route";
import { readTaskDetailCollection } from "@/lib/tasks/task-detail-collections";
vi.mock("@/lib/tasks/task-detail-collections", () => ({ readTaskDetailCollection: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "u" }) }));
const context = { params: Promise.resolve({ taskId: "t", collection: "comments" }) };
describe("任务详情集合GET", () => {
  it.each(["predecessorDependencies", "successorDependencies", "attachments", "reminders", "documentLinks"] as const)("显式允许%s并拒绝错排序字段", async (collection) => {
    vi.mocked(readTaskDetailCollection).mockResolvedValue({ collection, items: [], pageInfo: { total: 2, limit: 20, hasMore: false, nextCursor: null } });
    const ctx = { params: Promise.resolve({ taskId: "t", collection }) };
    expect((await GET(new Request("http://localhost/api"), ctx)).status).toBe(200);
    const cursor = Buffer.from(JSON.stringify({ version: 2, taskId: "t", spaceId: "s", collection, includeArchived: false, id: "r", sortField: collection === "reminders" ? "createdAt" : "remindAt", sortValue: "2026-01-01T00:00:00.000Z" })).toString("base64url");
    expect((await GET(new Request(`http://localhost/api?cursor=${cursor}`), ctx)).status).toBe(400);
  });
  it("校验参数并透传显式归档开关", async () => {
    vi.mocked(readTaskDetailCollection).mockResolvedValue({ collection: "comments", items: [], pageInfo: { total: 0, limit: 10, hasMore: false, nextCursor: null } });
    const response = await GET(new Request("http://localhost/api/tasks/t/collections/comments?limit=10&includeArchived=true"), context);
    expect(response.status).toBe(200);
    expect(readTaskDetailCollection).toHaveBeenCalledWith(expect.objectContaining({ userId: "u", taskId: "t", collection: "comments", limit: 10, includeArchived: true }));
    expect((await response.json()).pageInfo.total).toBe(0);
  });
  it("拒绝非法集合与页大小", async () => {
    expect((await GET(new Request("http://localhost/api?limit=1.5"), context)).status).toBe(400);
    expect((await GET(new Request("http://localhost/api"), { params: Promise.resolve({ taskId: "t", collection: "documents" }) })).status).toBe(400);
  });
  it("父任务不可读返回404", async () => {
    vi.mocked(readTaskDetailCollection).mockRejectedValue(Object.assign(new Error("missing"), { code: "task_not_found" }));
    expect((await GET(new Request("http://localhost/api"), context)).status).toBe(404);
  });
});

import { getDatabaseRoute as routeContext } from "@humanthread/db";
import { resolveWorkbenchApiActor as contextActor } from "@/lib/workbench/workbench-api-session";

it("GET使用固定模板覆盖异步鉴权且错误响应后恢复上下文", async () => {
  const seen: string[] = [];
  vi.mocked(contextActor).mockImplementationOnce(async () => {
    seen.push(routeContext()); await Promise.resolve(); seen.push(routeContext());
    throw new Error("Workbench API authentication required");
  });
  const response = await GET(new Request("http://localhost/api/private-id?token=redacted"), { params: Promise.resolve({ taskId: "secret-task", collection: "comments" }) });
  expect(response).toBeInstanceOf(Response);
  expect(response.status).toBe(401);
  expect(seen).toEqual(["GET /api/tasks/[taskId]/collections/[collection]", "GET /api/tasks/[taskId]/collections/[collection]"]);
  expect(routeContext()).toBe("background");
});
