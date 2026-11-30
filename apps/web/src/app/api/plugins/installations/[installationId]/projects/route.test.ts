import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  resolveRole: vi.fn(),
  grant: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ grantPluginToProject: mocks.grant, revokePluginProjectGrant: mocks.revoke }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { DELETE, POST } from "./route";

const installationId = "a".repeat(32);
const context = { params: Promise.resolve({ installationId }) };

function request(method: "POST" | "DELETE", body: unknown): Request {
  return new Request(`http://localhost/api/plugins/installations/${installationId}/projects`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/plugins/installations/:id/projects", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    mocks.grant.mockResolvedValue({ id: "d".repeat(32), status: "active" });
    mocks.revoke.mockResolvedValue(undefined);
  });

  it("grants a project explicitly with the signed actor", async () => {
    const response = await POST(request("POST", {
      commandId: "grant-1", companyId: "company_1", projectId: "project_1",
    }), context);

    expect(response.status).toBe(201);
    expect(mocks.grant).toHaveBeenCalledWith(expect.objectContaining({ installationId, actorUserId: "user_admin", actorRole: "admin" }));
  });

  it("revokes a project grant idempotently", async () => {
    const response = await DELETE(request("DELETE", {
      commandId: "revoke-1", companyId: "company_1", projectId: "project_1",
    }), context);

    expect(response.status).toBe(200);
    expect(mocks.revoke).toHaveBeenCalledWith(expect.objectContaining({ installationId, actorUserId: "user_admin" }));
  });
});

describe("项目授权可下发 remote_connector 端点策略", () => {
  it("把 remoteConnector 透传给授权服务", async () => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    mocks.grant.mockResolvedValue({ id: "d".repeat(32), status: "active" });

    const response = await POST(request("POST", {
      commandId: "grant-rc", companyId: "company_1", projectId: "project_1",
      remoteConnector: { baseUrl: "https://api.example.com/hook", network: ["https://api.example.com"] },
    }), context);

    expect(response.status).toBe(201);
    // 端点策略必须真的传到 DB 层，否则插件执行时永远拿不到地址。
    expect(mocks.grant).toHaveBeenCalledWith(expect.objectContaining({
      remoteConnector: { baseUrl: "https://api.example.com/hook", network: ["https://api.example.com"] },
    }));
  });

  it("拒绝非 URL 的端点", async () => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");

    const response = await POST(request("POST", {
      commandId: "grant-bad", companyId: "company_1", projectId: "project_1",
      remoteConnector: { baseUrl: "not-a-url", network: ["https://api.example.com"] },
    }), context);

    expect(response.status).toBe(400);
    expect(mocks.grant).not.toHaveBeenCalled();
  });
});
