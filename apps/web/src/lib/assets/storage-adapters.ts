import {
  createStorageDriver,
  type StorageConfig,
} from "../storage/unified-storage";

export type AssetStorageAdapterKind = "local" | "oss" | "s3" | "sftp" | "webdav";
export type AssetStorageAdapterStatus = "ready" | "unsupported" | "pending_verification";

export interface AssetStorageAdapterCapability {
  kind: AssetStorageAdapterKind;
  label: string;
  status: AssetStorageAdapterStatus;
  canRead: boolean;
  canWrite: boolean;
  reason: string;
}

const LABELS: Record<AssetStorageAdapterKind, string> = {
  local: "本地存储",
  oss: "OSS",
  s3: "S3 兼容",
  sftp: "SFTP",
  webdav: "WebDAV",
};

/** SFTP/WebDAV 尚未实现数据面，必须显式标记待验证，不能显示为可用。 */
export function describeAssetStorageAdapters(config: StorageConfig | null): AssetStorageAdapterCapability[] {
  return (Object.keys(LABELS) as AssetStorageAdapterKind[]).map((kind) => {
    if (kind === "sftp" || kind === "webdav") {
      return { kind, label: LABELS[kind], status: "pending_verification", canRead: false, canWrite: false, reason: "适配器尚未实现，标记待验证" };
    }
    if (!config) {
      return { kind, label: LABELS[kind], status: "unsupported", canRead: false, canWrite: false, reason: "未配置存储" };
    }
    if (config.provider === kind) {
      return { kind, label: LABELS[kind], status: "ready", canRead: true, canWrite: true, reason: "当前存储后端" };
    }
    return { kind, label: LABELS[kind], status: "unsupported", canRead: false, canWrite: false, reason: "未启用该后端" };
  });
}

/** 真实连通性检查：写入并删除一个探针对象；失败关闭。 */
export async function probeAssetStorage(config: StorageConfig | null): Promise<{ ok: boolean; errorCode?: string }> {
  if (!config) return { ok: false, errorCode: "asset_storage_not_configured" };
  const driver = createStorageDriver(config);
  const key = `projects/_probe/${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await driver.put({ key, contentType: "text/plain", body: new TextEncoder().encode("ok") });
    await driver.delete(key);
    return { ok: true };
  } catch {
    return { ok: false, errorCode: "asset_storage_unavailable" };
  }
}
