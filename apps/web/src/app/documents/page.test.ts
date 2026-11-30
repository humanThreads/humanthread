import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dynamic, DOCUMENTS_PAGE_SECTION_TITLES, selectInitialDocumentId } from "./page";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";

describe("Documents page", () => {
  it("forces dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("keeps the document center section structure stable", () => {
    expect(DOCUMENTS_PAGE_SECTION_TITLES).toEqual([
      "文档目录",
      "空间文档",
      "项目文档",
      "回收站",
    ]);
  });

  it("is registered in the workbench navigation", () => {
    expect(
      WORKBENCH_NAV_ITEMS.find((item) => item.key === "documents"),
    ).toMatchObject({
      href: "/documents",
      label: "文档中心",
      key: "documents",
    });
  });

  it("uses the full-bleed document workspace shell mode", () => {
    const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

    expect(source).toContain('contentMode="workspace"');
  });

  it("opens the first accessible document in the reviewed three-pane shell", () => {
    expect(selectInitialDocumentId({
      groups: [
        { documents: [] },
        { documents: [{ id: "doc_1" }, { id: "doc_2" }] },
      ],
    })).toBe("doc_1");
    expect(selectInitialDocumentId({ groups: [{ documents: [] }] })).toBeUndefined();
  });

});

vi.mock("../../lib/workbench/workbench-route-auth", () => ({ requireWorkbenchSession: vi.fn(), requireWorkbenchIdentity: vi.fn() }));
vi.mock("../../lib/workbench/workbench-documents", () => ({ getWorkbenchDocument: vi.fn(), listWorkbenchDocumentTree: vi.fn(), listWorkbenchDocumentRevisions: vi.fn() }));
vi.mock("../../../../../packages/db/src/index", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../../packages/db/src/index")>(),
  listAccessibleSpaces: vi.fn(),
}));
vi.mock("../../lib/workbench/workbench-projects", () => ({ getProjectListItems: vi.fn().mockResolvedValue([]) }));

import { listAccessibleSpaces, type AccessibleSpace } from "../../../../../packages/db/src/index";
import { getProjectListItems } from "../../lib/workbench/workbench-projects";
import { listWorkbenchDocumentTree } from "../../lib/workbench/workbench-documents";
const authorizedSpaces: AccessibleSpace[] = [
  { id: "sz", type: "company", name: "Zeta", role: "viewer", companyId: "cz", ownerUserId: null },
  { id: "s", type: "personal", name: "我的空间", role: "owner", companyId: null, ownerUserId: "u" },
  { id: "sa", type: "company", name: "Alpha", role: "admin", companyId: "ca", ownerUserId: null },
];
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listAccessibleSpaces).mockResolvedValue(authorizedSpaces);
  vi.mocked(contextSession).mockResolvedValue({ session: { context: { userId: "u", teamId: "t" }, loginEmail: "", account: {} }, cookieStore: { get: () => undefined } } as never);
  vi.mocked(listWorkbenchDocumentTree).mockResolvedValue({ spaceId: "s", groups: [], trash: [] });
});
vi.mock("../../lib/workbench/workbench-avatar", () => ({ getWorkbenchShellLoginProps: () => ({}) }));

it("正文首屏不等待修订查询并只使用轻量身份", async () => {
  const auth = await import("../../lib/workbench/workbench-route-auth");
  vi.mocked(auth.requireWorkbenchIdentity).mockResolvedValue({ session: { context: { userId: "u", teamId: "t" }, loginEmail: "", account: {} }, cookieStore: { get: () => undefined } } as never);
  const docs = await import("../../lib/workbench/workbench-documents");
  vi.mocked(docs.listWorkbenchDocumentTree).mockResolvedValue({ spaceId: "s", groups: [{ key: "space:s", documents: [{ id: "d" }], canWrite: true }], trash: [] } as never);
  vi.mocked(docs.getWorkbenchDocument).mockResolvedValue({ id: "d", spaceId: "s", title: "正文", contentMarkdown: "已可读", version: 1 } as never);
  vi.mocked(docs.listWorkbenchDocumentRevisions).mockImplementation(() => new Promise(() => {}));
  const result = await (await import("./page")).default({});
  expect(docs.listWorkbenchDocumentRevisions).not.toHaveBeenCalled();
  expect(auth.requireWorkbenchIdentity).toHaveBeenCalledWith("/documents");
  const workspace = result.props.children;
  expect(workspace.props.document.id).toBe("d");
  expect(workspace.props.revisions).toBeUndefined();
});

it.each([
  { requested: undefined, selected: "personal", spaceId: "s", companiesOnly: false },
  { requested: "ca", selected: "ca", spaceId: "sa", companiesOnly: false },
  { requested: "unknown", selected: "personal", spaceId: "s", companiesOnly: false },
  { requested: "all", selected: "ca", spaceId: "sa", companiesOnly: true },
])("单次授权读取保留筛选原序并按空间顺序回退：$requested/$companiesOnly", async ({ requested, selected, spaceId, companiesOnly }) => {
  const raw = companiesOnly ? authorizedSpaces.filter((space) => space.type === "company") : authorizedSpaces;
  const snapshot = raw.map((space) => ({ ...space }));
  vi.mocked(listAccessibleSpaces).mockResolvedValue(raw);
  const result = await (await import("./page")).default({ searchParams: Promise.resolve(requested ? { space: requested } : {}) });
  expect(listAccessibleSpaces).toHaveBeenCalledTimes(1);
  expect(listAccessibleSpaces).toHaveBeenCalledWith({ userId: "u" });
  expect(raw).toEqual(snapshot);
  expect(result.props.spaceFilters.map((filter: { key: string }) => filter.key)).toEqual(["all", "personal", "cz", "ca"]);
  expect(result.props.selectedSpaceKey).toBe(selected);
  expect(listWorkbenchDocumentTree).toHaveBeenCalledWith({ userId: "u", spaceId });
  if (selected === "ca") expect(getProjectListItems).toHaveBeenCalledWith({ userId: "u", companyId: "ca" });
  else expect(getProjectListItems).not.toHaveBeenCalled();
});

it("空授权列表不读项目文档且不同请求不缓存授权", async () => {
  vi.mocked(listAccessibleSpaces).mockResolvedValue([]);
  const page = (await import("./page")).default;
  for (let request = 0; request < 2; request++) {
    const result = await page({});
    expect(result.props.children.props.tree).toEqual({ spaceId: "", groups: [], trash: [] });
    expect(result.props.spaceFilters.map((filter: { key: string }) => filter.key)).toEqual(["all", "personal"]);
  }
  expect(listAccessibleSpaces).toHaveBeenCalledTimes(2);
  expect(getProjectListItems).not.toHaveBeenCalled();
  expect(listWorkbenchDocumentTree).not.toHaveBeenCalled();
});

import { getDatabaseRoute as routeContext } from "@humanthread/db";
import { requireWorkbenchIdentity as contextSession } from "../../lib/workbench/workbench-route-auth";

it("固定页面模板贯穿异步鉴权并原样抛出异常，结束恢复background", async () => {
  const seen: string[] = [];
  const sentinel = new Error("页面上下文哨兵");
  vi.mocked(contextSession).mockImplementationOnce(async () => {
    seen.push(routeContext()); await Promise.resolve(); seen.push(routeContext()); throw sentinel;
  });
  const page = (await import("./page")).default;
  const props = {};
  await expect(page(props)).rejects.toBe(sentinel);
  expect(seen).toEqual(["page:/documents", "page:/documents"]);
  expect(routeContext()).toBe("background");
});
