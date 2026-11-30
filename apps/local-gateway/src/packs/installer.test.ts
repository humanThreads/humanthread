import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";

import { installPackFromPlatform } from "./installer";
import { canonicalManifestPayload, type ManifestV2 } from "./verify";

const roots: string[] = [];
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const publicKeyBase64 = publicKey.export({ type: "spki", format: "pem" }).toString();

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function signedManifest(overrides: Record<string, unknown> = {}): ManifestV2 {
  const unsigned = {
    schemaVersion: 2,
    kind: "agent",
    name: "codex",
    version: "0.160.0",
    entry: "bin/codex",
    compat: { baseImage: ">=1.8.0 <2.0", contract: 1 },
    digest: `sha256:${"a".repeat(64)}`,
    ...overrides,
  } as unknown as ManifestV2;
  const sig = sign(null, Buffer.from(canonicalManifestPayload(unsigned), "utf8"), privateKey).toString("base64");
  return { ...unsigned, signature: { keyId: "root-1", sig } };
}

async function zipBytes(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer" });
}

function responseFor(archive: Buffer, manifest: unknown, archiveSha256: string) {
  return Response.json({
    ok: true,
    result: {
      manifest,
      digest: (manifest as { digest: string }).digest,
      archiveSha256,
      archiveBase64: archive.toString("base64"),
      trustRoot: {
        keyId: "root-1",
        publicKey: publicKeyBase64,
        notBefore: "2026-01-01T00:00:00.000Z",
        notAfter: "2027-01-01T00:00:00.000Z",
        revokedAt: null,
      },
    },
  });
}

describe("installPackFromPlatform", () => {
  it("downloads, verifies and extracts a pack into the shared PVC layout", async () => {
    const packsRoot = await mkdtemp(join(tmpdir(), "humanthread-pack-install-"));
    roots.push(packsRoot);
    const manifest = signedManifest();
    const archive = await zipBytes({ "bin/codex": "#!/bin/sh\n", ".htplugin/manifest.json": JSON.stringify(manifest) });
    const sha = createHash("sha256").update(archive).digest("hex");
    const result = await installPackFromPlatform({
      database: {} as never,
      gatewayId: "a".repeat(32),
      privateKey,
      apiBaseUrl: "https://platform.invalid",
      companyId: "company_1",
      packageVersionId: "b".repeat(32),
      packsRoot,
      sendSigned: async () => responseFor(archive, manifest, sha),
    });
    expect(result.installedPath.endsWith("agents/codex/0.160.0")).toBe(true);
    await expect(readFile(join(result.installedPath, "manifest.json"), "utf8")).resolves.toContain("\"name\": \"codex\"");
    await expect(readFile(join(result.installedPath, "bin/codex"), "utf8")).resolves.toContain("#!/bin/sh");
  });

  it("rejects an archive whose digest does not match", async () => {
    const packsRoot = await mkdtemp(join(tmpdir(), "humanthread-pack-install-"));
    roots.push(packsRoot);
    const archive = await zipBytes({ "bin/codex": "x" });
    await expect(installPackFromPlatform({
      database: {} as never,
      gatewayId: "a".repeat(32),
      privateKey,
      apiBaseUrl: "https://platform.invalid",
      companyId: "company_1",
      packageVersionId: "b".repeat(32),
      packsRoot,
      sendSigned: async () => responseFor(archive, signedManifest(), "0".repeat(64)),
    })).rejects.toThrow("pack_install_archive_digest_mismatch");
  });

});
