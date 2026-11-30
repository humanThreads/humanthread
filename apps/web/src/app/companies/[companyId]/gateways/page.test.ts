import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn(),
  requireWorkbenchSession: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("../../../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchSession: mocks.requireWorkbenchSession,
}));

import CompanyGatewaySettingsPage from "./page";

describe("旧公司网关独立页兼容", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireWorkbenchSession.mockResolvedValue({
      session: { context: { userId: "user_admin" }, account: null, loginEmail: "a@example.com" },
    });
  });

  it("保留 URL 但把正文收敛到聚合页的单公司视图，避免两套实现", async () => {
    await CompanyGatewaySettingsPage({ params: Promise.resolve({ companyId: "company_1" }) });

    expect(mocks.redirect).toHaveBeenCalledWith("/gateways?company=company_1");
  });

  it("先做鉴权再重定向，未登录不能被绕过", async () => {
    await CompanyGatewaySettingsPage({ params: Promise.resolve({ companyId: "company_1" }) });

    expect(mocks.requireWorkbenchSession).toHaveBeenCalledWith("/companies/company_1/gateways");
    expect(mocks.requireWorkbenchSession.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.redirect.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER);
  });

  it("公司 id 需要 URL 编码，避免特殊字符改变目标路径", async () => {
    await CompanyGatewaySettingsPage({ params: Promise.resolve({ companyId: "company 1/x" }) });

    expect(mocks.redirect).toHaveBeenCalledWith("/gateways?company=company%201%2Fx");
  });
});
