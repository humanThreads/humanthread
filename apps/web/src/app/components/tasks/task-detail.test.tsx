// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialTaskTab, TaskDetail } from "./task-detail";

vi.mock("./task-editor", () => ({ TaskEditor: ({ contentMarkdown }: { contentMarkdown: string }) => <div data-testid="task-editor" data-content-markdown={contentMarkdown}>正文编辑器</div> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

export const detailFixture = {
  task: {
    id: "task_1", shortId: "HT100001", title: "发布内部版本", contentMarkdown: "# 验收", version: 3,
    statusCategory: "in_progress", statusDefinition: { id: "status_1", name: "开发中", category: "in_progress", color: "#1f883d" },
    priority: 2, visibility: "project", startAt: null, dueAt: new Date("2026-07-25T09:00:00.000Z"), archivedAt: null,
    assigneeUserId: "user_1", assignee: { id: "user_1", name: "Owner", avatarUrl: null },
    createdById: "user_1", createdBy: { id: "user_1", name: "Owner", avatarUrl: null },
    acceptanceMode: "human", acceptanceReviewer: null, acceptanceReadiness: null, project: { id: "project_1", name: "HumanThread" },
    members: [], blockers: [], labelAssignments: [], childTasks: [], predecessorDependencies: [], successorDependencies: [],
    documentLinks: [], attachments: [], comments: [], activities: [], reminders: [], agentRuns: [], loopRuns: [],
  },
  capabilities: { read: true, comment: true, edit: true, changeStatus: true, manageMembers: true, manageVisibility: true, dispatchAgent: true, govern: true },
};

afterEach(cleanup);

describe("TaskDetail", () => {
  it("同任务新服务端投影后评论写入新版本，本地版本回传不取消刷新", async () => {
    const user = userEvent.setup();
    const page = { total: 21, limit: 20, hasMore: true, nextCursor: "next" };
    const initial = { ...detailFixture, collections: { comments: page, activities: page, childTasks: page, reminders: page, attachments: page, predecessorDependencies: page, successorDependencies: page } };
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "POST" ? { ok: true, result: { version: 10 } } : { ok: true, items: [], pageInfo: { ...page, total: 22 } })));
    vi.stubGlobal("fetch", fetcher);
    const base = { layout: "page" as const, queryString: "", members: [], projects: [], labels: [], agentProfiles: [] };
    const { rerender } = render(<TaskDetail {...base} detail={initial} />);
    await user.click(screen.getByRole("tab", { name: "协作" }));
    rerender(<TaskDetail {...base} detail={{ ...initial, task: { ...initial.task, version: 9, comments: [] }, collections: { ...initial.collections } }} />);
    await user.type(screen.getByLabelText("评论内容"), "新版本评论");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).expectedVersion).toBe(9);
    expect(await screen.findByText(/评论已发表/)).toBeTruthy();
    expect(fetcher.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2);
    vi.unstubAllGlobals();
  });
  it("详情头部使用子任务真实总数并将分页合同传给协作和关联", async () => {
    const pageInfo = { total: 51, limit: 20, hasMore: true, nextCursor: "next" };
    const user = userEvent.setup();
    render(<TaskDetail detail={{ ...detailFixture, collections: { comments: pageInfo, activities: pageInfo, childTasks: pageInfo, reminders: pageInfo, predecessorDependencies: pageInfo, successorDependencies: pageInfo, attachments: pageInfo, documentLinks: pageInfo }, includeArchived: true }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    expect(screen.getByText("子任务 51")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "协作" }));
    expect(screen.getByRole("button", { name: "加载更多评论" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "加载更多提醒" })).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: "关联" }));
    expect(screen.getByRole("button", { name: "加载更多子任务" })).toBeTruthy();
    for (const name of ["加载更多前向依赖", "加载更多后向依赖", "加载更多附件", "加载更多关联文档"]) expect(screen.getByRole("button", { name })).toBeTruthy();
  });
  it("shares primary fields, read-only content and independent content/activity scroll regions", async () => {
    const user = userEvent.setup();
    const { container } = render(<TaskDetail detail={detailFixture} layout="panel" queryString="relation=assigned&taskId=task_1" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    expect(screen.getByRole("heading", { name: "发布内部版本" })).toBeTruthy();
    expect(screen.getByText("HT100001")).toBeTruthy();
    expect(screen.getByLabelText("任务状态")).toBeTruthy();
    expect(screen.getByLabelText("任务负责人")).toBeTruthy();
    expect(screen.getByLabelText("任务优先级")).toBeTruthy();
    expect(screen.getByRole("button", { name: "编辑正文" })).toBeTruthy();
    expect(screen.queryByTestId("task-editor")).toBeNull();
    await user.click(screen.getByRole("button", { name: "编辑正文" }));
    expect(screen.getByTestId("task-editor")).toBeTruthy();
    expect(container.querySelector("[data-task-detail-scroll]")?.className).toContain("overflow-y-auto");
    expect(screen.getByRole("link", { name: "全屏打开" }).getAttribute("href")).toBe("/tasks/task_1");
    expect(screen.getByRole("link", { name: "关闭详情" }).getAttribute("href")).not.toContain("taskId");
  });

  it("uses the reviewed page structure with six labelled fields and no duplicate white detail surface", () => {
    const { container } = render(<TaskDetail detail={detailFixture} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    const article = container.querySelector(".dashboard-task-detail");
    expect(article?.className).not.toContain("bg-white");
    expect(container.querySelector(".dashboard-task-detail__page-body")).toBeTruthy();
    expect([...container.querySelectorAll(".dashboard-detail-field > small")].map((node) => node.textContent)).toEqual([
      "状态", "负责人", "优先级", "项目", "截止时间", "定时规则",
    ]);
    expect(container.querySelector(".dashboard-detail-meta")?.textContent).toContain("创建人");
    expect(container.querySelector(".dashboard-task-editor")).toBeNull();
  });

  it("uses the reviewed split, paired and stacked document structures on detail tabs", async () => {
    const user = userEvent.setup();
    const { container } = render(<TaskDetail detail={detailFixture} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    await user.click(screen.getByRole("tab", { name: "协作" }));
    expect(container.querySelector(".dashboard-detail-split > .dashboard-detail-main-column > .dashboard-detail-section--main")).toBeTruthy();
    expect(container.querySelector(".dashboard-detail-main-column")?.textContent).toContain("协作设置");
    expect(container.querySelector(".dashboard-detail-split > .dashboard-detail-side")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "关联" }));
    expect(container.querySelector(".dashboard-detail-grid--pair > .dashboard-detail-section--wide")).toBeTruthy();
  });

  it("does not expose the internal task ID when the detail has no shortId", () => {
    const { container } = render(<TaskDetail detail={{ ...detailFixture, task: { ...detailFixture.task, shortId: null } }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    expect(container.textContent).not.toContain("task_1");
  });

  it("normalizes null task content before passing it to the editor boundary", async () => {
    const user = userEvent.setup();
    render(<TaskDetail detail={{ ...detailFixture, task: { ...detailFixture.task, contentMarkdown: null } }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    await user.click(screen.getByRole("button", { name: "编辑正文" }));
    expect(screen.getByTestId("task-editor").getAttribute("data-content-markdown")).toBe("");
  });

  it("shows an explicit document association action in the task relations tab", async () => {
    const user = userEvent.setup();
    render(<TaskDetail detail={detailFixture} layout="panel" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    await user.click(screen.getByRole("tab", { name: "关联" }));
    expect(screen.getByRole("button", { name: "关联文档" })).toBeTruthy();
  });

  it("hides mutation controls from read-only viewers", () => {
    render(<TaskDetail detail={{ ...detailFixture, capabilities: { ...detailFixture.capabilities, edit: false, changeStatus: false, manageMembers: false, dispatchAgent: false } }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    expect(screen.queryByLabelText("任务状态")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加评论" })).toBeNull();
    expect(screen.queryByRole("button", { name: "交给 Agent" })).toBeNull();
  });

  it("freezes archived task fields and restores through the existing command API", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 200, headers: { "content-type": "application/json" } })));
    render(<TaskDetail detail={{
      ...detailFixture,
      task: { ...detailFixture.task, archivedAt: new Date("2026-08-01T09:00:00.000Z") },
      capabilities: { ...detailFixture.capabilities, edit: false, changeStatus: false, manageMembers: false, manageVisibility: false, dispatchAgent: false, govern: true },
    }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    expect(screen.getByText("已归档")).toBeTruthy();
    expect(screen.queryByLabelText("任务状态")).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑任务标题" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "恢复任务" }));
    expect(fetch).toHaveBeenCalledWith("/api/tasks/task_1/commands/restore", expect.objectContaining({ method: "POST" }));
    vi.unstubAllGlobals();
  });

  it("edits title and due date through versioned commands", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 200, headers: { "content-type": "application/json" } })));
    render(<TaskDetail detail={detailFixture} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    await user.click(screen.getByRole("button", { name: "编辑任务标题" }));
    await user.clear(screen.getByLabelText("任务标题"));
    await user.type(screen.getByLabelText("任务标题"), "发布候选版本");
    await user.click(screen.getByRole("button", { name: "保存任务标题" }));
    expect(fetch).toHaveBeenCalledWith("/api/tasks/task_1/commands/update_fields", expect.objectContaining({ method: "POST" }));
    vi.unstubAllGlobals();
  });

  it("keeps status command IDs within the API limit for long internal task IDs", async () => {
    const user = userEvent.setup();
    const longTaskId = `task:space:company:${"company_".repeat(8)}:${"command_".repeat(8)}`;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 200, headers: { "content-type": "application/json" } })));

    render(<TaskDetail detail={{ ...detailFixture, task: { ...detailFixture.task, id: longTaskId } }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);
    await user.selectOptions(screen.getByLabelText("任务状态"), "submit_for_review");

    const request = vi.mocked(fetch).mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body)) as { commandId: string };
    expect(body.commandId).toMatch(/^[a-f0-9]{32}$/);
    vi.unstubAllGlobals();
  });

  it("routes automated acceptance through the evidence gate in the collaboration tab", async () => {
    const user = userEvent.setup();
    render(<TaskDetail detail={{
      ...detailFixture,
      task: {
        ...detailFixture.task,
        statusCategory: "in_review",
        acceptanceMode: "automated",
        acceptanceReadiness: {
          ready: false,
          requiredChecks: ["delivery"],
          missingChecks: ["delivery"],
          blockingChecks: [],
          policyErrors: [],
          latestEvidence: [],
        },
      },
    }} layout="page" queryString="" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    expect(screen.queryByRole("region", { name: "自动验收" })).toBeNull();
    expect((screen.getByRole("option", { name: "通过验收" }) as HTMLOptionElement).disabled).toBe(true);
    await user.click(screen.getByRole("tab", { name: "协作" }));
    expect(screen.getByRole("region", { name: "自动验收" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "通过验收" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("retires the Loop tab and falls back to content for old Loop deep links", async () => {
    render(<TaskDetail detail={detailFixture} layout="page" queryString="section=Loop" members={[]} projects={[]} labels={[]} agentProfiles={[]} />);

    expect(screen.queryByRole("tab", { name: "Loop" })).toBeNull();
    expect(screen.getByRole("tab", { name: "正文" }).getAttribute("aria-selected")).toBe("true");
  });

  it("falls back to the content tab for an unknown section", () => {
    expect(initialTaskTab("section=unknown")).toBe("content");
    expect(initialTaskTab("section=Loop")).toBe("content");
    expect(initialTaskTab("section=正文")).toBe("content");
    expect(initialTaskTab("")).toBe("content");
  });
});
