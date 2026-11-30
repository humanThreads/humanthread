import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { parseManifestV2, type ManifestV2 } from "./manifest";
import {
  createPackRegistry,
  isBaseImageCompatible,
  type PackRegistryEntry,
} from "./registry";
import { canonicalManifestPayload, type PackTrustRoot } from "./verify";

const KEY_ID = "platform-plugin-trust-root-1";
const NOW = new Date("2026-11-04T02:30:00.000Z");
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

interface Signer {
  trustRoot: PackTrustRoot;
  sign: (payload: string) => string;
}

function createSigner(keyId = KEY_ID): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    trustRoot: {
      keyId,
      publicKey: String(publicKey.export({ type: "spki", format: "pem" })),
      algorithm: "ed25519",
    },
    sign: (payload: string) => sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64"),
  };
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 2,
    kind: "agent",
    name: "codex-cli",
    version: "0.42.1",
    entry: "bin/codex",
    args: ["--sandbox", "workspace-write"],
    compat: { baseImage: ">=1.8.0 <2.0", contract: 2 },
    digest: DIGEST_A,
    signature: { keyId: KEY_ID, sig: "placeholder" },
    envPack: "prod-env-git-db@3",
    resources: { cpu: 2, memoryMiB: 4096 },
    ...overrides,
  };
}

function signedManifest(signer: Signer, overrides: Record<string, unknown> = {}): ManifestV2 {
  const input = draft(overrides);
  const unsigned = parseManifestV2({ ...input, signature: { keyId: signer.trustRoot.keyId, sig: "placeholder" } });
  const signature = signer.sign(canonicalManifestPayload(unsigned));
  return parseManifestV2({ ...input, signature: { keyId: signer.trustRoot.keyId, sig: signature } });
}

function registry(signer: Signer, overrides: { baseImageVersion?: string; contractVersion?: number } = {}) {
  return createPackRegistry({
    trustRoots: [signer.trustRoot],
    baseImageVersion: overrides.baseImageVersion ?? "1.8.3",
    contractVersion: overrides.contractVersion ?? 2,
    now: () => NOW,
  });
}

function expectPackError(operation: () => unknown, code: string): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error & { code?: string }).code).toBe(code);
    expect((error as Error).message).toMatch(/[\u4e00-\u9fff]/u);
    return;
  }
  throw new Error(`expected error code ${code}`);
}

describe("pack registry", () => {
  it("registers a signed compatible manifest and exposes it by reference", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const packs = registry(signer);
    const entry = packs.register(manifest);
    expect(entry.manifest).toEqual(manifest);
    expect(entry.registeredAt).toBe(NOW.toISOString());
    expect(entry.revoked).toBe(false);

    expect(packs.get("agent:codex-cli@0.42.1")).toEqual(entry);
    expect(packs.get({ kind: "agent", name: "codex-cli", version: "0.42.1" })).toEqual(entry);
    expect(packs.get("agent:missing@1.0.0")).toBeNull();
    expect(packs.list()).toEqual([entry]);
  });

  it("lists entries sorted by kind, name and version", () => {
    const signer = createSigner();
    const packs = registry(signer);
    packs.register(signedManifest(signer, { kind: "plugin", name: "video-trim", version: "1.2.0", entry: "bin/video" }));
    packs.register(signedManifest(signer));
    packs.register(signedManifest(signer, { kind: "env", name: "prod-env-git-db", version: "3.0.0", entry: "env.json" }));
    expect(packs.list().map((entry: PackRegistryEntry) => `${entry.manifest.kind}:${entry.manifest.name}`)).toEqual([
      "agent:codex-cli",
      "env:prod-env-git-db",
      "plugin:video-trim",
    ]);
  });

  it("rejects a manifest signed by an unknown trust root", () => {
    const signer = createSigner();
    const foreign = createSigner("other-trust-root");
    const packs = registry(signer);
    expectPackError(() => packs.register(signedManifest(foreign)), "pack_trust_root_unknown");
  });

  it("rejects a manifest whose base image range excludes the current base image", () => {
    const signer = createSigner();
    const packs = registry(signer, { baseImageVersion: "2.1.0" });
    expectPackError(() => packs.register(signedManifest(signer)), "pack_incompatible_base_image");
  });

  it("rejects a manifest declaring another contract version", () => {
    const signer = createSigner();
    const packs = registry(signer, { contractVersion: 3 });
    expectPackError(() => packs.register(signedManifest(signer)), "pack_incompatible_contract");
  });

  it("supports an injected base image compatibility judge", () => {
    const signer = createSigner();
    const judge = vi.fn(() => false);
    const packs = createPackRegistry({
      trustRoots: [signer.trustRoot],
      baseImageVersion: "1.8.3",
      contractVersion: 2,
      now: () => NOW,
      isBaseImageCompatible: judge,
    });
    expectPackError(() => packs.register(signedManifest(signer)), "pack_incompatible_base_image");
    expect(judge).toHaveBeenCalledWith("1.8.3", ">=1.8.0 <2.0");
  });

  it("rejects a duplicate name@version with a different digest", () => {
    const signer = createSigner();
    const packs = registry(signer);
    packs.register(signedManifest(signer));
    expectPackError(
      () => packs.register(signedManifest(signer, { digest: DIGEST_B })),
      "pack_version_conflict",
    );
    expect(packs.list()).toHaveLength(1);
  });

  it("treats an identical re-registration as idempotent", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const packs = registry(signer);
    const first = packs.register(manifest);
    const second = packs.register(manifest);
    expect(second).toEqual(first);
    expect(packs.list()).toHaveLength(1);
  });

  it("revokes a registered version and refuses re-registration", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const packs = registry(signer);
    packs.register(manifest);
    const revoked = packs.revoke("agent:codex-cli@0.42.1", { reason: "安全事件" });
    expect(revoked.revoked).toBe(true);
    expect(revoked.revokedAt).toBe(NOW.toISOString());
    expect(revoked.revokeReason).toBe("安全事件");
    expect(packs.get("agent:codex-cli@0.42.1")?.revoked).toBe(true);
    expectPackError(() => packs.register(manifest), "pack_version_revoked");
    expectPackError(() => packs.revoke("agent:missing@1.0.0"), "pack_version_not_found");
  });

  it("evaluates SemVer base image ranges", () => {
    expect(isBaseImageCompatible("1.8.3", ">=1.8.0 <2.0")).toBe(true);
    expect(isBaseImageCompatible("2.0.0", ">=1.8.0 <2.0")).toBe(false);
    expect(isBaseImageCompatible("1.9.9", "^1.8.0")).toBe(true);
    expect(isBaseImageCompatible("2.0.0", "^1.8.0")).toBe(false);
    expect(isBaseImageCompatible("1.8.3", "1.8.x")).toBe(true);
    expect(isBaseImageCompatible("1.9.0", "1.8.x")).toBe(false);
    expect(isBaseImageCompatible("1.8.3", "*")).toBe(true);
    expect(isBaseImageCompatible("not-a-version", ">=1.8.0")).toBe(false);
    expect(isBaseImageCompatible("1.8.3", "not-a-range")).toBe(false);
  });
});
