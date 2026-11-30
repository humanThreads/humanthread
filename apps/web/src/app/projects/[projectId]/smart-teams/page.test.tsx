import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import SmartTeamPage from "./page";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), permission: vi.fn(), project: vi.fn(), list: vi.fn(), get: vi.fn(), memberOptions: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: () => { throw Error("not found"); }, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/workbench/workbench-route-auth", () => ({ requireWorkbenchSession: mocks.auth }));
vi.mock("@/lib/orchestration/smart-team-project", () => ({ resolveSmartTeamPermission: mocks.permission, smartTeamProjectService: { list: mocks.list, get: mocks.get, memberOptions: mocks.memberOptions } }));
vi.mock("@humanthread/db", () => ({ prisma: { project: { findUnique: mocks.project } }, assertCanWriteProject: async () => ({}), smartTeamIdentityDigest: () => "owner-digest" }));
vi.mock("@/lib/orchestration/smart-team-dispatch", () => ({ listSmartTeamDispatchForm: async () => ({ teams: [], milestones: [] }) }));
vi.mock("@/lib/orchestration/smart-team-run-read", () => ({ readSmartTeamRun: async () => null }));
vi.mock("@/lib/orchestration/smart-team-runtime-commands", () => ({ resolveSmartTeamRunPolicy: async () => ({}) }));
vi.mock("@/lib/orchestration/smart-team-workbench", () => ({ readSmartTeamWorkbench: async () => ({ teams: [], runs: [], nextCursor: null }) }));
vi.mock("@/app/components/smart-teams/smart-team-dispatch", () => ({ SmartTeamDispatch: ({ draftOwnerKey }: {draftOwnerKey:string}) => <div>派发 {draftOwnerKey}</div> }));
vi.mock("@/lib/workbench/workbench-avatar", () => ({ getWorkbenchShellLoginProps: () => ({}) }));
vi.mock("@/lib/workbench/workbench-companies", () => ({ getWorkbenchCompanyFilters: async () => [] }));
vi.mock("@/lib/workbench/workbench-projects", () => ({ getWorkbenchProjects: async () => [] }));
vi.mock("@/app/components/workbench-shell", () => ({ WorkbenchShell: ({ children, actions }: {children: React.ReactNode; actions: React.ReactNode}) => <div>{actions}{children}</div> }));
vi.mock("@/app/components/smart-teams/smart-team-templates", () => ({ SmartTeamTemplates: ({ templates, mayManage }: {templates: unknown[]; mayManage: boolean}) => <div>模板{templates.length} {String(mayManage)}</div> }));
vi.mock("@/app/components/smart-teams/smart-team-designer", () => ({ SmartTeamDesigner: ({ initialView, options }: {initialView: string; options: unknown[]}) => <div>设计 {initialView} {options.length}</div> }));
const team = "f".repeat(32);
const ctx = (view?: string, id?: string) => ({ params: Promise.resolve({ projectId: "project-one" }), searchParams: Promise.resolve({ view, team: id }) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ session: { context: { userId: "u1" } }, cookieStore: { get: () => undefined } });
  mocks.permission.mockResolvedValue("manage");
  mocks.project.mockResolvedValue({ name: "HumanThread" });
  mocks.list.mockResolvedValue([]);
  mocks.get.mockResolvedValue({ id: team, revision: 1, publishedVersion: 0, definition: { name: "团队", roles: [], steps: [] } });
  mocks.memberOptions.mockResolvedValue([{ id: "member" }]);
});
describe("项目智能团队页面入口", () => {
  it("无项目权限先拒绝，不加载团队或成员", async () => {
    mocks.permission.mockResolvedValue(null);
    await expect(SmartTeamPage(ctx("members", team))).rejects.toThrow("not found");
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.memberOptions).not.toHaveBeenCalled();
  });
  it("展示团队空态和六个模板，保留工作台项目入口", async () => {
    expect(renderToStaticMarkup(await SmartTeamPage(ctx()))).toContain("当前项目没有智能团队");
    const markup = renderToStaticMarkup(await SmartTeamPage(ctx("templates")));
    expect(markup).toContain("模板12 true");
    expect(markup).toContain("返回项目");
  });
  it("在项目中加载派发台，未知流转不展示任何任务", async () => {
    expect(renderToStaticMarkup(await SmartTeamPage(ctx("dispatch")))).toContain("派发 owner-digest");
    await expect(SmartTeamPage(ctx("flow"))).rejects.toThrow("not found");
  });
  it("只加载当前项目设计；只读不加载敏感成员候选", async () => {
    mocks.permission.mockResolvedValue("read");
    expect(renderToStaticMarkup(await SmartTeamPage(ctx("designer", team)))).toContain("设计 designer 0");
    expect(mocks.get).toHaveBeenCalledWith({ projectId: "project-one", userId: "u1" }, team);
    expect(mocks.memberOptions).not.toHaveBeenCalled();
    await expect(SmartTeamPage(ctx("designer", "bogus"))).rejects.toThrow("not found");
    await expect(SmartTeamPage(ctx("members", team))).rejects.toThrow("not found");
  });
});
