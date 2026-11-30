import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  companyDigest: vi.fn(),
  lookup: vi.fn(),
  storageGet: vi.fn(),
}));

vi.mock("@/lib/local-gateway/platform-auth", () => ({
  authenticateGatewayPlatformRequest: mocks.authenticate,
  platformGatewayCompanyDigest: mocks.companyDigest,
}));
vi.mock("@/lib/local-gateway/route-support", () => ({
  gatewayErrorResponse: (code: string, message: string) => Response.json({ ok: false, errorCode: code, message }, { status: 400 }),
}));
vi.mock("@humanthread/db", () => ({ getPluginPackageVersionForGateway: mocks.lookup }));
vi.mock("@/lib/storage/storage-settings", () => ({ getStorageSettings: vi.fn(async () => ({})) }));
vi.mock("@/lib/storage/unified-storage", () => ({ createStorageDriver: () => ({ get: mocks.storageGet }) }));

describe("POST /api/gateway/packs", () => {
  beforeEach(() => {
    mocks.authenticate.mockReset();
    mocks.companyDigest.mockReset();
    mocks.lookup.mockReset();
    mocks.storageGet.mockReset();
    mocks.authenticate.mockResolvedValue({ ok: true, gatewayId: "a".repeat(32), companyDigest: "digest-1" });
    mocks.companyDigest.mockReturnValue("digest-1");
  });

  it("returns the archive, manifest digest and trust root for the signed company", async () => {
    mocks.lookup.mockResolvedValue({
      manifest: { schemaVersion: 2, kind: "agent", name: "codex", version: "0.160.0" },
      digest: `sha256:${"b".repeat(64)}`,
      archive: { objectKey: "plugin-packages/p.htplugin", archiveSha256: "c".repeat(64) },
      trustRoot: { keyId: "root-1", publicKey: "cGs=", notBefore: "2026-01-01T00:00:00.000Z", notAfter: "2027-01-01T00:00:00.000Z", revokedAt: null },
    });
    mocks.storageGet.mockResolvedValue({ body: new Uint8Array([1, 2, 3]) });
    const { POST } = await import("./route");
    const response = await POST(new Request("http://localhost/api/gateway/packs", {
      method: "POST",
      body: JSON.stringify({ companyId: "company_1", packageVersionId: "d".repeat(32) }),
    }));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.result.archiveBase64).toBe(Buffer.from([1, 2, 3]).toString("base64"));
    expect(payload.result.trustRoot.keyId).toBe("root-1");
    expect(mocks.lookup).toHaveBeenCalledWith({ companyId: "company_1", packageVersionId: "d".repeat(32) });
  });

  it("rejects a signed request for another company", async () => {
    mocks.companyDigest.mockReturnValue("other-digest");
    const { POST } = await import("./route");
    const response = await POST(new Request("http://localhost/api/gateway/packs", {
      method: "POST",
      body: JSON.stringify({ companyId: "company_1", packageVersionId: "d".repeat(32) }),
    }));
    expect(response.status).toBe(400);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
});
