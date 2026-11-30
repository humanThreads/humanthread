import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  readPackage: vi.fn(),
  getStorageSettings: vi.fn(),
  storageGet: vi.fn(),
}));

vi.mock("@humanthread/db", () => ({
  authenticateWorkerPoolSession: mocks.authenticate,
  readLinuxWorkerPluginPackage: mocks.readPackage,
}));
vi.mock("@/lib/storage/storage-settings", () => ({ getStorageSettings: mocks.getStorageSettings }));
vi.mock("@/lib/storage/unified-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/unified-storage")>();
  return { ...actual, createStorageDriver: () => ({ get: mocks.storageGet }) };
});

import { GET } from "./route";

const POOL_ID = "a".repeat(32);
const SESSION_ID = "b".repeat(32);
const AGENT_RUN_ID = "agent_run_1";
const PACKAGE_VERSION_ID = "c".repeat(32);
const ARCHIVE = new TextEncoder().encode("verified-plugin-archive");
const ARCHIVE_SHA256 = createHash("sha256").update(ARCHIVE).digest("hex");

function request(token = "htwps_session"): Request {
  return new Request(
    `https://www.humanthread.cn/api/worker-pools/assignments/${AGENT_RUN_ID}/plugin-packages/${PACKAGE_VERSION_ID}?poolId=${POOL_ID}`,
    { headers: token ? { "x-worker-pool-session": token } : {} },
  );
}

const context = { params: Promise.resolve({ agentRunId: AGENT_RUN_ID, packageVersionId: PACKAGE_VERSION_ID }) };

describe("worker plugin package download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticate.mockResolvedValue({ sessionId: SESSION_ID, workerPoolId: POOL_ID });
    mocks.readPackage.mockResolvedValue({
      objectKey: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
      sizeBytes: ARCHIVE.byteLength,
      archiveSha256: ARCHIVE_SHA256,
      provider: "local",
      scanStatus: "passed",
    });
    mocks.getStorageSettings.mockResolvedValue({
      provider: "local",
      rootPath: "/tmp/plugin-storage",
      scan: "unconfigured",
    });
    mocks.storageGet.mockResolvedValue({
      key: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
      contentType: "application/vnd.humanthread.plugin+zip",
      body: ARCHIVE,
    });
  });

  it("streams the exact package frozen by the current claimed assignment", async () => {
    const response = await GET(request(), context);

    expect(response.status).toBe(200);
    expect(mocks.authenticate).toHaveBeenCalledWith(expect.objectContaining({
      poolId: POOL_ID,
      sessionToken: "htwps_session",
    }));
    expect(mocks.readPackage).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: AGENT_RUN_ID,
      sessionId: SESSION_ID,
      packageVersionId: PACKAGE_VERSION_ID,
    }));
    expect(mocks.storageGet).toHaveBeenCalledWith(`plugin-packages/${PACKAGE_VERSION_ID}.htplugin`);
    expect(response.headers.get("content-type")).toBe("application/vnd.humanthread.plugin+zip");
    expect(response.headers.get("content-length")).toBe(String(ARCHIVE.byteLength));
    expect(response.headers.get("x-plugin-archive-sha256")).toBe(ARCHIVE_SHA256);
    await expect(response.arrayBuffer()).resolves.toEqual(ARCHIVE.buffer);
  });

  it("rejects an unauthenticated or non-current assignment before reading storage", async () => {
    expect((await GET(request(""), context)).status).toBe(401);
    mocks.readPackage.mockResolvedValueOnce(null);

    expect((await GET(request(), context)).status).toBe(409);
    expect(mocks.storageGet).not.toHaveBeenCalled();
  });

  it("rejects a package whose frozen scan has not passed", async () => {
    mocks.readPackage.mockResolvedValueOnce({
      objectKey: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
      sizeBytes: ARCHIVE.byteLength,
      archiveSha256: ARCHIVE_SHA256,
      provider: "local",
      scanStatus: "pending_scan",
    });

    const response = await GET(request(), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_scan_pending" });
    expect(mocks.storageGet).not.toHaveBeenCalled();
  });

  it("rejects storage bytes that no longer match the frozen digest", async () => {
    mocks.storageGet.mockResolvedValueOnce({
      key: `plugin-packages/${PACKAGE_VERSION_ID}.htplugin`,
      contentType: "application/vnd.humanthread.plugin+zip",
      body: new TextEncoder().encode("tampered"),
    });

    const response = await GET(request(), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_archive_mismatch" });
  });

  it("returns a stable unavailable response when plugin storage is not configured", async () => {
    mocks.getStorageSettings.mockResolvedValueOnce(null);

    const response = await GET(request(), context);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_storage_not_configured" });
    expect(mocks.storageGet).not.toHaveBeenCalled();
  });

  it("returns a stable retryable response when plugin storage cannot be read", async () => {
    mocks.storageGet.mockRejectedValueOnce(new Error("storage backend unavailable"));

    const response = await GET(request(), context);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_storage_unavailable" });
  });

  it("returns a retryable response when the package assignment control plane is unavailable", async () => {
    mocks.readPackage.mockRejectedValueOnce(new Error("database unavailable"));

    const response = await GET(request(), context);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_control_plane_unavailable" });
    expect(mocks.storageGet).not.toHaveBeenCalled();
  });

  it("rejects a provider change after the archive was frozen", async () => {
    mocks.getStorageSettings.mockResolvedValueOnce({
      provider: "s3",
      bucket: "plugin-storage",
      endpoint: "https://s3.example.com",
      region: "cn-north-1",
      credentialRef: "test-credential",
      scan: "unconfigured",
    });

    const response = await GET(request(), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_archive_mismatch" });
    expect(mocks.storageGet).not.toHaveBeenCalled();
  });

  it("rejects a storage object returned from a different key", async () => {
    mocks.storageGet.mockResolvedValueOnce({
      key: `plugin-packages/${"e".repeat(32)}.htplugin`,
      contentType: "application/vnd.humanthread.plugin+zip",
      body: ARCHIVE,
    });

    const response = await GET(request(), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ errorCode: "plugin_archive_mismatch" });
  });

  it("does not use worker-supplied object keys or credentials", async () => {
    const malicious = new Request(
      `https://www.humanthread.cn/api/worker-pools/assignments/${AGENT_RUN_ID}/plugin-packages/${PACKAGE_VERSION_ID}?poolId=${POOL_ID}&objectKey=/etc/passwd`,
      { headers: { "x-worker-pool-session": "htwps_session" } },
    );

    expect((await GET(malicious, context)).status).toBe(200);
    expect(mocks.storageGet).not.toHaveBeenCalledWith("/etc/passwd");
  });
});
