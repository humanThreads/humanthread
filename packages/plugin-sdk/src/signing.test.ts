import { describe, expect, it } from "vitest";

import {
  generatePublisherKeyPair,
  signPluginPackageDigest,
  verifyPluginPackageDigestSignature,
} from "./signing";

const digest = `sha256:${"a".repeat(64)}`;

describe("发布者密钥与签名", () => {
  it("生成 ed25519 密钥对，公钥可导出 JWK 且有指纹", () => {
    const keyPair = generatePublisherKeyPair();
    expect(keyPair.privateKeyPem).toContain("PRIVATE KEY");
    expect(keyPair.publicKeyJwk.kty).toBe("OKP");
    expect(keyPair.publicKeyJwk.crv).toBe("Ed25519");
    // 指纹用于信任根登记与去重
    expect(keyPair.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("用自己的公钥能验证自己签的包摘要", () => {
    const keyPair = generatePublisherKeyPair();
    const signature = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "pub-1" });
    expect(signature.algorithm).toBe("ed25519");
    expect(signature.keyId).toBe("pub-1");
    expect(verifyPluginPackageDigestSignature({ digest, signature, publicKeyJwk: keyPair.publicKeyJwk })).toBe(true);
  });

  it("包摘要被篡改后签名验证失败", () => {
    const keyPair = generatePublisherKeyPair();
    const signature = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "pub-1" });
    const tampered = `sha256:${"b".repeat(64)}`;
    expect(verifyPluginPackageDigestSignature({ digest: tampered, signature, publicKeyJwk: keyPair.publicKeyJwk })).toBe(false);
  });

  it("别人的公钥无法验证该签名", () => {
    const keyPair = generatePublisherKeyPair();
    const other = generatePublisherKeyPair();
    const signature = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "pub-1" });
    expect(verifyPluginPackageDigestSignature({ digest, signature, publicKeyJwk: other.publicKeyJwk })).toBe(false);
  });

  it("签名值是 base64，且相同输入签名可复现（ed25519 确定性）", () => {
    const keyPair = generatePublisherKeyPair();
    const first = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "k" });
    const second = signPluginPackageDigest({ digest, privateKeyPem: keyPair.privateKeyPem, keyId: "k" });
    expect(first.value).toMatch(/^[A-Za-z0-9+/=]+$/u);
    expect(first.value).toBe(second.value);
  });
});
