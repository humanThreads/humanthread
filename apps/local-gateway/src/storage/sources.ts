/** 存储源配置：项目挂载点从这里选择后端与源，不再让用户手填任意字符串。 */
import { createHash } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";

export const STORAGE_SOURCE_KINDS = ["pvc", "nfs", "webdav", "minio-csi"] as const;
export type StorageSourceKind = (typeof STORAGE_SOURCE_KINDS)[number];

export interface StorageSource {
  sourceId: string;
  name: string;
  kind: StorageSourceKind;
  endpoint: string;
  options: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface StorageSourceStore {
  create(input: { name: string; kind: string; endpoint: string; options?: Record<string, string> }): StorageSource;
  list(): readonly StorageSource[];
  get(sourceId: string): StorageSource | null;
  remove(sourceId: string): void;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;

export function createStorageSourceStore(input: {
  database: GatewayDatabase;
  scope: { companyId: string; haGroupId: string };
  now?: () => Date;
}): StorageSourceStore {
  const now = input.now ?? (() => new Date());
  const companyDigest = digest(input.scope.companyId);
  const haGroupDigest = digest(input.scope.haGroupId);

  const rowTo = (row: Record<string, unknown>): StorageSource => ({
    sourceId: String(row.source_id),
    name: String(row.name),
    kind: row.kind as StorageSourceKind,
    endpoint: String(row.endpoint),
    options: parseOptions(row.options_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });

  return {
    create({ name, kind, endpoint, options }) {
      if (!NAME.test(name)) throw Object.assign(new Error("存储源名称只允许小写字母、数字和短横线"), { code: "storage_source_name_invalid" });
      if (!(STORAGE_SOURCE_KINDS as readonly string[]).includes(kind)) {
        throw Object.assign(new Error("存储源类型只允许 pvc、nfs、webdav 或 minio-csi"), { code: "storage_source_kind_invalid" });
      }
      const trimmed = endpoint.trim();
      if (!trimmed || trimmed.length > 512) {
        throw Object.assign(new Error("存储源地址不能为空且不超过 512 字符"), { code: "storage_source_endpoint_invalid" });
      }
      const normalizedOptions = validateOptions(kind as StorageSourceKind, options ?? {});
      const existing = input.database.queryOne(
        "SELECT 1 AS ok FROM gateway_storage_sources WHERE company_digest = ? AND ha_group_digest = ? AND name = ?",
        companyDigest, haGroupDigest, name,
      );
      if (existing) throw Object.assign(new Error("存储源名称已存在"), { code: "storage_source_exists" });
      const timestamp = now().toISOString();
      const sourceId = storageSourceId({ companyId: input.scope.companyId, haGroupId: input.scope.haGroupId }, name);
      input.database.execute(
        `INSERT INTO gateway_storage_sources (source_id, company_digest, ha_group_digest, name, kind, endpoint, options_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sourceId, companyDigest, haGroupDigest, name, kind, trimmed, JSON.stringify(normalizedOptions), timestamp, timestamp,
      );
      return rowTo(input.database.queryOne("SELECT * FROM gateway_storage_sources WHERE source_id = ?", sourceId)!);
    },
    get(sourceId) {
      const row = input.database.queryOne(
        "SELECT * FROM gateway_storage_sources WHERE source_id = ? AND company_digest = ? AND ha_group_digest = ?",
        sourceId, companyDigest, haGroupDigest,
      );
      return row ? rowTo(row) : null;
    },
    list() {
      return input.database.queryAll(
        "SELECT * FROM gateway_storage_sources WHERE company_digest = ? AND ha_group_digest = ? ORDER BY name",
        companyDigest, haGroupDigest,
      ).map(rowTo);
    },
    remove(sourceId) {
      input.database.execute(
        "DELETE FROM gateway_storage_sources WHERE source_id = ? AND company_digest = ? AND ha_group_digest = ?",
        sourceId, companyDigest, haGroupDigest,
      );
    },
  };
}

function parseOptions(value: unknown): Record<string, string> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

function validateOptions(kind: StorageSourceKind, options: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(options)) {
    if (typeof value !== "string" || !value.trim() || value.length > 512) continue;
    result[key] = value.trim();
  }
  if (kind === "pvc") {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(result.namespace ?? "")) {
      throw Object.assign(new Error("PVC 存储源需要合法命名空间"), { code: "storage_source_namespace_invalid" });
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(result.claim ?? "")) {
      throw Object.assign(new Error("PVC 存储源需要合法 PVC 名称"), { code: "storage_source_claim_invalid" });
    }
  }
  if (kind === "nfs" && (!result.server || !result.exportPath?.startsWith("/"))) {
    throw Object.assign(new Error("NFS 存储源需要服务器地址和以 / 开头的 export 路径"), { code: "storage_source_nfs_invalid" });
  }
  if (kind === "webdav" && !/^https?:\/\//u.test(result.url ?? "")) {
    throw Object.assign(new Error("WebDAV 存储源需要 http(s) URL"), { code: "storage_source_webdav_invalid" });
  }
  if (kind === "minio-csi" && (!/^https?:\/\//u.test(result.endpoint ?? "") || !result.bucket || !result.csiDriver)) {
    throw Object.assign(new Error("MinIO 存储源需要 http(s) endpoint、bucket 和已安装的 CSI 驱动"), { code: "storage_source_minio_invalid" });
  }
  return result;
}

export function storageSourceId(scope: { companyId: string; haGroupId: string }, name: string): string {
  return digest(`${digest(scope.companyId)}\0${digest(scope.haGroupId)}\0${name}`);
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}
