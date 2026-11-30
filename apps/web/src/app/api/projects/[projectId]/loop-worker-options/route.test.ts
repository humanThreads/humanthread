import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveWorkbenchApiActor: vi.fn(),
  resolveWorkerProjectManagementScope: vi.fn(),
  readGatewayProjectBinding: vi.fn(),
  listGatewayModelSiteProjections: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerProjectManagementScope: mocks.resolveWorkerProjectManagementScope,
}));
vi.mock("@humanthread/db", () => ({
  readGatewayProjectBinding: mocks.readGatewayProjectBinding,
  listGatewayModelSiteProjections: mocks.listGatewayModelSiteProjections,
}));

const PROJECT_ID = "project_1";
const COMPANY_ID = "company_1";
const GATEWAY_GROUP_ID = "a".repeat(32);
const context = { params: Promise.resolve({ projectId: PROJECT_ID }) };

describe("GET /api/projects/:projectId/loop-worker-options", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.resolveWorkerProjectManagementScope.mockResolvedValue({
      scope: { ownerType: "company", ownerUserId: null, companyId: COMPANY_ID },
      companyRole: "admin",
    });
    mocks.readGatewayProjectBinding.mockResolvedValue({
      projectId: PROJECT_ID,
      gatewayGroupId: GATEWAY_GROUP_ID,
      displayName: "内网执行网关",
      status: "active",
      configVersion: 1,
      updatedAt: "2026-11-03T00:00:00.000Z",
    });
    mocks.listGatewayModelSiteProjections.mockResolvedValue([]);
  });

  it("maps redacted gateway protocols to executable Worker providers", async () => {
    mocks.listGatewayModelSiteProjections.mockResolvedValue([{
      siteId: "b".repeat(32),
      scopeRef: "c".repeat(32),
      name: "Primary OpenAI",
      provider: "openai",
      protocol: "openai_responses",
      health: "healthy",
      models: ["gpt-5.6-terra"],
      configVersion: 4,
    }, {
      siteId: "d".repeat(32),
      scopeRef: "e".repeat(32),
      name: "Claude",
      provider: "anthropic",
      protocol: "anthropic_messages",
      health: "healthy",
      models: ["claude-sonnet-4-5"],
      configVersion: 2,
    }]);

    const { GET } = await import("./route");
    const response = await GET(new Request(`https://ht.example.cn/api/projects/${PROJECT_ID}/loop-worker-options`), context);

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      result: {
        sites: [{
          id: "b".repeat(32),
          name: "Primary OpenAI",
          provider: "codex",
          status: "active",
          models: ["gpt-5.6-terra"],
        }, {
          id: "d".repeat(32),
          name: "Claude",
          provider: "claude",
          status: "active",
          models: ["claude-sonnet-4-5"],
        }],
      },
    });
    expect(text).not.toMatch(/endpoint|apiKey|credential|configVersion|scopeRef/iu);
    expect(mocks.listGatewayModelSiteProjections).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      gatewayGroupId: GATEWAY_GROUP_ID,
    });
  });

  it("returns no model sites for a personal project", async () => {
    mocks.resolveWorkerProjectManagementScope.mockResolvedValue({
      scope: { ownerType: "personal", ownerUserId: "user_1", companyId: null },
    });
    const { GET } = await import("./route");

    const response = await GET(new Request(`https://ht.example.cn/api/projects/${PROJECT_ID}/loop-worker-options`), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { sites: [] } });
    expect(mocks.readGatewayProjectBinding).not.toHaveBeenCalled();
  });

  it("returns an empty inventory when the project has no active gateway binding", async () => {
    mocks.readGatewayProjectBinding.mockResolvedValue(null);
    const { GET } = await import("./route");

    const response = await GET(new Request(`https://ht.example.cn/api/projects/${PROJECT_ID}/loop-worker-options`), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { sites: [] } });
    expect(mocks.listGatewayModelSiteProjections).not.toHaveBeenCalled();
  });

  it("does not expose invalid or empty site inventories", async () => {
    mocks.listGatewayModelSiteProjections.mockResolvedValue([{
      siteId: "b".repeat(32),
      scopeRef: "c".repeat(32),
      name: "Unsupported",
      provider: "unknown",
      protocol: "openai_responses",
      health: "healthy",
      models: ["gpt-5.6-terra"],
      configVersion: 1,
    }, {
      siteId: "d".repeat(32),
      scopeRef: "e".repeat(32),
      name: "Empty",
      provider: "openai",
      protocol: "openai_responses",
      health: "healthy",
      models: [],
      configVersion: 1,
    }]);
    const { GET } = await import("./route");

    const response = await GET(new Request(`https://ht.example.cn/api/projects/${PROJECT_ID}/loop-worker-options`), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { sites: [] } });
  });

  it("rejects callers without project management permission before reading gateway state", async () => {
    mocks.resolveWorkerProjectManagementScope.mockRejectedValue(Object.assign(
      new Error("Company Worker resource management is required"),
      { code: "authorization_denied" },
    ));
    const { GET } = await import("./route");

    const response = await GET(new Request(`https://ht.example.cn/api/projects/${PROJECT_ID}/loop-worker-options`), context);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "authorization_denied" });
    expect(mocks.readGatewayProjectBinding).not.toHaveBeenCalled();
    expect(mocks.listGatewayModelSiteProjections).not.toHaveBeenCalled();
  });
});
