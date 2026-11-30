import { describe, expect, it } from "vitest";

import {
  checkHumanThreadCompatibility,
  compareSemver,
  pluginManifestSchema,
} from "./manifest";
import { validPluginManifest } from "./test-fixture";

describe("plugin manifest v1", () => {
  it("accepts a strict worker plugin", () => {
    expect(pluginManifestSchema.parse(validPluginManifest())).toMatchObject({
      packageId: "io.humanthread.video",
      runtime: { kind: "worker_process" },
      nodes: [{ nodeType: "video.trim@1" }],
    });
  });

  it("rejects unknown fields instead of silently ignoring them", () => {
    expect(pluginManifestSchema.safeParse({ ...validPluginManifest(), secrets: { token: "raw" } }).success).toBe(false);
  });

  it("rejects package paths that escape the archive", () => {
    const manifest = validPluginManifest();
    manifest.runtime.entry = "../dist/index.js";

    expect(pluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects undeclared permissions and duplicate permissions", () => {
    const manifest = validPluginManifest();
    manifest.nodes[0]!.permissions = ["media.read", "media.read", "filesystem.all"] as typeof manifest.nodes[0]["permissions"];

    expect(pluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("requires exact credential slots and purposes whenever credential.use is declared", () => {
    const missing = validPluginManifest();
    missing.nodes[0]!.permissions = ["credential.use"];
    expect(pluginManifestSchema.safeParse(missing).success).toBe(false);

    const valid = validPluginManifest();
    valid.nodes[0]!.permissions = ["credential.use"];
    Object.assign(valid.nodes[0]!, {
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    expect(pluginManifestSchema.parse(valid).nodes[0]!.credentialScopes).toEqual([
      { name: "GIT_TOKEN", purpose: "git" },
    ]);

    const unrelated = validPluginManifest();
    Object.assign(unrelated.nodes[0]!, {
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    });
    expect(pluginManifestSchema.safeParse(unrelated).success).toBe(false);
  });

  it("rejects case-insensitive node type collisions", () => {
    const manifest = validPluginManifest();
    manifest.nodes.push({ ...manifest.nodes[0]!, displayName: "Duplicate", nodeType: "VIDEO.TRIM@1" });

    expect(pluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects an empty permission list", () => {
    const manifest = validPluginManifest();
    manifest.nodes[0]!.permissions = [];

    expect(pluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("rejects automatic retries for unsafe nodes", () => {
    const manifest = validPluginManifest();
    manifest.nodes[0]!.retryPolicy = { maxAttempts: 2, backoff: "fixed", idempotency: "unsafe" };

    expect(pluginManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it("matches runtime kinds to their execution targets", () => {
    const workerWithPlatformNode = validPluginManifest();
    workerWithPlatformNode.nodes[0]!.executionTarget = "platform";
    expect(pluginManifestSchema.safeParse(workerWithPlatformNode).success).toBe(false);

    const container = validPluginManifest();
    container.runtime.kind = "platform_container";
    container.nodes[0]!.executionTarget = "platform";
    expect(pluginManifestSchema.safeParse(container).success).toBe(false);
    container.runtime = { ...container.runtime, image: "registry.example/plugin@sha256:" + "f".repeat(64) } as typeof container.runtime;
    expect(pluginManifestSchema.safeParse(container).success).toBe(true);
  });
});

describe("HumanThread compatibility", () => {
  it("accepts versions inside the declared interval and rejects exclusions", () => {
    const compatibility = validPluginManifest().compatibleHumanThreadVersions;

    expect(checkHumanThreadCompatibility("0.1.4", compatibility)).toEqual({ compatible: true });
    expect(checkHumanThreadCompatibility("0.1.5", compatibility)).toMatchObject({ compatible: false, code: "excluded_version" });
    expect(checkHumanThreadCompatibility("0.2.1", compatibility)).toMatchObject({ compatible: false, code: "version_too_new" });
    expect(checkHumanThreadCompatibility("0.0.9", compatibility)).toMatchObject({ compatible: false, code: "version_too_old" });
  });

  it("orders prerelease versions by SemVer precedence", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBeLessThan(0);
    expect(compareSemver("1.0.0-beta.11", "1.0.0-beta.2")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0+build.9", "1.0.0+build.1")).toBe(0);
  });

  it("does not treat a prerelease as its stable compatibility bound", () => {
    expect(checkHumanThreadCompatibility("1.0.0-alpha", { min: "1.0.0" })).toEqual({
      compatible: false,
      code: "version_too_old",
    });
  });
});
