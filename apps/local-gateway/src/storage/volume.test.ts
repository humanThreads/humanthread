import { describe, expect, it } from "vitest";

import { resolveStorageVolume } from "./volume";

const base = { sourceId: "a".repeat(32), name: "src", endpoint: "", createdAt: "", updatedAt: "", options: {} };

describe("resolveStorageVolume", () => {
  it("maps PVC and NFS sources to native volumes", () => {
    expect(resolveStorageVolume({ ...base, kind: "pvc", options: { claim: "claim-a" } }, true)).toMatchObject({
      ok: true,
      volume: { persistentVolumeClaim: { claimName: "claim-a" } },
    });
    expect(resolveStorageVolume({ ...base, kind: "nfs", options: { server: "192.0.2.10", exportPath: "/data" } }, false)).toMatchObject({
      ok: true,
      readOnly: true,
      volume: { nfs: { server: "192.0.2.10", path: "/data" } },
    });
  });

  it("requires a CSI driver for WebDAV and MinIO", () => {
    expect(resolveStorageVolume({ ...base, kind: "webdav", options: { url: "https://dav" } }, true)).toMatchObject({
      ok: false,
      code: "storage_source_csi_required",
    });
    expect(resolveStorageVolume({ ...base, kind: "minio-csi", options: { endpoint: "https://s3", bucket: "b" } }, true)).toMatchObject({
      ok: false,
      code: "storage_source_csi_required",
    });
  });

  it("maps CSI sources with attributes", () => {
    const result = resolveStorageVolume({
      ...base,
      kind: "minio-csi",
      options: { endpoint: "https://s3", bucket: "b", csiDriver: "ru.yandex.s3.csi", volumeHandle: "bucket-b" },
    }, true);
    expect(result).toMatchObject({
      ok: true,
      volume: { csi: { driver: "ru.yandex.s3.csi", volumeHandle: "bucket-b", volumeAttributes: { endpoint: "https://s3", bucket: "b" } } },
    });
  });
});
