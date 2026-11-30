import { readFile } from "node:fs/promises";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  inspect: vi.fn(),
  register: vi.fn(),
  resolveRole: vi.fn(),
  getStorageSettings: vi.fn(),
  storagePut: vi.fn(),
  storageDelete: vi.fn(),
}));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({
  inspectPluginPackageArchive: mocks.inspect,
  registerPluginPackageArchive: mocks.register,
}));
vi.mock("@/lib/storage/storage-settings", () => ({ getStorageSettings: mocks.getStorageSettings }));
vi.mock("@/lib/storage/unified-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/unified-storage")>();
  return {
    ...actual,
    createStorageDriver: () => ({ put: mocks.storagePut, delete: mocks.storageDelete }),
  };
});
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { POST } from "./route";

const EXPECTED_PACKAGE_VERSION_ID = "a".repeat(32);

function request(body = "archive-bytes", signature?: string): Request {
  return new Request("http://localhost/api/plugins/package-versions/register?companyId=company_1", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      ...(signature ? { "x-plugin-signature": signature } : {}),
    },
    body,
  });
}

describe("POST /api/plugins/package-versions/register", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    mocks.inspect.mockResolvedValue({
      packageVersionId: EXPECTED_PACKAGE_VERSION_ID,
      digest: `sha256:${"b".repeat(64)}`,
      manifest: { packageId: "io.humanthread.examples.video-trim", version: "0.1.0" },
      archive: { byteSize: 13, sha256: "0c982986710a026635603031674053ca851fc0e3ea760094a34f59b84f7f6da6" },
    });
    mocks.register.mockResolvedValue({ id: EXPECTED_PACKAGE_VERSION_ID, replayed: false });
    mocks.getStorageSettings.mockResolvedValue({ provider: "local", rootPath: "/tmp/plugin-storage", scan: "unconfigured" });
    mocks.storagePut.mockResolvedValue({
      key: `plugin-packages/${EXPECTED_PACKAGE_VERSION_ID}.htplugin`,
      provider: "local",
      scanStatus: "pending_scan",
    });
    mocks.storageDelete.mockResolvedValue(undefined);
  });

  it("passes the archive to server-side inspection and returns replay-aware status", async () => {
    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(201);
    expect(mocks.inspect).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company_1",
      actorUserId: "user_admin",
      actorRole: "admin",
      archivePath: expect.stringMatching(/\.htplugin$/u),
    }));
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company_1",
      actorUserId: "user_admin",
      actorRole: "admin",
      signature: "fixture-signature",
      packageVersionId: EXPECTED_PACKAGE_VERSION_ID,
      archivePath: expect.any(String),
    }));
  });

  it("uploads the inspected immutable archive before recording its metadata", async () => {
    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(201);
    expect(mocks.storagePut).toHaveBeenCalledWith({
      key: `plugin-packages/${EXPECTED_PACKAGE_VERSION_ID}.htplugin`,
      contentType: "application/vnd.humanthread.plugin+zip",
      body: new TextEncoder().encode("archive-bytes"),
    });
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({
      packageVersionId: EXPECTED_PACKAGE_VERSION_ID,
      archivePath: expect.any(String),
      archive: {
        objectKey: `plugin-packages/${EXPECTED_PACKAGE_VERSION_ID}.htplugin`,
        byteSize: 13,
        sha256: "0c982986710a026635603031674053ca851fc0e3ea760094a34f59b84f7f6da6",
        provider: "local",
        scanStatus: "pending_scan",
      },
    }));
  });

  it("removes the uploaded object when metadata registration fails", async () => {
    mocks.register.mockRejectedValueOnce(Object.assign(new Error("database unavailable"), { code: "database_unavailable" }));

    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(500);
    expect(mocks.storageDelete).toHaveBeenCalledWith(`plugin-packages/${EXPECTED_PACKAGE_VERSION_ID}.htplugin`);
  });

  it("does not delete an already stored immutable archive when registration replays", async () => {
    mocks.inspect.mockResolvedValueOnce({
      packageVersionId: EXPECTED_PACKAGE_VERSION_ID,
      digest: `sha256:${"b".repeat(64)}`,
      manifest: { packageId: "io.humanthread.examples.video-trim", version: "0.1.0" },
      archive: { byteSize: 13, sha256: "0c982986710a026635603031674053ca851fc0e3ea760094a34f59b84f7f6da6" },
    });
    mocks.register.mockResolvedValueOnce({ id: EXPECTED_PACKAGE_VERSION_ID, replayed: true });

    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(200);
    expect(mocks.storageDelete).not.toHaveBeenCalled();
  });

  it("fails closed before upload when platform storage is not configured", async () => {
    mocks.getStorageSettings.mockResolvedValueOnce(null);

    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      errorCode: "plugin_storage_not_configured",
    });
    expect(mocks.storagePut).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("streams a request without content-length into the temporary archive", async () => {
    let receivedArchive = "";
    mocks.register.mockImplementationOnce(async (input: { archivePath: string }) => {
      receivedArchive = await readFile(input.archivePath, "utf8");
      return { id: "a".repeat(32), replayed: false };
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("archive-bytes"));
        controller.close();
      },
    });
    const streamedRequest = new Request("http://localhost/api/plugins/package-versions/register?companyId=company_1", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-plugin-signature": "fixture-signature",
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    Object.defineProperty(streamedRequest, "arrayBuffer", {
      value: () => {
        throw new Error("arrayBuffer must not be used for plugin uploads");
      },
    });

    const response = await POST(streamedRequest);

    expect(response.status).toBe(201);
    expect(mocks.register).toHaveBeenCalledOnce();
    expect(receivedArchive).toBe("archive-bytes");
  });

  it("rejects a streamed archive that exceeds the size limit", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const streamedRequest = new Request("http://localhost/api/plugins/package-versions/register?companyId=company_1", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-plugin-signature": "fixture-signature",
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await POST(streamedRequest);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "plugin_validation_failed" });
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("rejects an empty streamed archive before package inspection", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const streamedRequest = new Request("http://localhost/api/plugins/package-versions/register?companyId=company_1", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-plugin-signature": "fixture-signature",
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await POST(streamedRequest);

    expect(response.status).toBe(400);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("requires a detached signature before writing an archive", async () => {
    const response = await POST(request());

    expect(response.status).toBe(400);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("requires administrator access", async () => {
    mocks.resolveRole.mockResolvedValue("member");

    const response = await POST(request("archive-bytes", "fixture-signature"));

    expect(response.status).toBe(403);
    expect(mocks.register).not.toHaveBeenCalled();
  });
});
