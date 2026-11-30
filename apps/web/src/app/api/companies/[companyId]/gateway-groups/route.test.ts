import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, GET, PATCH, POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerManagementScope: vi.fn(),
}));
vi.mock("@humanthread/db", () => ({
  createGatewayBinding: vi.fn(),
  deleteGatewayGroup: vi.fn(),
  listGatewayGroups: vi.fn(),
  renameGatewayGroup: vi.fn(),
  reissueGatewayBinding: vi.fn(),
  revokeGatewayNode: vi.fn(),
}));
vi.mock("@/lib/local-gateway/release-config", () => ({
  getGatewayReleaseConfig: vi.fn(),
}));
vi.mock("@/lib/workbench/workbench-site-settings", () => ({
  getWorkbenchSiteSettings: vi.fn(),
}));

const COMPANY_ID = "company_1";
const GROUP_ID = "a".repeat(32);

function request(method = "GET", body?: unknown): Request {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return new Request(`http://localhost/api/companies/${COMPANY_ID}/gateway-groups`, init);
}

function context() {
  return { params: Promise.resolve({ companyId: COMPANY_ID }) };
}

describe("/api/companies/:companyId/gateway-groups", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({
      userId: "user_admin",
      authKind: "web_session",
      webSessionId: "b".repeat(32),
    });
    const { resolveWorkerManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkerManagementScope).mockResolvedValue({
      scope: { ownerType: "company", ownerUserId: null, companyId: COMPANY_ID },
      companyRole: "admin",
    });
    const { getGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(getGatewayReleaseConfig).mockResolvedValue({
      imageReference: `registry.internal/humanthread/local-gateway@sha256:${"e".repeat(64)}`,
      imageDigest: `sha256:${"e".repeat(64)}`,
      workerImageReference: `registry.internal/humanthread/linux-worker@sha256:${"f".repeat(64)}`,
      workerImageDigest: `sha256:${"f".repeat(64)}`,
      kubernetesImagePullSecret: "harbor-registry",
      kubernetesStorageSize: "20Gi",
      kubernetesWorkerDataClaim: "humanthread-worker-data",
      kubernetesIngressClass: "lucky37",
      kubernetesIngressDomain: "lucky37.cn",
    });
    const { getWorkbenchSiteSettings } = await import("@/lib/workbench/workbench-site-settings");
    vi.mocked(getWorkbenchSiteSettings).mockResolvedValue({
      siteBaseUrl: "https://internal.example.com",
      mcpUrl: "https://internal.example.com/api/mcp",
      userTasks: { reads: false, writes: false },
    });
  });

  it("rejects a non-admin before creating a binding or reading groups", async () => {
    const { resolveWorkerManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkerManagementScope).mockRejectedValue(Object.assign(
      new Error("Company Worker resource management is required"),
      { code: "authorization_denied" },
    ));
    const { createGatewayBinding, listGatewayGroups } = await import("@humanthread/db");

    const response = await POST(request("POST", { displayName: "上海主网关", roleHint: "leader" }), context());

    expect(response.status).toBe(403);
    expect(createGatewayBinding).not.toHaveBeenCalled();
    expect(listGatewayGroups).not.toHaveBeenCalled();
  });

  it("returns the plaintext binding token only in the creation response", async () => {
    const { createGatewayBinding } = await import("@humanthread/db");
    vi.mocked(createGatewayBinding).mockResolvedValue({
      group: {
        id: GROUP_ID,
        displayName: "上海主网关",
        status: "standby",
        endpointHints: [],
        configVersion: 1,
        createdAt: "2026-10-29T00:00:00.000Z",
        updatedAt: "2026-10-29T00:00:00.000Z",
        nodes: [],
      },
      binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
      bindingToken: "htgw_fixture-one-time-reference",
    });

    const response = await POST(request("POST", { displayName: "上海主网关", roleHint: "leader" }), context());

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ bindingToken: "htgw_fixture-one-time-reference" });
    expect(body.installCommand).toContain("curl -fsSL 'https://internal.example.com/api/local-gateway/install/linux'");
    expect(body.installCommand).toContain(`--image-reference 'registry.internal/humanthread/local-gateway@sha256:${"e".repeat(64)}'`);
    expect(body.installCommand).toContain("printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN");
    expect(body.installCommand).toContain("--binding-token-stdin");
    expect(body.installCommand).not.toContain("htgw_fixture-one-time-reference");
    expect(body.installCommand).not.toContain("--binding-token-ref");
    expect(createGatewayBinding).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      displayName: "上海主网关",
      roleHint: "leader",
    }));
  });

  it("rejects command issuance when no immutable release is published", async () => {
    const { getGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(getGatewayReleaseConfig).mockResolvedValue(null);
    const { createGatewayBinding } = await import("@humanthread/db");

    const response = await POST(request("POST", { displayName: "上海主网关", roleHint: "leader" }), context());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      errorCode: "gateway_release_not_published",
      message: "尚未发布可安装的网关镜像",
    });
    expect(createGatewayBinding).not.toHaveBeenCalled();
  });

  it("issues a Kubernetes installer command when requested", async () => {
    const { createGatewayBinding } = await import("@humanthread/db");
    const { getGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(getGatewayReleaseConfig).mockResolvedValue({
      imageReference: `registry.internal/humanthread/local-gateway@sha256:${"e".repeat(64)}`,
      imageDigest: `sha256:${"e".repeat(64)}`,
      workerImageReference: `registry.internal/humanthread/linux-worker@sha256:${"f".repeat(64)}`,
      workerImageDigest: `sha256:${"f".repeat(64)}`,
      kubernetesImagePullSecret: "harbor-registry",
      kubernetesStorageSize: "20Gi",
      kubernetesWorkerDataClaim: "humanthread-worker-data",
      kubernetesIngressClass: "lucky37",
      kubernetesIngressDomain: "lucky37.cn",
    });
    vi.mocked(createGatewayBinding).mockResolvedValue({
      group: {
        id: GROUP_ID,
        displayName: "上海 K8s 网关",
        status: "degraded",
        endpointHints: [],
        configVersion: 1,
        createdAt: "2026-10-29T00:00:00.000Z",
        updatedAt: "2026-10-29T00:00:00.000Z",
        nodes: [],
      },
      binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
      bindingToken: "htgw_fixture-k8s-reference",
    });

    const response = await POST(request("POST", {
      displayName: "上海 K8s 网关",
      roleHint: "leader",
      deploymentMethod: "kubernetes",
    }), context());

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.deploymentMethod).toBe("kubernetes");
    expect(body.installCommand).toContain("/api/local-gateway/install/kubernetes");
    expect(body.installCommand).not.toContain("/install/linux");
  });

  it("passes a validated namespace to Kubernetes create and reissue commands", async () => {
    const { createGatewayBinding, reissueGatewayBinding } = await import("@humanthread/db");
    const group = {
      id: GROUP_ID,
      displayName: "上海 K8s 网关",
      status: "degraded" as const,
      endpointHints: [],
      configVersion: 1,
      createdAt: "2026-10-29T00:00:00.000Z",
      updatedAt: "2026-10-29T00:00:00.000Z",
      nodes: [],
    };
    vi.mocked(createGatewayBinding).mockResolvedValue({
      group,
      binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
      bindingToken: "htgw_fixture-k8s-reference",
    });
    vi.mocked(reissueGatewayBinding).mockResolvedValue({
      group: { ...group, configVersion: 2 },
      binding: { id: "d".repeat(32), roleHint: "standby", expiresAt: "2026-10-29T00:30:00.000Z" },
      bindingToken: "htgw_fixture-reissued-reference",
    });

    const created = await POST(request("POST", {
      displayName: "上海 K8s 网关",
      roleHint: "leader",
      deploymentMethod: "kubernetes",
      kubernetesNamespace: "humanthread-etl",
    }), context());
    const reissued = await PATCH(request("PATCH", {
      action: "reissue",
      id: GROUP_ID,
      roleHint: "standby",
      deploymentMethod: "kubernetes",
      kubernetesNamespace: "humanthread-etl",
    }), context());

    expect(created.status).toBe(201);
    expect(reissued.status).toBe(200);
    await expect(created.json()).resolves.toMatchObject({
      installCommand: expect.stringContaining("--namespace 'humanthread-etl'"),
    });
    await expect(reissued.json()).resolves.toMatchObject({
      installCommand: expect.stringContaining("--namespace 'humanthread-etl'"),
    });
  });

  it("rejects an invalid Kubernetes namespace before issuing a binding", async () => {
    const { createGatewayBinding } = await import("@humanthread/db");

    const response = await POST(request("POST", {
      displayName: "上海 K8s 网关",
      roleHint: "leader",
      deploymentMethod: "kubernetes",
      kubernetesNamespace: "HumanThread/Prod",
    }), context());

    expect(response.status).toBe(400);
    expect(createGatewayBinding).not.toHaveBeenCalled();
  });

  it("lists public gateway state without binding material", async () => {
    const { listGatewayGroups } = await import("@humanthread/db");
    vi.mocked(listGatewayGroups).mockResolvedValue([{
      id: GROUP_ID,
      displayName: "上海主网关",
      status: "ready",
      endpointHints: ["https://gateway.internal"],
      configVersion: 1,
      createdAt: "2026-10-29T00:00:00.000Z",
      updatedAt: "2026-10-29T00:01:00.000Z",
      nodes: [{
        id: "d".repeat(32),
        deviceId: "gateway-installation-a",
        fingerprint: `sha256:${"1".repeat(64)}`,
        endpoint: "https://gateway.internal",
        role: "leader",
        epoch: 1,
        status: "online",
        lastSeenAt: "2026-10-29T00:01:00.000Z",
        agentVersion: null, imageDigest: null,
      }],
    }]);

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ groups: [{ id: GROUP_ID, nodes: [{ status: "online" }] }] });
    expect(JSON.stringify(body)).not.toMatch(/bindingToken|tokenHash|publicKey/u);
    expect(listGatewayGroups).toHaveBeenCalledWith({ companyId: COMPANY_ID });
  });

  it("renames a gateway through PATCH", async () => {
    const { renameGatewayGroup } = await import("@humanthread/db");
    vi.mocked(renameGatewayGroup).mockResolvedValue({
      id: GROUP_ID,
      displayName: "上海生产网关",
      status: "ready",
      endpointHints: [],
      configVersion: 2,
      createdAt: "2026-10-29T00:00:00.000Z",
      updatedAt: "2026-10-29T00:01:00.000Z",
      nodes: [],
    });

    const response = await PATCH(request("PATCH", {
      action: "rename",
      id: GROUP_ID,
      displayName: "上海生产网关",
    }), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      group: { id: GROUP_ID, displayName: "上海生产网关", configVersion: 2 },
    });
    expect(renameGatewayGroup).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      gatewayGroupId: GROUP_ID,
      displayName: "上海生产网关",
    }));
  });

  it("reissues an install command for an existing gateway through PATCH", async () => {
    const { reissueGatewayBinding } = await import("@humanthread/db");
    vi.mocked(reissueGatewayBinding).mockResolvedValue({
      group: {
        id: GROUP_ID,
        displayName: "上海生产网关",
        status: "ready",
        endpointHints: [],
        configVersion: 2,
        createdAt: "2026-10-29T00:00:00.000Z",
        updatedAt: "2026-10-29T00:01:00.000Z",
        nodes: [],
      },
      binding: { id: "c".repeat(32), roleHint: "standby", expiresAt: "2026-10-29T00:30:00.000Z" },
      bindingToken: "htgw_fixture-reissued-reference",
    });

    const response = await PATCH(request("PATCH", {
      action: "reissue",
      id: GROUP_ID,
      roleHint: "standby",
    }), context());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ bindingToken: "htgw_fixture-reissued-reference" });
    expect(body.installCommand).toContain("printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN");
    expect(body.installCommand).toContain("--binding-token-stdin");
    expect(body.installCommand).not.toContain("htgw_fixture-reissued-reference");
    expect(reissueGatewayBinding).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      gatewayGroupId: GROUP_ID,
      roleHint: "standby",
    }));
  });

  it("revokes a registered node through PATCH", async () => {
    const { revokeGatewayNode } = await import("@humanthread/db");
    vi.mocked(revokeGatewayNode).mockResolvedValue({
      nodeId: "d".repeat(32),
      gatewayGroupId: GROUP_ID,
      status: "revoked",
      revokedAt: "2026-10-29T00:02:00.000Z",
    });

    const response = await PATCH(request("PATCH", {
      action: "revoke_node",
      id: GROUP_ID,
      nodeId: "d".repeat(32),
    }), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ node: { status: "revoked" } });
    expect(revokeGatewayNode).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      gatewayGroupId: GROUP_ID,
      nodeId: "d".repeat(32),
    }));
  });

  it("deletes a gateway only with its exact display name", async () => {
    const { deleteGatewayGroup } = await import("@humanthread/db");
    vi.mocked(deleteGatewayGroup).mockResolvedValue({
      deleted: true,
      disposition: "purged",
      gatewayGroupId: GROUP_ID,
    });

    const response = await DELETE(request("DELETE", {
      id: GROUP_ID,
      confirmName: "上海生产网关",
    }), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      deleted: true,
      disposition: "purged",
      gatewayGroupId: GROUP_ID,
    });
    expect(deleteGatewayGroup).toHaveBeenCalledWith(expect.objectContaining({
      companyId: COMPANY_ID,
      gatewayGroupId: GROUP_ID,
      confirmation: "上海生产网关",
    }));
  });

  it("returns archived disposition when task history must be retained", async () => {
    const { deleteGatewayGroup } = await import("@humanthread/db");
    vi.mocked(deleteGatewayGroup).mockResolvedValue({
      deleted: true,
      disposition: "archived",
      gatewayGroupId: GROUP_ID,
    });

    const response = await DELETE(request("DELETE", {
      id: GROUP_ID,
      confirmName: "上海生产网关",
    }), context());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      deleted: true,
      disposition: "archived",
    });
  });

  it("maps active gateway work to HTTP 409 with a stable code", async () => {
    const { deleteGatewayGroup } = await import("@humanthread/db");
    vi.mocked(deleteGatewayGroup).mockResolvedValue({ code: "gateway_group_has_active_tasks" });

    const response = await DELETE(request("DELETE", {
      id: GROUP_ID,
      confirmName: "上海生产网关",
    }), context());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      errorCode: "gateway_group_has_active_tasks",
    });
  });
});
