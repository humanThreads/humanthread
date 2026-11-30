import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), revoke: vi.fn(), resolveRole: vi.fn() }));
vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ revokePluginTrustRoot: mocks.revoke }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { DELETE } from "./route";

describe("DELETE /api/plugins/trust-roots/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
  });

  it("revokes a trust root with the session actor and no private material", async () => {
    const trustRootId = "a".repeat(32);
    const response = await DELETE(new Request(`http://localhost/api/plugins/trust-roots/${trustRootId}`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId: "company_1" }),
    }), { params: Promise.resolve({ trustRootId }) });

    expect(response.status).toBe(200);
    expect(mocks.revoke).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company_1", trustRootId, actorUserId: "user_admin", actorRole: "admin",
    }));
  });
});
