/** 把存储源转换成 Worker Pod 的卷定义；不同后端生成不同的 Kubernetes volume。 */
import type { StorageSource } from "./sources";

export type ResolvedStorageVolume =
  | { ok: true; volume: Record<string, unknown>; readOnly: boolean }
  | { ok: false; code: string; message: string };

export function resolveStorageVolume(source: StorageSource, writable: boolean): ResolvedStorageVolume {
  const options = source.options;
  if (source.kind === "pvc") {
    if (!options.claim) return failure("storage_source_claim_missing", "PVC 存储源缺少 PVC 名称");
    return {
      ok: true,
      readOnly: !writable,
      volume: { persistentVolumeClaim: { claimName: options.claim } },
    };
  }
  if (source.kind === "nfs") {
    if (!options.server || !options.exportPath?.startsWith("/")) {
      return failure("storage_source_nfs_invalid", "NFS 存储源缺少服务器或 export 路径");
    }
    return {
      ok: true,
      readOnly: !writable,
      volume: { nfs: { server: options.server, path: options.exportPath } },
    };
  }
  // WebDAV / MinIO 不是 POSIX 原生卷，必须经 CSI 驱动物化；没有驱动就明确拒绝。
  if (!options.csiDriver) {
    return failure(
      "storage_source_csi_required",
      `${source.kind === "webdav" ? "WebDAV" : "MinIO"} 需要配置 CSI 驱动名称，不能直接挂载`,
    );
  }
  if (!options.volumeHandle) {
    return failure("storage_source_volume_handle_missing", "CSI 存储源缺少 volumeHandle");
  }
  const volumeAttributes: Record<string, string> = {};
  if (options.url) volumeAttributes.url = options.url;
  if (options.endpoint) volumeAttributes.endpoint = options.endpoint;
  if (options.bucket) volumeAttributes.bucket = options.bucket;
  return {
    ok: true,
    readOnly: !writable,
    volume: {
      csi: {
        driver: options.csiDriver,
        volumeHandle: options.volumeHandle,
        readOnly: !writable,
        ...(options.secretName ? { nodePublishSecretRef: { name: options.secretName } } : {}),
        volumeAttributes,
      },
    },
  };
}

function failure(code: string, message: string): ResolvedStorageVolume {
  return { ok: false, code, message };
}
