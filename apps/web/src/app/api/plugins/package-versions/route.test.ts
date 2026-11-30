import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  catalog: vi.fn(),
  resolveRole: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ getPluginPackageVersionCatalog: mocks.catalog }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { GET } from "./route";

describe("GET /api/plugins/package-versions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_viewer" });
    mocks.resolveRole.mockResolvedValue("viewer");
    mocks.catalog.mockResolvedValue([{ id: "b".repeat(32), version: "1.2.3" }]);
  });

  it("lists company-scoped package versions for an exact install selection", async () => {
    const response = await GET(new Request("http://localhost/api/plugins/package-versions?companyId=company_1&packageId=io.humanthread.video"));

    expect(response.status).toBe(200);
    expect(mocks.catalog).toHaveBeenCalledWith({ companyId: "company_1", packageId: "io.humanthread.video" });
  });

  it("requires company membership before exposing the package catalog", async () => {
    mocks.resolveRole.mockResolvedValue(null);

    const response = await GET(new Request("http://localhost/api/plugins/package-versions?companyId=company_1"));

    expect(response.status).toBe(403);
    expect(mocks.catalog).not.toHaveBeenCalled();
  });
});
