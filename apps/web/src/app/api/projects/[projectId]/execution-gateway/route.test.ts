import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, PUT } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerProjectManagementScope: vi.fn(),
}));
vi.mock("@humanthread/db", () => ({
  bindGatewayProject: vi.fn(),
  listGatewayGroups: vi.fn(),
  readGatewayProjectBinding: vi.fn(),
  unbindGatewayProject: vi.fn(),
}));

const PROJECT_ID = "project_1";
const COMPANY_ID = "company_1";
const GROUP_ID = "a".repeat(32);
const NODE_ID = "b".repeat(32);

function request(method: string, body?: unknown): Request {
  return new Request(`http://localhost/api/projects/${PROJECT_ID}/execution-gateway`, {
    method,
    ...(body === undefined ? {} : {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
}

function context() {
  return { params: Promise.resolve({ projectId: PROJECT_ID }) };
}

describe("/api/projects/:projectId/execution-gateway", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({
      userId: "user_maintainer",
      authKind: "web_session",
      webSessionId: "c".repeat(32),
    });
    const { resolveWorkerProjectManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkerProjectManagementScope).mockResolvedValue({
      scope: { ownerType: "company", ownerUserId: null, companyId: COMPANY_ID },
      companyRole: "admin",
    });
  });

  it("rejects a caller without project management permission before reading gateway state", async () => {
    const { resolveWorkerProjectManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkerProjectManagementScope).mockRejectedValue(Object.assign(
      new Error("Company Worker resource management is required"),
      { code: "authorization_denied" },
    ));
    const { listGatewayGroups, readGatewayProjectBinding } = await import("@humanthread/db");

    const response = await GET(request("GET"), context());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "authorization_denied" });
    expect(readGatewayProjectBinding).not.toHaveBeenCalled();
    expect(listGatewayGroups).not.toHaveBeenCalled();
  });

  it("returns active and available gateways only for the project company", async () => {
    const { listGatewayGroups, readGatewayProjectBinding } = await import("@humanthread/db");
    vi.mocked(readGatewayProjectBinding).mockResolvedValue({
      projectId: PROJECT_ID,
      gatewayGroupId: GROUP_ID,
      displayName: "上海生产网关",
      status: "active",
      configVersion: 2,
      updatedAt: "2026-11-01T01:00:00.000Z",
    });
    vi.mocked(listGatewayGroups).mockResolvedValue([{
      id: GROUP_ID,
      displayName: "上海生产网关",
      status: "ready",
      endpointHints: ["https://gateway.internal"],
      configVersion: 2,
      createdAt: "2026-10-31T00:00:00.000Z",
      updatedAt: "2026-11-01T01:00:00.000Z",
      nodes: [{
        id: NODE_ID,
        deviceId: "gateway-installation-a",
        fingerprint: `sha256:${"d".repeat(64)}`,
        endpoint: "https://gateway.internal",
        role: "leader",
        epoch: 1,
        status: "online",
        lastSeenAt: "2026-11-01T01:00:00.000Z",
        agentVersion: null, imageDigest: null,
      }],
    }]);

    const response = await GET(request("GET"), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: {
        binding: { gatewayGroupId: GROUP_ID, status: "active" },
        groups: [{ id: GROUP_ID, status: "ready" }],
      },
    });
    expect(listGatewayGroups).toHaveBeenCalledWith({ companyId: COMPANY_ID });
  });

  it("binds the project through a healthy node in the selected gateway", async () => {
    const { bindGatewayProject } = await import("@humanthread/db");
    vi.mocked(bindGatewayProject).mockResolvedValue({
      projectId: PROJECT_ID,
      haGroupId: GROUP_ID,
      status: "active",
      configVersion: 1,
    });

    const response = await PUT(request("PUT", { gatewayId: NODE_ID }), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: { projectId: PROJECT_ID, haGroupId: GROUP_ID, status: "active" },
    });
    expect(bindGatewayProject).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      projectId: PROJECT_ID,
      gatewayId: NODE_ID,
      actorId: "user_maintainer",
    }));
  });

  it("does not bind a personal project to a company gateway", async () => {
    const { resolveWorkerProjectManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkerProjectManagementScope).mockResolvedValue({
      scope: { ownerType: "personal", ownerUserId: "user_maintainer", companyId: null },
    });
    const { bindGatewayProject } = await import("@humanthread/db");

    const response = await PUT(request("PUT", { gatewayId: NODE_ID }), context());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "gateway_project_company_required",
    });
    expect(bindGatewayProject).not.toHaveBeenCalled();
  });

  it("maps an active task conflict when unbinding", async () => {
    const { unbindGatewayProject } = await import("@humanthread/db");
    vi.mocked(unbindGatewayProject).mockResolvedValue({ code: "gateway_project_has_active_tasks" });

    const response = await DELETE(request("DELETE"), context());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "gateway_project_has_active_tasks",
    });
  });

  it("unbinds a project and returns the inactive config version", async () => {
    const { unbindGatewayProject } = await import("@humanthread/db");
    vi.mocked(unbindGatewayProject).mockResolvedValue({
      projectId: PROJECT_ID,
      status: "inactive",
      configVersion: 2,
    });

    const response = await DELETE(request("DELETE"), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: { projectId: PROJECT_ID, status: "inactive", configVersion: 2 },
    });
  });
});
