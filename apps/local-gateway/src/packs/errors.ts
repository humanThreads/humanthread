/**
 * Worker 包契约模块的错误码。
 *
 * 所有错误都带稳定的英文 `code`（供调用方/页面分支）和中文 `message`（供人阅读）。
 * 新增错误码只能追加，不得改写既有值，避免破坏已落库的审计与日志解析。
 */
export type PackErrorCode =
  | "pack_manifest_invalid"
  | "pack_manifest_invalid_schema_version"
  | "pack_manifest_invalid_kind"
  | "pack_manifest_invalid_name"
  | "pack_manifest_invalid_version"
  | "pack_manifest_invalid_entry"
  | "pack_manifest_invalid_args"
  | "pack_manifest_invalid_compat_base_image"
  | "pack_manifest_invalid_compat_contract"
  | "pack_manifest_invalid_digest"
  | "pack_manifest_invalid_signature"
  | "pack_manifest_invalid_env_pack"
  | "pack_manifest_invalid_resources"
  | "pack_manifest_unknown_field"
  | "pack_trust_root_unknown"
  | "pack_trust_root_ambiguous"
  | "pack_trust_root_unusable"
  | "pack_signature_invalid"
  | "pack_incompatible_base_image"
  | "pack_incompatible_contract"
  | "pack_version_conflict"
  | "pack_version_not_found"
  | "pack_version_revoked"
  | "pack_reference_ambiguous"
  | "pack_frozen_base_image_invalid"
  | "pack_frozen_reference_invalid"
  | "pack_frozen_reference_duplicate"
  | "pack_freeze_kind_mismatch"
  | "pack_frozen_reference_changed";

export type PackError = Error & { readonly code: PackErrorCode };

/** 构造带稳定错误码的 Error，不抛裸 Error。 */
export function packError(code: PackErrorCode, message: string): PackError {
  return Object.assign(new Error(message), { code });
}

export function isPackError(value: unknown, code?: PackErrorCode): value is PackError {
  if (!(value instanceof Error)) return false;
  const candidate = value as { code?: unknown };
  if (typeof candidate.code !== "string") return false;
  return code === undefined || candidate.code === code;
}
