import { describe, expect, it } from "vitest";

import { validateCsiManifest } from "./plugin-install";

describe("validateCsiManifest", () => {
  it("accepts a manifest containing CSIDriver", () => {
    expect(validateCsiManifest("apiVersion: storage.k8s.io/v1\nkind: CSIDriver\nmetadata:\n  name: csi-webdav.example.com")).toMatchObject({
      ok: true,
      driverName: "csi-webdav.example.com",
    });
  });

  it("requires domestic or internal image registries", () => {
    expect(validateCsiManifest("kind: CSIDriver\nmetadata:\n  name: x\nimage: registry.k8s.io/sig-storage/csi-provisioner:v5")).toMatchObject({
      ok: false,
      code: "plugin_image_registry_forbidden",
    });
    expect(validateCsiManifest("kind: CSIDriver\nmetadata:\n  name: x\nimage: registry.cn-hangzhou.aliyuncs.com/google_containers/csi-provisioner:v5")).toMatchObject({ ok: true });
    expect(validateCsiManifest("kind: CSIDriver\nmetadata:\n  name: x\nimage: internal.example.com/library/csi-webdav:v1")).toMatchObject({ ok: true });
  });

  it("rejects empty, non-CSI and secret-bearing manifests", () => {
    expect(validateCsiManifest("")).toMatchObject({ ok: false, code: "plugin_manifest_empty" });
    expect(validateCsiManifest("kind: Deployment")).toMatchObject({ ok: false, code: "plugin_manifest_not_csi" });
    expect(validateCsiManifest("kind: CSIDriver\nmetadata:\n  name: x\n---\nkind: Secret")).toMatchObject({
      ok: false,
      code: "plugin_manifest_forbidden_kind",
    });
  });
});
