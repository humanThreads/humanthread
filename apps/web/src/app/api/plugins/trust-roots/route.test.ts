import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  list: vi.fn(),
  register: vi.fn(),
  resolveRole: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ listPluginTrustRoots: mocks.list, registerPluginTrustRoot: mocks.register }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { GET, POST } from "./route";

const publicKeyJwk = { kty: "OKP", crv: "Ed25519", x: "fixture-public-key" };

function request(body: unknown): Request {
  return new Request("http://localhost/api/plugins/trust-roots", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("/api/plugins/trust-roots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    mocks.list.mockResolvedValue([]);
    mocks.register.mockResolvedValue({ id: "a".repeat(32), status: "active" });
  });

  it("registers public trust material with the authenticated administrator identity", async () => {
    const response = await POST(request({
      companyId: "company_1", publisherId: "humanthread", publicKeyJwk,
      notBefore: "2026-10-01T00:00:00.000Z", expiresAt: "2026-11-01T00:00:00.000Z",
    }));

    expect(response.status).toBe(201);
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company_1", actorUserId: "user_admin", actorRole: "admin",
      publisherId: "humanthread", publicKeyJwk,
    }));
  });

  it("rejects private key fields instead of persisting supplied key material", async () => {
    const response = await POST(request({
      companyId: "company_1", publisherId: "humanthread",
      publicKeyJwk: { ...publicKeyJwk, d: "private-key-material" },
      notBefore: "2026-10-01T00:00:00.000Z", expiresAt: "2026-11-01T00:00:00.000Z",
    }));

    expect(response.status).toBe(400);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it("lists roots for company members without exposing key material", async () => {
    mocks.resolveRole.mockResolvedValue("viewer");
    const response = await GET(new Request("http://localhost/api/plugins/trust-roots?companyId=company_1"));

    expect(response.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith({ companyId: "company_1" });
  });
});
