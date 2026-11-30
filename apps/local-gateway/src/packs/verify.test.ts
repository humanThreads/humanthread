import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { parseManifestV2, type ManifestV2 } from "./manifest";
import {
  canonicalManifestPayload,
  verifyPackSignature,
  type PackTrustRoot,
} from "./verify";

const KEY_ID = "platform-plugin-trust-root-1";
const NOW = new Date("2026-11-04T02:00:00.000Z");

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
    digest: `sha256:${"a".repeat(64)}`,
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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

describe("pack signature verification", () => {
  it("verifies a manifest signed by a trusted root and reports digests", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const result = verifyPackSignature({ manifest, trustRoots: [signer.trustRoot], now: NOW });
    expect(result.keyId).toBe(KEY_ID);
    expect(result.digest).toBe(manifest.digest);
    expect(result.payloadDigest).toBe(`sha256:${sha256(canonicalManifestPayload(manifest))}`);
  });

  it("accepts a raw base64 Ed25519 public key as trust root material", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
    const unsigned = parseManifestV2({ ...draft(), signature: { keyId: KEY_ID, sig: "placeholder" } });
    const signature = sign(null, Buffer.from(canonicalManifestPayload(unsigned), "utf8"), privateKey).toString("base64");
    const rawManifest = parseManifestV2({ ...draft(), signature: { keyId: KEY_ID, sig: signature } });
    expect(verifyPackSignature({
      manifest: rawManifest,
      trustRoots: [{ keyId: KEY_ID, publicKey: raw }],
      now: NOW,
    }).keyId).toBe(KEY_ID);
  });

  it("rejects an unknown trust root key", () => {
    const signer = createSigner();
    expectPackError(
      () => verifyPackSignature({
        manifest: signedManifest(signer),
        trustRoots: [createSigner("other-trust-root").trustRoot],
        now: NOW,
      }),
      "pack_trust_root_unknown",
    );
  });

  it("rejects a tampered payload even with a valid signature", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const tampered = parseManifestV2({
      ...draft({ name: "evil-cli" }),
      signature: { keyId: KEY_ID, sig: manifest.signature.sig },
    });
    expectPackError(
      () => verifyPackSignature({ manifest: tampered, trustRoots: [signer.trustRoot], now: NOW }),
      "pack_signature_invalid",
    );
  });

  it("canonicalizes key order so equivalent manifests share a payload", () => {
    const signer = createSigner();
    const ordered = draft();
    const unsigned = parseManifestV2({ ...ordered, signature: { keyId: KEY_ID, sig: "placeholder" } });
    const signature = signer.sign(canonicalManifestPayload(unsigned));
    const manifest = parseManifestV2({ ...ordered, signature: { keyId: KEY_ID, sig: signature } });
    const reversedInput = Object.fromEntries(Object.entries(ordered).reverse());
    const reversed = parseManifestV2({ ...reversedInput, signature: { keyId: KEY_ID, sig: signature } });
    expect(canonicalManifestPayload(reversed)).toBe(canonicalManifestPayload(manifest));
    expect(() => verifyPackSignature({ manifest: reversed, trustRoots: [signer.trustRoot], now: NOW })).not.toThrow();
  });

  it("excludes the signature field from the canonical payload", () => {
    const signer = createSigner();
    const first = signedManifest(signer);
    const second = signedManifest(signer);
    expect(canonicalManifestPayload(first)).toBe(canonicalManifestPayload(second));
    expect(canonicalManifestPayload(first)).not.toContain("signature");
    expect(canonicalManifestPayload(first)).not.toContain(first.signature.sig);
  });

  it("supports an injected verification implementation", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    const injected = vi.fn(() => true);
    const result = verifyPackSignature({
      manifest,
      trustRoots: [signer.trustRoot],
      now: NOW,
      verifyImpl: injected,
    });
    expect(result.keyId).toBe(KEY_ID);
    expect(injected).toHaveBeenCalledTimes(1);
    const call = injected.mock.calls[0]?.[0] as { payload: Uint8Array; signature: Uint8Array; keyId: string };
    expect(Buffer.from(call.payload).toString("utf8")).toBe(canonicalManifestPayload(manifest));
    expect(call.keyId).toBe(KEY_ID);
    expect(call.signature.byteLength).toBeGreaterThan(0);
  });

  it("rejects when the injected implementation refuses the signature", () => {
    const signer = createSigner();
    expectPackError(
      () => verifyPackSignature({
        manifest: signedManifest(signer),
        trustRoots: [signer.trustRoot],
        now: NOW,
        verifyImpl: () => false,
      }),
      "pack_signature_invalid",
    );
    expectPackError(
      () => verifyPackSignature({
        manifest: signedManifest(signer),
        trustRoots: [signer.trustRoot],
        now: NOW,
        verifyImpl: () => {
          throw new Error("fixture-verifier-crash");
        },
      }),
      "pack_signature_invalid",
    );
  });

  it("rejects a revoked or expired trust root", () => {
    const signer = createSigner();
    const manifest = signedManifest(signer);
    expectPackError(
      () => verifyPackSignature({
        manifest,
        trustRoots: [{ ...signer.trustRoot, revokedAt: "2026-01-01T00:00:00.000Z" }],
        now: NOW,
      }),
      "pack_trust_root_unusable",
    );
    expectPackError(
      () => verifyPackSignature({
        manifest,
        trustRoots: [{ ...signer.trustRoot, notAfter: "2026-06-01T00:00:00.000Z" }],
        now: NOW,
      }),
      "pack_trust_root_unusable",
    );
    expectPackError(
      () => verifyPackSignature({
        manifest,
        trustRoots: [{ ...signer.trustRoot, notBefore: "2027-01-01T00:00:00.000Z" }],
        now: NOW,
      }),
      "pack_trust_root_unusable",
    );
  });

  it("rejects a signature that is not valid base64", () => {
    const signer = createSigner();
    const manifest = parseManifestV2({
      ...draft(),
      signature: { keyId: KEY_ID, sig: "%%%not-base64%%%" },
    });
    expectPackError(
      () => verifyPackSignature({ manifest, trustRoots: [signer.trustRoot], now: NOW }),
      "pack_signature_invalid",
    );
  });
});
