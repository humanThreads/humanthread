/**
 * U10：版本清单签名校验。
 *
 * 信任根由平台发布，网关只验签与校验有效期，不接受本地自签信任根。
 * 规范化载荷 = 去掉签名字段、键排序、紧凑 JSON；签名覆盖版本引用本身。
 */
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { parseVersionRef, versionError, VERSION_DIGEST_PATTERN, type VersionRef } from "./types";

export interface VersionTrustRoot {
  readonly keyId: string;
  /** PEM(SPKI) 或裸 32 字节 Ed25519 公钥的 base64。 */
  readonly publicKey: string;
  readonly algorithm?: "ed25519";
  /** ISO-8601 生效时间（可选）。 */
  readonly notBefore?: string | undefined;
  /** ISO-8601 失效时间（可选）。 */
  readonly notAfter?: string | undefined;
  /** 已撤销时间（可选）；非空即拒绝。 */
  readonly revokedAt?: string | null | undefined;
  /** 市场发布者（可选）；插件市场安装时用于发布者绑定校验。 */
  readonly publisherId?: string | undefined;
}

export interface VersionSignatureVerifyInput {
  readonly payload: Uint8Array;
  readonly signature: Uint8Array;
  readonly publicKey: string;
  readonly keyId: string;
}

export type VersionSignatureVerifier = (input: VersionSignatureVerifyInput) => boolean;

export interface VerifyManifestSignatureInput {
  readonly version: VersionRef;
  readonly trustRoots: readonly VersionTrustRoot[];
  /** 期望签名者；缺省且仅有一个信任根时使用该根。 */
  readonly keyId?: string | undefined;
  /** 目录/市场登记的 digest；与清单不一致时返回 version_digest_mismatch。 */
  readonly expectedDigest?: string | undefined;
  readonly now?: Date | (() => Date) | undefined;
  readonly verify?: VersionSignatureVerifier | undefined;
}

export interface VersionSignatureVerification {
  readonly keyId: string;
  readonly digest: string;
  readonly payloadDigest: string;
}

export interface VerifyDetachedSignatureInput {
  readonly payload: Uint8Array | string;
  readonly signature: string;
  readonly trustRoots: readonly VersionTrustRoot[];
  readonly keyId?: string | undefined;
  readonly now?: Date | (() => Date) | undefined;
  readonly verify?: VersionSignatureVerifier | undefined;
}

/** 签名覆盖的规范化载荷：版本引用去掉 signature，键排序后紧凑 JSON。 */
export function versionManifestPayload(version: VersionRef): string {
  return canonicalJson({
    compatibility: version.compatibility,
    digest: version.digest,
    kind: version.kind,
    version: version.version,
  });
}

export function verifyManifestSignature(input: VerifyManifestSignatureInput): VersionSignatureVerification {
  const version = parseVersionRef(input.version);
  const root = resolveTrustRoot(input.trustRoots, input.keyId);
  assertTrustRootUsable(root, resolveNow(input.now));

  const payload = Buffer.from(versionManifestPayload(version), "utf8");
  const signature = decodeSignature(version.signature);
  assertEd25519SignatureLength(signature, input.verify);
  verifyBytes({
    payload,
    signature,
    publicKey: root.publicKey,
    keyId: root.keyId,
    verify: input.verify,
  });

  if (input.expectedDigest !== undefined && input.expectedDigest !== version.digest) {
    if (!VERSION_DIGEST_PATTERN.test(input.expectedDigest)) {
      throw versionError("version_digest_mismatch", "登记 digest 格式非法，无法与清单摘要核对");
    }
    throw versionError("version_digest_mismatch", `清单 digest 与登记 digest 不一致：${version.digest} != ${input.expectedDigest}`);
  }

  return {
    keyId: root.keyId,
    digest: version.digest,
    payloadDigest: `sha256:${createHash("sha256").update(payload).digest("hex")}`,
  };
}

export function verifyDetachedSignature(input: VerifyDetachedSignatureInput): { keyId: string } {
  const root = resolveTrustRoot(input.trustRoots, input.keyId);
  assertTrustRootUsable(root, resolveNow(input.now));
  const payload = typeof input.payload === "string"
    ? Buffer.from(input.payload, "utf8")
    : Buffer.from(input.payload);
  const signature = decodeSignature(input.signature);
  assertEd25519SignatureLength(signature, input.verify);
  verifyBytes({
    payload,
    signature,
    publicKey: root.publicKey,
    keyId: root.keyId,
    verify: input.verify,
  });
  return { keyId: root.keyId };
}

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value));
  if (serialized === undefined) {
    throw versionError("version_manifest_invalid", "版本载荷无法规范化为 JSON");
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

function resolveTrustRoot(trustRoots: readonly VersionTrustRoot[], keyId: string | undefined): VersionTrustRoot {
  if (trustRoots.length === 0) {
    throw versionError("version_trust_root_unknown", "没有可用的版本信任根");
  }
  if (keyId === undefined) {
    if (trustRoots.length === 1) {
      return trustRoots[0]!;
    }
    throw versionError("version_trust_root_unknown", "存在多个版本信任根时必须指定签名 keyId");
  }
  const matches = trustRoots.filter((root) => root.keyId === keyId);
  const first = matches[0];
  if (first === undefined) {
    throw versionError("version_trust_root_unknown", `未知的版本信任根 keyId：${keyId}`);
  }
  if (matches.some((root) => root.publicKey !== first.publicKey)) {
    throw versionError("version_trust_root_unknown", `版本信任根 keyId 存在冲突公钥：${keyId}`);
  }
  return first;
}

function assertTrustRootUsable(root: VersionTrustRoot, now: Date): void {
  if (root.algorithm !== undefined && root.algorithm !== "ed25519") {
    throw versionError("version_trust_root_unusable", `版本信任根算法不受支持：${root.keyId}`);
  }
  if (root.revokedAt !== undefined && root.revokedAt !== null) {
    throw versionError("version_trust_root_unusable", `版本信任根已撤销：${root.keyId}`);
  }
  if (root.notBefore !== undefined) {
    const notBefore = Date.parse(root.notBefore);
    if (Number.isNaN(notBefore) || now.getTime() < notBefore) {
      throw versionError("version_trust_root_unusable", `版本信任根尚未生效：${root.keyId}`);
    }
  }
  if (root.notAfter !== undefined) {
    const notAfter = Date.parse(root.notAfter);
    if (Number.isNaN(notAfter) || now.getTime() > notAfter) {
      throw versionError("version_trust_root_unusable", `版本信任根已过期：${root.keyId}`);
    }
  }
}

function resolveNow(now: VerifyManifestSignatureInput["now"]): Date {
  if (typeof now === "function") return now();
  return now ?? new Date();
}

function decodeSignature(value: string): Buffer {
  const normalized = value.trim().replace(/-/gu, "+").replace(/_/gu, "/");
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.byteLength === 0) {
    throw versionError("version_signature_invalid", "版本签名解码后为空");
  }
  return decoded;
}

function assertEd25519SignatureLength(signature: Buffer, verifyImpl: VersionSignatureVerifier | undefined): void {
  if (verifyImpl === undefined && signature.byteLength !== 64) {
    throw versionError("version_signature_invalid", "Ed25519 版本签名必须为 64 字节");
  }
}

function verifyBytes(input: VersionSignatureVerifyInput & { verify?: VersionSignatureVerifier | undefined }): void {
  const verifier = input.verify ?? defaultEd25519Verifier;
  let verified = false;
  try {
    verified = verifier({
      payload: input.payload,
      signature: input.signature,
      publicKey: input.publicKey,
      keyId: input.keyId,
    });
  } catch (error) {
    if (error !== null && typeof error === "object" && (error as { code?: unknown }).code === "version_trust_root_unusable") {
      throw error;
    }
    throw versionError("version_signature_invalid", `版本签名验证失败：${input.keyId}`);
  }
  if (!verified) {
    throw versionError("version_signature_invalid", `版本签名与规范化载荷不匹配：${input.keyId}`);
  }
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function defaultEd25519Verifier(input: VersionSignatureVerifyInput): boolean {
  return verifySignature(null, input.payload, loadPublicKey(input.publicKey), input.signature);
}

function loadPublicKey(publicKey: string): KeyObject {
  const trimmed = publicKey.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  const der = Buffer.from(trimmed.replace(/-/gu, "+").replace(/_/gu, "/"), "base64");
  if (der.byteLength !== 32) {
    throw versionError("version_trust_root_unusable", "版本信任根公钥非法：必须为 PEM 或 32 字节 Ed25519 公钥");
  }
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, der]), format: "der", type: "spki" });
}
