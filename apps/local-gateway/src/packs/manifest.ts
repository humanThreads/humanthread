/**
 * Worker 包 manifest v2 契约（设计文档 §6.3）。
 *
 * 解析入口只做“结构 + 词法”校验，并返回稳定错误码；签名是否可信由 verify.ts 负责，
 * 兼容范围与重复登记由 registry.ts 负责。解析过程不访问网络、不读写文件。
 */
import { packError } from "./errors";
import { isSemVerRange, parseSemVer } from "./semver";

export const PACK_KINDS = ["agent", "env", "plugin"] as const;
export type PackKind = (typeof PACK_KINDS)[number];

export interface PackSignature {
  readonly keyId: string;
  readonly sig: string;
}

export interface PackCompat {
  /** 声明兼容的 Worker 基础镜像 SemVer 范围，例如 `>=1.8.0 <2.0`。 */
  readonly baseImage: string;
  /** 网关与 Worker 双向校验的契约整数版本。 */
  readonly contract: number;
}

export interface PackResources {
  readonly cpu?: number;
  readonly memoryMiB?: number;
}

export interface ManifestV2 {
  readonly schemaVersion: 2;
  readonly kind: PackKind;
  readonly name: string;
  readonly version: string;
  /** 包内相对入口路径，禁止绝对路径与 `..` 穿越。 */
  readonly entry: string;
  readonly args?: readonly string[];
  readonly compat: PackCompat;
  readonly digest: string;
  readonly signature: PackSignature;
  /** 环境包只引用包坐标（`name@version`），凭证槽位由网关在进程边界注入。 */
  readonly envPack?: string;
  readonly resources?: PackResources;
}

const TOP_LEVEL_FIELDS = new Set([
  "schemaVersion",
  "kind",
  "name",
  "version",
  "entry",
  "args",
  "compat",
  "digest",
  "signature",
  "envPack",
  "resources",
]);
const COMPAT_FIELDS = new Set(["baseImage", "contract"]);
const RESOURCE_FIELDS = new Set(["cpu", "memoryMiB"]);
const PACK_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,189}[a-z0-9])?$/u;
const PACK_ENTRY_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const PKG_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;
const PACK_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const TRUST_ROOT_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u;
const MAX_ARGS = 64;
const MAX_ARG_LENGTH = 4_096;
const MAX_SIGNATURE_LENGTH = 16_384;

/** 解析并校验 manifest v2；失败抛出带稳定 `code` 的 Error。 */
export function parseManifestV2(input: unknown): ManifestV2 {
  const record = asRecord(input);
  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL_FIELDS.has(key)) {
      throw packError("pack_manifest_unknown_field", `包清单包含未知字段：${key}`);
    }
  }

  if (record.schemaVersion !== 2) {
    throw packError("pack_manifest_invalid_schema_version", "包清单 schemaVersion 必须为整数 2");
  }
  const kind = record.kind;
  if (!isPackKind(kind)) {
    throw packError("pack_manifest_invalid_kind", "包清单 kind 只能为 agent、env 或 plugin");
  }
  const name = record.name;
  if (!isValidPackName(name)) {
    throw packError("pack_manifest_invalid_name", "包名必须为小写字母或数字开头，且只含小写字母、数字、点、下划线和连字符");
  }
  const version = record.version;
  if (!isValidPackVersion(version)) {
    throw packError("pack_manifest_invalid_version", "包版本必须为规范的 SemVer（如 0.42.1）");
  }
  if (!isValidPackEntry(record.entry)) {
    throw packError("pack_manifest_invalid_entry", "包入口必须为包内相对路径，且不得包含绝对路径或 .. 穿越");
  }
  const args = parseArgs(record.args);
  const compat = parseCompat(record.compat);
  const digest = record.digest;
  if (!isValidPackDigest(digest)) {
    throw packError("pack_manifest_invalid_digest", "包摘要必须形如 sha256:<64 位小写十六进制>");
  }
  const signature = parseSignature(record.signature);
  const envPack = parseEnvPack(record.envPack);
  const resources = parseResources(record.resources);

  return {
    schemaVersion: 2,
    kind,
    name,
    version,
    entry: record.entry,
    ...(args === null ? {} : { args }),
    compat,
    digest,
    signature,
    ...(envPack === null ? {} : { envPack }),
    ...(resources === null ? {} : { resources }),
  };
}

export function isPackKind(value: unknown): value is PackKind {
  return value === "agent" || value === "env" || value === "plugin";
}

export function isValidPackName(value: unknown): value is string {
  return typeof value === "string" && PACK_NAME_PATTERN.test(value);
}

export function isValidPackVersion(value: unknown): value is string {
  return typeof value === "string" && parseSemVer(value) !== null;
}

export function isValidPackDigest(value: unknown): value is string {
  return typeof value === "string" && PACK_DIGEST_PATTERN.test(value);
}

export function isValidPackEntry(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((segment) => PACK_ENTRY_SEGMENT_PATTERN.test(segment) && segment !== "." && segment !== "..");
}

export function isValidEnvPackReference(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@") || at === value.length - 1) return false;
  return isValidPackName(value.slice(0, at)) && PKG_VERSION_PATTERN.test(value.slice(at + 1));
}

function parseArgs(value: unknown): readonly string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > MAX_ARGS) {
    throw packError("pack_manifest_invalid_args", "包参数 args 必须为字符串数组");
  }
  const args: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_ARG_LENGTH || item.includes("\0")) {
      throw packError("pack_manifest_invalid_args", "包参数 args 必须为非空且不含空字节的字符串");
    }
    args.push(item);
  }
  return args;
}

function parseCompat(value: unknown): PackCompat {
  const record = asRecord(value);
  for (const key of Object.keys(record)) {
    if (!COMPAT_FIELDS.has(key)) {
      throw packError("pack_manifest_unknown_field", `包清单 compat 包含未知字段：${key}`);
    }
  }
  const baseImage = record.baseImage;
  if (typeof baseImage !== "string" || !isSemVerRange(baseImage)) {
    throw packError("pack_manifest_invalid_compat_base_image", "包清单 compat.baseImage 必须为合法的 SemVer 兼容范围");
  }
  const contract = parseContract(record.contract);
  if (contract === null) {
    throw packError("pack_manifest_invalid_compat_contract", "包清单 compat.contract 必须为正整数");
  }
  return { baseImage, contract };
}

function parseContract(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  // 设计文档示例把契约版本写成字符串 "2"，这里做等价的规范化，避免平台侧历史数据被误拒。
  if (typeof value === "string" && /^[1-9]\d{0,8}$/u.test(value)) return Number(value);
  return null;
}

function parseSignature(value: unknown): PackSignature {
  const record = asRecord(value);
  const keyId = record.keyId;
  const sig = record.sig;
  if (typeof keyId !== "string" || !TRUST_ROOT_KEY_ID_PATTERN.test(keyId)) {
    throw packError("pack_manifest_invalid_signature", "包清单 signature.keyId 必须为平台信任根标识");
  }
  if (typeof sig !== "string" || sig.length === 0 || sig.length > MAX_SIGNATURE_LENGTH) {
    throw packError("pack_manifest_invalid_signature", "包清单 signature.sig 必须为非空签名字符串");
  }
  return { keyId, sig };
}

function parseEnvPack(value: unknown): string | null {
  if (value === undefined) return null;
  if (!isValidEnvPackReference(value)) {
    throw packError("pack_manifest_invalid_env_pack", "包清单 envPack 必须为 name@version 形式的包坐标");
  }
  return value;
}

function parseResources(value: unknown): PackResources | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw packError("pack_manifest_invalid_resources", "包清单 resources 必须为对象");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    throw packError("pack_manifest_invalid_resources", "包清单 resources 不能为空对象");
  }
  for (const key of keys) {
    if (!RESOURCE_FIELDS.has(key)) {
      throw packError("pack_manifest_invalid_resources", `包清单 resources 包含未知字段：${key}`);
    }
  }
  const resources: { cpu?: number; memoryMiB?: number } = {};
  if (record.cpu !== undefined) {
    const cpu = record.cpu;
    if (typeof cpu !== "number" || !Number.isFinite(cpu) || cpu <= 0 || cpu > 1_024) {
      throw packError("pack_manifest_invalid_resources", "包清单 resources.cpu 必须为正数");
    }
    resources.cpu = cpu;
  }
  if (record.memoryMiB !== undefined) {
    const memoryMiB = record.memoryMiB;
    if (typeof memoryMiB !== "number" || !Number.isInteger(memoryMiB) || memoryMiB <= 0 || memoryMiB > 16_777_216) {
      throw packError("pack_manifest_invalid_resources", "包清单 resources.memoryMiB 必须为正整数");
    }
    resources.memoryMiB = memoryMiB;
  }
  return resources;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw packError("pack_manifest_invalid", "包清单必须为 JSON 对象");
  }
  return value as Record<string, unknown>;
}
