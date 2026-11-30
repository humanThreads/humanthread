/**
 * U10：Agent、插件、工作流、Worker 镜像与网关版本引用的统一合同。
 *
 * 所有版本只接受不可变 `sha256` Digest、非空签名和显式兼容范围；
 * 非法输入返回字段级稳定错误码，便于平台/控制台展示可定位失败原因。
 */
import { z } from "zod";

export const VERSION_KINDS = ["agent", "plugin", "workflow", "worker-image", "gateway"] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

export const versionKindSchema = z.enum(VERSION_KINDS);

/** 不可变内容摘要：只接受小写十六进制 `sha256:`。 */
export const VERSION_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
export const versionDigestSchema = z.string().regex(VERSION_DIGEST_PATTERN, "digest 必须是 sha256 小写十六进制摘要");

/** detached 签名（base64 或 base64url）的最小/最大长度。 */
export const VERSION_SIGNATURE_PATTERN = /^[A-Za-z0-9+/_=-]{8,8192}$/u;
export const versionSignatureSchema = z.string().regex(VERSION_SIGNATURE_PATTERN, "signature 必须是非空 base64/base64url 编码");

const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
/** 版本文本形如 `codex@1.2.3`，也允许裸 SemVer（网关自身版本）。 */
export const VERSION_STRING_PATTERN = /^(?:[a-z0-9][a-z0-9._-]*@)?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
export const versionStringSchema = z.string().regex(VERSION_STRING_PATTERN, "version 必须是 name@SemVer 或 SemVer");

/** 兼容范围为空格分隔的比较表达式，例如 `>=0.1.0 <0.3.0`。 */
export const VERSION_COMPATIBILITY_PATTERN = /^(?:>=|<=|>|<|=)?\d+\.\d+\.\d+(?: (?:>=|<=|>|<|=)?\d+\.\d+\.\d+)*$/u;
export const versionCompatibilitySchema = z.string().regex(
  VERSION_COMPATIBILITY_PATTERN,
  "compatibility 必须是空格分隔的 SemVer 比较表达式",
);

export const versionRefSchema = z.object({
  kind: versionKindSchema,
  version: versionStringSchema,
  digest: versionDigestSchema,
  signature: versionSignatureSchema,
  compatibility: versionCompatibilitySchema,
}).strict();

export type VersionRef = z.infer<typeof versionRefSchema>;

const VERSION_REF_KEYS = new Set(["kind", "version", "digest", "signature", "compatibility"]);

export function versionError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isVersionError(error: unknown, code?: string): error is Error & { code: string } {
  if (!(error instanceof Error) || typeof (error as { code?: unknown }).code !== "string") return false;
  return code === undefined || (error as Error & { code: string }).code === code;
}

/**
 * 解析并校验版本引用；未知字段一律拒绝，避免“看起来合法但没有被签名覆盖”的字段混入。
 */
export function parseVersionRef(value: unknown): VersionRef {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw versionError("version_ref_invalid", "版本引用必须是对象");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!VERSION_REF_KEYS.has(key)) {
      throw versionError("version_ref_invalid", `版本引用包含未知字段：${key}`);
    }
  }
  if (typeof record.kind !== "string" || !(VERSION_KINDS as readonly string[]).includes(record.kind)) {
    throw versionError("version_kind_invalid", `版本种类非法：${String(record.kind)}`);
  }
  if (typeof record.version !== "string" || !VERSION_STRING_PATTERN.test(record.version)) {
    throw versionError("version_string_invalid", `版本字符串非法：${String(record.version)}`);
  }
  if (typeof record.digest !== "string" || !VERSION_DIGEST_PATTERN.test(record.digest)) {
    throw versionError("version_digest_invalid", "版本 digest 必须是不可变 sha256 摘要");
  }
  if (typeof record.signature !== "string" || !VERSION_SIGNATURE_PATTERN.test(record.signature)) {
    throw versionError("version_signature_invalid", "版本签名必须是非空 base64/base64url 编码");
  }
  if (typeof record.compatibility !== "string" || !VERSION_COMPATIBILITY_PATTERN.test(record.compatibility)) {
    throw versionError("version_compatibility_invalid", "版本兼容范围格式非法");
  }
  return {
    kind: record.kind as VersionKind,
    version: record.version,
    digest: record.digest,
    signature: record.signature,
    compatibility: record.compatibility,
  };
}

const SEMVER_CORE_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/u;

/** 只比较 SemVer 数值三元组；预发布/构建元数据不参与兼容判断（版本通道另行预检）。 */
export function compareVersionNumbers(left: string, right: string): number {
  const leftCore = SEMVER_CORE_PATTERN.exec(left);
  const rightCore = SEMVER_CORE_PATTERN.exec(right);
  if (!leftCore || !rightCore) {
    throw versionError("version_string_invalid", `无法比较版本：${left} / ${right}`);
  }
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(leftCore[index]) - Number(rightCore[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function isVersionCompatible(ref: VersionRef, humanThreadVersion: string): boolean {
  if (!SEMVER_CORE_PATTERN.test(humanThreadVersion)) {
    throw versionError("version_string_invalid", `网关版本非法：${humanThreadVersion}`);
  }
  return ref.compatibility.split(" ").every((expression) => {
    const match = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/u.exec(expression);
    if (!match) {
      throw versionError("version_compatibility_invalid", `兼容范围表达式非法：${expression}`);
    }
    const operator = match[1] ?? "=";
    const comparison = compareVersionNumbers(humanThreadVersion, match[2]!);
    if (operator === ">=") return comparison >= 0;
    if (operator === "<=") return comparison <= 0;
    if (operator === ">") return comparison > 0;
    if (operator === "<") return comparison < 0;
    return comparison === 0;
  });
}

export function assertVersionCompatible(
  ref: VersionRef,
  humanThreadVersion: string,
  kindLabel?: string,
): void {
  if (!isVersionCompatible(ref, humanThreadVersion)) {
    throw versionError(
      "version_contract_incompatible",
      `${kindLabel ?? ref.kind} 版本 ${ref.version} 与网关版本 ${humanThreadVersion} 不兼容（要求 ${ref.compatibility}）`,
    );
  }
}
