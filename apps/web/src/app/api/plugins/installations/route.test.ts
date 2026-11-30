import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  list: vi.fn(),
  install: vi.fn(),
  resolveRole: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ installPlugin: mocks.install, listPluginInstallations: mocks.list }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { GET, POST } from "./route";

function request(body: unknown): Request {
  return new Request("http://localhost/api/plugins/installations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/plugins/installations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    mocks.list.mockResolvedValue([]);
    mocks.install.mockResolvedValue({ installationId: "a".repeat(32), revision: 1, status: "enabled", replayed: false });
  });

  it("lists installations only after resolving company membership", async () => {
    const response = await GET(new Request("http://localhost/api/plugins/installations?companyId=company_1"));

    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({ companyId: "company_1", userId: "user_admin" });
  });

  it("installs with actor identity from the session rather than the body", async () => {
    const response = await POST(request({
      commandId: "install-1",
      companyId: "company_1",
      packageVersionId: "b".repeat(32),
    }));

    expect(response.status).toBe(201);
    expect(mocks.install).toHaveBeenCalledWith(expect.objectContaining({
      commandId: "install-1", companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      packageVersionId: "b".repeat(32),
    }));
  });

  it("rejects unknown body fields before invoking the domain service", async () => {
    const response = await POST(request({
      commandId: "install-1", companyId: "company_1", packageVersionId: "b".repeat(32), privateKey: "must-not-pass",
    }));

    expect(response.status).toBe(400);
    expect(mocks.install).not.toHaveBeenCalled();
  });
});
