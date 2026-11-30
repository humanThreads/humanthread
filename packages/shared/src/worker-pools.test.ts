import { describe, expect, it } from "vitest";

import { normalizePluginWorkerCapabilities, workerPoolRegistrationSchema } from "./worker-pools";

const PROCESS_EPOCH = "0123456789abcdef0123456789abcdef";

describe("worker pool registration contract", () => {
  it("accepts bounded Worker resource and network observations", () => {
    const parsed = workerPoolRegistrationSchema.parse(registration({
      resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
      networkPolicies: [{
        engine: "linux_netns",
        network: "allowlisted",
        targets: [{ host: "git.internal", port: 443, protocol: "https" }],
      }],
    }));

    expect(parsed.resources).toEqual({ cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 });
    expect(parsed.networkPolicies).toEqual([{
      engine: "linux_netns",
      network: "allowlisted",
      targets: [{ host: "git.internal", port: 443, protocol: "https" }],
    }]);
  });

  it("persists the Worker data boundaries independently from its network observations", () => {
    const parsed = workerPoolRegistrationSchema.parse(registration({
      assetKinds: ["video", "text", "image"],
      secretScopes: ["project", "company"],
    }));

    expect(parsed.assetKinds).toEqual(["image", "text", "video"]);
    expect(parsed.secretScopes).toEqual(["company", "project"]);
    expect(workerPoolRegistrationSchema.safeParse(registration({
      assetKinds: ["database"],
    })).success).toBe(false);
  });

  it("rejects malformed or unbounded Worker resource observations", () => {
    expect(workerPoolRegistrationSchema.safeParse(registration({
      resources: { cpu: 0, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
    })).success).toBe(false);
    expect(workerPoolRegistrationSchema.safeParse(registration({
      networkPolicies: [{ engine: "linux_netns", network: "allowlisted", targets: [{ host: "x", port: 70000, protocol: "https" }] }],
    })).success).toBe(false);
  });

  it("accepts a 32-character lowercase hex process generation", () => {
    const parsed = workerPoolRegistrationSchema.parse({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: PROCESS_EPOCH,
    });

    expect(parsed.processEpoch).toBe(PROCESS_EPOCH);
  });

  it("carries the resolved Codex profile so the platform can attribute a version", () => {
    const parsed = workerPoolRegistrationSchema.parse({
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: PROCESS_EPOCH,
      codexProfile: "standard-verified",
      codexVersion: "0.160.0",
    });

    expect(parsed.codexProfile).toBe("standard-verified");
    expect(parsed.codexVersion).toBe("0.160.0");
  });

  it("rejects an oversized Codex profile or version", () => {
    const base = {
      instanceId: "worker-1",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: PROCESS_EPOCH,
    };

    // 画像名与版本会进会话表与日志，长度上限必须显式拒绝而不是截断。
    expect(workerPoolRegistrationSchema.safeParse({ ...base, codexProfile: "p".repeat(65) }).success).toBe(false);
    expect(workerPoolRegistrationSchema.safeParse({ ...base, codexVersion: "1".repeat(33) }).success).toBe(false);
  });

  it("rejects a missing, uppercase, or wrongly sized process generation", () => {
    const base = { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1 };

    expect(workerPoolRegistrationSchema.safeParse(base).success).toBe(false);
    expect(workerPoolRegistrationSchema.safeParse({
      ...base,
      processEpoch: PROCESS_EPOCH.toUpperCase(),
    }).success).toBe(false);
    expect(workerPoolRegistrationSchema.safeParse({
      ...base,
      processEpoch: PROCESS_EPOCH.slice(0, 31),
    }).success).toBe(false);
  });

  it("accepts and deterministically sorts exact plugin capabilities", () => {
    const first = pluginCapability({ packageId: "io.example.b", nodeType: "io.example.b.run@1" });
    const second = pluginCapability({ packageId: "io.example.a", nodeType: "io.example.a.run@1" });
    expect(normalizePluginWorkerCapabilities([first, second])).toEqual([second, first]);
  });

  it("rejects conflicting duplicate plugin capability identities", () => {
    const capability = pluginCapability();
    expect(() => normalizePluginWorkerCapabilities([
      capability,
      { ...capability, digest: `sha256:${"b".repeat(64)}` },
    ])).toThrow(expect.objectContaining({ code: "plugin_capability_conflict" }));
  });

  it("rejects an unsupported protocol or unhealthy plugin capability", () => {
    const capability = pluginCapability();
    expect(workerPoolRegistrationSchema.safeParse(registration({
      pluginCapabilities: [{ ...capability, protocolVersion: 2 }],
    })).success).toBe(false);
    expect(workerPoolRegistrationSchema.safeParse(registration({
      pluginCapabilities: [{ ...capability, healthy: false }],
    })).success).toBe(false);
  });
});

function pluginCapability(overrides: Partial<{
  packageId: string;
  version: string;
  digest: string;
  nodeType: string;
  protocolVersion: 1;
  healthy: boolean;
  isolation: Array<{ engine: "linux_netns" | "kubernetes_network_policy"; network: "none" | "allowlisted" | "internet"; healthy: boolean }>;
}> = {}) {
  return {
    packageId: "io.humanthread.examples.video-trim",
    version: "0.1.0",
    digest: `sha256:${"a".repeat(64)}`,
    nodeType: "io.humanthread.examples.video.trim@1",
    protocolVersion: 1 as const,
    isolation: [{ engine: "linux_netns" as const, network: "none" as const, healthy: true }],
    healthy: true,
    ...overrides,
  };
}

function registration(overrides: Record<string, unknown> = {}) {
  return {
    instanceId: "worker-1",
    capabilities: {},
    requestedConcurrency: 1,
    processEpoch: PROCESS_EPOCH,
    ...overrides,
  };
}
