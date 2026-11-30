/**
 * Worker 包登记簿（设计文档 §6.3）。
 *
 * 登记时依次校验：manifest 结构 → 平台信任根验签 → 基础镜像 SemVer 兼容范围 → 契约版本
 * → 同一 name@version 摘要冲突。登记簿是内存契约实现，持久化与页面接入由后续任务完成。
 */
import { packError } from "./errors";
import {
  isPackKind,
  isValidPackDigest,
  isValidPackName,
  isValidPackVersion,
  parseManifestV2,
  type ManifestV2,
  type PackKind,
} from "./manifest";
import { isBaseImageCompatible } from "./semver";
import {
  verifyPackSignature,
  type PackSignatureVerifier,
  type PackTrustRoot,
} from "./verify";

export { isBaseImageCompatible } from "./semver";

export interface PackRegistryConfig {
  /** 平台发布的插件信任根（`/api/plugins/trust-roots` 的响应）。 */
  readonly trustRoots: readonly PackTrustRoot[];
  /** 当前 Worker 基础镜像的 SemVer 版本（兼容范围判定基准）。 */
  readonly baseImageVersion?: string;
  /** 当前网关与 Worker 的契约整数版本。 */
  readonly contractVersion?: number;
  /** 可注入时钟，默认取系统当前时间。 */
  readonly now?: () => Date;
  /** 可注入验签实现，便于离线或测试替换。 */
  readonly verifyImpl?: PackSignatureVerifier;
  /** 可注入基础镜像兼容判定，覆盖默认 SemVer 实现。 */
  readonly isBaseImageCompatible?: (baseImageDigestVersion: string, range: string) => boolean;
}

export interface PackRegistryEntry {
  readonly manifest: ManifestV2;
  readonly registeredAt: string;
  readonly revoked: boolean;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
}

export interface PackVersionReference {
  readonly kind: PackKind;
  readonly name: string;
  readonly version: string;
}

export type PackVersionReferenceInput = PackVersionReference | string;

export interface RevokePackInput {
  readonly reason?: string;
}

export interface PackRegistry {
  register(input: unknown): PackRegistryEntry;
  revoke(reference: PackVersionReferenceInput, input?: RevokePackInput): PackRegistryEntry;
  get(reference: PackVersionReferenceInput): PackRegistryEntry | null;
  list(): readonly PackRegistryEntry[];
}

export function createPackRegistry(config: PackRegistryConfig): PackRegistry {
  const entries = new Map<string, PackRegistryEntry>();
  const now = config.now ?? (() => new Date());
  const compatibilityJudge = config.isBaseImageCompatible ?? isBaseImageCompatible;

  function findKey(reference: PackVersionReferenceInput): string | null {
    if (typeof reference === "string") {
      const trimmed = reference.trim();
      if (entries.has(trimmed)) return trimmed;
      const match = /^(?:(agent|env|plugin):)?([^:@\s]+)@([^@\s]+)$/u.exec(trimmed);
      if (!match) return null;
      const name = match[2] ?? "";
      const version = match[3] ?? "";
      const kind = match[1];
      if (kind !== undefined && isPackKind(kind)) {
        const key = buildKey(kind, name, version);
        return entries.has(key) ? key : null;
      }
      const candidates = [...entries.keys()].filter((key) => key.endsWith(`:${name}@${version}`));
      if (candidates.length === 1) return candidates[0] ?? null;
      return null;
    }
    if (!isPackKind(reference.kind) || !isValidPackName(reference.name) || !isValidPackVersion(reference.version)) {
      return null;
    }
    const key = buildKey(reference.kind, reference.name, reference.version);
    return entries.has(key) ? key : null;
  }

  function requireKey(reference: PackVersionReferenceInput): string {
    const key = findKey(reference);
    if (key === null) {
      throw packError("pack_version_not_found", `包版本未登记：${describeReference(reference)}`);
    }
    return key;
  }

  return {
    register(input: unknown): PackRegistryEntry {
      const manifest = parseManifestV2(input);
      const key = buildKey(manifest.kind, manifest.name, manifest.version);

      verifyPackSignature({
        manifest,
        trustRoots: config.trustRoots,
        ...(config.now === undefined ? {} : { now: config.now }),
        ...(config.verifyImpl === undefined ? {} : { verifyImpl: config.verifyImpl }),
      });

      assertCompatible(manifest, config, compatibilityJudge);

      const existing = entries.get(key);
      if (existing !== undefined) {
        if (existing.manifest.digest !== manifest.digest) {
          throw packError(
            "pack_version_conflict",
            `包 ${describeReference(manifest)} 已登记为 ${shortDigest(existing.manifest.digest)}，`
              + `拒绝覆盖为不同摘要 ${shortDigest(manifest.digest)}`,
          );
        }
        if (existing.revoked) {
          throw packError("pack_version_revoked", `包 ${describeReference(manifest)} 已撤销，禁止重新登记`);
        }
        return existing;
      }

      const entry: PackRegistryEntry = Object.freeze({
        manifest,
        registeredAt: now().toISOString(),
        revoked: false,
        revokedAt: null,
        revokeReason: null,
      });
      entries.set(key, entry);
      return entry;
    },

    revoke(reference: PackVersionReferenceInput, input?: RevokePackInput): PackRegistryEntry {
      const key = requireKey(reference);
      const existing = entries.get(key);
      if (existing === undefined) {
        throw packError("pack_version_not_found", `包版本未登记：${describeReference(reference)}`);
      }
      if (existing.revoked) return existing;
      const reason = input?.reason?.trim();
      const revoked: PackRegistryEntry = Object.freeze({
        ...existing,
        revoked: true,
        revokedAt: now().toISOString(),
        revokeReason: reason === undefined || reason.length === 0 ? null : reason,
      });
      entries.set(key, revoked);
      return revoked;
    },

    get(reference: PackVersionReferenceInput): PackRegistryEntry | null {
      const key = findKey(reference);
      return key === null ? null : entries.get(key) ?? null;
    },

    list(): readonly PackRegistryEntry[] {
      const ordered = [...entries.values()].sort((left, right) => {
        const byKind = left.manifest.kind.localeCompare(right.manifest.kind);
        if (byKind !== 0) return byKind;
        const byName = left.manifest.name.localeCompare(right.manifest.name);
        if (byName !== 0) return byName;
        return left.manifest.version.localeCompare(right.manifest.version);
      });
      return Object.freeze(ordered);
    },
  };
}

function assertCompatible(
  manifest: ManifestV2,
  config: PackRegistryConfig,
  judge: (baseImageDigestVersion: string, range: string) => boolean,
): void {
  if (config.baseImageVersion !== undefined) {
    const compatible = judge(config.baseImageVersion, manifest.compat.baseImage);
    if (!compatible) {
      throw packError(
        "pack_incompatible_base_image",
        `包 ${describeReference(manifest)} 声明的基础镜像范围 ${manifest.compat.baseImage} `
          + `与当前基础镜像 ${config.baseImageVersion} 不兼容`,
      );
    }
  }
  if (config.contractVersion !== undefined && manifest.compat.contract !== config.contractVersion) {
    throw packError(
      "pack_incompatible_contract",
      `包 ${describeReference(manifest)} 声明契约版本 ${manifest.compat.contract} `
        + `与网关契约版本 ${config.contractVersion} 不一致`,
    );
  }
  if (!isValidPackDigest(manifest.digest)) {
    // parseManifestV2 已校验；这里是登记边界的防御性复核，保持 registry 自洽。
    throw packError("pack_manifest_invalid_digest", "包摘要必须形如 sha256:<64 位小写十六进制>");
  }
}

function buildKey(kind: PackKind, name: string, version: string): string {
  return `${kind}:${name}@${version}`;
}

function describeReference(reference: PackVersionReferenceInput): string {
  if (typeof reference === "string") return reference.trim();
  return `${reference.kind}:${reference.name}@${reference.version}`;
}

function shortDigest(digest: string): string {
  return `${digest.slice(0, 19)}…`;
}
