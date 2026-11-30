import { generateKeyPairSync } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveWorkbenchApiActor: vi.fn(),
  resolveWorkerManagementScope: vi.fn(),
  readGatewayManagementLaunchTarget: vi.fn(),
  readGatewayProjectBinding: vi.fn(),
  resolveGatewayLaunchSigningKey: vi.fn(),
  issueGatewayLaunchGrant: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerManagementScope: mocks.resolveWorkerManagementScope,
}));
vi.mock("@humanthread/db", () => ({
  readGatewayManagementLaunchTarget: mocks.readGatewayManagementLaunchTarget,
  readGatewayProjectBinding: mocks.readGatewayProjectBinding,
}));
vi.mock("@/lib/local-gateway/launch-signing-key", () => ({
  resolveGatewayLaunchSigningKey: mocks.resolveGatewayLaunchSigningKey,
}));
vi.mock("@/lib/local-gateway/launch-grant", () => ({
  issueGatewayLaunchGrant: mocks.issueGatewayLaunchGrant,
}));

const companyId = "company_1";
const groupId = "a".repeat(32);

describe("gateway management launch route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.resolveWorkerManagementScope.mockResolvedValue({
      scope: { ownerType: "company", ownerUserId: null, companyId },
      companyRole: "admin",
    });
    mocks.readGatewayManagementLaunchTarget.mockResolvedValue({
      gatewayGroupId: groupId,
      companyId,
      endpoint: "https://gateway.example.cn",
      node: { id: "b".repeat(32), role: "leader", endpoint: "https://gateway.example.cn" },
    });
    mocks.readGatewayProjectBinding.mockResolvedValue({
      projectId: "project_1",
      gatewayGroupId: groupId,
      displayName: "业务项目",
      status: "active",
      configVersion: 1,
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const keys = generateKeyPairSync("ed25519");
    mocks.resolveGatewayLaunchSigningKey.mockReturnValue({
      keyId: "fixture",
      signer: keys.privateKey,
      publicKeyJwk: keys.publicKey.export({ format: "jwk" }),
    });
    mocks.issueGatewayLaunchGrant.mockReturnValue({
      grant: "htlt.payload.signature",
      claims: {},
    });
  });

  it("redirects a company administrator to the existing gateway with a fragment grant", async () => {
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}`,
      { headers: { cookie: "ht_web_session=fixture" } },
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(302);
    expect(response.headers.get("location"))
      .toBe("https://gateway.example.cn/#grant=htlt.payload.signature");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.resolveWorkerManagementScope).toHaveBeenCalledWith({
      userId: "user_1",
      companyId,
    });
    expect(mocks.issueGatewayLaunchGrant).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user_1",
      companyId,
      haGroupId: groupId,
      nodeId: "b".repeat(32),
    }), expect.anything());
  });

  it("opens the gateway with the selected project after verifying its binding", async () => {
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}&projectId=project_1`,
      { headers: { cookie: "ht_web_session=fixture" } },
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(302);
    expect(mocks.readGatewayProjectBinding).toHaveBeenCalledWith({
      companyId,
      projectId: "project_1",
    });
    expect(mocks.issueGatewayLaunchGrant).toHaveBeenCalledWith(expect.not.objectContaining({
      path: expect.anything(),
    }), expect.anything());
    expect(response.headers.get("location"))
      .toBe("https://gateway.example.cn/?projectId=project_1#grant=htlt.payload.signature");
  });

  it("rejects a project that is not bound to the selected gateway", async () => {
    mocks.readGatewayProjectBinding.mockResolvedValue({
      projectId: "project_2",
      gatewayGroupId: "e".repeat(32),
      displayName: "其他网关项目",
      status: "active",
      configVersion: 1,
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}&projectId=project_2`,
      { headers: { cookie: "ht_web_session=fixture" } },
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(404);
    expect(mocks.issueGatewayLaunchGrant).not.toHaveBeenCalled();
  });

  it("rejects an unauthenticated request before selecting a gateway", async () => {
    mocks.resolveWorkbenchApiActor.mockRejectedValue(new Error("Workbench API authentication required"));
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}`,
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(401);
    expect(mocks.readGatewayManagementLaunchTarget).not.toHaveBeenCalled();
  });

  it("rejects a non-manager without leaking whether the group exists", async () => {
    mocks.resolveWorkerManagementScope.mockRejectedValue(Object.assign(
      new Error("Company Worker resource management is required"),
      { code: "authorization_denied" },
    ));
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}`,
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.readGatewayManagementLaunchTarget).not.toHaveBeenCalled();
  });

  it("does not redirect to an arbitrary target or issue a grant when no fresh node exists", async () => {
    mocks.readGatewayManagementLaunchTarget.mockResolvedValue(null);
    const { GET } = await import("./route");
    const response = await GET(new Request(
      `https://ht.example.cn/api/companies/${companyId}/gateway-groups/launch?groupId=${groupId}`,
    ), { params: Promise.resolve({ companyId }) });

    expect(response.status).toBe(404);
    expect(mocks.issueGatewayLaunchGrant).not.toHaveBeenCalled();
  });
});
