export const testDigest = (character: string) => `sha256:${character.repeat(64)}`;

export function validPluginManifest() {
  return {
    schemaVersion: 1,
    packageId: "io.humanthread.video",
    version: "1.2.3",
    displayName: "Video tools",
    description: "Deterministic video extension nodes",
    license: {
      spdx: "Apache-2.0",
      redistributable: true,
      licenseFile: "LICENSE",
    },
    publisher: {
      id: "humanthread",
      displayName: "HumanThread",
      homepage: "https://www.humanthread.cn",
    },
    compatibleHumanThreadVersions: {
      min: "0.1.0",
      max: "0.2.0",
      excluded: ["0.1.5"],
    },
    runtime: {
      kind: "worker_process",
      protocolVersion: 1,
      entry: "dist/index.js",
    },
    nodes: [{
      nodeType: "video.trim@1",
      displayName: "Trim video",
      description: "Trim a video to a bounded interval",
      executionTarget: "worker",
      inputSchema: { path: "schemas/input.json", dialect: "2020-12", digest: testDigest("a") },
      outputSchema: { path: "schemas/output.json", dialect: "2020-12", digest: testDigest("b") },
      configSchema: { path: "schemas/config.json", dialect: "2020-12", digest: testDigest("c") },
      uiSchema: { path: "schemas/ui.json", dialect: "2020-12", digest: testDigest("d") },
      permissions: ["media.read", "media.write"],
      resourceRequirements: { cpu: 2, memoryMb: 2_048, diskMb: 10_240, network: "none", timeoutMs: 60_000 },
      retryPolicy: { maxAttempts: 2, backoff: "exponential", idempotency: "conditional" },
      costPolicy: { meter: "duration", unit: "second" },
    }],
    integrity: { digest: testDigest("e") },
  };
}

