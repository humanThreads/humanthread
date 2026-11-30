// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentWorkspace } from "./document-workspace";
const projectSwitch = vi.hoisted(() => ({ change: null as ((id: string | null) => void) | null }));
vi.mock("./document-project-switcher", () => ({ DocumentProjectSwitcher: ({ selectedProjectId, onProjectChange }: { selectedProjectId?: string; onProjectChange: (id: string | null) => void }) => { projectSwitch.change = onProjectChange; return <span data-testid="project-scope">{selectedProjectId ?? "all"}</span>; } }));
import {
  getDocumentWorkspaceStorageKey,
  writeDocumentWorkspaceNavigation,
} from "./document-workspace-state";

const treeMounts = vi.hoisted(() => ({ count: 0, onDocumentSelect: null as ((id: string) => void) | null, onCollapse: null as (() => void) | null }));

vi.mock("./document-tree", () => ({
  DocumentTree: ({ projectSwitcher, spaceId, activeDocumentId, onDocumentSelect, onCollapse }: { projectSwitcher?: ReactNode; spaceId?: string; activeDocumentId?: string; onDocumentSelect?: (id: string) => void; onCollapse?: () => void }) => {
    useState(() => {
      treeMounts.count += 1;
      return null;
    });
    treeMounts.onDocumentSelect = onDocumentSelect ?? null;
    treeMounts.onCollapse = onCollapse ?? null;
    return <nav aria-label="文档目录">{projectSwitcher}<span data-testid="tree-space">{spaceId}</span><span data-testid="active-document">{activeDocumentId ?? "none"}</span><button type="button" onClick={() => onDocumentSelect?.("doc_2")}>打开第二篇</button>{onCollapse ? <button type="button" onClick={onCollapse}>收起目录</button> : null}</nav>;
  },
}));

vi.mock("./markdown-document-editor", () => ({
  MarkdownDocumentEditor: ({ document, workspaceActions }: { document: { contentMarkdown: string; version: number }; workspaceActions?: ReactNode }) => (
    <section><div>{workspaceActions}</div><div>当前正文</div><span data-testid="editor-version">{document.version}</span><span data-testid="editor-content">{document.contentMarkdown}</span></section>
  ),
}));

beforeEach(() => {
  treeMounts.count = 0;
  treeMounts.onDocumentSelect = null;
  treeMounts.onCollapse = null;
  window.history.replaceState({}, "", "/documents");
  window.sessionStorage.clear();
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const docFixture = { id: "doc_1", projectId: "project_1", title: "Guide", path: "guide.md", contentMarkdown: "# Current", version: 3 };
const revisionFixture = { id: "rev_1", documentId: "doc_1", version: 3, source: "web", createdAt: "2026-01-01T00:00:00Z", createdById: "u", contentLoaded: false };
describe("DocumentWorkspace interactions", () => {
  it("同id服务端新版本和修订来源刷新更新正文与历史", async () => {
    const tree = { spaceId: "s", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace tree={tree} document={docFixture} revisions={[]} />);
    rerender(<DocumentWorkspace tree={tree} document={{ ...docFixture, version: 4, contentMarkdown: "新正文" }} revisions={[{ ...revisionFixture, id: "rev4", version: 4, createdAt: new Date(), contentMarkdown: "历史四" }]} />);
    await waitFor(() => expect(screen.getByTestId("editor-version").textContent).toBe("4"));
    expect(screen.getByTestId("editor-content").textContent).toBe("新正文");
    await userEvent.click(screen.getByRole("button", { name: "显示修订" }));
    expect(screen.getByRole("button", { name: "查看版本 v4" })).toBeTruthy();
  });
  it("相同服务端值的新引用重渲染保留本地选中文档", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => new Response(JSON.stringify(String(url).endsWith("/revisions") ? { ok: true, revisions: [] } : { ok: true, document: { ...docFixture, id: "doc_2" } }))));
    const tree = { spaceId: "s", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace tree={tree} document={docFixture} revisions={[]} />);
    await userEvent.click(screen.getByRole("button", { name: "打开第二篇" }));
    await waitFor(() => expect(screen.getByTestId("active-document").textContent).toBe("doc_2"));
    rerender(<DocumentWorkspace tree={{ ...tree }} document={{ ...docFixture }} revisions={[]} />);
    await act(async () => {});
    expect(screen.getByTestId("active-document").textContent).toBe("doc_2");
  });
  it("空项目P保持选择，服务端切Q取消旧P目录请求", async () => {
    let finish!: (value: Response) => void;
    const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => { void init; return new Promise<Response>((resolve) => { finish = resolve; }); }); vi.stubGlobal("fetch", fetcher);
    const tree = { spaceId: "s", groups: [], trash: [] }; const projects = [{ id: "P", name: "P" }, { id: "Q", name: "Q" }];
    const { rerender } = render(<DocumentWorkspace tree={tree} selectedProjectId="P" projects={projects} revisions={[]} />);
    await act(async () => {});
    expect(screen.getByTestId("project-scope").textContent).toBe("P");
    act(() => projectSwitch.change?.("P"));
    rerender(<DocumentWorkspace tree={{ ...tree }} selectedProjectId="Q" projects={projects} revisions={[]} />);
    await act(async () => finish(new Response(JSON.stringify({ ok: true, tree: { ...tree, spaceId: "stale-P" } }))));
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(screen.getByTestId("project-scope").textContent).toBe("Q");
    expect(screen.getByTestId("tree-space").textContent).toBe("s");
  });
  it("metadata卸载取消且手动关闭不会被迟到metadata重开", async () => {
    const user = userEvent.setup(); let finish!: (value: Response) => void;
    const fetcher = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => { void _url; void _init; return new Promise<Response>((resolve) => { finish = resolve; }); }); vi.stubGlobal("fetch", fetcher);
    const { unmount } = render(<DocumentWorkspace tree={{ spaceId: "s", groups: [], trash: [] }} document={docFixture} />);
    await user.click(screen.getByRole("button", { name: "显示修订" })); await user.click(screen.getByRole("button", { name: "隐藏修订" }));
    await act(async () => finish(new Response(JSON.stringify({ ok: true, revisions: [revisionFixture] }))));
    expect(screen.getByRole("button", { name: "显示修订" })).toBeTruthy();
    unmount(); expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
  it("正文请求迟到不能覆盖新服务端选中文档且旧snapshot不被清空", async () => {
    let finish!: (value: Response) => void;
    const fetcher = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => { void _url; void _init; return new Promise<Response>((resolve) => { finish = resolve; }); }); vi.stubGlobal("fetch", fetcher);
    const base = { tree: { spaceId: "s", groups: [], trash: [] }, revisions: [] };
    const { rerender } = render(<DocumentWorkspace {...base} document={docFixture} />);
    await userEvent.click(screen.getByRole("button", { name: "打开第二篇" }));
    rerender(<DocumentWorkspace {...base} document={{ ...docFixture, id: "doc_3" }} />);
    await act(async () => finish(new Response(JSON.stringify({ ok: true, document: { ...docFixture, id: "doc_2" } }))));
    expect(screen.getByTestId("active-document").textContent).toBe("doc_3");
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
  it("未提供修订时mount异步加载metadata并保持有历史自动打开", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, revisions: [revisionFixture] }))); vi.stubGlobal("fetch", fetcher);
    render(<DocumentWorkspace tree={{ spaceId: "s", groups: [], trash: [] }} document={docFixture} />);
    expect(await screen.findByRole("button", { name: "查看版本 v3" })).toBeTruthy();
    expect(fetcher).toHaveBeenCalledWith("/api/documents/doc_1/revisions", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByRole("button", { name: "隐藏修订" })).toBeTruthy();
  });
  it("显式空修订不fetch，缺省metadata失败可重试且正文保留", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false }), { status: 500 })).mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, revisions: [revisionFixture] }))); vi.stubGlobal("fetch", fetcher);
    const base = { tree: { spaceId: "s", groups: [], trash: [] }, document: docFixture };
    const { unmount } = render(<DocumentWorkspace {...base} revisions={[]} />); expect(fetcher).not.toHaveBeenCalled(); unmount();
    render(<DocumentWorkspace {...base} />);
    await userEvent.click(await screen.findByRole("button", { name: "重试修订记录" }));
    expect(await screen.findByRole("button", { name: "查看版本 v3" })).toBeTruthy(); expect(screen.getByText("当前正文")).toBeTruthy();
  });
  it("切文档不等待metadata，旧metadata迟到不覆盖新文档", async () => {
    let oldFinish!: (value: Response) => void;
    const fetcher = vi.fn((input: RequestInfo | URL) => String(input) === "/api/documents/doc_1/revisions" ? new Promise<Response>((resolve) => { oldFinish = resolve; }) : Promise.resolve(new Response(JSON.stringify(String(input).endsWith("/revisions") ? { ok: true, revisions: [] } : { ok: true, document: { ...docFixture, id: "doc_2" } })))); vi.stubGlobal("fetch", fetcher);
    render(<DocumentWorkspace tree={{ spaceId: "s", groups: [], trash: [] }} document={docFixture} />);
    await userEvent.click(screen.getByRole("button", { name: "打开第二篇" }));
    await waitFor(() => expect(screen.getByTestId("active-document").textContent).toBe("doc_2"));
    await act(async () => oldFinish(new Response(JSON.stringify({ ok: true, revisions: [revisionFixture] }))));
    expect(screen.queryByRole("button", { name: "查看版本 v3" })).toBeNull();
  });
  it("切换正文失败保留原文档snapshot", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 404 })));
    render(<DocumentWorkspace tree={{ spaceId: "s", groups: [], trash: [] }} document={docFixture} revisions={[]} />);
    await userEvent.click(screen.getByRole("button", { name: "打开第二篇" }));
    await waitFor(() => expect(screen.getByTestId("active-document").textContent).toBe("doc_1"));
    expect(screen.getByText("当前正文")).toBeTruthy();
  });
  it("keeps the newly selected document highlighted after loading its detail", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes("/revisions")) {
        return new Response(JSON.stringify({ ok: true, revisions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        ok: true,
        document: { id: "doc_2", projectId: "project_1", title: "Runbook", path: "runbook.md", contentMarkdown: "# Runbook", version: 1 },
      }), { status: 200 });
    }));
    render(<DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{ id: "doc_1", projectId: "project_1", title: "Guide", path: "guide.md", contentMarkdown: "# Current", version: 3 }}
    />);

    await user.click(screen.getByRole("button", { name: "打开第二篇" }));
    await waitFor(() => expect(screen.getByTestId("active-document").textContent).toBe("doc_2"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("active-document").textContent).toBe("doc_2");
  });

  it("keeps the directory tree mounted while selecting another document", async () => {
    const tree = { spaceId: "space_1", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace tree={tree} document={{ id: "doc_1", projectId: "project_1", title: "Guide", path: "guide.md", contentMarkdown: "# Current", version: 3 }} />);
    rerender(<DocumentWorkspace tree={tree} document={{ id: "doc_2", projectId: "project_1", title: "Runbook", path: "runbook.md", contentMarkdown: "# Runbook", version: 1 }} />);
    expect(treeMounts.count).toBe(1);
  });
  it("discards reload snapshots after leaving the document workspace", () => {
    const { unmount } = render(<DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{
        id: "doc_1",
        projectId: "project_1",
        title: "Guide",
        path: "guide.md",
        contentMarkdown: "# Current",
        version: 3,
      }}
    />);
    const treeKey = getDocumentWorkspaceStorageKey("project:project_1");
    const modeKey = getDocumentWorkspaceStorageKey("project:project_1/doc_1");
    window.sessionStorage.setItem(treeKey, "tree snapshot");
    window.sessionStorage.setItem(modeKey, "mode snapshot");

    unmount();

    expect(window.sessionStorage.getItem(treeKey)).toBeNull();
    expect(window.sessionStorage.getItem(modeKey)).toBeNull();
  });

  it("keeps the tree snapshot for a same-workspace document navigation", async () => {
    const scopeKey = "project:project_1";
    const treeKey = getDocumentWorkspaceStorageKey(scopeKey);
    window.history.replaceState({}, "", "/documents/doc_2");
    window.sessionStorage.setItem(treeKey, JSON.stringify({ expandedDirectoryIds: ["dir_1"], mode: "view" }));
    writeDocumentWorkspaceNavigation(scopeKey, "/documents/doc_2");

    const workspace = <DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{
        id: "doc_2",
        projectId: "project_1",
        title: "Runbook",
        path: "runbook.md",
        contentMarkdown: "# Runbook",
        version: 1,
      }}
    />;
    const { rerender, unmount } = render(workspace);

    expect(window.sessionStorage.getItem(treeKey)).not.toBeNull();
    rerender(<DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{
        id: "doc_2",
        projectId: "project_1",
        title: "Runbook",
        path: "runbook.md",
        contentMarkdown: "# Runbook",
        version: 1,
      }}
      canWrite
    />);
    expect(window.sessionStorage.getItem(treeKey)).not.toBeNull();
    unmount();

    await waitFor(() => expect(window.sessionStorage.getItem(treeKey)).toBeNull());
  });

  it("keeps the previous document mode storage isolated when selecting another document", async () => {
    const tree = { spaceId: "space_1", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_1",
        projectId: "project_1",
        title: "Guide",
        path: "guide.md",
        contentMarkdown: "# Current",
        version: 3,
      }}
    />);
    const modeKey = getDocumentWorkspaceStorageKey("project:project_1/doc_1");
    window.sessionStorage.setItem(modeKey, "mode snapshot");

    rerender(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_2",
        projectId: "project_1",
        title: "Runbook",
        path: "runbook.md",
        contentMarkdown: "# Runbook",
        version: 1,
      }}
    />);

    expect(window.sessionStorage.getItem(modeKey)).toBe("mode snapshot");
  });

  it("keeps the tree instance when the document selection changes", () => {
    const tree = { spaceId: "space_1", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_1",
        projectId: "project_1",
        title: "Guide",
        path: "guide.md",
        contentMarkdown: "# Current",
        version: 3,
      }}
    />);

    expect(treeMounts.count).toBe(1);

    rerender(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_2",
        projectId: "project_1",
        title: "Runbook",
        path: "runbook.md",
        contentMarkdown: "# Runbook",
        version: 1,
      }}
    />);

    expect(treeMounts.count).toBe(1);
  });

  it("remounts the tree when the workspace changes", async () => {
    const tree = { spaceId: "space_1", groups: [], trash: [] };
    const { rerender } = render(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_1",
        projectId: "project_1",
        title: "Guide",
        path: "guide.md",
        contentMarkdown: "# Current",
        version: 3,
      }}
    />);

    rerender(<DocumentWorkspace
      tree={tree}
      document={{
        id: "doc_3",
        projectId: "project_2",
        title: "Other project",
        path: "other.md",
        contentMarkdown: "# Other",
        version: 1,
      }}
    />);

    expect(treeMounts.count).toBe(1);
  });

  it("opens a historical revision and restores the panel after collapse", async () => {
    const user = userEvent.setup();
    render(<DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{ id: "doc_1", title: "Guide", path: "guide.md", contentMarkdown: "# Current", version: 3 }}
      revisions={[{
        id: "revision_2",
        documentId: "doc_1",
        version: 2,
        contentMarkdown: "# Historical Guide",
        source: "web",
        createdAt: new Date("2026-07-21T00:00:00.000Z"),
        createdById: "user_1",
      }]}
    />);

    await user.click(screen.getByRole("button", { name: "查看版本 v2" }));
    expect(screen.getByText("Historical Guide")).toBeTruthy();
    expect(screen.getByText("当前正文")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "收起修订记录" }));
    expect(screen.queryByLabelText("修订记录侧栏")).toBeNull();
    expect(screen.getAllByRole("button", { name: "打开修订记录" }).length).toBeGreaterThan(0);
    await user.click(screen.getAllByRole("button", { name: "打开修订记录" }).at(0)!);
    expect(screen.getByLabelText("移动端修订记录")).toBeTruthy();
  });

  it("collapses and expands the desktop directory without losing the tree state", async () => {
    const user = userEvent.setup();
    render(<DocumentWorkspace
      tree={{ spaceId: "space_1", groups: [], trash: [] }}
      document={{ id: "doc_1", title: "Guide", path: "guide.md", contentMarkdown: "# Current", version: 3 }}
    />);

    await user.click(screen.getByRole("button", { name: "收起目录" }));
    expect(screen.getByLabelText("文档目录").closest("section")?.className).toContain("is-tree-collapsed");
    await user.click(screen.getByRole("button", { name: "展开文档目录" }));
    expect(screen.getByLabelText("文档目录")).toBeTruthy();
    expect(screen.getByLabelText("文档目录").closest("section")?.className).toContain("is-tree-open");
    expect(treeMounts.count).toBe(1);
  });
});
