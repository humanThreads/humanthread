// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskCollaboration } from "./task-collaboration";
import { useState } from "react";

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("TaskCollaboration", () => {
  it("创建提醒刷新提醒和活动首屏且不加载评论", async () => {
    const user = userEvent.setup(); const page = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "POST" ? { ok: true, result: { version: 4 } } : { ok: true, items: [], pageInfo: { ...page, total: 26 } })));
    vi.stubGlobal("fetch", fetcher);
    render(<TaskCollaboration {...props} reminderPage={page} collections={{ comments: page, activities: page }} />);
    await user.type(screen.getByLabelText("提醒时间"), "2026-11-10T10:00");
    await user.click(screen.getByRole("button", { name: "创建提醒" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(fetcher.mock.calls.slice(1).map(([url]) => String(url))).toEqual(expect.arrayContaining([expect.stringContaining("/collections/reminders"), expect.stringContaining("/collections/activities")]));
    expect(screen.getByText(/共 26 个提醒/)).toBeTruthy();
  });
  it("提醒创建响应迟到不刷新新任务", async () => {
    const user = userEvent.setup(); let finish!: (value: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })); vi.stubGlobal("fetch", fetcher);
    const page = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    const { rerender } = render(<TaskCollaboration {...props} reminderPage={page} />);
    await user.type(screen.getByLabelText("提醒时间"), "2026-11-10T10:00");
    await user.click(screen.getByRole("button", { name: "创建提醒" }));
    rerender(<TaskCollaboration {...props} taskId="new-task" reminderPage={page} />);
    await act(async () => finish(new Response(JSON.stringify({ ok: true, result: { version: 9 } }))));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/提醒已创建/)).toBeNull();
  });
  it("提醒独立翻页并展示真实总数", async () => {
    const user = userEvent.setup(); const page = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    const reminder = { id: "r2", remindAt: "2026-11-10T00:00:00.000Z", channel: "in_app", status: "failed" };
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [reminder], pageInfo: { ...page, hasMore: false, nextCursor: null } })));
    render(<TaskCollaboration {...props} reminderPage={page} collections={{ comments: page, activities: page }} />);
    expect(screen.getByText("已加载 0 / 共 25 个提醒")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "加载更多提醒" }));
    expect(await screen.findByText(/failed/)).toBeTruthy();
  });
  it("父组件接收新版本不会取消评论成功后的集合刷新", async () => {
    const user = userEvent.setup(); const pageInfo = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    const collections = { comments: pageInfo, activities: pageInfo };
    function Parent() { const [version, setVersion] = useState(3); return <TaskCollaboration {...props} version={version} onVersionChange={setVersion} collections={collections} />; }
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { version: 4 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [], pageInfo: { ...pageInfo, total: 26 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [], pageInfo })));
    render(<Parent />);
    await user.type(screen.getByLabelText("评论内容"), "新评论"); await user.click(screen.getByRole("button", { name: "添加评论" }));
    await waitFor(() => expect(screen.getByText("已加载 0 / 共 26 条")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("评论已发表");
  });
  it("超过20条评论写后明确首屏刷新与后续页提示", async () => {
    const user = userEvent.setup();
    const comments = Array.from({ length: 20 }, (_, i) => ({ ...props.comments[0]!, id: `c${i}`, contentMarkdown: `历史${i}` }));
    const pageInfo = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { version: 4 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: comments, pageInfo: { ...pageInfo, total: 26 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [], pageInfo })));
    render(<TaskCollaboration {...props} comments={comments} collections={{ comments: pageInfo, activities: pageInfo }} />);
    await user.type(screen.getByLabelText("评论内容"), "新评论");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    await waitFor(() => expect(screen.getByText("已加载 20 / 共 26 条")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("新评论可能在后续页中");
    expect(screen.getByRole("button", { name: "加载更多评论" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("卸载后延迟POST不再发起集合读取", async () => {
    const user = userEvent.setup(); let finish!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((done) => { finish = done; }));
    const pageInfo = { total: 1, limit: 20, hasMore: false, nextCursor: null };
    const changed = vi.fn();
    const { unmount } = render(<TaskCollaboration {...props} onVersionChange={changed} collections={{ comments: pageInfo, activities: pageInfo }} />);
    await user.type(screen.getByLabelText("评论内容"), "即将离开");
    await user.click(screen.getByRole("button", { name: "添加评论" })); unmount();
    await act(async () => { finish(new Response(JSON.stringify({ ok: true, result: { version: 4 } }))); });
    expect(fetch).toHaveBeenCalledTimes(1); expect(changed).not.toHaveBeenCalled();
  });
  it.each(["other-task", "same-task-refresh"])("延迟评论POST在%s后不改新详情版本或触发旧任务刷新", async (mode) => {
    const user = userEvent.setup(); let finish!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((done) => { finish = done; }));
    const pageInfo = { total: 1, limit: 20, hasMore: false, nextCursor: null };
    const onVersionChange = vi.fn();
    const { rerender } = render(<TaskCollaboration {...props} collections={{ comments: pageInfo, activities: pageInfo }} onVersionChange={onVersionChange} />);
    await user.type(screen.getByLabelText("评论内容"), "A的评论");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    rerender(<TaskCollaboration {...props} taskId={mode === "other-task" ? "task_B" : props.taskId} version={9} comments={[{ ...props.comments[0]!, id: "B-comment", contentMarkdown: "B的首屏" }]} collections={{ comments: pageInfo, activities: pageInfo }} onVersionChange={onVersionChange} />);
    await act(async () => { finish(new Response(JSON.stringify({ ok: true, result: { version: 4 } }))); });
    expect(onVersionChange).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText("B的首屏")).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { version: 10 } })));
    await user.clear(screen.getByLabelText("评论内容"));
    await user.type(screen.getByLabelText("评论内容"), "B的评论");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]![1]?.body)).expectedVersion).toBe(9);
  });
  it("评论与活动可独立翻页并展示真实总数，写后重新读取首屏", async () => {
    const user = userEvent.setup();
    const pageInfo = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
    const next = { id: "comment_next", contentMarkdown: "第二页评论", createdAt: new Date(), updatedAt: new Date(), author: { id: "u", name: "同事", avatarUrl: null } };
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [next], pageInfo: { ...pageInfo, hasMore: false, nextCursor: null } })));
    render(<TaskCollaboration {...props} collections={{ comments: pageInfo, activities: pageInfo }} />);
    expect(screen.getAllByText("已加载 1 / 共 25 条")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "加载更多评论" }));
    expect(await screen.findByText("第二页评论")).toBeTruthy();
    expect(screen.getByRole("button", { name: "加载更多活动" })).toBeTruthy();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [next], pageInfo: { ...pageInfo, total: 26 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [], pageInfo: { ...pageInfo, total: 30 } })));
    await user.type(screen.getByLabelText("评论内容"), "新评论");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    await waitFor(() => expect(screen.getByText("已加载 1 / 共 26 条")).toBeTruthy());
    expect(vi.mocked(fetch).mock.calls[2]![0]).not.toContain("cursor=");
    expect(screen.getByRole("alert").textContent).toContain("评论已发表。列表已刷新至首屏");
    expect(screen.getByRole("alert").textContent).toContain("新评论可能在后续页中");
  });
  const props = {
    taskId: "task_1", version: 3, canComment: true, canEdit: true, canManageMembers: true, canChangeStatus: true,
    comments: [{ id: "comment_1", contentMarkdown: "**完成检查**", createdAt: new Date(), updatedAt: new Date(), author: { id: "user_1", name: "Owner", avatarUrl: null } }],
    activities: [{ id: "activity_1", type: "status_changed", actorType: "user", message: "进入进行中", payload: null, createdAt: new Date() }],
    members: [], availableMembers: [{ id: "user_2", name: "Reviewer" }], blocker: null,
    assignedLabels: [{ id: "label_1", name: "安全", color: "#cf222e" }], availableLabels: [{ id: "label_1", name: "安全", color: "#cf222e" }],
    reminders: [], onVersionChange: vi.fn(),
  };

  it("renders Markdown comments, folded activity, member, blocker, label and reminder controls", () => {
    render(<TaskCollaboration {...props} />);
    expect(screen.getByText("完成检查")).toBeTruthy();
    expect(screen.getByText("进入进行中")).toBeTruthy();
    expect(screen.getByLabelText("添加协作者")).toBeTruthy();
    expect(screen.getByRole("button", { name: "添加阻塞" })).toBeTruthy();
    expect(screen.getAllByText("安全").find((item) => item.tagName === "BUTTON")?.getAttribute("style")).toContain("rgb(207, 34, 46)");
    expect(screen.getByLabelText("提醒时间")).toBeTruthy();
  });

  it("adds a Markdown comment through the versioned API", async () => {
    const user = userEvent.setup();
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 201, headers: { "content-type": "application/json" } }));
    render(<TaskCollaboration {...props} />);
    await user.type(screen.getByLabelText("评论内容"), "请复核 **发布记录**");
    await user.click(screen.getByRole("button", { name: "添加评论" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/tasks/task_1/comments", expect.objectContaining({ method: "POST" })));
    expect(props.onVersionChange).toHaveBeenCalledWith(4);
  });

  it("keeps collaboration command IDs within the API limit for long internal task IDs", async () => {
    const user = userEvent.setup();
    const longTaskId = `task:space:company:${"company_".repeat(8)}:${"command_".repeat(8)}`;
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { version: 4 } }), { status: 201, headers: { "content-type": "application/json" } }));
    render(<TaskCollaboration {...props} taskId={longTaskId} />);

    await user.type(screen.getByLabelText("评论内容"), "请复核发布记录");
    await user.click(screen.getByRole("button", { name: "添加评论" }));

    const request = vi.mocked(fetch).mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body)) as { commandId: string };
    expect(body.commandId).toMatch(/^[a-f0-9]{32}$/);
  });
});
