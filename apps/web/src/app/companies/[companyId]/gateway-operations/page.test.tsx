import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireWorkbenchSession: vi.fn(),
  getWorkbenchSettingsContext: vi.fn(),
  getWorkbenchCompanySettingsDetails: vi.fn(),
  getWorkbenchCompanyFilters: vi.fn(),
  getWorkbenchSelectedSpaceFilter: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchSession: mocks.requireWorkbenchSession,
}));
vi.mock("../../../../lib/workbench/workbench-settings-context", () => ({
  getWorkbenchSettingsContext: mocks.getWorkbenchSettingsContext,
  getWorkbenchCompanySettingsDetails: mocks.getWorkbenchCompanySettingsDetails,
}));
vi.mock("../../../../lib/workbench/workbench-companies", () => ({
  getWorkbenchCompanyFilters: mocks.getWorkbenchCompanyFilters,
}));
vi.mock("../../../../lib/workbench/workbench-space-filters", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../lib/workbench/workbench-space-filters")>(),
  getWorkbenchSelectedSpaceFilter: mocks.getWorkbenchSelectedSpaceFilter,
}));
// Shell 现在是 async 服务端组件，renderToStaticMarkup 无法直接渲染异步子树。
// 页面测试关心的是页面主体，因此把 Shell 替换成同步透传容器；
// Shell 自身的入口接线由 workbench-header-gateway.test.tsx 覆盖。
vi.mock("../../../components/workbench-shell", () => ({
  WorkbenchShell: ({ title, children, actions }: { title?: string; children?: unknown; actions?: unknown }) => createElement(
    "div",
    null,
    createElement("h1", null, title ?? ""),
    createElement("div", { "data-shell-actions": "" }, actions as never),
    children as never,
  ),
}));

vi.mock("../../../../lib/workbench/workbench-avatar", () => ({
  getWorkbenchShellLoginProps: () => ({}),
}));
// Shell 会按 gatewaySummaryUserId 自行读取网关摘要；页面测试中固定为无入口，
// 让断言只关注页面主体，不触碰数据库。
vi.mock("../../lib/workbench/workbench-gateway-summary", () => ({
  getWorkbenchGatewaySummary: async () => null,
}));
vi.mock("../../../components/gateways/gateway-settings", () => ({
  GatewaySettings: (props: { companyId: string }) => createElement(
    "section",
    { "data-company-id": props.companyId },
    "创建执行网关",
  ),
}));

import CompanyGatewayOperationsPage from "./page";

function details(canManageIntegrations: boolean) {
  return {
    context: {
      company: { id: "company_1", name: "HumanThread", slug: "humanthread", logoUrl: null, status: "active" },
      membership: {
        role: canManageIntegrations ? "admin" : "member",
        canManageProfile: canManageIntegrations,
        canManageMembers: canManageIntegrations,
        canManageIntegrations,
        canTransferOwnership: false,
      },
    },
  };
}

async function render(): Promise<string> {
  const element = await CompanyGatewayOperationsPage({
    params: Promise.resolve({ companyId: "company_1" }),
  });
  return renderToStaticMarkup(await element);
}

describe("单公司执行网关运维页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireWorkbenchSession.mockResolvedValue({
      session: { context: { userId: "user_admin" }, account: null, loginEmail: "a@example.com" },
    });
    mocks.getWorkbenchSettingsContext.mockResolvedValue({
      user: { id: "user_admin", name: "Admin", email: null, avatarUrl: null, status: "active" },
      companies: [{ id: "company_1", name: "HumanThread", logoUrl: null, role: "admin", canManage: true }],
      isSiteAdmin: false,
    });
    mocks.getWorkbenchCompanySettingsDetails.mockResolvedValue(details(true));
    mocks.getWorkbenchCompanyFilters.mockResolvedValue([
      { key: "company_1", label: "HumanThread", companyId: "company_1", ownerType: "company" },
    ]);
    mocks.getWorkbenchSelectedSpaceFilter.mockReturnValue({
      key: "company_1", label: "HumanThread", companyId: "company_1", ownerType: "company",
    });
  });

  it("管理员可见创建入口与网关设置正文", async () => {
    const markup = await render();

    expect(markup).toContain("创建执行网关");
    expect(markup).toContain('data-company-id="company_1"');
    expect(markup).toContain("HumanThread 执行网关运维");
  });

  it("提供返回网关总览的入口，用户不会被困在运维页", async () => {
    const markup = await render();

    expect(markup).toContain('href="/gateways"');
    expect(markup).toContain("返回网关总览");
  });

  it("非管理员看到访问受限，且不渲染网关设置正文", async () => {
    mocks.getWorkbenchCompanySettingsDetails.mockResolvedValue(details(false));

    const markup = await render();

    expect(markup).toContain("无权管理执行网关");
    expect(markup).not.toContain("创建执行网关");
    expect(markup).not.toContain('data-company-id="company_1"');
  });

  it("无法读取公司详情时按无权处理，不泄露公司配置", async () => {
    mocks.getWorkbenchCompanySettingsDetails.mockResolvedValue(null);

    const markup = await render();

    expect(markup).toContain("无权管理执行网关");
    expect(markup).not.toContain("创建执行网关");
  });
});
