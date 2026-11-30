import { describe, expect, it } from "vitest";

import { createConfiguredWorkerRuntime } from "./factory";

describe("configured Worker runtime", () => {
  it("stays explicitly unavailable until a Docker or Kubernetes backend is configured", () => {
    expect(createConfiguredWorkerRuntime(null)).toBeNull();
  });

  it("creates the selected runtime with the pinned image", () => {
    expect(createConfiguredWorkerRuntime({
      kind: "docker",
      image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      dataRoot: "/data",
      dataVolume: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
    })).toMatchObject({ start: expect.any(Function), restart: expect.any(Function), destroy: expect.any(Function) });
    expect(createConfiguredWorkerRuntime({
      kind: "kubernetes",
      image: `harbor.internal/worker@sha256:${"b".repeat(64)}`,
      dataRoot: "/data",
      namespace: "humanthread",
      dataClaim: "worker-data",
      imagePullSecret: "harbor-registry",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
    })).toMatchObject({ start: expect.any(Function), restart: expect.any(Function), destroy: expect.any(Function) });
  });
});
