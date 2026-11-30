// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SmartTeamDraft, SmartTeamMemberOption } from "@humanthread/orchestration-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartTeamDesigner } from "./smart-team-designer";

const projectId = "project/中国";
const endpoint = `/api/projects/${encodeURIComponent(projectId)}/smart-teams`;
const team: SmartTeamDraft = {
  id: "team-1", revision: 4, publishedVersion: 2,
  definition: {
    name: "研发团队",
    roles: [
      { key: "owner", name: "负责人", kind: "human", memberIds: ["person-a"] },
      { key: "developer", name: "开发", kind: "agent", memberIds: [] },
    ],
    steps: [
      { key: "request", name: "确认需求", kind: "human", roleKey: "owner", dependsOn: [], inputs: [], outputs: ["brief"] },
      { key: "dev-c1", name: "开发 C1", kind: "agent", roleKey: "developer", dependsOn: ["request"], inputs: ["brief"], outputs: ["diff"] },
      { key: "acceptance", name: "验收", kind: "gate", roleKey: "owner", dependsOn: ["dev-c1"], inputs: ["diff"], outputs: [], finalAcceptance: true },
    ],
  },
};
const options: SmartTeamMemberOption[] = [
  { id: "person-a", kind: "human", name: "张明", ready: true },
  { id: "person-b", kind: "human", name: "顾琪", ready: true },
  { id: "agent-a", kind: "agent", name: "执行配置 A", ready: false },
  { id: "agent-b", kind: "agent", name: "执行配置 B", ready: true },
];

function reply(result: unknown, status = 200) {
  return new Response(JSON.stringify({ ok: status < 400, ...(status < 400 ? { result } : result as object) }), { status });
}

function stubFetch() {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function savedReply(_url: RequestInfo | URL, init?: RequestInit) {
  const data = JSON.parse(init?.body as string) as { definition: SmartTeamDraft["definition"]; expectedRevision: number };
  return Promise.resolve(reply({ ...team, definition: data.definition, revision: data.expectedRevision + 1 }));
}

const callBody = (mock: ReturnType<typeof stubFetch>, i: number) => JSON.parse(mock.mock.calls[i]?.[1]?.body as string);
const show = (initialView?: "designer" | "members", mayManage = true, candidates = options) => render(
  <SmartTeamDesigner projectId={projectId} projectName="中文项目" team={team} options={candidates} mayManage={mayManage} {...(initialView ? { initialView } : {})} />,
);

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("智能团队设计器与成员", () => {
  it("并行角色包含多个执行成员时，只选中一个工序不同时高亮两个成员", () => {
    const multiMemberTeam: SmartTeamDraft = { ...team, definition: { ...team.definition, roles: team.definition.roles.map((item) =>
      item.key === "developer" ? { ...item, memberIds: ["agent-a", "agent-b"] } : item) } };
    render(<SmartTeamDesigner projectId={projectId} projectName="中文项目" team={multiMemberTeam} options={options} mayManage />);
    click("工序：开发 C1");
    const members = ["开发 · 执行配置 A", "开发 · 执行配置 B"].map((name) => screen.getByRole("button", { name }));
    expect(members.map((member) => member.getAttribute("data-selected"))).toEqual(["false", "false"]);
  });
  it("展示真实工序；编辑名称、角色、依赖与证据并按服务端修订保存和发布", async () => {
    const fetchMock = stubFetch().mockImplementationOnce(savedReply).mockResolvedValueOnce(reply({ version: 3, sourceRevision: 5 }));
    show();
    expect(screen.getByText(/草稿 v4 · 2 类角色 · 3 道工序 · 1 道人工门禁/u)).not.toBeNull();
    click("编辑团队名称");
    change("团队名称", "交付团队");
    click("工序：开发 C1");
    click("编辑工序");
    change("工序名称", "实现交付");
    change("工序类型", "human");
    change("执行角色", "owner");
    fireEvent.click(within(screen.getByRole("group", { name: "前置依赖" })).getByLabelText("确认需求"));
    change("输入证据键", "brief, context");
    change("输出证据键", "diff\nreport");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发布团队版本" }).disabled).toBe(true);
    click("保存草稿");
    await screen.findByText(/草稿 v5/u);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(endpoint);
    expect(callBody(fetchMock, 0)).toMatchObject({ action: "save", teamId: team.id, expectedRevision: 4,
      definition: { name: "交付团队", steps: [expect.any(Object), { name: "实现交付", kind: "human", roleKey: "owner", dependsOn: [], inputs: ["brief", "context"], outputs: ["diff", "report"] }, expect.any(Object)] },
    });
    click("发布团队版本");
    expect(await screen.findByText("团队版本 v3 已发布")).not.toBeNull();
    expect(callBody(fetchMock, 1)).toEqual({ action: "publish", teamId: "team-1", expectedRevision: 5 });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "发布团队版本" }).disabled).toBe(true);
  });

  it("智能体角色可多选模型并按顺序表达优先级", async () => {
    const fetchMock = stubFetch().mockImplementation((url: RequestInfo | URL) => (
      String(url).endsWith("/models")
        ? Promise.resolve(reply({ models: ["deepseek-v4.1-flash", "gpt-5.2-codex"] }))
        : savedReply(url)
    ));
    show();
    click("开发角色");
    click("编辑角色");
    // 智能体角色应出现模型多选；人类角色不应出现。
    expect(screen.queryByRole("group", { name: "角色模型优先级" })).not.toBeNull();
    const group = within(screen.getByRole("group", { name: "角色模型优先级" }));
    // 候选按需加载：点击后从下拉选择，避免设计器首屏多打一次请求。
    fireEvent.click(group.getByRole("button", { name: "加载可用模型" }));
    await waitFor(() => expect(group.queryByLabelText("选择模型")).not.toBeNull());
    fireEvent.change(group.getByLabelText("选择模型"), { target: { value: "deepseek-v4.1-flash" } });
    fireEvent.click(group.getByRole("button", { name: "添加模型" }));
    fireEvent.change(group.getByLabelText("选择模型"), { target: { value: "gpt-5.2-codex" } });
    fireEvent.click(group.getByRole("button", { name: "添加模型" }));
    // 顺序即优先级：先选的排在前。
    expect(group.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringContaining("deepseek-v4.1-flash"),
      expect.stringContaining("gpt-5.2-codex"),
    ]);
    click("保存草稿");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => !String(url).endsWith("/models"))).toBe(true));
    const saveIndex = fetchMock.mock.calls.findIndex(([url]) => !String(url).endsWith("/models"));
    expect(callBody(fetchMock, saveIndex)).toMatchObject({
      action: "save",
      definition: { roles: expect.arrayContaining([
        expect.objectContaining({ key: "developer", modelRefs: ["deepseek-v4.1-flash", "gpt-5.2-codex"] }),
      ]) },
    });
  });

  it("校验前保存脏草稿，显示节点级问题和发布冲突但保留数据", async () => {
    const fetchMock = stubFetch().mockImplementationOnce(savedReply)
      .mockResolvedValueOnce(reply({ issues: [{ code: "missing_approver", stepKey: "acceptance" }] }))
      .mockResolvedValueOnce(reply({ code: "stale_revision", error: "团队已被更新，请重新加载后再试" }, 409));
    show();
    click("编辑团队名称");
    change("团队名称", "新名称");
    click("校验定义");
    expect(await screen.findByText(/验收.*绑定项目审批人/u)).not.toBeNull();
    expect(callBody(fetchMock, 0)).toMatchObject({ action: "save", expectedRevision: 4 });
    expect(callBody(fetchMock, 1)).toEqual({ action: "preview", teamId: "team-1" });
    click("发布团队版本");
    expect(await screen.findByText("团队已被更新，请重新加载后再试")).not.toBeNull();
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "团队名称" }).value).toBe("新名称");
  });

  it("空白团队可新增真实角色及工序", async () => {
    const fetchMock = stubFetch().mockImplementationOnce(savedReply);
    render(<SmartTeamDesigner projectId={projectId} team={{ ...team, definition: { name: "空白团队", roles: [], steps: [] } }} options={options} mayManage />);
    click("新增角色");
    change("角色名称", "审稿人");
    change("角色类型", "human");
    click("新增工序");
    change("工序名称", "人工评审");
    change("工序类型", "gate");
    const roleSelect = screen.getByLabelText<HTMLSelectElement>("执行角色");
    const roleKey = Array.from(roleSelect.options).find((o) => o.text === "审稿人")?.value;
    expect(roleKey).toBeTruthy();
    change("执行角色", roleKey!);
    fireEvent.click(screen.getByLabelText("最终人工验收"));
    change("输入证据键", "manual-report");
    click("保存草稿");
    await screen.findByText(/草稿 v5/u);
    expect(callBody(fetchMock, 0)).toMatchObject({ definition: { roles: [{ key: roleKey, name: "审稿人", kind: "human" }],
      steps: [{ name: "人工评审", kind: "gate", roleKey, finalAcceptance: true, inputs: ["manual-report"] }] } });
  });

  it("成员只来自服务器候选；未就绪执行配置仅能保存为草稿", async () => {
    const fetchMock = stubFetch().mockImplementationOnce(savedReply);
    show("members");
    expect(screen.getByRole("link", { name: "邀请新成员 → 项目成员设置" }).getAttribute("href")).toBe(`/projects/${encodeURIComponent(projectId)}/members`);
    expect(screen.getByText("中文项目")).not.toBeNull();
    expect(screen.queryByText(projectId)).toBeNull();
    const select = screen.getByLabelText<HTMLSelectElement>("执行配置");
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["", "agent-a", "agent-b"]);
    expect(screen.queryByRole("option", { name: "顾琪" })).toBeNull();
    change("执行配置", "agent-a");
    expect(screen.getByText(/执行器未配置或尚未就绪/u)).not.toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "添加可用成员" }).disabled).toBe(true);
    click("先保存草稿");
    await screen.findByText(/草稿 v5/u);
    expect(callBody(fetchMock, 0)).toMatchObject({ action: "save", definition: { roles: [expect.any(Object), { key: "developer", memberIds: ["agent-a"] }] } });
    click("＋ 添加成员 / 角色");
    expect(within(screen.getByRole("region", { name: "团队现有成员" })).getByText("执行配置 A")).not.toBeNull();
  });

  it("绑定已加入的项目人员；已有绑定排除出该角色候选", async () => {
    const fetchMock = stubFetch().mockImplementationOnce(savedReply);
    show("members");
    click("绑定项目成员");
    const select = screen.getByLabelText<HTMLSelectElement>("项目成员");
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["", "person-b"]);
    change("项目成员", "person-b");
    click("绑定成员");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callBody(fetchMock, 0)).toMatchObject({ action: "save", expectedRevision: 4,
      definition: { roles: [{ key: "owner", memberIds: ["person-a", "person-b"] }, expect.any(Object)] } });
    expect(await screen.findByText("成员绑定已保存")).not.toBeNull();
  });

  it("无项目管理权限时拒绝所有写操作；无候选时标明未配置", () => {
    const fetchMock = stubFetch();
    const viewer = show(undefined, false);
    expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑工序" })).toBeNull();
    expect(screen.queryByRole("button", { name: "＋ 添加成员 / 角色" })).toBeNull();
    expect(screen.getByText("只读")).not.toBeNull();
    viewer.unmount();
    show("members", true, []);
    expect(screen.getByText("暂无本项目的执行配置，请先在项目设置中创建执行配置。")).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("有执行配置但未就绪时，说明具体原因并给出修复入口，不只说未就绪", () => {
    const agent = { id: "a".repeat(32), name: "Gelsang Codex", kind: "agent" as const, ready: false };
    show("members", true, [agent]);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("执行器");
    expect(status.textContent).toContain("Worker");
    const fix = status.querySelector("a");
    expect(fix?.getAttribute("href")).toMatch(/\/projects\/.+\/settings$/);
    expect(fix?.textContent).toBe("检查执行器");
  });
});
