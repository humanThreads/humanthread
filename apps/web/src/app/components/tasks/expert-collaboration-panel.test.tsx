// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExpertCollaborationView } from "../../../lib/orchestration/expert-collaboration-view";
import { ExpertCollaborationPanel } from "./expert-collaboration-panel";

const digest = (char: string) => char.repeat(32);
const view: ExpertCollaborationView = {
  task: { id: "task_1", projectId: "project_1", title: "首屏失败率", statusCategory: "in_progress", version: 7 },
  roomId: digest("a"),
  messages: [
    { id: digest("b"), roomId: digest("a"), sequence: 1, clientMessageId: "c1", authorUserId: "user_1", body: "先看漏斗", quotedMessageIds: [], mentionedUserIds: [], attachmentIds: [], linkedRoomIds: [], createdAt: "2026-11-22T08:00:00.000Z" },
  ],
  unreadCount: 2,
  requests: [
    { id: digest("c"), projectId: "project_1", taskId: "task_1", status: "running", capabilityId: digest("d"), capabilityName: "指标口径核验", capabilityVersionId: digest("e"), updatedAt: "2026-11-22T09:00:00.000Z", revision: 2, latestAttempt: { status: "active", leaseGeneration: 2, executionTarget: "local_gateway" } },
  ],
  artifacts: [{ id: digest("f"), projectId: "project_1", taskId: "task_1", name: "分析报告", version: "v1", source: "request" }],
  candidates: [
    { capabilityId: digest("d"), capabilityVersionId: digest("e"), name: "指标口径核验", ready: true },
    { capabilityId: digest("1"), capabilityVersionId: digest("2"), name: "实验设计", ready: false, reason: "executor_not_configured" },
  ],
  connections: { platform: "connected", gateway: "ready", worker: "ready" },
  blockers: [],
};

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("ExpertCollaborationPanel", () => {
  it("展示任务、连接、消息、请求、产物与候选，并只允许邀请就绪候选", async () => {
    const user = userEvent.setup();
    const onInvite = vi.fn();
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment onInvite={onInvite} />);
    expect(screen.getByRole("heading", { name: "专家协作" })).toBeTruthy();
    expect(screen.getByText("首屏失败率")).toBeTruthy();
    expect(screen.getByText("平台已连接")).toBeTruthy();
    expect(screen.getByText("网关就绪")).toBeTruthy();
    expect(screen.getByText("Worker 就绪")).toBeTruthy();
    expect(screen.getByText("先看漏斗")).toBeTruthy();
    expect(screen.getByText("2 条未读")).toBeTruthy();
    expect(screen.getAllByText("指标口径核验").length).toBeGreaterThan(0);
    expect(screen.getByText("分析报告 · v1")).toBeTruthy();
    const invite = screen.getByRole("button", { name: "邀请 指标口径核验" });
    expect(invite.hasAttribute("disabled")).toBe(false);
    await user.click(invite);
    expect(onInvite).toHaveBeenCalledWith(view.candidates[0]);
    expect(screen.getByRole("button", { name: "邀请 实验设计" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/executor_not_configured/)).toBeTruthy();
  });

  it("发送消息调用任务聊天接口并刷新视图", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { messageId: digest("9"), sequence: 2, duplicate: false } })));
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment onRefresh={onRefresh} />);
    await user.type(screen.getByLabelText("协作消息"), "再看埋点");
    await user.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/tasks/task_1/chat"), expect.objectContaining({ method: "POST" })));
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("消息已发送");
  });

  it("负责人可采纳请求并调用决定接口", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { status: "accepted" } })));
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment onRefresh={onRefresh} />);
    await user.click(screen.getByRole("button", { name: "采纳 指标口径核验" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/expert-requests/"), expect.objectContaining({ method: "POST" })));
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("专家请求已处理");
  });

  it("上传附件后发送消息会携带 attachmentIds", async () => {
    const user = userEvent.setup();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, attachment: { id: digest("a"), originalName: "报告.pdf" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { messageId: digest("9"), sequence: 2, duplicate: false } })));
    vi.mocked(fetch).mockImplementation(fetcher);
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment />);
    const input = screen.getByLabelText("上传附件") as HTMLInputElement;
    await user.upload(input, new File(["pdf"], "报告.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/attachments"), expect.objectContaining({ method: "POST" })));
    await screen.findByText(/待发送附件/);
    await user.type(screen.getByLabelText("协作消息"), "见附件");
    await user.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/chat"), expect.objectContaining({ body: expect.stringContaining("attachmentIds") })));
  });

  it("引用一条消息后发送会携带 quotedMessageIds", async () => {
    const user = userEvent.setup();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { messageId: digest("9"), sequence: 2, duplicate: false } })));
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment />);
    await user.click(screen.getByRole("button", { name: "引用消息 1" }));
    await user.type(screen.getByLabelText("协作消息"), "补充引用");
    await user.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/chat"), expect.objectContaining({ body: expect.stringContaining("quotedMessageIds") })));
  });

  it("负责人可从协作面板送验收并推进版本", async () => {
    const user = userEvent.setup();
    const onVersionChange = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { version: 8 } })));
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment taskVersion={7} onVersionChange={onVersionChange} />);
    await user.click(screen.getByRole("button", { name: "送验收" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/commands/submit_for_review"), expect.objectContaining({ method: "POST" })));
    expect(onVersionChange).toHaveBeenCalledWith(8);
    expect(screen.getByRole("alert").textContent).toContain("已送验收");
  });

  it("可从单条消息直接邀请就绪专家", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { requestId: digest("7"), attemptId: digest("8") } })));
    render(<ExpertCollaborationPanel view={view} taskId="task_1" canComment onRefresh={onRefresh} />);
    await user.selectOptions(screen.getByLabelText("从此消息邀请专家"), digest("e"));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/expert-invitations"), expect.objectContaining({ method: "POST" })));
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("已从消息发起专家邀请");
  });

  it("无评论权限隐藏输入框，平台阻断项可见", () => {
    render(<ExpertCollaborationPanel view={{ ...view, connections: { platform: "offline", gateway: "not_configured", worker: "missing" }, blockers: ["platform_offline", "worker_missing"] }} taskId="task_1" canComment={false} />);
    expect(screen.queryByLabelText("协作消息")).toBeNull();
    expect(screen.getByText("平台未连接")).toBeTruthy();
    expect(screen.getByText("Worker 未就绪")).toBeTruthy();
  });
});
