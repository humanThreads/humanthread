// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { TaskRelations } from "./task-relations";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("文档关联独立翻页按link id去重，失败保留首屏并可重试", async () => {
  const user = userEvent.setup(); const page = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
  const first = { id: "l1", createdAt: "2026-01-01T00:00:00Z", document: { id: "d1", title: "首屏文档", path: "一.md", version: 1 } };
  const second = { id: "l2", createdAt: "2026-01-02T00:00:00Z", document: { id: "d2", title: "后续文档", path: "二.md", version: 2 } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "权限失效" }), { status: 404 })).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [first, second], pageInfo: { ...page, hasMore: false, nextCursor: null } }))));
  render(<TaskRelations taskId="t" canEdit={false} childTasks={[]} outgoingDependencies={[]} incomingDependencies={[]} members={[]} documents={[first]} attachments={[]} collectionPages={{ documentLinks: page }} />);
  expect(screen.getByText("已加载 1 / 共 25 个文档")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "加载更多关联文档" }));
  expect(await screen.findByRole("alert")).toBeTruthy(); expect(screen.getByText("首屏文档")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "重试关联文档" }));
  expect(await screen.findByText("后续文档")).toBeTruthy(); expect(screen.getAllByText("首屏文档")).toHaveLength(1);
});
it.each(["other-task", "same-task-refresh", "unmount"])("文档解绑迟到在%s不刷新旧投影", async (mode) => {
  const user = userEvent.setup(); let finish!: (value: Response) => void;
  const fetcher = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })); vi.stubGlobal("fetch", fetcher);
  const page = { total: 21, limit: 20, hasMore: false, nextCursor: null };
  const base = { taskId: "t", canEdit: true, childTasks: [], outgoingDependencies: [], incomingDependencies: [], members: [], attachments: [], documents: [{ id: "l", document: { id: "d", title: "旧文档", path: "d.md", version: 1 } }], collectionPages: { documentLinks: page } };
  const { rerender, unmount } = render(<TaskRelations {...base} />);
  await user.click(screen.getByRole("button", { name: "解除旧文档关联" }));
  if (mode === "unmount") unmount(); else rerender(<TaskRelations {...base} taskId={mode === "other-task" ? "new" : "t"} documents={[]} />);
  await act(async () => finish(new Response(JSON.stringify({ ok: true }))));
  expect(fetcher).toHaveBeenCalledTimes(1); expect(screen.queryByText(/文档关联已解除/)).toBeNull();
});
it("解除文档关联刷新首屏和总数", async () => {
  const user = userEvent.setup(); const page = { total: 21, limit: 20, hasMore: false, nextCursor: null };
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "DELETE" ? { ok: true } : { ok: true, items: [], pageInfo: { ...page, total: 20 } })));
  vi.stubGlobal("fetch", fetcher);
  render(<TaskRelations taskId="t" canEdit childTasks={[]} outgoingDependencies={[]} incomingDependencies={[]} members={[]} documents={[{ id: "l", document: { id: "d", title: "待解绑文档", path: "d.md", version: 1 } }]} attachments={[]} collectionPages={{ documentLinks: page }} />);
  await user.click(screen.getByRole("button", { name: "解除待解绑文档关联" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).includes("/collections/documentLinks"))).toBe(true));
  expect(screen.getByText("已加载 0 / 共 20 个文档")).toBeTruthy();
});
it.each(["附件", "依赖"])("删除%s后刷新对应集合首屏", async (kind) => {
  const user = userEvent.setup(); const page = { total: 25, limit: 20, hasMore: false, nextCursor: null };
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "DELETE" ? { ok: true } : { ok: true, items: [], pageInfo: { ...page, total: 24 } })));
  vi.stubGlobal("fetch", fetcher);
  render(<TaskRelations taskId="t" canEdit childTasks={[]} outgoingDependencies={[]} incomingDependencies={[{ id: "dep", type: "blocks", predecessorTask: { id: "target", title: "前置任务", statusCategory: "todo" } }]} members={[]} documents={[]} attachments={[{ id: "a", originalName: "测试附件", mimeType: "text/plain", byteSize: 100, createdAt: new Date() }]} collectionPages={{ predecessorDependencies: page, successorDependencies: page, attachments: page }} />);
  await user.click(screen.getByRole("button", { name: kind === "附件" ? "删除测试附件" : "解除前置任务前置任务" }));
  await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).includes(kind === "附件" ? "/collections/attachments" : "/collections/successorDependencies"))).toBe(true));
});
it("附件翻页错误保留已加载项并可重试", async () => {
  const user = userEvent.setup(); const page = { total: 21, limit: 20, hasMore: true, nextCursor: "next" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: "访问已失效" }), { status: 404 })).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [{ id: "a2", originalName: "续页", mimeType: "text/plain", byteSize: 1, createdAt: new Date() }], pageInfo: { ...page, hasMore: false, nextCursor: null } }))));
  render(<TaskRelations taskId="t" canEdit={false} childTasks={[]} outgoingDependencies={[]} incomingDependencies={[]} members={[]} documents={[]} attachments={[{ id: "a", originalName: "首屏附件", mimeType: "text/plain", byteSize: 1, createdAt: new Date() }]} collectionPages={{ attachments: page }} />);
  await user.click(screen.getByRole("button", { name: "加载更多附件" }));
  expect(await screen.findByRole("alert")).toBeTruthy(); expect(screen.getByText("首屏附件")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "重试附件" }));
  expect(await screen.findByText("续页")).toBeTruthy();
});
it("双向依赖与附件分别翻页且展示总量", async () => {
  const user = userEvent.setup();
  const page = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify({ ok: true, items: url.includes("attachments") ? [{ id: "a", originalName: "后续附件", mimeType: "text/plain", byteSize: 100, createdAt: new Date() }] : url.includes("predecessorDependencies") ? [{ id: "d", type: "blocks", successorTask: { id: "target", title: "后续后置任务", statusCategory: "todo" } }] : [{ id: "e", type: "blocks", predecessorTask: { id: "target2", title: "后续前置任务", statusCategory: "todo" } }], pageInfo: { ...page, hasMore: false, nextCursor: null } }))));
  render(<TaskRelations taskId="t" canEdit={false} childTasks={[]} outgoingDependencies={[]} incomingDependencies={[]} members={[]} documents={[]} attachments={[]} collectionPages={{ predecessorDependencies: page, successorDependencies: page, attachments: page }} />);
  expect(screen.getByText("0 个子任务 · 50 个依赖")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "加载更多后向依赖" }));
  expect(await screen.findByText("后续后置任务")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "加载更多前向依赖" }));
  expect(await screen.findByText("后续前置任务")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "加载更多附件" }));
  expect(await screen.findByText("后续附件")).toBeTruthy();
});
it.each(["upload", "remove", "unlink"])("%s迟到响应不刷新新任务投影", async (operation) => {
  const user = userEvent.setup(); let finish!: (value: Response) => void;
  const fetcher = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })); vi.stubGlobal("fetch", fetcher);
  const page = { total: 25, limit: 20, hasMore: false, nextCursor: null };
  const base = { canEdit: true, childTasks: [], outgoingDependencies: [], incomingDependencies: [{ id: "d", type: "blocks", predecessorTask: { id: "p", title: "前置", statusCategory: "todo" } }], members: [], documents: [], attachments: [{ id: "a", originalName: "附件A", mimeType: "text/plain", byteSize: 1, createdAt: new Date() }], collectionPages: { predecessorDependencies: page, successorDependencies: page, attachments: page } };
  const { rerender } = render(<TaskRelations {...base} taskId="A" />);
  if (operation === "upload") await user.upload(screen.getByLabelText("上传任务附件"), new File(["x"], "x.txt", { type: "text/plain" }));
  else await user.click(screen.getByRole("button", { name: operation === "remove" ? "删除附件A" : "解除前置任务前置" }));
  rerender(<TaskRelations {...base} taskId="B" attachments={[]} />);
  await act(async () => finish(new Response(JSON.stringify({ ok: true, attachment: base.attachments[0] }))));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/已上传|已删除|已解除/)).toBeNull();
});
it("创建子任务POST迟到不刷新新任务集合", async () => {
  const user = userEvent.setup(); let finish!: (value: Response) => void;
  const fetcher = vi.fn(() => new Promise<Response>((done) => { finish = done; })); vi.stubGlobal("fetch", fetcher);
  const base = { canEdit: true, childTasks: [], outgoingDependencies: [], incomingDependencies: [], members: [], documents: [], attachments: [], childPage: { total: 1, limit: 20, hasMore: false, nextCursor: null } };
  const { rerender } = render(<TaskRelations {...base} taskId="A" />);
  await user.click(screen.getByRole("button", { name: "创建子任务" }));
  await user.type(screen.getByLabelText("子任务标题"), "A子任务");
  await user.click(screen.getAllByRole("button", { name: "创建子任务" }).find((button) => button.getAttribute("type") === "submit")!);
  rerender(<TaskRelations {...base} taskId="B" childTasks={[{ id: "B-child", title: "B的子任务", statusCategory: "todo" }]} />);
  await act(async () => { finish(new Response(JSON.stringify({ ok: true, result: { taskId: "A-child", shortId: "HT123" } }))); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("子任务 HT123 已创建")).toBeNull();
  expect(screen.getByText("B的子任务")).toBeTruthy();
});
it("子任务展示真实总数且可以翻页，不改变其他关联集合", async () => {
  const user = userEvent.setup();
  const pageInfo = { total: 25, limit: 20, hasMore: true, nextCursor: "next" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, items: [{ id: "child2", title: "后续子任务", statusCategory: "todo" }], pageInfo: { ...pageInfo, hasMore: false, nextCursor: null } }))));
  render(<TaskRelations taskId="t" canEdit={false} childTasks={[{ id: "child1", title: "首个子任务", statusCategory: "todo" }]} childPage={pageInfo} outgoingDependencies={[]} incomingDependencies={[]} members={[]} documents={[]} attachments={[]} />);
  expect(screen.getByText("25 个子任务 · 0 个依赖")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "加载更多子任务" }));
  expect(await screen.findByText("后续子任务")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "加载更多子任务" })).toBeNull();
});
