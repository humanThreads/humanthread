import { describe, expect, it } from "vitest";

import { workerExecutionSnapshotSchema } from "./worker-execution-snapshot";

const snapshot = {
  version: 1,
  workerPoolId: "a".repeat(32),
  resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
  repository: {
    url: "https://github.com/humanthread/disaster.git",
    branch: "main",
    branchPolicy: { allowedBranches: ["main", "2026-HUMANTHR1100008"] },
  },
  model: {
    provider: "codex",
    siteId: "b".repeat(32),
    endpoint: "https://codex.example.com/v1",
    apiKeyReference: "c".repeat(32),
    model: "gpt-5.2-codex",
    reasoningEffort: "high",
  },
  resources: { gpu: true, unityBuild: true },
  deliveryPolicy: { requireGitDelivery: true },
  grants: [],
  logPolicy: { redactCredentials: true },
};

describe("worker execution snapshot", () => {
  it("accepts codex, deepseek and claude execution snapshots", () => {
    for (const provider of ["codex", "deepseek", "claude"] as const) {
      expect(workerExecutionSnapshotSchema.safeParse({
        ...snapshot,
        model: { ...snapshot.model, provider },
      }).success).toBe(true);
    }
  });

  it("accepts only the platform-owned Git sync contract", () => {
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      repository: {
        ...snapshot.repository,
        sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
      },
    }).success).toBe(true);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      repository: {
        ...snapshot.repository,
        sync: { version: 1, remote: "origin", policy: "reset_hard", branch: "main" },
      },
    }).success).toBe(false);
  });

  it("accepts a Worker-owned standard action without a model runtime", () => {
    const { model: _model, ...snapshotWithoutModel } = snapshot;

    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshotWithoutModel,
      repository: {
        ...snapshot.repository,
        sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
      },
    }).success).toBe(true);
  });

  it("rejects an unsupported provider", () => {
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      model: { ...snapshot.model, provider: "openai" },
    }).success).toBe(false);
  });

  it("requires a configured endpoint, key reference, model, and reasoning effort", () => {
    expect(workerExecutionSnapshotSchema.parse(snapshot)).toMatchObject({
      workerPoolId: "a".repeat(32),
      model: {
        endpoint: "https://codex.example.com/v1",
        model: "gpt-5.2-codex",
        reasoningEffort: "high",
      },
    });
    expect(workerExecutionSnapshotSchema.parse({ ...snapshot, workerInstanceId: "worker-01" })).toMatchObject({
      workerInstanceId: "worker-01",
    });
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      model: { ...snapshot.model, reasoningEffort: undefined },
    }).success).toBe(false);
  });

  it("requires the exact frozen ResourcePolicy version selected for the Worker", () => {
    expect(workerExecutionSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(workerExecutionSnapshotSchema.parse(snapshot).resourcePolicyVersion)
      .toBe(`sha256:${"9".repeat(64)}`);
    const { resourcePolicyVersion: _version, ...withoutPolicyVersion } = snapshot;
    expect(workerExecutionSnapshotSchema.safeParse(withoutPolicyVersion).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      resourcePolicyVersion: "project-policy-latest",
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      resourcePolicy: { allowedWorkerPoolIds: ["a".repeat(32)] },
    }).success).toBe(false);
  });

  it("rejects raw model credentials from an immutable persisted snapshot", () => {
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      model: { ...snapshot.model, apiKey: "sk-not-persisted" },
    }).success).toBe(false);
  });

  it("rejects model endpoints that can alter the configured provider route", () => {
    for (const endpoint of [
      "https://key@codex.example.com/v1",
      "https://codex.example.com/v1?tenant=other",
      "https://codex.example.com/v1#alternate-route",
    ]) {
      expect(workerExecutionSnapshotSchema.safeParse({
        ...snapshot,
        model: { ...snapshot.model, endpoint },
      }).success).toBe(false);
    }
  });

  it("rejects invalid branch policy patterns", () => {
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      repository: {
        ...snapshot.repository,
        branchPolicy: { allowedBranches: ["feature name"] },
      },
    }).success).toBe(false);
  });

  it("requires immutable GPU and Unity resource declarations", () => {
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      resources: { gpu: true },
    }).success).toBe(false);
  });

  it("freezes the exact plugin package, installation version and project grant used by a Run", () => {
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.video",
      version: "1.2.3",
      digest: `sha256:${"1".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.video.trim@1",
      entry: "dist/index.js",
      permissions: ["media.read", "media.write", "credential.use"],
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      projectGrantId: "2".repeat(32),
      networkPolicy: "none",
      package: {
        objectKey: `plugin-packages/${"4".repeat(32)}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "5".repeat(64),
        provider: "s3",
        scanStatus: "pending_scan",
        expiresAt: "2026-10-27T02:00:00.000Z",
      },
    };

    expect(workerExecutionSnapshotSchema.safeParse({ ...snapshot, plugin }).success).toBe(true);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, permissions: ["media.read"] },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, permissions: ["media.read", "credential.use"], credentialScopes: [] },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, credentialScopes: undefined },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({ ...snapshot, plugin: { ...plugin, digest: "latest" } }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({ ...snapshot, plugin: { ...plugin, projectGrantId: undefined } }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({ ...snapshot, plugin: { ...plugin, rawPrivateKey: "not-allowed" } }).success).toBe(false);
  });

  it("requires the frozen plugin node type and download facts without credentials", () => {
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.video",
      version: "1.2.3",
      digest: `sha256:${"1".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.video.trim@1",
      entry: "dist/index.js",
      permissions: ["media.read"],
      credentialScopes: [],
      projectGrantId: "2".repeat(32),
      networkPolicy: "none",
      package: {
        objectKey: `plugin-packages/${"4".repeat(32)}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "5".repeat(64),
        provider: "local",
        scanStatus: "pending_scan",
        expiresAt: "2026-10-27T02:00:00.000Z",
      },
    };
    expect(workerExecutionSnapshotSchema.safeParse({ ...snapshot, plugin }).success).toBe(true);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, entry: "../outside.js" },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, package: { ...plugin.package, url: "https://storage.example.com/?sig=secret" } },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, package: { ...plugin.package, credentials: { password: "secret" } } },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, package: { ...plugin.package, archiveSha256: "not-a-digest" } },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, package: { ...plugin.package, provider: "worker-chosen" } },
    }).success).toBe(false);
    expect(workerExecutionSnapshotSchema.safeParse({
      ...snapshot,
      plugin: { ...plugin, networkPolicy: undefined },
    }).success).toBe(false);
  });
});
