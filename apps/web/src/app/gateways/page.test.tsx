import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireWorkbenchSession: vi.fn(),
  getWorkbenchSettingsContext: vi.fn(),
  getWorkbenchCompanyFilters: vi.fn(),
  getWorkbenchSelectedSpaceFilter: vi.fn(),
  listGatewayGroups: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchSession: mocks.requireWorkbenchSession,
}));
vi.mock("../../lib/workbench/workbench-settings-context", () => ({
  getWorkbenchSettingsContext: mocks.getWorkbenchSettingsContext,
}));
vi.mock("../../lib/workbench/workbench-companies", () => ({
  getWorkbenchCompanyFilters: mocks.getWorkbenchCompanyFilters,
}));
vi.mock("../../lib/workbench/workbench-space-filters", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/workbench/workbench-space-filters")>(),
  getWorkbenchSelectedSpaceFilter: mocks.getWorkbenchSelectedSpaceFilter,
}));
vi.mock("../../lib/workbench/workbench-avatar", () => ({
  getWorkbenchShellLoginProps: () => ({}),
}));
// Shell 会按 gatewaySummaryUserId 自行读取网关摘要；页面测试中固定为无入口，
// 让断言只关注页面主体，不触碰数据库。
// Shell 现在是 async 服务端组件，renderToStaticMarkup 无法直接渲染异步子树。
// 页面测试关心的是页面主体，因此把 Shell 替换成同步透传容器；
// Shell 自身的入口接线由 workbench-header-gateway.test.tsx 覆盖。
vi.mock("../components/workbench-shell", () => ({
  WorkbenchShell: ({ title, children }: { title?: string; children?: unknown }) => createElement(
    "div",
    null,
    createElement("h1", null, title ?? ""),
    children as never,
  ),
}));

vi.mock("../../lib/workbench/workbench-gateway-summary", () => ({
  getWorkbenchGatewaySummary: async () => null,
}));
vi.mock("@humanthread/db", () => ({
  listGatewayGroups: mocks.listGatewayGroups,
}));
vi.mock("../../components/gateways/gateway-settings", () => ({
  GatewaySettings: () => createElement("section", { "data-gateway-settings": "" }, "网关设置"),
}));

import GatewaysOverviewPage, { GATEWAY_OVERVIEW_PATH } from "./page";

const GROUP_ID = "a".repeat(32);

function gatewayGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    displayName: "上海办公室主网关",
    status: "ready",
    endpointHints: ["https://gateway.internal"],
    configVersion: 3,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-30T05:00:00.000Z",
    nodes: [{
      id: "b".repeat(32),
      deviceId: "gateway-installation-a",
      fingerprint: "fp",
      endpoint: "https://gateway.internal",
      role: "leader",
      epoch: 1,
      status: "online",
      lastSeenAt: "2026-11-30T05:00:00.000Z",
    }],
    ...overrides,
  };
}

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await GatewaysOverviewPage({ searchParams: Promise.resolve(searchParams) });
  // Shell 现在是 async 服务端组件，必须先解析再交给 renderToStaticMarkup。
  return renderToStaticMarkup(await element);
}

describe("执行网关聚合页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireWorkbenchSession.mockResolvedValue({
      session: {
        context: { userId: "user_admin", teamId: "team_1" },
        account: null,
        loginEmail: "admin@example.com",
      },
    });
    mocks.getWorkbenchCompanyFilters.mockResolvedValue([
      { key: "all", label: "全部", companyId: null, ownerType: null },
      { key: "company_1", label: "HumanThread", companyId: "company_1", ownerType: "company", role: "admin", spaceId: "space_1" },
    ]);
    mocks.getWorkbenchSelectedSpaceFilter.mockReturnValue({
      key: "all", label: "全部", companyId: null, ownerType: null,
    });
    mocks.getWorkbenchSettingsContext.mockResolvedValue({
      user: { id: "user_admin", name: "Admin", email: null, avatarUrl: null, status: "active" },
      companies: [
        { id: "company_1", name: "HumanThread", logoUrl: null, role: "admin", canManage: true },
        { id: "company_2", name: "Delivery Lab", logoUrl: null, role: "member", canManage: false },
      ],
      isSiteAdmin: false,
    });
    mocks.listGatewayGroups.mockImplementation(async ({ companyId }: { companyId: string }) => (
      companyId === "company_1" ? [gatewayGroup()] : [gatewayGroup({ displayName: "不应出现的公司" })]
    ));
  });

  it("只在聚合结果里展示当前账号可管理的公司", async () => {
    const markup = await render();

    expect(markup).toContain("HumanThread");
    expect(markup).toContain("上海办公室主网关");
    expect(markup).not.toContain("Delivery Lab");
    expect(markup).not.toContain("不应出现的公司");
    expect(mocks.listGatewayGroups).not.toHaveBeenCalledWith(
      expect.objectContaining({ companyId: "company_2" }),
    );
  });

  it("为每个网关组给出打开入口，并保留 groupId 形状约束", async () => {
    const markup = await render();

    expect(markup).toContain(
      `/api/companies/company_1/gateway-groups/launch?groupId=${GROUP_ID}`,
    );
    expect(markup).toContain("打开网关");
  });

  it("用文字表达状态，不只依赖颜色", async () => {
    mocks.listGatewayGroups.mockResolvedValue([
      gatewayGroup({ nodes: [{ ...gatewayGroup().nodes[0], status: "offline" }] }),
    ]);

    const markup = await render();

    expect(markup).toContain("没有可用节点");
  });

  it("没有任何可管理公司时给出明确的空态，而不是空白页", async () => {
    mocks.getWorkbenchSettingsContext.mockResolvedValue({
      user: { id: "user_admin", name: "Admin", email: null, avatarUrl: null, status: "active" },
      companies: [{ id: "company_2", name: "Delivery Lab", logoUrl: null, role: "member", canManage: false }],
      isSiteAdmin: false,
    });

    const markup = await render();

    expect(markup).toContain("无权管理执行网关");
    expect(mocks.listGatewayGroups).not.toHaveBeenCalled();
  });

  it("可管理但没有网关组时引导创建，而不是报错", async () => {
    mocks.listGatewayGroups.mockResolvedValue([]);

    const markup = await render();

    expect(markup).toContain("还没有执行网关");
    // 写操作收敛到运维页，不能指回会重定向的旧路径。
    expect(markup).toContain("/companies/company_1/gateway-operations");
    expect(markup).not.toContain("/companies/company_1/gateways");
  });

  it("运维链接指向独立运维页，避免与聚合页自身形成重定向回环", async () => {
    const { companyOperationsPath } = await import("./page");

    expect(companyOperationsPath("company_1")).toBe("/companies/company_1/gateway-operations");
    expect(companyOperationsPath("company 1/x")).toBe("/companies/company%201%2Fx/gateway-operations");
  });

  it("单个公司读取失败时不影响其他公司，并显示可诊断提示", async () => {
    mocks.listGatewayGroups.mockImplementation(async ({ companyId }: { companyId: string }) => {
      if (companyId === "company_1") throw Object.assign(new Error("boom"), { code: "gateway_unavailable" });
      return [];
    });
    mocks.getWorkbenchSettingsContext.mockResolvedValue({
      user: { id: "user_admin", name: "Admin", email: null, avatarUrl: null, status: "active" },
      companies: [
        { id: "company_1", name: "HumanThread", logoUrl: null, role: "admin", canManage: true },
        { id: "company_3", name: "Studio", logoUrl: null, role: "owner", canManage: true },
      ],
      isSiteAdmin: false,
    });

    const markup = await render();

    expect(markup).toContain("Studio");
    expect(markup).toContain("网关状态暂时无法读取");
  });

  it("暴露固定的路由常量，便于导航与入口复用同一路径", () => {
    expect(GATEWAY_OVERVIEW_PATH).toBe("/gateways");
  });

  it("带 company 参数时只读取该公司，保留旧链接语义", async () => {
    const markup = await render({ company: "company_1" });

    expect(markup).toContain("上海办公室主网关");
    expect(mocks.listGatewayGroups).toHaveBeenCalledTimes(1);
  });
});
