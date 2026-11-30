// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSmartTeamTemplateDraft, listSmartTeamTemplates } from "@humanthread/orchestration-core";
import { SmartTeamTemplates } from "./smart-team-templates";

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
const templates = listSmartTeamTemplates().map((summary) => ({ summary, definition: createSmartTeamTemplateDraft(summary.id)! }));
const props = { projectId: "project-one", projectName: "HumanThread", teamCount: 2, mayManage: true, templates };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("行业团队模板界面", () => {
  it("从真实模板计算分类与卡片，按标题搜索并可清空", () => {
    render(<SmartTeamTemplates {...props} />);
    expect(screen.getAllByRole("article")).toHaveLength(12);
    fireEvent.click(screen.getByRole("button", { name: "研发 1" }));
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "SaaS 研发团队" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "全部 12" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索团队" }), { target: { value: "客户成功运营" } });
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "客户成功运营团队" })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索团队" }), { target: { value: "没有匹配" } });
    expect(screen.getByText("没有符合条件的团队模板")).toBeTruthy();
  });
  it("预览真实工序和依赖但不创建团队，只读角色不能创建", () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    render(<SmartTeamTemplates {...props} mayManage={false} />);
    const card = screen.getByRole("article", { name: "SaaS 研发团队" });
    expect((within(card).getByRole("button", { name: "使用模板" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "预览" }));
    const dialog = screen.getByRole("dialog", { name: "预览 SaaS 研发团队" });
    expect(within(dialog).getByText("测试集成")).toBeTruthy();
    expect(within(dialog).getByText(/前置：开发 C1、开发 C2/)).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("用模板只创建当前项目的团队草稿，成功进入设计器", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, result: { id: "f".repeat(32), revision: 1, publishedVersion: 0 } }));
    vi.stubGlobal("fetch", fetch);
    render(<SmartTeamTemplates {...props} />);
    fireEvent.click(within(screen.getByRole("article", { name: "SaaS 研发团队" })).getByRole("button", { name: "使用模板" }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith(`/projects/project-one/smart-teams?view=designer&team=${"f".repeat(32)}`));
    expect(fetch).toHaveBeenCalledWith("/api/projects/project-one/smart-teams", expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "create", templateId: "saas" }) }));
  });
  it("空白创建失败会显示错误并保留团队名称", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ok: false, error: "团队服务暂不可用" }, { status: 500 })));
    render(<SmartTeamTemplates {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "从空白创建" }));
    const dialog = screen.getByRole("dialog", { name: "新建团队草稿" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "团队名称" }), { target: { value: "试点团队" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建草稿" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("团队服务暂不可用");
    expect((within(dialog).getByRole("textbox", { name: "团队名称" }) as HTMLInputElement).value).toBe("试点团队");
    expect(nav.push).not.toHaveBeenCalled();
  });
});
