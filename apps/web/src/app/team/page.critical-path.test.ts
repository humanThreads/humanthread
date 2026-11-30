import { setImmediate } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";

const readers = vi.hoisted(() => ({ identity: vi.fn(), filters: vi.fn(), overview: vi.fn(), members: vi.fn(), projects: vi.fn(), dashboard: vi.fn() }));
vi.mock("../../lib/workbench/workbench-route-auth", () => ({ requireWorkbenchIdentity: readers.identity }));
vi.mock("../../lib/workbench/workbench-companies", () => ({ getWorkbenchCompanyFilters: readers.filters }));
vi.mock("../../lib/workbench/workbench-avatar", () => ({ getWorkbenchShellLoginProps: () => ({}) }));
vi.mock("../../lib/workbench/workbench-overview", () => ({ getWorkbenchOverview: readers.overview }));
vi.mock("../../lib/workbench/workbench-dashboard", () => ({ getWorkbenchDashboardData: readers.dashboard }));
vi.mock("../../lib/workbench/workbench-projects", () => ({ getWorkbenchProjects: readers.projects }));
vi.mock("../../lib/workbench/workbench-project-members", () => ({ listSpaceProjectMembers: readers.members }));
vi.mock("../components/workbench-shell", () => ({ WorkbenchShell: () => null }));
vi.mock("../components/workbench-sections", () => ({ SelectedTaskContextPanel: () => null, formatWorkbenchDateTime: () => "" }));
const spaceTeams = vi.hoisted(() => ({ permission: vi.fn(), cards: vi.fn() }));
vi.mock("../../lib/orchestration/smart-team-space-project", () => ({
  resolveSpaceTeamPermission: spaceTeams.permission,
  smartTeamSpaceService: { cards: spaceTeams.cards },
}));
import Page from "./page";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  readers.identity.mockResolvedValue({ session: { context: { userId: "user", teamId: "team" } }, cookieStore: { get: () => ({ value: "company-a" }) } });
  readers.filters.mockResolvedValue([
    { key: "company-a", label: "A", companyId: "a", ownerType: "company", spaceId: "space-a" },
    { key: "company-b", label: "B", companyId: "b", ownerType: "company", spaceId: "space-b" },
  ]);
  readers.overview.mockResolvedValue({ members: [] });
  readers.members.mockResolvedValue([]);
  readers.projects.mockResolvedValue([]);
  spaceTeams.permission.mockResolvedValue("manage");
  spaceTeams.cards.mockResolvedValue([]);
});

it("overview 未返回时已启动同一 URL 空间的项目成员读取", async () => {
  const overview = deferred<{ members: [] }>();
  readers.overview.mockReturnValue(overview.promise);
  const page = Page({ searchParams: Promise.resolve({ space: "company-b", q: "Alice", scope: "idle", project: "project-b" }) });
  try {
    await setImmediate();
    expect(readers.identity).toHaveBeenCalledWith("/team");
    expect(readers.overview).toHaveBeenCalledWith({ teamId: "team", userId: "user", companyId: "b", ownerType: "company" });
    expect(readers.members).toHaveBeenCalledWith({ userId: "user", companyId: "b", ownerType: "company" });
    expect(readers.dashboard).not.toHaveBeenCalled();
  } finally {
    overview.resolve({ members: [] });
    await page;
  }
});

it("仍使用 cookie 空间，未选择任务时不盲读任务详情", async () => {
  await Page({ searchParams: Promise.resolve({ view: "members" }) });
  expect(readers.members).toHaveBeenCalledWith({ userId: "user", companyId: "a", ownerType: "company" });
  expect(readers.dashboard).not.toHaveBeenCalled();
});

it("鉴权失败不启动空间和业务读取", async () => {
  readers.identity.mockRejectedValue(new Error("unauthorized"));
  await expect(Page({})).rejects.toThrow("unauthorized");
  expect(readers.filters).not.toHaveBeenCalled();
  expect(readers.overview).not.toHaveBeenCalled();
  expect(readers.members).not.toHaveBeenCalled();
});

it("左侧团队默认加载当前空间的智能团队项目入口，不查询成员详情", async () => {
  await Page({});
  expect(readers.projects).toHaveBeenCalledWith({ userId: "user", companyId: "a", ownerType: "company" });
  expect(readers.overview).not.toHaveBeenCalled();
  expect(readers.members).not.toHaveBeenCalled();
  expect(spaceTeams.cards).toHaveBeenCalledWith("space-a", "user");
});
