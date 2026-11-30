// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartTeamDispatch } from "./smart-team-dispatch";

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const props = {
  projectId: "project/one", projectName: "Gelsang 支付", initialTeamId: "team-ready", mayDispatch: true,
  teams: [
    { id: "team-ready", name: "研发团队", version: 3, ready: true, roleNames: ["开发", "评审"] },
    { id: "team-wait", name: "未就绪团队", version: 1, ready: false },
  ],
  milestones: [{ id: "m11", name: "2026 / 11月" }, { id: "m12", name: "2026 / 12月" }],
};
const valid = {
  teamId: "team-ready", milestoneId: "m11", title: "优化重试策略", objective: "降低支付失败率", scope: "增加失败重试\n\n补齐监控告警",
  acceptanceCriteria: "压测低于阈值\n审核已批准", priority: 3, budget: "680.15", dueAt: "2026-11-20",
};
const success = () => Response.json({ ok: true, result: { id: "run/retry", taskId: "task-retry" } });
const submit = () => screen.getByRole("button", { name: /派发给/ }) as HTMLButtonElement;
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const bodyFor = (fetch: ReturnType<typeof vi.fn>, index: number) => JSON.parse(fetch.mock.calls[index]?.[1].body);

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("智能团队派发台", () => {
  it("嵌入项目工作台时不重复主标题，确认操作独立于可滚动预览", () => {
    render(<SmartTeamDispatch {...props} embedded initialDraft={valid} />);
    const region = screen.getByRole("region", { name: "智能团队派发台" });
    expect(region.getAttribute("data-embedded")).toBe("true");
    expect(within(region).queryByRole("heading", { level: 1 })).toBeNull();
    const preview = within(region).getByRole("region", { name: "草案预览" });
    expect(preview.contains(submit())).toBe(false);
    expect(within(region).getByRole("group", { name: "确认派发" }).contains(submit())).toBe(true);
  });
  it("按真实选中版本展示门禁路径，不暗示自动生成草案", () => {
    render(<SmartTeamDispatch {...props} teams={[
      { ...props.teams[0]!, workflowPreview: [{ name: "已发布的测试门禁", kind: "gate" }] },
      { ...props.teams[1]!, workflowPreview: [{ name: "需人工调研", kind: "human" }] },
    ]} initialDraft={valid} />);
    expect(screen.getByRole("heading", { name: /确认草案后派发/ })).toBeTruthy();
    expect(screen.getByText("已发布的测试门禁")).toBeTruthy();
    change("承接团队", "team-wait");
    expect(screen.getByText("需人工调研")).toBeTruthy();
    expect(screen.queryByText("已发布的测试门禁")).toBeNull();
  });
  it("长工序只预览前四条，其余可展开，派发操作保留在确认区", () => {
    render(<SmartTeamDispatch {...props} teams={[
      { ...props.teams[0]!, workflowPreview: Array.from({ length: 12 }, (_, i) => ({ name: `工序 ${i + 1}`, kind: "agent" as const })) },
    ]} initialDraft={valid} />);
    expect(screen.getByText("工序 4", { exact: true })).toBeTruthy();
    expect(screen.queryByText("工序 12", { exact: true })).toBeNull();
    expect(submit().disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "展开全部 12 道工序" }));
    expect(screen.getByText("工序 12", { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起工序" }));
    expect(screen.queryByText("工序 12", { exact: true })).toBeNull();
  });
  it("确认视图可收起编辑框，保留草案并可返回编辑", () => {
    render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    fireEvent.click(screen.getByRole("button", { name: "收起编辑" }));
    expect(screen.queryByLabelText("任务范围（每行一项）")).toBeNull();
    expect(screen.getByRole("button", { name: "继续编辑" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "改一改" }));
    expect((screen.getByLabelText("任务范围（每行一项）") as HTMLTextAreaElement).value).toBe(valid.scope);
  });
  it("手填草案即时预览，并将同一项目、版本、验收、预算和日期派发到服务器", async () => {
    const fetch = vi.fn().mockResolvedValue(success());
    vi.stubGlobal("fetch", fetch);
    render(<SmartTeamDispatch {...props} />);
    expect(submit().disabled).toBe(true);
    change("任务标题", valid.title);
    change("任务目标", valid.objective);
    change("任务范围（每行一项）", valid.scope);
    change("验收标准（每行一项）", valid.acceptanceCriteria);
    change("里程碑", "m11");
    change("截止日期", valid.dueAt);
    change("优先级", "3");
    change("预算上限（元）", valid.budget);
    expect(within(screen.getByRole("region", { name: "确认草案" })).getByText("补齐监控告警")).toBeTruthy();
    fireEvent.click(submit());
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/projects/project%2Fone/smart-teams?view=flow&run=run%2Fretry"));
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/projects/project%2Fone/smart-team-runs", expect.objectContaining({ method: "POST" }));
    expect(bodyFor(fetch, 0)).toEqual({ commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      teamId: "team-ready", expectedTeamVersion: 3, milestoneId: "m11", title: valid.title, objective: valid.objective,
      scope: ["增加失败重试", "补齐监控告警"], acceptanceCriteria: ["压测低于阈值", "审核已批准"], priority: 3, budgetCents: 68015, dueAt: "2026-11-20" });
    expect(localStorage.length).toBe(0);
  });

  it("上次结果不明时跨刷新保留原请求，避免把草稿或团队新版作为重试发送", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("断网")).mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    const draft = render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toMatch(/结果未确认/);
    change("任务标题", "重试前又修改了草稿");
    draft.unmount();
    render(<SmartTeamDispatch {...props} teams={[{ ...props.teams[0]!, version: 4, ready: false }]} initialDraft={{ title: "不可覆盖真实草稿" }} />);
    expect((screen.getByLabelText("任务标题") as HTMLInputElement).value).toBe("重试前又修改了草稿");
    fireEvent.click(screen.getByRole("button", { name: "确认上次派发结果" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    expect(bodyFor(fetch, 1)).toEqual(bodyFor(fetch, 0));
    expect(bodyFor(fetch, 1).expectedTeamVersion).toBe(3);
    expect(bodyFor(fetch, 1).title).toBe(valid.title);
    expect(localStorage.length).toBe(1);
  });

  it("明确的服务端失败可展示和修改；未修改时用原 commandId，修改后创建新命令", async () => {
    const rejected = () => Response.json({ ok: false, code: "invalid_draft", error: "里程碑不可用，请修改" }, { status: 422 });
    const fetch = vi.fn().mockResolvedValueOnce(rejected()).mockResolvedValueOnce(rejected()).mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toContain("里程碑不可用，请修改");
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(submit());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(bodyFor(fetch, 1)).toEqual(bodyFor(fetch, 0));
    await screen.findByRole("alert");
    change("里程碑", "m12");
    fireEvent.click(submit());
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    expect(bodyFor(fetch, 2).milestoneId).toBe("m12");
    expect(bodyFor(fetch, 2).commandId).not.toBe(bodyFor(fetch, 0).commandId);
  });

  it("项目草稿隔离；夹具不会写空草稿或覆盖已有浏览器草稿", () => {
    const draft = render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    expect(localStorage.length).toBe(0);
    change("任务目标", "保存在本浏览器");
    draft.unmount();
    const restored = render(<SmartTeamDispatch {...props} initialDraft={{ objective: "夹具数据" }} />);
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("保存在本浏览器");
    restored.unmount();
    render(<SmartTeamDispatch {...props} projectId="another-project" />);
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("");
  });

  it("同一项目在共享浏览器中可以按用户隔离草稿", () => {
    const first = render(<SmartTeamDispatch {...props} draftOwnerKey="user-one" initialDraft={valid} />);
    change("任务目标", "用户一的草稿");
    first.rerender(<SmartTeamDispatch {...props} draftOwnerKey="user-two" />);
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("");
    change("任务目标", "用户二的草稿");
    first.rerender(<SmartTeamDispatch {...props} draftOwnerKey="user-one" />);
    expect((screen.getByLabelText("任务目标") as HTMLTextAreaElement).value).toBe("用户一的草稿");
  });

  it("响应丢失或不是可靠成功时不跳转，重试碰到过期登录也不改原请求；另起草案需确认风险", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, result: { id: "run-only" } }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "登录失效" }, { status: 401 }))
      .mockResolvedValueOnce(success());
    vi.stubGlobal("fetch", fetch);
    render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    fireEvent.click(submit());
    expect((await screen.findByRole("alert")).textContent).toContain("派发结果未确认");
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认上次派发结果" }));
    expect((await screen.findByRole("alert")).textContent).toContain("登录失效");
    expect(bodyFor(fetch, 1)).toEqual(bodyFor(fetch, 0));
    fireEvent.click(screen.getByRole("button", { name: "开始新草案" }));
    expect(screen.getByText("上次请求可能已经成功。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "仍然新建" }));
    expect((screen.getByLabelText("任务标题") as HTMLInputElement).value).toBe("");
    change("任务标题", "另一个明确任务");
    change("任务目标", valid.objective);
    change("任务范围（每行一项）", valid.scope);
    change("验收标准（每行一项）", valid.acceptanceCriteria);
    change("里程碑", "m11");
    fireEvent.click(submit());
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    expect(bodyFor(fetch, 2).commandId).not.toBe(bodyFor(fetch, 0).commandId);
    expect(bodyFor(fetch, 2)).not.toHaveProperty("budgetCents");
    expect(bodyFor(fetch, 2)).not.toHaveProperty("dueAt");
  });

  it("拒绝不能精确转换为人民币分的预算，不阻止零元预算", () => {
    render(<SmartTeamDispatch {...props} initialDraft={valid} />);
    change("预算上限（元）", "1.999");
    expect(submit().disabled).toBe(true);
    expect(screen.getByText(/最多两位小数。/)).toBeTruthy();
    change("预算上限（元）", "0");
    expect(submit().disabled).toBe(false);
  });

  it("未就绪或无权限都不会派发，未接入的语音和看板不提供假动作", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const view = render(<SmartTeamDispatch {...props} initialDraft={{ ...valid, teamId: "team-wait" }} />);
    expect(screen.getByText(/执行器未就绪/)).toBeTruthy();
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText("语音 · 未接入")).toBeTruthy();
    expect(screen.getByText("看板 · 未接入")).toBeTruthy();
    change("承接团队", "team-ready");
    expect(submit().disabled).toBe(false);
    view.rerender(<SmartTeamDispatch {...props} initialDraft={valid} mayDispatch={false} />);
    expect(submit().disabled).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});
