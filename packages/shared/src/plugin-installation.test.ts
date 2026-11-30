import {
  generateKeyPairSync,
  sign,
} from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  pluginInstallationSummarySchema,
  pluginSignatureMessage,
  verifyPluginPackageSignature,
} from "./plugin-installation";

const DIGEST = `sha256:${"a".repeat(64)}`;
const NOW = new Date("2026-10-27T08:00:00.000Z");

function keyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyJwk = publicKey.export({ format: "jwk" });
  return {
    publicKeyJwk,
    signature: sign(null, Buffer.from(pluginSignatureMessage(DIGEST)), privateKey).toString("base64"),
  };
}

describe("plugin package signature contract", () => {
  it("verifies an Ed25519 signature over the domain-separated package digest", () => {
    const keys = keyMaterial();

    expect(() => verifyPluginPackageSignature({
      publicKeyJwk: keys.publicKeyJwk,
      publisherId: "humanthread",
      digest: DIGEST,
      signature: keys.signature,
      trustRoot: {
        publisherId: "humanthread",
        notBefore: new Date("2026-10-01T00:00:00.000Z"),
        expiresAt: new Date("2026-11-01T00:00:00.000Z"),
        revokedAt: null,
      },
      now: NOW,
    })).not.toThrow();
  });

  it("rejects a valid signature when the package digest is changed", () => {
    const keys = keyMaterial();

    expect(() => verifyPluginPackageSignature({
      publicKeyJwk: keys.publicKeyJwk,
      publisherId: "humanthread",
      digest: `sha256:${"b".repeat(64)}`,
      signature: keys.signature,
      trustRoot: {
        publisherId: "humanthread",
        notBefore: new Date("2026-10-01T00:00:00.000Z"),
        expiresAt: new Date("2026-11-01T00:00:00.000Z"),
        revokedAt: null,
      },
      now: NOW,
    })).toThrow(expect.objectContaining({ code: "plugin_signature_invalid" }));
  });

  it.each<[
    string,
    string,
    (trustRoot: {
      publisherId: string;
      notBefore: Date;
      expiresAt: Date;
      revokedAt: Date | null;
    }) => {
      publisherId: string;
      notBefore: Date;
      expiresAt: Date;
      revokedAt: Date | null;
    },
  ]>([
    ["publisher mismatch", "plugin_trust_root_publisher_mismatch", (trustRoot) => ({ ...trustRoot, publisherId: "other" })],
    ["not yet valid", "plugin_trust_root_not_yet_valid", (trustRoot) => ({ ...trustRoot, notBefore: new Date("2026-10-28T00:00:00.000Z") })],
    ["expired", "plugin_trust_root_expired", (trustRoot) => ({ ...trustRoot, expiresAt: new Date("2026-10-27T08:00:00.000Z") })],
    ["revoked", "plugin_trust_root_revoked", (trustRoot) => ({ ...trustRoot, revokedAt: new Date("2026-10-20T00:00:00.000Z") })],
  ])("rejects a %s trust root before accepting the signature", (_label, code, mutateTrustRoot) => {
    const keys = keyMaterial();
    const trustRoot = mutateTrustRoot({
      publisherId: "humanthread",
      notBefore: new Date("2026-10-01T00:00:00.000Z"),
      expiresAt: new Date("2026-11-01T00:00:00.000Z"),
      revokedAt: null,
    });

    expect(() => verifyPluginPackageSignature({
      publicKeyJwk: keys.publicKeyJwk,
      publisherId: "humanthread",
      digest: DIGEST,
      signature: keys.signature,
      trustRoot,
      now: NOW,
    })).toThrow(expect.objectContaining({ code }));
  });
});

describe("plugin installation summary contract", () => {
  it("rejects internal package material and unbounded installation fields", () => {
    const summary = {
      id: "1".repeat(32),
      companyId: "company_1",
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      version: "1.2.3",
      digest: DIGEST,
      status: "enabled",
      revision: 1,
      grantedProjectCount: 0,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    };

    expect(pluginInstallationSummarySchema.safeParse(summary).success).toBe(true);
    expect(pluginInstallationSummarySchema.safeParse({ ...summary, manifest: { runtime: { entry: "dist/index.js" } } }).success).toBe(false);
    expect(pluginInstallationSummarySchema.safeParse({ ...summary, revision: 0 }).success).toBe(false);
  });
});
