import { generateKeyPairSync, sign as nodeSign } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { installMarketplacePlugin, type MarketplaceInstallDependencies } from "./marketplace";

const DIGEST = `sha256:${"d".repeat(64)}`;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_PEM = publicKey.export({ format: "pem", type: "spki" }).toString();

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    packageId: "io.humanthread.video",
    version: "1.2.3",
    displayName: "Video tools",
    description: "Deterministic video extension nodes",
    publisher: { id: "humanthread", displayName: "HumanThread" },
    compatibleHumanThreadVersions: { min: "0.1.0", max: "0.3.0" },
    runtime: { kind: "worker_process", protocolVersion: 1, entry: "dist/index.js" },
    nodes: [{
      nodeType: "video.trim@1",
      executionTarget: "worker",
      permissions: ["media.read", "media.write"],
      resourceRequirements: { cpu: 2, memoryMb: 1_024, diskMb: 1_024, timeoutMs: 60_000 },
    }],
    integrity: { digest: DIGEST },
    ...overrides,
  };
}

function signatureFor(digest: string): string {
  return nodeSign(null, Buffer.from(`humanthread-plugin-v1\0${digest}`, "utf8"), privateKey).toString("base64");
}

function plugin(overrides: {
  manifest?: unknown;
  digest?: string;
  signature?: { keyId: string; value: string } | null;
  entries?: readonly { path: string; content: string }[];
} = {}) {
  const digest = overrides.digest ?? DIGEST;
  return {
    archive: { digest, entries: overrides.entries },
    manifest: overrides.manifest ?? manifest(),
    signature: overrides.signature === undefined
      ? { keyId: "marketplace-2026", value: signatureFor(digest) }
      : overrides.signature,
  };
}

function dependencies(overrides: Partial<MarketplaceInstallDependencies> = {}): MarketplaceInstallDependencies {
  return {
    trustRoots: [{ keyId: "marketplace-2026", publicKey: PUBLIC_PEM, publisherId: "humanthread" }],
    humanThreadVersion: "0.2.0",
    grantedPermissions: () => ["media.read", "media.write", "workspace.read"],
    resourceLimits: { maxCpu: 4, maxMemoryMb: 4_096, maxDiskMb: 8_192, maxTimeoutMs: 120_000 },
    now: () => new Date("2026-11-04T00:00:00.000Z"),
    ...overrides,
  };
}

describe("插件市场安装门禁", () => {
  it("签名、digest、schema、兼容性、资源和权限全部通过时安装并审计", async () => {
    const recordAudit = vi.fn();
    const installed = await installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ recordAudit }),
    );
    expect(installed).toMatchObject({
      packageId: "io.humanthread.video",
      version: "1.2.3",
      digest: DIGEST,
      projectId: "project-1",
      signatureKeyId: "marketplace-2026",
      permissions: ["media.read", "media.write"],
      installedAt: "2026-11-04T00:00:00.000Z",
    });
    expect(installed.installationId).toMatch(/^[a-f0-9]{32}$/u);
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "installed",
      packageId: "io.humanthread.video",
      version: "1.2.3",
      projectId: "project-1",
    }));
  });

  it("unsigned 插件被拒绝（plugin_signature_invalid）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin({ signature: null }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_signature_invalid" });
  });

  it("签名与 digest 不符时被拒绝（plugin_signature_invalid）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin({ signature: { keyId: "marketplace-2026", value: signatureFor(`sha256:${"e".repeat(64)}`) } }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_signature_invalid" });
  });

  it("未知、撤销或发布者不符的信任根被拒绝（plugin_signature_untrusted）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin({ signature: { keyId: "unknown-key", value: signatureFor(DIGEST) } }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_signature_untrusted" });

    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ trustRoots: [{ keyId: "marketplace-2026", publicKey: PUBLIC_PEM, revokedAt: "2026-01-01T00:00:00.000Z" }] }),
    )).rejects.toMatchObject({ code: "plugin_signature_untrusted" });

    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ trustRoots: [{ keyId: "marketplace-2026", publicKey: PUBLIC_PEM, publisherId: "other-publisher" }] }),
    )).rejects.toMatchObject({ code: "plugin_signature_untrusted" });
  });

  it("清单 digest 与制品 digest 不一致时被拒绝（plugin_digest_mismatch）", async () => {
    const otherDigest = `sha256:${"f".repeat(64)}`;
    await expect(installMarketplacePlugin(
      {
        package: plugin({ manifest: manifest({ integrity: { digest: DIGEST } }), digest: otherDigest }),
        projectId: "project-1",
      },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_digest_mismatch" });
  });

  it("清单 schema 非法时被拒绝（plugin_schema_invalid）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin({ manifest: manifest({ packageId: "Invalid Id" }) }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_schema_invalid" });
    await expect(installMarketplacePlugin(
      {
        package: plugin({ manifest: manifest({ nodes: [{ ...(manifest().nodes as Record<string, unknown>[])[0], permissions: ["root.everything"] }] }) }),
        projectId: "project-1",
      },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_schema_invalid" });
  });

  it("与网关版本不兼容时被拒绝（plugin_incompatible）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ humanThreadVersion: "0.4.0" }),
    )).rejects.toMatchObject({ code: "plugin_incompatible" });
  });

  it("credential.use 未声明作用域时被拒绝（plugin_scope_missing）", async () => {
    const withCredentialUse = manifest({
      nodes: [{
        nodeType: "video.upload@1",
        executionTarget: "worker",
        permissions: ["credential.use"],
        resourceRequirements: { timeoutMs: 60_000 },
      }],
    });
    await expect(installMarketplacePlugin(
      { package: plugin({ manifest: withCredentialUse }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_scope_missing" });
  });

  it("项目未授权的权限被拒绝（plugin_permission_denied，越权插件）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ grantedPermissions: () => ["media.read"] }),
    )).rejects.toMatchObject({ code: "plugin_permission_denied" });
  });

  it("资源要求超过项目上限时被拒绝（plugin_resource_insufficient）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "project-1" },
      dependencies({ resourceLimits: { maxCpu: 1 } }),
    )).rejects.toMatchObject({ code: "plugin_resource_insufficient" });
  });

  it("插件包路径越界或重复时被拒绝（plugin_archive_invalid）", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin({ entries: [{ path: "../evil.js", content: "x" }] }), projectId: "project-1" },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_archive_invalid" });
    await expect(installMarketplacePlugin(
      {
        package: plugin({
          entries: [
            { path: "dist/index.js", content: "x" },
            { path: "dist/index.js", content: "y" },
          ],
        }),
        projectId: "project-1",
      },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_archive_invalid" });
  });

  it("缺少项目 id 时拒绝安装", async () => {
    await expect(installMarketplacePlugin(
      { package: plugin(), projectId: "  " },
      dependencies(),
    )).rejects.toMatchObject({ code: "plugin_project_required" });
  });
});
