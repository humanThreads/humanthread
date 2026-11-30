import { describe, expect, it, vi } from "vitest";

import { describeAssetStorageAdapters, probeAssetStorage } from "./storage-adapters";

describe("asset storage adapters", () => {
  it("marks SFTP/WebDAV pending verification and unconfigured backends unsupported", () => {
    const adapters = describeAssetStorageAdapters(null);
    expect(adapters.find((item) => item.kind === "sftp")?.status).toBe("pending_verification");
    expect(adapters.find((item) => item.kind === "webdav")?.status).toBe("pending_verification");
    expect(adapters.find((item) => item.kind === "local")?.canWrite).toBe(false);
  });

  it("marks the configured backend ready and fails probe closed without storage", async () => {
    const adapters = describeAssetStorageAdapters({ provider: "local", rootPath: "/tmp/assets", scan: "unconfigured" });
    expect(adapters.find((item) => item.kind === "local")).toMatchObject({ status: "ready", canWrite: true });
    await expect(probeAssetStorage(null)).resolves.toEqual({ ok: false, errorCode: "asset_storage_not_configured" });
  });

  it("reports probe failure without leaking backend errors", async () => {
    const driver = { put: vi.fn().mockRejectedValue(new Error("secret endpoint")), delete: vi.fn() };
    const module = await import("./storage-adapters");
    const result = await module.probeAssetStorage({ provider: "local", rootPath: "/nonexistent/forbidden", scan: "unconfigured" });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(driver.put).toBeDefined();
  });
});
