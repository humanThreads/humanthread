import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";

const readers = vi.hoisted(() => ({
  identity: vi.fn(), filters: vi.fn(), definitions: vi.fn(), runs: vi.fn(), summary: vi.fn(),
}));
vi.mock("../../lib/workbench/workbench-route-auth", () => ({ requireWorkbenchIdentity: readers.identity }));
vi.mock("../../lib/workbench/workbench-companies", () => ({ getWorkbenchCompanyFilters: readers.filters }));
vi.mock("../../lib/workbench/workbench-avatar", () => ({ getWorkbenchShellLoginProps: () => ({}) }));
vi.mock("../../lib/orchestration/loop-product-read-model", () => ({ listLoopDefinitionsForUser: readers.definitions }));
vi.mock("../../lib/orchestration/loop-run-list", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/orchestration/loop-run-list")>(),
  listLoopRunsForSpaces: readers.runs,
  summarizeLoopRunsForSpaces: readers.summary,
}));
vi.mock("../components/workbench-shell", () => ({ WorkbenchShell: () => null }));
vi.mock("../components/loops/loop-library", () => ({ LoopCreateButton: () => null }));
vi.mock("./loop-run-row", () => ({ LoopRunRow: () => null }));
import Page from "./page";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const runPage = { items: [], page: 1, pageSize: 20, total: 0, totalPages: 1 };
const summary = { running: 1, waiting: 2, succeeded: 3, failed: 1, total: 7 };
beforeEach(() => {
  vi.resetAllMocks();
  readers.identity.mockResolvedValue({ session: { context: { userId: "user", teamId: "team" } }, cookieStore: { get: () => ({ value: "space-a" }) } });
  readers.filters.mockResolvedValue([
    { key: "all", label: "全部" },
    { key: "space-a", label: "A", spaceId: "a" },
    { key: "space-b", label: "B", spaceId: "b" },
  ]);
  readers.definitions.mockResolvedValue([{ id: "task-loop", scope: "task" }]);
  readers.runs.mockResolvedValue(runPage);
  readers.summary.mockResolvedValue(summary);
});

it("定义未返回时已启动运行列表和汇总，且保留 URL 与可见空间合同", async () => {
  const definitions = deferred<Array<{ id: string; scope: string }>>();
  const runs = deferred<typeof runPage>();
  readers.definitions.mockReturnValue(definitions.promise);
  readers.runs.mockReturnValue(runs.promise);
  const page = Page({ searchParams: Promise.resolve({ space: "space-b", tab: "runs", runStatus: "failed", runQuery: "deploy", runPage: "3", scope: "task" }) });
  try {
    await setImmediate();
    expect(readers.identity).toHaveBeenCalledWith("/loops");
    expect(readers.definitions).toHaveBeenCalledWith({ userId: "user", spaceId: "b" });
    expect(readers.runs).toHaveBeenCalledWith({ spaceIds: ["b"], status: "failed", query: "deploy", page: 3 });
    expect(readers.summary).toHaveBeenCalledWith({ spaceIds: ["b"] });
  } finally {
    definitions.resolve([{ id: "task-loop", scope: "task" }]);
    runs.resolve(runPage);
    await page;
  }
});

it("默认项目回退可继续等待，但运行列表和汇总已经启动", async () => {
  const fallback = deferred<Array<{ id: string; scope: string }>>();
  readers.definitions.mockResolvedValueOnce([]).mockReturnValueOnce(fallback.promise);
  const page = Page({ searchParams: Promise.resolve({}) });
  try {
    await setImmediate();
    expect(readers.definitions).toHaveBeenCalledTimes(2);
    expect(readers.runs).toHaveBeenCalledWith({ spaceIds: ["a"], status: "all", query: "", page: 1 });
    expect(readers.summary).toHaveBeenCalledWith({ spaceIds: ["a"] });
  } finally {
    fallback.resolve([{ id: "project-loop", scope: "project" }]);
    await page;
  }
});

it("显式任务 scope 不回退，非法分页保持原默认值", async () => {
  readers.definitions.mockResolvedValue([]);
  await Page({ searchParams: Promise.resolve({ scope: "task", runPage: "invalid", runStatus: "invalid" }) });
  expect(readers.definitions).toHaveBeenCalledTimes(1);
  expect(readers.runs).toHaveBeenCalledWith({ spaceIds: ["a"], status: "all", query: "", page: 1 });
});

it("鉴权失败不启动空间或业务 reader", async () => {
  readers.identity.mockRejectedValue(new Error("unauthorized"));
  await expect(Page()).rejects.toThrow("unauthorized");
  expect(readers.filters).not.toHaveBeenCalled();
  expect(readers.definitions).not.toHaveBeenCalled();
  expect(readers.runs).not.toHaveBeenCalled();
  expect(readers.summary).not.toHaveBeenCalled();
});
