/**
 * 平台信任根验签（设计文档 §6.3/§8.1）。
 *
 * 信任根由平台发布（`/api/plugins/trust-roots`），网关只验签与缓存，不自建本地信任根；
 * 本模块不发起网络请求，`trustRoots` 与 `now` 均由调用方注入，便于离线运行与测试。
 */
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { isPackError, packError } from "./errors";
import type { ManifestV2 } from "./manifest";

/** 平台插件信任根；publicKey 支持 PEM(SPKI) 或裸 32 字节 Ed25519 公钥的 base64。 */
export interface PackTrustRoot {
  readonly keyId: string;
  readonly publicKey: string;
  readonly algorithm?: "ed25519";
  /** ISO-8601 生效时间（可选）。 */
  readonly notBefore?: string;
  /** ISO-8601 失效时间（可选）；网关离线时使用带有效期的缓存根。 */
  readonly notAfter?: string;
  /** 已撤销时间（可选）；非空即拒绝。 */
  readonly revokedAt?: string | null;
}

export interface PackSignatureVerifyInput {
  readonly payload: Uint8Array;
  readonly signature: Uint8Array;
  readonly publicKey: string;
  readonly keyId: string;
}

export type PackSignatureVerifier = (input: PackSignatureVerifyInput) => boolean;

export interface VerifyPackSignatureInput {
  readonly manifest: ManifestV2;
  readonly trustRoots: readonly PackTrustRoot[];
  /** 注入时钟，默认取当前时间；用于信任根有效期判定。 */
  readonly now?: Date | (() => Date);
  /** 注入验签实现（例如 cosign/notation 适配层）；默认使用 Node Ed25519。 */
  readonly verifyImpl?: PackSignatureVerifier;
}

export interface PackSignatureVerification {
  readonly keyId: string;
  /** manifest 自带的包内容摘要，供登记与冻结引用使用。 */
  readonly digest: string;
  /** 规范化签名载荷的 sha256 摘要，用于审计与冻结记录，不包含签名本身。 */
  readonly payloadDigest: string;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

export function verifyPackSignature(input: VerifyPackSignatureInput): PackSignatureVerification {
  const { manifest } = input;
  const { keyId } = manifest.signature;
  const root = resolveTrustRoot(input.trustRoots, keyId);
  assertTrustRootUsable(root, resolveNow(input.now));

  const payload = Buffer.from(canonicalManifestPayload(manifest), "utf8");
  const signature = decodeSignature(manifest.signature.sig);
  const verifier = input.verifyImpl ?? defaultEd25519Verifier;
  if (input.verifyImpl === undefined && signature.byteLength !== 64) {
    throw packError("pack_signature_invalid", "包签名长度非法：Ed25519 签名必须为 64 字节");
  }

  let verified = false;
  try {
    verified = verifier({ payload, signature, publicKey: root.publicKey, keyId: root.keyId });
  } catch (error) {
    if (isPackError(error, "pack_trust_root_unusable")) throw error;
    throw packError("pack_signature_invalid", "包签名验证失败：签名实现拒绝该签名");
  }
  if (!verified) {
    throw packError("pack_signature_invalid", "包签名验证失败：签名与规范化清单载荷不匹配");
  }

  return {
    keyId: root.keyId,
    digest: manifest.digest,
    payloadDigest: `sha256:${createHash("sha256").update(payload).digest("hex")}`,
  };
}

/** 规范化签名载荷：去掉 signature 字段、递归排序键、紧凑 JSON。 */
export function canonicalManifestPayload(manifest: ManifestV2): string {
  const { signature: _signature, ...unsigned } = manifest;
  return canonicalJson(unsigned);
}

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  if (serialized === undefined) {
    throw packError("pack_manifest_invalid", "包清单无法规范化为 JSON 载荷");
  }
  return serialized;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === undefined) continue;
      sorted[key] = canonicalize(item);
    }
    return sorted;
  }
  return value;
}

function resolveTrustRoot(trustRoots: readonly PackTrustRoot[], keyId: string): PackTrustRoot {
  const matches = trustRoots.filter((root) => root.keyId === keyId);
  if (matches.length === 0) {
    throw packError("pack_trust_root_unknown", `未知的平台信任根 keyId：${keyId}`);
  }
  const [first, ...rest] = matches;
  if (first === undefined) {
    throw packError("pack_trust_root_unknown", `未知的平台信任根 keyId：${keyId}`);
  }
  if (rest.some((root) => root.publicKey !== first.publicKey)) {
    throw packError("pack_trust_root_ambiguous", `平台信任根 keyId 存在冲突公钥：${keyId}`);
  }
  return first;
}

function assertTrustRootUsable(root: PackTrustRoot, now: Date): void {
  if (root.algorithm !== undefined && root.algorithm !== "ed25519") {
    throw packError("pack_trust_root_unusable", "平台信任根算法不受支持：仅支持 ed25519");
  }
  if (root.revokedAt !== undefined && root.revokedAt !== null) {
    throw packError("pack_trust_root_unusable", `平台信任根已撤销：${root.keyId}`);
  }
  if (root.notBefore !== undefined) {
    const notBefore = Date.parse(root.notBefore);
    if (Number.isNaN(notBefore) || now.getTime() < notBefore) {
      throw packError("pack_trust_root_unusable", `平台信任根尚未生效：${root.keyId}`);
    }
  }
  if (root.notAfter !== undefined) {
    const notAfter = Date.parse(root.notAfter);
    if (Number.isNaN(notAfter) || now.getTime() > notAfter) {
      throw packError("pack_trust_root_unusable", `平台信任根已过期：${root.keyId}`);
    }
  }
}

function resolveNow(now: VerifyPackSignatureInput["now"]): Date {
  if (typeof now === "function") return now();
  return now ?? new Date();
}

function decodeSignature(value: string): Buffer {
  const normalized = value.trim().replace(/-/gu, "+").replace(/_/gu, "/");
  if (normalized.length === 0 || !BASE64_PATTERN.test(normalized) || normalized.length % 4 === 1) {
    throw packError("pack_signature_invalid", "包签名编码非法：必须为 base64 或 base64url");
  }
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.byteLength === 0) {
    throw packError("pack_signature_invalid", "包签名编码非法：解码后为空");
  }
  return decoded;
}

function defaultEd25519Verifier(input: PackSignatureVerifyInput): boolean {
  const key = loadPublicKey(input.publicKey);
  return verifySignature(null, input.payload, key, input.signature);
}

function loadPublicKey(publicKey: string): KeyObject {
  const trimmed = publicKey.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  const der = Buffer.from(trimmed.replace(/-/gu, "+").replace(/_/gu, "/"), "base64");
  if (der.byteLength !== 32) {
    throw packError("pack_trust_root_unusable", "平台信任根公钥非法：必须为 PEM 或 32 字节 Ed25519 公钥");
  }
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, der]), format: "der", type: "spki" });
}
