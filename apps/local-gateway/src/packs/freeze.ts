/**
 * 任务冻结引用（设计文档 §6.2/§6.3）。
 *
 * 任务启动时冻结 `baseImageDigest + agentPack + envPack + pluginPacks`（name@version + digest）；
 * 运行中禁止替换，回滚只改“新引用”。冻结果是一个不可变对象，携带由引用集合派生的摘要，
 * 供调度器在每次拉起 Worker 前复核。
 */
import { createHash } from "node:crypto";

import { packError } from "./errors";
import {
  isPackKind,
  isValidPackDigest,
  isValidPackName,
  isValidPackVersion,
  type PackKind,
} from "./manifest";
import { canonicalJson } from "./verify";

export interface PackReference {
  readonly kind: PackKind;
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

/** 登记簿条目或 manifest 的形状：冻结时只取 kind/name/version/digest。 */
export interface PackManifestOwner {
  readonly manifest: {
    readonly kind: PackKind;
    readonly name: string;
    readonly version: string;
    readonly digest: string;
  };
}

export type PackReferenceSource = PackReference | PackManifestOwner;

export interface FrozenTaskPacks {
  readonly baseImageDigest: string;
  readonly agent: PackReference;
  readonly envs: readonly PackReference[];
  readonly plugins: readonly PackReference[];
  /** 引用集合的 sha256 摘要（不含冻结时间），用于运行中变更检测。 */
  readonly digest: string;
  readonly frozenAt: string;
}

export interface FreezeTaskPacksInput {
  readonly baseImageDigest: string;
  readonly agent: PackReferenceSource;
  readonly envs?: readonly PackReferenceSource[];
  readonly plugins?: readonly PackReferenceSource[];
  readonly now?: () => Date;
}

export interface PackReferenceSet {
  readonly baseImageDigest: string;
  readonly agent: PackReference;
  readonly envs: readonly PackReference[];
  readonly plugins: readonly PackReference[];
}

export function freezeTaskPacks(input: FreezeTaskPacksInput): FrozenTaskPacks {
  const baseImageDigest = validateBaseImageDigest(input.baseImageDigest);
  const agent = normalizeReference(input.agent, "agent");
  const envs = normalizeReferences(input.envs ?? [], "env");
  const plugins = normalizeReferences(input.plugins ?? [], "plugin");
  const digest = packReferencesDigest({ baseImageDigest, agent, envs, plugins });
  const frozenAt = (input.now ?? (() => new Date()))().toISOString();
  return deepFreeze({ baseImageDigest, agent, envs, plugins, digest, frozenAt });
}

/**
 * 校验运行中的冻结引用没有被替换；任何引用变化（含基础镜像、agent、env、plugin 集合）
 * 都拒绝并抛出 `pack_frozen_reference_changed`。回滚必须创建新的冻结引用。
 */
export function assertFrozenUnchanged(
  frozen: FrozenTaskPacks,
  next: FrozenTaskPacks | FreezeTaskPacksInput,
): void {
  let nextDigest: string;
  try {
    nextDigest = digestOf(next);
  } catch {
    throw packError("pack_frozen_reference_changed", "任务冻结包引用已变更：新的引用集合非法或无法解析");
  }
  if (nextDigest !== frozen.digest) {
    throw packError(
      "pack_frozen_reference_changed",
      `任务冻结包引用已被替换：冻结摘要 ${shortDigest(frozen.digest)} 与实际 ${shortDigest(nextDigest)} 不一致，`
        + "运行中禁止替换；回滚请创建新的冻结引用",
    );
  }
}

/** 计算引用集合摘要；用于冻结与变更检测，不包含冻结时间。 */
export function packReferencesDigest(references: PackReferenceSet): string {
  const envs = [...references.envs].sort(compareReferences);
  const plugins = [...references.plugins].sort(compareReferences);
  const canonical = canonicalJson({
    schemaVersion: 1,
    baseImageDigest: validateBaseImageDigest(references.baseImageDigest),
    agent: toPlainReference(normalizeReference(references.agent, "agent")),
    envs: envs.map((reference) => toPlainReference(normalizeReference(reference, "env"))),
    plugins: plugins.map((reference) => toPlainReference(normalizeReference(reference, "plugin"))),
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

function digestOf(next: FrozenTaskPacks | FreezeTaskPacksInput): string {
  const candidate = next as {
    baseImageDigest?: unknown;
    agent?: unknown;
    envs?: unknown;
    plugins?: unknown;
  };
  if (candidate.agent === undefined) {
    throw packError("pack_frozen_reference_changed", "任务冻结包引用缺少 agent 包");
  }
  return packReferencesDigest({
    baseImageDigest: validateBaseImageDigest(candidate.baseImageDigest),
    agent: normalizeReference(candidate.agent as PackReferenceSource, "agent"),
    envs: normalizeReferences(asReferenceList(candidate.envs), "env"),
    plugins: normalizeReferences(asReferenceList(candidate.plugins), "plugin"),
  });
}

function asReferenceList(value: unknown): readonly PackReferenceSource[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw packError("pack_frozen_reference_invalid", "包引用集合必须为数组");
  return value as readonly PackReferenceSource[];
}

function normalizeReferences(
  sources: readonly PackReferenceSource[],
  expectedKind: PackKind,
): readonly PackReference[] {
  const normalized = sources.map((source) => normalizeReference(source, expectedKind));
  normalized.sort(compareReferences);
  const deduped: PackReference[] = [];
  for (const reference of normalized) {
    const previous = deduped[deduped.length - 1];
    if (previous !== undefined
      && previous.name === reference.name
      && previous.version === reference.version) {
      if (previous.digest !== reference.digest) {
        throw packError(
          "pack_frozen_reference_duplicate",
          `包引用 ${reference.name}@${reference.version} 出现冲突摘要，拒绝冻结`,
        );
      }
      continue;
    }
    deduped.push(reference);
  }
  return Object.freeze(deduped);
}

function normalizeReference(source: PackReferenceSource, expectedKind: PackKind): PackReference {
  const candidate = isManifestOwner(source) ? source.manifest : source;
  const record = candidate as unknown as Record<string, unknown>;
  const kind = record.kind;
  if (!isPackKind(kind)) {
    throw packError("pack_frozen_reference_invalid", "包引用 kind 非法：只能为 agent、env 或 plugin");
  }
  if (kind !== expectedKind) {
    throw packError(
      "pack_freeze_kind_mismatch",
      `包引用 ${describeReference({ kind, name: String(record.name), version: String(record.version) })} `
        + `类型为 ${kind}，不能放入 ${expectedKind} 槽位`,
    );
  }
  const name = record.name;
  const version = record.version;
  const digest = record.digest;
  if (!isValidPackName(name) || !isValidPackVersion(version) || !isValidPackDigest(digest)) {
    throw packError("pack_frozen_reference_invalid", "包引用 name/version/digest 非法，拒绝冻结");
  }
  return Object.freeze({ kind, name, version, digest });
}

function isManifestOwner(source: PackReferenceSource): source is PackManifestOwner {
  return typeof (source as PackManifestOwner).manifest === "object" && (source as PackManifestOwner).manifest !== null;
}

function validateBaseImageDigest(value: unknown): string {
  if (!isValidPackDigest(value)) {
    throw packError("pack_frozen_base_image_invalid", "冻结的基础镜像摘要必须形如 sha256:<64 位小写十六进制>");
  }
  return value;
}

function compareReferences(left: PackReference, right: PackReference): number {
  const byName = left.name.localeCompare(right.name);
  if (byName !== 0) return byName;
  return left.version.localeCompare(right.version);
}

function toPlainReference(reference: PackReference): PackReference {
  return { kind: reference.kind, name: reference.name, version: reference.version, digest: reference.digest };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

function describeReference(reference: { kind: PackKind; name: string; version: string }): string {
  return `${reference.kind}:${reference.name}@${reference.version}`;
}

function shortDigest(digest: string): string {
  return `${digest.slice(0, 19)}…`;
}
