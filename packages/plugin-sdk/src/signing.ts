/**
 * 发布者签名工具。
 *
 * 平台校验口径（packages/shared/src/plugin-installation.ts）：
 *   待签消息 = `humanthread-plugin-v1\0<package-digest>`
 *   算法     = ed25519
 *   签名值   = base64
 *
 * 此前只有校验实现、没有签发工具，第三方无法自行签名，
 * 因此插件生态只能靠平台侧代签——这是阶段4 要补的关键缺口。
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";

import { PLUGIN_SIGNATURE_ALGORITHM } from "./manifest";

/**
 * 待签消息格式，必须与平台校验侧
 * packages/shared/src/plugin-installation.ts 的 pluginSignatureMessage 完全一致。
 * plugin-sdk 不依赖 shared 包（保持工具链零运行时依赖），故在此内联。
 */
const SIGNATURE_MESSAGE_PREFIX = "humanthread-plugin-v1";
const PLUGIN_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;

function signatureMessage(digest: string): string {
  if (!PLUGIN_DIGEST_PATTERN.test(digest)) throw new Error(`Invalid plugin digest: ${digest}`);
  return `${SIGNATURE_MESSAGE_PREFIX}\0${digest}`;
}

export interface PublisherKeyPair {
  /** PKCS8 PEM，只能由发布者自己保管，绝不入库。 */
  privateKeyPem: string;
  /** JWK 公钥，登记为信任根用。 */
  publicKeyJwk: Record<string, unknown>;
  /** 公钥指纹，用于信任根去重与展示。 */
  fingerprint: string;
}

export interface PluginManifestSignature {
  algorithm: typeof PLUGIN_SIGNATURE_ALGORITHM;
  keyId: string;
  /** base64 编码的 ed25519 签名值。 */
  value: string;
}

/** 生成发布者 ed25519 密钥对。私钥必须由发布者自行保管。 */
export function generatePublisherKeyPair(): PublisherKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyJwk,
    fingerprint: createHash("sha256").update(JSON.stringify(publicKeyJwk)).digest("hex"),
  };
}

/** 对已打包的 plugin 摘要签名。 */
export function signPluginPackageDigest(input: {
  digest: string;
  privateKeyPem: string;
  keyId: string;
}): PluginManifestSignature {
  const message = Buffer.from(signatureMessage(input.digest), "utf8");
  const value = sign(null, message, createPrivateKey(input.privateKeyPem)).toString("base64");
  return { algorithm: PLUGIN_SIGNATURE_ALGORITHM, keyId: input.keyId, value };
}

/** 本地自检签名是否正确；平台侧仍会独立校验。 */
export function verifyPluginPackageDigestSignature(input: {
  digest: string;
  signature: PluginManifestSignature;
  publicKeyJwk: Record<string, unknown>;
}): boolean {
  try {
    const message = Buffer.from(signatureMessage(input.digest), "utf8");
    const publicKey = createPublicKey({ key: input.publicKeyJwk as never, format: "jwk" });
    return verify(null, message, publicKey, Buffer.from(input.signature.value, "base64"));
  } catch {
    return false;
  }
}
