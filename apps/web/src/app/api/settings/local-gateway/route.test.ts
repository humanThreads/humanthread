import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET, PUT } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));
vi.mock("@/lib/local-gateway/release-config", () => ({
  getGatewayReleaseConfig: vi.fn(),
  updateGatewayReleaseConfig: vi.fn(),
}));

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.internal/humanthread/local-gateway@${DIGEST}`;
const WORKER_DIGEST = `sha256:${"c".repeat(64)}`;
const WORKER_IMAGE = `registry.internal/humanthread/linux-worker@${WORKER_DIGEST}`;
const CONFIG = {
  imageReference: IMAGE,
  imageDigest: DIGEST,
  workerImageReference: WORKER_IMAGE,
  workerImageDigest: WORKER_DIGEST,
  kubernetesImagePullSecret: "harbor-registry",
  kubernetesStorageSize: "20Gi",
  kubernetesWorkerDataClaim: "humanthread-worker-data",
  kubernetesIngressClass: "lucky37",
  kubernetesIngressDomain: "lucky37.cn",
};

describe("/api/settings/local-gateway", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({
      userId: "user_admin",
      authKind: "web_session",
      webSessionId: "b".repeat(32),
    });
  });

  it("returns the published installer reference to an authenticated user", async () => {
    const { getGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(getGatewayReleaseConfig).mockResolvedValue(CONFIG);

    const response = await GET(new Request("http://localhost/api/settings/local-gateway"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      config: CONFIG,
    });
  });

  it("maps a missing published reference to an explicit unavailable state", async () => {
    const { getGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(getGatewayReleaseConfig).mockResolvedValue(null);

    const response = await GET(new Request("http://localhost/api/settings/local-gateway"));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "gateway_release_not_published" });
  });

  it("lets only the release settings service persist a validated reference", async () => {
    const { updateGatewayReleaseConfig } = await import("@/lib/local-gateway/release-config");
    vi.mocked(updateGatewayReleaseConfig).mockResolvedValue(CONFIG);

    const response = await PUT(new Request("http://localhost/api/settings/local-gateway", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: CONFIG }),
    }));

    expect(response.status).toBe(200);
    expect(updateGatewayReleaseConfig).toHaveBeenCalledWith({
      userId: "user_admin",
      config: CONFIG,
    });
  });
});
