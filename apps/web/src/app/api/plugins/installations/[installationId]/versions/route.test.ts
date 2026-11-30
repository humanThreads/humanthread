import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  resolveRole: vi.fn(),
  read: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({ getPluginInstallationHistory: mocks.read }));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { GET } from "./route";

const installationId = "a".repeat(32);
const context = { params: Promise.resolve({ installationId }) };

describe("GET /api/plugins/installations/:id/versions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_viewer" });
    mocks.resolveRole.mockResolvedValue("viewer");
    mocks.read.mockResolvedValue({ versions: [], audits: [] });
  });

  it("allows company members to read redacted version history", async () => {
    const response = await GET(new Request("http://localhost/api/plugins/installations/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/versions?companyId=company_1"), context);

    expect(response.status).toBe(200);
    expect(mocks.read).toHaveBeenCalledWith({ companyId: "company_1", installationId });
  });
});
