import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  verifyDetachedSignature,
  verifyManifestSignature,
  versionManifestPayload,
  type VersionTrustRoot,
} from "./signature";
import { parseVersionRef, type VersionRef } from "./types";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_PEM = publicKey.export({ format: "pem", type: "spki" }).toString();
const DIGEST = `sha256:${"b".repeat(64)}`;

function baseVersion(overrides: Partial<VersionRef> = {}): VersionRef {
  return parseVersionRef({
    kind: "agent",
    version: "codex@1.2.3",
    digest: DIGEST,
    signature: "c2lnbmF0dXJl",
    compatibility: ">=0.1.0 <0.3.0",
    ...overrides,
  });
}

function signedVersion(overrides: Partial<VersionRef> = {}): VersionRef {
  const unsigned = baseVersion(overrides);
  const signature = nodeSign(null, Buffer.from(versionManifestPayload(unsigned), "utf8"), privateKey).toString("base64");
  return parseVersionRef({ ...unsigned, signature });
}

function root(overrides: Partial<VersionTrustRoot> = {}): VersionTrustRoot {
  return { keyId: "platform-2026", publicKey: PUBLIC_PEM, ...overrides };
}

describe("版本清单签名校验", () => {
  it("信任根匹配且签名正确时返回签名摘要", () => {
    const version = signedVersion();
    const result = verifyManifestSignature({
      version,
      trustRoots: [root()],
      keyId: "platform-2026",
      expectedDigest: DIGEST,
    });
    expect(result).toEqual({
      keyId: "platform-2026",
      digest: DIGEST,
      payloadDigest: `sha256:${createHash("sha256").update(versionManifestPayload(version)).digest("hex")}`,
    });
  });

  it("签名被篡改时返回 version_signature_invalid", () => {
    const version = signedVersion();
    const tampered = { ...version, version: "codex@1.2.4" };
    expect(() => verifyManifestSignature({ version: tampered, trustRoots: [root()], keyId: "platform-2026" }))
      .toThrow(expect.objectContaining({ code: "version_signature_invalid" }));
  });

  it("注入的验签实现拒绝时返回 version_signature_invalid", () => {
    const version = signedVersion();
    expect(() => verifyManifestSignature({
      version,
      trustRoots: [root()],
      keyId: "platform-2026",
      verify: () => false,
    })).toThrow(expect.objectContaining({ code: "version_signature_invalid" }));
  });

  it("目录登记摘要不一致时返回 version_digest_mismatch", () => {
    const version = signedVersion();
    expect(() => verifyManifestSignature({
      version,
      trustRoots: [root()],
      keyId: "platform-2026",
      expectedDigest: `sha256:${"c".repeat(64)}`,
    })).toThrow(expect.objectContaining({ code: "version_digest_mismatch" }));
  });

  it("信任根 keyId 不匹配时返回 version_trust_root_unknown", () => {
    const version = signedVersion();
    expect(() => verifyManifestSignature({ version, trustRoots: [root()], keyId: "other-key" }))
      .toThrow(expect.objectContaining({ code: "version_trust_root_unknown" }));
  });

  it("信任根撤销或过期时返回 version_trust_root_unusable", () => {
    const version = signedVersion();
    expect(() => verifyManifestSignature({
      version,
      trustRoots: [root({ revokedAt: "2026-01-01T00:00:00.000Z" })],
      keyId: "platform-2026",
      now: new Date("2026-06-01T00:00:00.000Z"),
    })).toThrow(expect.objectContaining({ code: "version_trust_root_unusable" }));
    expect(() => verifyManifestSignature({
      version,
      trustRoots: [root({ notAfter: "2026-01-01T00:00:00.000Z" })],
      keyId: "platform-2026",
      now: new Date("2026-06-01T00:00:00.000Z"),
    })).toThrow(expect.objectContaining({ code: "version_trust_root_unusable" }));
  });

  it("清单中的非法版本引用保持字段级稳定错误码", () => {
    expect(() => verifyManifestSignature({
      version: { ...signedVersion(), digest: "latest" } as unknown as VersionRef,
      trustRoots: [root()],
      keyId: "platform-2026",
    })).toThrow(expect.objectContaining({ code: "version_digest_invalid" }));
  });

  it("离线插件包使用同源 detached 签名校验", () => {
    const payload = Buffer.from(`humanthread-plugin-v1\0${DIGEST}`, "utf8");
    const signature = nodeSign(null, payload, privateKey).toString("base64");
    expect(verifyDetachedSignature({
      payload,
      signature,
      trustRoots: [root()],
      keyId: "platform-2026",
    })).toEqual({ keyId: "platform-2026" });
    expect(() => verifyDetachedSignature({
      payload: Buffer.from("tampered", "utf8"),
      signature,
      trustRoots: [root()],
      keyId: "platform-2026",
    })).toThrow(expect.objectContaining({ code: "version_signature_invalid" }));
  });

  it("缺少信任根时返回 version_trust_root_unknown", () => {
    expect(() => verifyDetachedSignature({
      payload: "payload",
      signature: "c2lnbmF0dXJl",
      trustRoots: [],
      keyId: "platform-2026",
    })).toThrow(expect.objectContaining({ code: "version_trust_root_unknown" }));
  });
});
