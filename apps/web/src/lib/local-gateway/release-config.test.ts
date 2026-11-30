import { describe, expect, it, vi } from "vitest";

import { getGatewayReleaseConfig, updateGatewayReleaseConfig } from "./release-config";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.internal/humanthread/local-gateway@${DIGEST}`;
const WORKER_DIGEST = `sha256:${"b".repeat(64)}`;
const WORKER_IMAGE = `registry.internal/humanthread/linux-worker@${WORKER_DIGEST}`;

describe("gateway release configuration", () => {
  it("reads only immutable gateway install references", async () => {
    const findUnique = vi.fn().mockResolvedValue({
      value: JSON.stringify({
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerImageReference: WORKER_IMAGE,
        workerImageDigest: WORKER_DIGEST,
        kubernetesImagePullSecret: "harbor-registry",
        kubernetesStorageClass: "nfs1",
        kubernetesStorageSize: "20Gi",
        kubernetesWorkerDataClaim: "humanthread-worker-data",
        kubernetesIngressClass: "lucky37",
        kubernetesIngressDomain: "lucky37.cn",
      }),
    });

    await expect(getGatewayReleaseConfig({ db: { siteSetting: { findUnique } } })).resolves.toEqual({
      imageReference: IMAGE,
      imageDigest: DIGEST,
      workerImageReference: WORKER_IMAGE,
      workerImageDigest: WORKER_DIGEST,
      kubernetesImagePullSecret: "harbor-registry",
      kubernetesStorageClass: "nfs1",
      kubernetesStorageSize: "20Gi",
      kubernetesWorkerDataClaim: "humanthread-worker-data",
      kubernetesIngressClass: "lucky37",
      kubernetesIngressDomain: "lucky37.cn",
    });
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: "localGatewayReleaseConfig" },
    }));
  });

  it("rejects mutable images and digest mismatches", async () => {
    const upsert = vi.fn();
    const db = {
      user: { findUnique: vi.fn().mockResolvedValue({ isSiteAdmin: true }) },
      siteSetting: { findUnique: vi.fn(), upsert },
    };

    await expect(updateGatewayReleaseConfig({
      userId: "user_admin",
      config: {
        imageReference: "registry.internal/gateway:latest",
        imageDigest: DIGEST,
        workerImageReference: WORKER_IMAGE,
        workerImageDigest: WORKER_DIGEST,
        kubernetesImagePullSecret: "harbor-registry",
        kubernetesStorageClass: "nfs1",
        kubernetesStorageSize: "20Gi",
        kubernetesWorkerDataClaim: "humanthread-worker-data",
      },
      db,
    })).rejects.toThrow(/Digest/u);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("requires a site administrator before persisting installer references", async () => {
    const upsert = vi.fn();
    const db = {
      user: { findUnique: vi.fn().mockResolvedValue({ isSiteAdmin: false }) },
      siteSetting: { findUnique: vi.fn(), upsert },
    };

    await expect(updateGatewayReleaseConfig({
      userId: "user_member",
      config: {
        imageReference: IMAGE,
        imageDigest: DIGEST,
        workerImageReference: WORKER_IMAGE,
        workerImageDigest: WORKER_DIGEST,
        kubernetesImagePullSecret: "harbor-registry",
        kubernetesStorageClass: "nfs1",
        kubernetesStorageSize: "20Gi",
        kubernetesWorkerDataClaim: "humanthread-worker-data",
      },
      db,
    })).rejects.toThrow(/administrator/u);
    expect(upsert).not.toHaveBeenCalled();
  });
});
