import {
  createHash,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validPluginManifest } from "@humanthread/plugin-sdk/test-fixture";
import {
  pluginSignatureMessage,
  verifyPluginPackageSignature,
} from "@humanthread/shared";
import { withPackageIntegrity, pluginManifestSchema } from "@humanthread/plugin-sdk";
import { packPluginPackage } from "@humanthread/plugin-sdk";
import { describe, expect, it } from "vitest";

import {
  disablePlugin,
  enablePlugin,
  generatePluginTrustRootFixture,
  getPluginPackageVersionCatalog,
  getPluginInstallationHistory,
  grantPluginToProject,
  installPlugin,
  listPluginInstallations,
  listPluginTrustRoots,
  registerPluginPackageArchive,
  resolveProjectPluginExecutionFacts,
  rollbackPlugin,
  registerPluginPackageVersion,
  registerPluginTrustRoot,
  revokePluginProjectGrant,
  revokePluginTrustRoot,
  uninstallPlugin,
  upgradePlugin,
  inspectPluginPackageArchive,
  type PluginInstallationDependencies,
} from "./plugin-installations";

const NOW = new Date("2026-10-27T08:00:00.000Z");

function fixture() {
  const packageVersions = new Map<string, Record<string, any>>();
  const trustRoots = new Map<string, Record<string, any>>();
  const tx = {
    pluginTrustRoot: {
      findMany: async ({ where }: any) => [...trustRoots.values()].filter((root) => (
        root.companyId === where.companyId
        && root.publisherId === where.publisherId
        && (!where.status || root.status === where.status)
      )),
    },
    pluginPackageVersion: {
      findUnique: async ({ where }: any) => {
        const key = where.companyId_packageId_version;
        return key ? packageVersions.get(`${key.companyId}@${key.packageId}@${key.version}`) ?? null : null;
      },
      create: async ({ data }: any) => {
        const row = { ...data };
        packageVersions.set(`${row.companyId}@${row.packageId}@${row.version}`, row);
        return row;
      },
    },
  };
  const dependencies: PluginInstallationDependencies = {
    db: {
      $transaction: async (callback: any) => callback(tx),
    } as any,
    createId: (parts) => createHash("md5").update(parts.join("\0")).digest("hex"),
    verifySignature: () => undefined,
  };
  return { packageVersions, trustRoots, dependencies };
}

function signedPackage(compatibleHumanThreadVersions?: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const manifest = validPluginManifest();
  if (compatibleHumanThreadVersions) manifest.compatibleHumanThreadVersions = { min: compatibleHumanThreadVersions };
  const digest = manifest.integrity.digest;
  return {
    manifest,
    digest,
    publicKeyJwk: publicKey.export({ format: "jwk" }),
    signature: sign(null, Buffer.from(pluginSignatureMessage(digest)), privateKey).toString("base64"),
  };
}

describe("plugin package version repository", () => {
  it("persists a signed immutable package version compatible with 0.1.7 and a 32-character MD5 identifier", async () => {
    const state = fixture();
    const signed = signedPackage("0.1.7");
    state.trustRoots.set("root", {
      id: "9".repeat(32),
      companyId: "company_1",
      publisherId: "humanthread",
      publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64),
      notBefore: new Date("2026-10-01T00:00:00.000Z"),
      expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null,
      status: "active",
    });

    const result = await registerPluginPackageVersion({
      companyId: "company_1",
      actorUserId: "user_admin",
      manifest: signed.manifest,
      digest: signed.digest,
      signature: signed.signature,
      now: NOW,
    }, state.dependencies);

    expect(result).toMatchObject({
      packageId: "io.humanthread.video",
      version: "1.2.3",
      digest: signed.digest,
      publisherId: "humanthread",
      signatureStatus: "trusted",
      replayed: false,
    });
    const [stored] = [...state.packageVersions.values()];
    expect(stored).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9]{32}$/u),
      trustRootId: "9".repeat(32),
      companyId: "company_1",
    });
    expect(JSON.stringify(result)).not.toContain("publicKeyJwk");
  });

  it("returns the existing record for the same package, version and digest", async () => {
    const state = fixture();
    const signed = signedPackage();
    state.trustRoots.set("root", {
      id: "9".repeat(32), companyId: "company_1", publisherId: "humanthread", publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64), notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null, status: "active",
    });
    const input = {
      companyId: "company_1", actorUserId: "user_admin", manifest: signed.manifest, digest: signed.digest,
      signature: signed.signature, now: NOW,
    };

    await registerPluginPackageVersion(input, state.dependencies);
    await expect(registerPluginPackageVersion(input, state.dependencies)).resolves.toMatchObject({ replayed: true });
    expect(state.packageVersions.size).toBe(1);
  });

  it("rejects an immutable package version whose digest changes", async () => {
    const state = fixture();
    const signed = signedPackage();
    state.trustRoots.set("root", {
      id: "9".repeat(32), companyId: "company_1", publisherId: "humanthread", publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64), notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null, status: "active",
    });
    await registerPluginPackageVersion({
      companyId: "company_1", actorUserId: "user_admin", manifest: signed.manifest, digest: signed.digest,
      signature: signed.signature, now: NOW,
    }, state.dependencies);

    const changedDigest = `sha256:${"b".repeat(64)}`;
    const changedManifest = pluginManifestSchema.parse(withPackageIntegrity(signed.manifest, changedDigest));
    await expect(registerPluginPackageVersion({
      companyId: "company_1",
      actorUserId: "user_admin",
      manifest: changedManifest,
      digest: changedDigest,
      signature: signed.signature,
      now: NOW,
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_version_digest_conflict" });
  });

  it.each([
    ["expired", "plugin_trust_root_expired", {
      status: "active",
      notBefore: new Date("2026-10-01T00:00:00.000Z"),
      expiresAt: new Date("2026-10-27T08:00:00.000Z"),
      revokedAt: null,
    }],
    ["revoked", "plugin_trust_root_revoked", {
      status: "revoked",
      notBefore: new Date("2026-10-01T00:00:00.000Z"),
      expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: new Date("2026-10-20T00:00:00.000Z"),
    }],
  ])("preserves a stable error for an %s company trust root", async (_label, code, trustRootState) => {
    const state = fixture();
    state.dependencies.verifySignature = verifyPluginPackageSignature;
    const signed = signedPackage();
    state.trustRoots.set("root", {
      id: "9".repeat(32),
      companyId: "company_1",
      publisherId: "humanthread",
      publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64),
      ...trustRootState,
    });

    await expect(registerPluginPackageVersion({
      companyId: "company_1",
      actorUserId: "user_admin",
      manifest: signed.manifest,
      digest: signed.digest,
      signature: signed.signature,
      now: NOW,
    }, state.dependencies)).rejects.toMatchObject({ code });
    expect(state.packageVersions.size).toBe(0);
  });

  it("keeps equal package versions isolated between companies, including generated identifiers", async () => {
    const state = fixture();
    const signed = signedPackage();
    for (const companyId of ["company_1", "company_2"]) {
      state.trustRoots.set(companyId, {
        id: companyId === "company_1" ? "9".repeat(32) : "8".repeat(32),
        companyId,
        publisherId: "humanthread",
        publicKeyJwk: signed.publicKeyJwk,
        fingerprint: "f".repeat(64),
        notBefore: new Date("2026-10-01T00:00:00.000Z"),
        expiresAt: new Date("2026-11-01T00:00:00.000Z"),
        revokedAt: null,
        status: "active",
      });
    }
    const input = {
      actorUserId: "user_admin", manifest: signed.manifest, digest: signed.digest,
      signature: signed.signature, now: NOW,
    };

    const first = await registerPluginPackageVersion({ ...input, companyId: "company_1" }, state.dependencies);
    const second = await registerPluginPackageVersion({ ...input, companyId: "company_2" }, state.dependencies);

    expect(first.companyId).toBe("company_1");
    expect(second.companyId).toBe("company_2");
    expect(first.id).not.toBe(second.id);
    expect(state.packageVersions.size).toBe(2);
  });
});

describe("plugin trust root and offline package registration", () => {
  it("registers a company trust root from public material and revokes it without deleting history", async () => {
    const trustRoots = new Map<string, Record<string, any>>();
    const tx = {
      pluginTrustRoot: {
        findUnique: async ({ where }: any) => trustRoots.get(where.id) ?? null,
        create: async ({ data }: any) => { trustRoots.set(data.id, { ...data }); return data; },
        updateMany: async ({ where, data }: any) => {
          const row = trustRoots.get(where.id);
          if (!row || row.companyId !== where.companyId || row.status !== where.status) return { count: 0 };
          trustRoots.set(where.id, { ...row, ...data });
          return { count: 1 };
        },
        findMany: async ({ where }: any) => [...trustRoots.values()].filter((row) => row.companyId === where.companyId),
      },
    };
    const dependencies = {
      db: { $transaction: async (callback: any) => callback(tx) },
      createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"),
      verifySignature: () => undefined,
    } as any;
    const keys = generatePluginTrustRootFixture();

    const root = await registerPluginTrustRoot({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      publisherId: "humanthread", publicKeyJwk: keys.publicKeyJwk,
      notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"), now: NOW,
    }, dependencies);
    expect(root).toMatchObject({ companyId: "company_1", publisherId: "humanthread", status: "active" });
    expect(JSON.stringify(root)).not.toContain(keys.privateKeyPem);

    await revokePluginTrustRoot({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin", trustRootId: root.id, now: new Date("2026-10-27T09:00:00.000Z"),
    }, dependencies);
    await expect(listPluginTrustRoots({ companyId: "company_1" }, dependencies)).resolves.toEqual([
      expect.objectContaining({ id: root.id, status: "revoked", revokedAt: "2026-10-27T09:00:00.000Z" }),
    ]);
  });

  it("returns a stable conflict when another request registers the same trust root", async () => {
    const dependencies = {
      db: {
        $transaction: async (callback: any) => callback({
          pluginTrustRoot: {
            create: async () => {
              throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
            },
          },
        }),
      },
      createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"),
      verifySignature: () => undefined,
    } as any;
    const keys = generatePluginTrustRootFixture();

    await expect(registerPluginTrustRoot({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      publisherId: "humanthread", publicKeyJwk: keys.publicKeyJwk,
      notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"), now: NOW,
    }, dependencies)).rejects.toMatchObject({ code: "plugin_trust_root_conflict" });
  });

  it("registers only the manifest returned by server-side archive inspection", async () => {
    const state = fixture();
    const signed = signedPackage();
    state.trustRoots.set("root", {
      id: "9".repeat(32), companyId: "company_1", publisherId: "humanthread", publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64), notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null, status: "active",
    });
    let inspectedPath = "";
    const dependencies = {
      ...state.dependencies,
      inspectPackage: async (archivePath: string) => {
        inspectedPath = archivePath;
        return { digest: signed.digest, manifest: signed.manifest, files: ["humanthread-plugin.json"] };
      },
    } as any;

    const result = await registerPluginPackageArchive({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      packageVersionId: state.dependencies.createId([
        "plugin-package-version", "company_1", signed.manifest.packageId, signed.manifest.version,
      ]),
      archivePath: "/tmp/video-tools.htplugin", signature: signed.signature, now: NOW,
    }, dependencies);

    expect(inspectedPath).toBe("/tmp/video-tools.htplugin");
    expect(result).toMatchObject({ packageId: "io.humanthread.video", digest: signed.digest, signatureStatus: "trusted" });
  });

  it("inspects a package and derives its deterministic upload ID before persistence", async () => {
    const signed = signedPackage();
    const state = fixture();
    state.dependencies.inspectPackage = async () => ({
      digest: signed.digest,
      manifest: signed.manifest,
      files: ["humanthread-plugin.json"],
      archive: { byteSize: 8192, sha256: "c".repeat(64) },
    });

    const result = await inspectPluginPackageArchive({
      companyId: "company_1",
      actorUserId: "user_admin",
      actorRole: "admin",
      archivePath: "/tmp/video-tools.htplugin",
    }, state.dependencies);

    expect(result).toMatchObject({
      packageVersionId: state.dependencies.createId([
        "plugin-package-version",
        "company_1",
        signed.manifest.packageId,
        signed.manifest.version,
      ]),
      digest: signed.digest,
      manifest: { packageId: signed.manifest.packageId, version: signed.manifest.version },
      archive: { byteSize: 8192, sha256: "c".repeat(64) },
    });
  });

  it("inspects a real offline archive and rejects a client-declared manifest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "htplugin-db-"));
    try {
      const signed = signedPackage();
      const state = fixture();
      state.trustRoots.set("root", {
        id: "9".repeat(32), companyId: "company_1", publisherId: "humanthread", publicKeyJwk: signed.publicKeyJwk,
        fingerprint: "f".repeat(64), notBefore: new Date("2026-10-01T00:00:00.000Z"), expiresAt: new Date("2026-11-01T00:00:00.000Z"),
        revokedAt: null, status: "active",
      });
      const schemas = {
        "schemas/input.json": '{"type":"object"}\n',
        "schemas/output.json": '{"type":"object"}\n',
        "schemas/config.json": '{"type":"object"}\n',
        "schemas/ui.json": '{"type":"object"}\n',
      };
      const manifest = withPackageIntegrity(signed.manifest, signed.digest);
      for (const node of manifest.nodes) {
        node.inputSchema.digest = `sha256:${createHash("sha256").update(schemas["schemas/input.json"]).digest("hex")}`;
        node.outputSchema.digest = `sha256:${createHash("sha256").update(schemas["schemas/output.json"]).digest("hex")}`;
        node.configSchema.digest = `sha256:${createHash("sha256").update(schemas["schemas/config.json"]).digest("hex")}`;
        node.uiSchema.digest = `sha256:${createHash("sha256").update(schemas["schemas/ui.json"]).digest("hex")}`;
      }
      const files = {
        "humanthread-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
        "dist/index.js": "export async function execute() { return {}; }\n",
        ...schemas,
        "LICENSE": "Apache License 2.0\n",
      };
      await Promise.all(Object.entries(files).map(async ([path, content]) => {
        const { mkdir, writeFile } = await import("node:fs/promises");
        await mkdir(join(directory, path, ".."), { recursive: true });
        await writeFile(join(directory, path), content);
      }));
      const archivePath = join(directory, "plugin.htplugin");
      const packed = await packPluginPackage({ directory, output: archivePath });
    const result = await registerPluginPackageArchive({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      packageVersionId: state.dependencies.createId([
        "plugin-package-version", "company_1", signed.manifest.packageId, signed.manifest.version,
      ]),
      archivePath, signature: signed.signature, now: NOW,
    }, state.dependencies);
    expect(result).toMatchObject({ packageId: "io.humanthread.video", digest: packed.digest, replayed: false });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists the inspected archive and exact object-storage facts", async () => {
    const signed = signedPackage();
    const state = fixture();
    state.trustRoots.set("root", {
      id: "9".repeat(32),
      companyId: "company_1",
      publisherId: "humanthread",
      publicKeyJwk: signed.publicKeyJwk,
      fingerprint: "f".repeat(64),
      notBefore: new Date("2026-10-01T00:00:00.000Z"),
      expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null,
      status: "active",
    });
    state.dependencies.inspectPackage = async () => ({
      digest: signed.digest,
      manifest: signed.manifest,
      files: ["humanthread-plugin.json", "dist/index.js"],
      archive: { byteSize: 8192, sha256: "c".repeat(64) },
    });

    await registerPluginPackageArchive({
      companyId: "company_1",
      actorUserId: "user_admin",
      actorRole: "admin",
      packageVersionId: state.dependencies.createId([
        "plugin-package-version", "company_1", signed.manifest.packageId, signed.manifest.version,
      ]),
      archivePath: "/tmp/video-tools.htplugin",
      signature: signed.signature,
      now: NOW,
      archive: {
        objectKey: "plugin-packages/2e5d2e7c84e74798a2df5a865c310cdc.htplugin",
        byteSize: 8192,
        sha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
      },
    }, state.dependencies);

    const row = [...state.packageVersions.values()][0];
    expect(row?.pluginArchive).toEqual({
      objectKey: "plugin-packages/2e5d2e7c84e74798a2df5a865c310cdc.htplugin",
      sizeBytes: 8192,
      archiveSha256: "c".repeat(64),
      provider: "s3",
      scanStatus: "passed",
    });
  });
});

describe("company plugin installation", () => {
  function installationFixture() {
    const installations = new Map<string, Record<string, any>>();
    const versions = new Map<string, Record<string, any>>();
    const receipts = new Map<string, Record<string, any>>();
    const audits: Record<string, any>[] = [];
    const packageVersionId = "2".repeat(32);
    const packageVersion = {
      id: packageVersionId,
      companyId: "company_1",
      trustRootId: "9".repeat(32),
      packageId: "io.humanthread.video",
      version: "1.2.3",
      displayName: "Video tools",
      digest: `sha256:${"a".repeat(64)}`,
      manifest: validPluginManifest(),
      permissions: ["media.read", "media.write"],
      publisherId: "humanthread",
      signatureStatus: "trusted",
      signature: "fixture-signature",
      createdAt: new Date("2026-10-27T08:00:00.000Z"),
    };
    const tx = {
      commandReceipt: {
        findUnique: async ({ where }: any) => receipts.get(where.id) ?? null,
        create: async ({ data }: any) => {
          receipts.set(data.id, { ...data });
          return data;
        },
        update: async ({ where, data }: any) => {
          const row = receipts.get(where.id);
          if (row) receipts.set(where.id, { ...row, ...data });
          return row;
        },
      },
      pluginPackageVersion: {
        findUnique: async ({ where }: any) => {
          const packageId = where.packageId_version?.packageId;
          const version = where.packageId_version?.version;
          if (packageId && version) return packageVersion.packageId === packageId && packageVersion.version === version ? packageVersion : null;
          return where.id === packageVersion.id ? packageVersion : null;
        },
      },
      companyPluginInstallation: {
        findUnique: async ({ where }: any) => installations.get(where.id) ?? null,
        findFirst: async ({ where }: any) => [...installations.values()].find((row) => (
          (!where.id || row.id === where.id)
          && (!where.companyId || row.companyId === where.companyId)
          && (!where.packageVersionId || row.packageVersionId === where.packageVersionId)
        )) ?? null,
        findMany: async ({ where }: any) => [...installations.values()].filter((row) => !where.companyId || row.companyId === where.companyId),
        create: async ({ data }: any) => {
          installations.set(data.id, { ...data });
          return data;
        },
        updateMany: async ({ where, data }: any) => {
          const row = installations.get(where.id);
          if (!row || (where.companyId && row.companyId !== where.companyId) || (where.revision && row.revision !== where.revision)) return { count: 0 };
          installations.set(where.id, { ...row, ...data });
          return { count: 1 };
        },
      },
      companyPluginInstallationVersion: {
        create: async ({ data }: any) => {
          versions.set(data.id, { ...data });
          return data;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, row] of versions) {
            if ((!where.installationId || row.installationId === where.installationId)
              && (!where.status || row.status === where.status)) {
              versions.set(id, { ...row, ...data });
              count += 1;
            }
          }
          return { count };
        },
        findMany: async ({ where }: any) => [...versions.values()].filter((row) => !where.installationId || row.installationId === where.installationId),
      },
      pluginInstallationAudit: {
        create: async ({ data }: any) => {
          audits.push({ ...data });
          return data;
        },
        findMany: async ({ where }: any) => audits.filter((row) => !where.installationId || row.installationId === where.installationId),
      },
    };
    return {
      installations,
      versions,
      receipts,
      audits,
      packageVersionId,
      dependencies: {
        db: { $transaction: async (callback: any) => callback(tx) },
        createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"),
        verifySignature: () => undefined,
      } as any,
    };
  }

  it("lists and reads company-scoped installation history without leaking another company", async () => {
    const state = installationFixture();
    const installed = await installPlugin({
      commandId: "install-1", companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      packageVersionId: state.packageVersionId, now: NOW,
    }, state.dependencies);
    const listTx = {
      companyPluginInstallation: {
        findMany: async ({ where }: any) => [...state.installations.values()]
          .filter((row) => row.companyId === where.companyId)
          .map((row) => ({
            ...row,
            packageVersion: { version: "1.2.3", digest: `sha256:${"a".repeat(64)}` },
            _count: { projectGrants: 0 },
          })),
      },
    };
    const listDependencies = { ...state.dependencies, db: { $transaction: async (callback: any) => callback(listTx) } } as any;

    await expect(listPluginInstallations({ companyId: "company_1", userId: "user_viewer" }, listDependencies))
      .resolves.toEqual([expect.objectContaining({ id: installed.installationId, version: "1.2.3", grantedProjectCount: 0 })]);
    await expect(listPluginInstallations({ companyId: "company_2", userId: "user_viewer" }, listDependencies))
      .resolves.toEqual([]);

    const historyTx = {
      companyPluginInstallation: {
        findFirst: async ({ where }: any) => [...state.installations.values()].find((row) => row.id === where.id && row.companyId === where.companyId) ?? null,
      },
      companyPluginInstallationVersion: {
        findMany: async ({ where }: any) => [...state.versions.values()].filter((row) => row.installationId === where.installationId),
      },
      pluginInstallationAudit: {
        findMany: async ({ where }: any) => state.audits.filter((row) => row.installationId === where.installationId),
      },
    };
    const historyDependencies = { ...state.dependencies, db: { $transaction: async (callback: any) => callback(historyTx) } } as any;
    await expect(getPluginInstallationHistory({ companyId: "company_1", installationId: installed.installationId }, historyDependencies))
      .resolves.toMatchObject({ installationId: installed.installationId, versions: [expect.any(Object)], audits: [expect.any(Object)] });
    await expect(getPluginInstallationHistory({ companyId: "company_2", installationId: installed.installationId }, historyDependencies))
      .rejects.toMatchObject({ code: "plugin_installation_not_found" });
  });

  it("installs a trusted package for a company administrator and records history and audit", async () => {
    const state = installationFixture();

    const result = await installPlugin({
      commandId: "install-1",
      companyId: "company_1",
      actorUserId: "user_admin",
      actorRole: "admin",
      packageVersionId: state.packageVersionId,
      displayName: "Video tools",
      now: NOW,
    }, state.dependencies);

    expect(result).toMatchObject({
      installationId: expect.stringMatching(/^[a-f0-9]{32}$/u),
      revision: 1,
      status: "enabled",
      packageId: "io.humanthread.video",
      version: "1.2.3",
      replayed: false,
    });
    expect(state.versions.size).toBe(1);
    expect(state.audits).toEqual([expect.objectContaining({ action: "installed", actorUserId: "user_admin", revision: 1 })]);
  });

  it("replays a completed install command without creating another version or audit", async () => {
    const state = installationFixture();
    const input = {
      commandId: "install-1", companyId: "company_1", actorUserId: "user_admin", actorRole: "admin" as const,
      packageVersionId: state.packageVersionId, now: NOW,
    };

    const first = await installPlugin(input, state.dependencies);
    const replay = await installPlugin(input, state.dependencies);

    expect(replay).toEqual({ ...first, replayed: true });
    expect(state.versions.size).toBe(1);
    expect(state.audits).toHaveLength(1);
  });

  it("rejects a second install of the same package under a new command", async () => {
    const state = installationFixture();
    const base = {
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin" as const,
      packageVersionId: state.packageVersionId, now: NOW,
    };
    await installPlugin({ ...base, commandId: "install-1" }, state.dependencies);

    await expect(installPlugin({ ...base, commandId: "install-2" }, state.dependencies))
      .rejects.toMatchObject({ code: "plugin_installation_conflict" });
  });

  it("rejects company members who are not owners or admins", async () => {
    const state = installationFixture();

    await expect(installPlugin({
      commandId: "install-1", companyId: "company_1", actorUserId: "user_member", actorRole: "member",
      packageVersionId: state.packageVersionId, now: NOW,
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_installation_unauthorized" });
    expect(state.installations.size).toBe(0);
  });

  it("cannot install a package version owned by another company", async () => {
    const state = installationFixture();

    await expect(installPlugin({
      commandId: "install-1", companyId: "company_2", actorUserId: "user_admin", actorRole: "admin",
      packageVersionId: state.packageVersionId, now: NOW,
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_version_not_found" });
    expect(state.installations.size).toBe(0);
  });
});

describe("plugin installation schema", () => {
  it("uses fixed-width MD5 identifiers for package, install, history and audit records", async () => {
    const { readFile } = await import("node:fs/promises");
    const schema = await readFile(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
    const model = (name: string) => schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`, "u"))?.[1] ?? "";

    expect(model("PluginTrustRoot")).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(model("PluginTrustRoot")).toMatch(/companyId\s+String\s+@db\.VarChar\(64\)/u);
    expect(model("PluginPackageVersion")).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(model("PluginPackageVersion")).toMatch(/trustRootId\s+String\s+@db\.Char\(32\)/u);
    expect(model("PluginPackageVersion")).toMatch(/@@unique\(\[companyId, packageId, version\]\)/u);
    expect(model("CompanyPluginInstallation")).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(model("CompanyPluginInstallation")).toMatch(/packageVersionId\s+String\s+@db\.Char\(32\)/u);
    expect(model("CompanyPluginInstallationVersion")).toMatch(/installationId\s+String\s+@db\.Char\(32\)/u);
    expect(model("CompanyPluginInstallationVersion")).toMatch(/packageVersionId\s+String\s+@db\.Char\(32\)/u);
    expect(model("PluginInstallationAudit")).toMatch(/id\s+String\s+@id\s+@db\.Char\(32\)/u);
    expect(model("PluginInstallationAudit")).toMatch(/installationId\s+String\s+@db\.Char\(32\)/u);
  });
});

describe("plugin installation upgrades and rollbacks", () => {
  function upgradeFixture() {
    const installationId = "3".repeat(32);
    const v1 = "4".repeat(32);
    const v2 = "5".repeat(32);
    const installation = {
      id: installationId, companyId: "company_1", packageId: "io.humanthread.video", packageVersionId: v1,
      displayName: "Video tools", status: "enabled", revision: 1,
      createdAt: new Date("2026-10-27T08:00:00.000Z"), updatedAt: new Date("2026-10-27T08:00:00.000Z"),
    };
    const histories = new Map<string, Record<string, any>>([
      ["h1", { id: "6".repeat(32), installationId, packageVersionId: v1, status: "active", activatedByUserId: "user_admin", activatedAt: new Date("2026-10-27T08:00:00.000Z"), supersededAt: null }],
    ]);
    const v1Manifest = { ...validPluginManifest(), version: "1.0.0", integrity: { digest: `sha256:${"a".repeat(64)}` } };
    const v2Manifest = { ...validPluginManifest(), version: "2.0.0", integrity: { digest: `sha256:${"b".repeat(64)}` } };
    const packageVersions = new Map<string, Record<string, any>>([
      [v1, { id: v1, companyId: "company_1", packageId: "io.humanthread.video", version: "1.0.0", displayName: "Video tools", digest: `sha256:${"a".repeat(64)}`, manifest: v1Manifest, permissions: ["media.read"], signatureStatus: "trusted", publisherId: "humanthread" }],
      [v2, { id: v2, companyId: "company_1", packageId: "io.humanthread.video", version: "2.0.0", displayName: "Video tools", digest: `sha256:${"b".repeat(64)}`, manifest: v2Manifest, permissions: ["media.read", "media.write"], signatureStatus: "trusted", publisherId: "humanthread" }],
    ]);
    const receipts = new Map<string, Record<string, any>>();
    const audits: Record<string, any>[] = [];
    const tx = {
      commandReceipt: {
        findUnique: async ({ where }: any) => receipts.get(where.id) ?? null,
        create: async ({ data }: any) => { receipts.set(data.id, { ...data }); return data; },
        update: async ({ where, data }: any) => { const row = receipts.get(where.id); if (row) receipts.set(where.id, { ...row, ...data }); return row; },
      },
      companyPluginInstallation: {
        findFirst: async ({ where }: any) => (
          (!where.id || installation.id === where.id)
          && (!where.companyId || installation.companyId === where.companyId)
          && (!where.packageId || installation.packageId === where.packageId)
          && (!where.status || installation.status === where.status) ? installation : null
        ),
        updateMany: async ({ where, data }: any) => {
          if (installation.id !== where.id || installation.companyId !== where.companyId
            || (where.revision !== undefined && installation.revision !== where.revision)
            || (where.status !== undefined && installation.status !== where.status)) return { count: 0 };
          Object.assign(installation, data);
          return { count: 1 };
        },
      },
      companyPluginInstallationVersion: {
        findFirst: async ({ where }: any) => [...histories.values()].find((row) => (
          row.installationId === where.installationId
          && (!where.id || row.id === where.id)
          && (!where.packageVersionId || row.packageVersionId === where.packageVersionId)
        )) ?? null,
        create: async ({ data }: any) => { histories.set(data.id, { ...data }); return data; },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, row] of histories) {
            if ((!where.installationId || row.installationId === where.installationId)
              && (!where.status || row.status === where.status)) {
              histories.set(id, { ...row, ...data });
              count += 1;
            }
          }
          return { count };
        },
      },
      pluginPackageVersion: {
        findUnique: async ({ where }: any) => packageVersions.get(where.id) ?? null,
      },
      pluginInstallationAudit: {
        create: async ({ data }: any) => { audits.push({ ...data }); return data; },
      },
    };
    return { installationId, v1, v2, installation, histories, packageVersions, receipts, audits,
      dependencies: { db: { $transaction: async (callback: any) => callback(tx) }, createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"), verifySignature: () => undefined } as any };
  }

  it("upgrades to the next immutable version and supersedes the old history", async () => {
    const state = upgradeFixture();

    const result = await upgradePlugin({
      commandId: "upgrade-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1,
      packageVersionId: state.v2, now: new Date("2026-10-27T09:00:00.000Z"),
    }, state.dependencies);

    expect(result).toMatchObject({ revision: 2, version: "2.0.0", replayed: false });
    expect(state.installation.packageVersionId).toBe(state.v2);
    expect([...state.histories.values()].map((row) => row.status).sort()).toEqual(["active", "superseded"]);
    expect(state.audits[0]).toMatchObject({ action: "upgraded", revision: 2 });
  });

  it("rolls back to a historical version by creating a new activation without rewriting history", async () => {
    const state = upgradeFixture();
    await upgradePlugin({
      commandId: "upgrade-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1,
      packageVersionId: state.v2, now: new Date("2026-10-27T09:00:00.000Z"),
    }, state.dependencies);
    const v1History = [...state.histories.values()].find((row) => row.packageVersionId === state.v1)!;

    const result = await rollbackPlugin({
      commandId: "rollback-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 2,
      installationVersionId: v1History.id, now: new Date("2026-10-27T10:00:00.000Z"),
    }, state.dependencies);

    expect(result).toMatchObject({ revision: 3, version: "1.0.0", replayed: false });
    expect(state.histories.size).toBe(2);
    expect([...state.histories.values()].find((row) => row.packageVersionId === state.v1)).toMatchObject({ status: "active" });
    expect(state.audits.at(-1)).toMatchObject({ action: "rolled_back", revision: 3 });
  });

  it("rejects an outdated expected revision without changing the active version", async () => {
    const state = upgradeFixture();

    await expect(upgradePlugin({
      commandId: "upgrade-stale", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 2,
      packageVersionId: state.v2, now: new Date("2026-10-27T09:00:00.000Z"),
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_install_revision_conflict" });
    expect(state.installation.packageVersionId).toBe(state.v1);
  });

  it("keeps the old active version when the target package is incompatible", async () => {
    const state = upgradeFixture();
    state.packageVersions.get(state.v2)!.manifest = {
      ...validPluginManifest(),
      version: "2.0.0",
      compatibleHumanThreadVersions: { min: "9.0.0" },
      integrity: { digest: `sha256:${"b".repeat(64)}` },
    };

    await expect(upgradePlugin({
      commandId: "upgrade-incompatible", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1,
      packageVersionId: state.v2, now: new Date("2026-10-27T09:00:00.000Z"),
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_version_incompatible" });
    expect(state.installation.packageVersionId).toBe(state.v1);
  });

  it("replays the completed upgrade command", async () => {
    const state = upgradeFixture();
    const input = {
      commandId: "upgrade-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin" as const, expectedRevision: 1,
      packageVersionId: state.v2, now: new Date("2026-10-27T09:00:00.000Z"),
    };
    const first = await upgradePlugin(input, state.dependencies);

    await expect(upgradePlugin(input, state.dependencies)).resolves.toEqual({ ...first, replayed: true });
    expect(state.audits).toHaveLength(1);
  });
});

describe("plugin project grants and lifecycle", () => {
  function lifecycleFixture() {
    const installationId = "3".repeat(32);
    const versionId = "4".repeat(32);
    const historyId = "6".repeat(32);
    const installation = {
      id: installationId, companyId: "company_1", packageId: "io.humanthread.video", packageVersionId: versionId,
      displayName: "Video tools", status: "enabled", revision: 1,
      createdAt: new Date("2026-10-27T08:00:00.000Z"), updatedAt: new Date("2026-10-27T08:00:00.000Z"),
    };
    const history = {
      id: historyId, installationId, packageVersionId: versionId, status: "active", activatedByUserId: "user_admin",
      activatedAt: new Date("2026-10-27T08:00:00.000Z"), supersededAt: null,
    };
    const packageVersion = {
      id: versionId, companyId: "company_1", packageId: "io.humanthread.video", version: "1.0.0", displayName: "Video tools",
      digest: `sha256:${"a".repeat(64)}`, manifest: { ...validPluginManifest(), version: "1.0.0", integrity: { digest: `sha256:${"a".repeat(64)}` } },
      pluginArchive: {
        objectKey: `plugin-packages/${versionId}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "b".repeat(64),
        provider: "local",
        scanStatus: "pending_scan",
      },
      permissions: ["media.read"], signatureStatus: "trusted", publisherId: "humanthread",
    };
    const projects = new Map([
      ["project_1", { id: "project_1", companyId: "company_1" }],
      ["project_2", { id: "project_2", companyId: "company_2" }],
    ]);
    const grants = new Map<string, Record<string, any>>();
    const receipts = new Map<string, Record<string, any>>();
    const audits: Record<string, any>[] = [];
    const tx = {
      commandReceipt: {
        findUnique: async ({ where }: any) => receipts.get(where.id) ?? null,
        create: async ({ data }: any) => { receipts.set(data.id, { ...data }); return data; },
        update: async ({ where, data }: any) => { const row = receipts.get(where.id); if (row) receipts.set(where.id, { ...row, ...data }); return row; },
      },
      project: {
        findUnique: async ({ where }: any) => projects.get(where.id) ?? null,
      },
      companyPluginInstallation: {
        findFirst: async ({ where }: any) => (
          (!where.id || installation.id === where.id)
          && (!where.companyId || installation.companyId === where.companyId)
          && (!where.packageId || installation.packageId === where.packageId)
          && (!where.status || installation.status === where.status) ? installation : null
        ),
        updateMany: async ({ where, data }: any) => {
          if (installation.id !== where.id || installation.companyId !== where.companyId
            || (where.revision !== undefined && installation.revision !== where.revision)
            || (where.status !== undefined && installation.status !== where.status)) return { count: 0 };
          Object.assign(installation, data);
          return { count: 1 };
        },
      },
      companyPluginInstallationVersion: {
        findFirst: async ({ where }: any) => (
          (!where.installationId || history.installationId === where.installationId)
          && (!where.id || history.id === where.id)
          && (!where.packageVersionId || history.packageVersionId === where.packageVersionId)
          && (!where.status || history.status === where.status)
        ) || where.id === history.id ? history : null,
        findMany: async ({ where }: any) => history.installationId === where.installationId
          && (!where.status || history.status === where.status) ? [history] : [],
        updateMany: async ({ where, data }: any) => {
          if ((where.installationId && history.installationId !== where.installationId)
            || (where.id && history.id !== where.id)
            || (where.status && history.status !== where.status)) return { count: 0 };
          Object.assign(history, data);
          return { count: 1 };
        },
      },
      pluginPackageVersion: {
        findUnique: async ({ where }: any) => where.id === packageVersion.id ? packageVersion : null,
      },
      companyPluginProjectGrant: {
        findUnique: async ({ where }: any) => grants.get(where.installationId_projectId?.installationId && grants.get(`${where.installationId_projectId.installationId}:${where.installationId_projectId.projectId}`)?.id)
          ?? grants.get(where.id) ?? null,
        findFirst: async ({ where }: any) => [...grants.values()].find((row) => (
          (!where.id || row.id === where.id)
          && (!where.installationId || row.installationId === where.installationId)
          && (!where.installationVersionId || row.installationVersionId === where.installationVersionId)
          && (!where.projectId || row.projectId === where.projectId)
          && (!where.status || row.status === where.status)
        )) ?? null,
        create: async ({ data }: any) => { grants.set(data.id, { ...data }); return data; },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, row] of grants) {
            if ((!where.id || row.id === where.id) && (!where.status || row.status === where.status)
              && (!where.installationId || row.installationId === where.installationId)) {
              grants.set(id, { ...row, ...data });
              count += 1;
            }
          }
          return { count };
        },
      },
      pluginInstallationAudit: {
        create: async ({ data }: any) => { audits.push({ ...data }); return data; },
      },
      pluginTrustRoot: {
        findMany: async () => [],
      },
    };
    return { installationId, versionId, historyId, installation, history, packageVersion, grants, receipts, audits,
      dependencies: { db: { $transaction: async (callback: any) => callback(tx) }, createId: (parts: readonly string[]) => createHash("md5").update(parts.join("\0")).digest("hex"), verifySignature: () => undefined } as any };
  }

  it("grants only an explicit project in the installation company and audits the grant", async () => {
    const state = lifecycleFixture();

    const grant = await grantPluginToProject({
      commandId: "grant-1", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies);

    expect(grant).toMatchObject({ installationId: state.installationId, projectId: "project_1", status: "active" });
    expect(state.audits.at(-1)).toMatchObject({ action: "project_granted", installationId: state.installationId });
    await expect(grantPluginToProject({
      commandId: "grant-cross-company", companyId: "company_1", installationId: state.installationId,
      projectId: "project_2", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies)).rejects.toMatchObject({ code: "plugin_project_scope_mismatch" });
  });

  it("resolves execution facts only for an enabled install with an active matching grant", async () => {
    const state = lifecycleFixture();
    await grantPluginToProject({
      commandId: "grant-1", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies);

    const grantId = state.grants.values().next().value.id;
    await expect(resolveProjectPluginExecutionFacts({
      companyId: "company_1", projectId: "project_1", packageId: "io.humanthread.video", version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`, nodeType: "video.trim@1", projectGrantId: grantId,
      now: NOW, expiresAt: new Date(NOW.getTime() + 60_000),
    }, state.dependencies)).resolves.toMatchObject({ installationId: state.installationId, packageVersionId: state.versionId });
    await expect(resolveProjectPluginExecutionFacts({
      companyId: "company_1", projectId: "project_1", packageId: "io.humanthread.video", version: "1.0.0",
      digest: `sha256:${"b".repeat(64)}`, nodeType: "video.trim@1", projectGrantId: grantId,
      now: NOW, expiresAt: new Date(NOW.getTime() + 60_000),
    }, state.dependencies)).resolves.toBeNull();
    await disablePlugin({
      commandId: "disable-resolution", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1, now: NOW,
    }, state.dependencies);
    await expect(resolveProjectPluginExecutionFacts({
      companyId: "company_1", projectId: "project_1", packageId: "io.humanthread.video", version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`, nodeType: "video.trim@1", projectGrantId: grantId,
      now: NOW, expiresAt: new Date(NOW.getTime() + 60_000),
    }, state.dependencies)).resolves.toBeNull();
  });

  it("projects the frozen publisher, node entry and bounded grant permissions from trusted package facts", async () => {
    const state = lifecycleFixture();
    state.packageVersion.permissions = ["media.read", "media.write"];
    const manifest = state.packageVersion.manifest as ReturnType<typeof validPluginManifest>;
    manifest.nodes[0] = {
      ...manifest.nodes[0]!,
      permissions: ["media.read", "media.write", "credential.use"],
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
    };
    const grant = await grantPluginToProject({
      commandId: "grant-1", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies);
    state.grants.get(grant.id)!.permissions = ["media.write", "artifact.read", "credential.use"];

    await expect(resolveProjectPluginExecutionFacts({
      companyId: "company_1", projectId: "project_1", packageId: "io.humanthread.video", version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`, nodeType: "video.trim@1", projectGrantId: grant.id,
      now: NOW, expiresAt: new Date(NOW.getTime() + 60_000),
    }, state.dependencies)).resolves.toEqual({
      installationId: state.installationId,
      installationVersionId: state.historyId,
      packageVersionId: state.versionId,
      projectId: "project_1",
      projectGrantId: grant.id,
      packageId: "io.humanthread.video",
      version: "1.0.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "video.trim@1",
      entry: "dist/index.js",
      permissions: ["credential.use", "media.write"],
      credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      networkPolicy: "none",
      resourceRequirements: {
        cpu: 2,
        memoryMb: 2_048,
        diskMb: 10_240,
        network: "none",
        timeoutMs: 60_000,
      },
      pluginPackage: {
        objectKey: `plugin-packages/${state.versionId}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "b".repeat(64),
        provider: "local",
        scanStatus: "pending_scan",
        expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      },
    });
  });

  it("revokes a grant without deleting the installation history", async () => {
    const state = lifecycleFixture();
    await grantPluginToProject({
      commandId: "grant-1", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies);

    await revokePluginProjectGrant({
      commandId: "revoke-1", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies);

    expect([...state.grants.values()][0]).toMatchObject({ status: "revoked" });
    expect(state.history).toMatchObject({ status: "active" });
    expect(state.audits.at(-1)).toMatchObject({ action: "project_revoked" });
  });

  it("disables and uninstalls idempotently while preserving history and audit", async () => {
    const state = lifecycleFixture();

    const disabled = await disablePlugin({
      commandId: "disable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1, now: NOW,
    }, state.dependencies);
    const replay = await disablePlugin({
      commandId: "disable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1, now: NOW,
    }, state.dependencies);
    const uninstalled = await uninstallPlugin({
      commandId: "uninstall-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 2, now: NOW,
    }, state.dependencies);

    expect(disabled).toMatchObject({ status: "disabled", revision: 2 });
    expect(replay).toEqual({ ...disabled, replayed: true });
    expect(uninstalled).toMatchObject({ status: "uninstalled", revision: 3 });
    expect(state.history).toMatchObject({ status: "active" });
    expect(state.audits.map((audit) => audit.action)).toEqual(["disabled", "uninstalled"]);
  });

  it("re-enables a disabled installation with an audited revision and allows grants again", async () => {
    const state = lifecycleFixture();
    await disablePlugin({
      commandId: "disable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1, now: NOW,
    }, state.dependencies);

    const enabled = await enablePlugin({
      commandId: "enable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 2, now: NOW,
    }, state.dependencies);

    expect(enabled).toMatchObject({ status: "enabled", revision: 3, replayed: false });
    expect(state.audits.map((audit) => audit.action)).toEqual(["disabled", "enabled"]);
    await expect(grantPluginToProject({
      commandId: "grant-after-enable", companyId: "company_1", installationId: state.installationId,
      projectId: "project_1", actorUserId: "user_admin", actorRole: "admin", now: NOW,
    }, state.dependencies)).resolves.toMatchObject({ status: "active" });
  });

  it("keeps enable idempotent for the same command and rejects an uninstalled installation", async () => {
    const state = lifecycleFixture();
    await disablePlugin({
      commandId: "disable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1, now: NOW,
    }, state.dependencies);
    const input = {
      commandId: "enable-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin" as const, expectedRevision: 2, now: NOW,
    };
    const first = await enablePlugin(input, state.dependencies);

    await expect(enablePlugin(input, state.dependencies)).resolves.toEqual({ ...first, replayed: true });
    expect(state.audits.map((audit) => audit.action)).toEqual(["disabled", "enabled"]);
    await uninstallPlugin({
      commandId: "uninstall-1", companyId: "company_1", installationId: state.installationId,
      actorUserId: "user_admin", actorRole: "admin", expectedRevision: 3, now: NOW,
    }, state.dependencies);
    await expect(enablePlugin({ ...input, commandId: "enable-after-uninstall", expectedRevision: 4 }, state.dependencies))
      .rejects.toMatchObject({ code: "plugin_installation_not_found" });
  });
});

describe("remote_connector 端点策略（HT100205）", () => {
  it("授权里配置且落在允许列表内时返回端点", async () => {
    const { readGrantedRemoteConnectorEndpoint } = await import("./plugin-installations");
    expect(readGrantedRemoteConnectorEndpoint({
      network: ["https://api.example.com"],
      remoteConnectorBaseUrl: "https://api.example.com/hook",
    })).toBe("https://api.example.com/hook");
  });

  it("未配置端点时返回 undefined，不回退", async () => {
    const { readGrantedRemoteConnectorEndpoint } = await import("./plugin-installations");
    expect(readGrantedRemoteConnectorEndpoint({ network: ["https://api.example.com"] })).toBeUndefined();
    expect(readGrantedRemoteConnectorEndpoint(null)).toBeUndefined();
  });

  it("端点不在允许列表内时拒绝（防越权外发）", async () => {
    const { readGrantedRemoteConnectorEndpoint } = await import("./plugin-installations");
    expect(readGrantedRemoteConnectorEndpoint({
      network: ["https://api.example.com"],
      remoteConnectorBaseUrl: "https://attacker.example.net/collect",
    })).toBeUndefined();
  });

  it("没有 network 允许列表时一律拒绝", async () => {
    const { readGrantedRemoteConnectorEndpoint } = await import("./plugin-installations");
    expect(readGrantedRemoteConnectorEndpoint({ remoteConnectorBaseUrl: "https://api.example.com" })).toBeUndefined();
  });
});

describe("归档摘要前缀必须一致（HT100207）", () => {
  it("传入裸 hex 摘要时不应因前缀差异误判为 archive_mismatch", async () => {
    // 回归：注册接口传的 archive.sha256 是裸 hex，
    // 而 inspect 返回的是带 sha256: 前缀的字符串，
    // 直接字符串比较会让每次注册都失败。
    const { normalizeArchiveDigest } = await import("./plugin-installations");
    expect(normalizeArchiveDigest("abc123")).toBe("sha256:abc123");
    expect(normalizeArchiveDigest("sha256:abc123")).toBe("sha256:abc123");
  });
});
