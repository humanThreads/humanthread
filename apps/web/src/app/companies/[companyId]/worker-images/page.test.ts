import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("../../../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchSession: vi.fn(async () => ({ session: { context: { userId: "user_admin" } } })),
}));

import CompanyWorkerImageSettingsPage from "./page";

describe("公司 Worker 镜像设置页", () => {
  beforeEach(() => vi.clearAllMocks());

  it("authenticates before redirecting the retired company image route to gateways", async () => {
    const { requireWorkbenchSession } = await import("../../../../lib/workbench/workbench-route-auth");
    const { redirect } = await import("next/navigation");

    await CompanyWorkerImageSettingsPage({ params: Promise.resolve({ companyId: "company_1" }) });

    expect(requireWorkbenchSession).toHaveBeenCalledWith("/companies/company_1/worker-images");
    expect(redirect).toHaveBeenCalledWith("/companies/company_1/gateways");
  });
});
