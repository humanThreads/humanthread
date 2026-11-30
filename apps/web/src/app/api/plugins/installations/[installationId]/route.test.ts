import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  resolveRole: vi.fn(),
  upgrade: vi.fn(),
  rollback: vi.fn(),
  disable: vi.fn(),
  enable: vi.fn(),
  uninstall: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@humanthread/db", () => ({
  upgradePlugin: mocks.upgrade,
  rollbackPlugin: mocks.rollback,
  disablePlugin: mocks.disable,
  enablePlugin: mocks.enable,
  uninstallPlugin: mocks.uninstall,
}));
vi.mock("@/lib/plugins/plugin-installation-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugins/plugin-installation-http")>();
  return { ...actual, resolvePluginCompanyRole: mocks.resolveRole };
});

import { PATCH } from "./route";

const installationId = "a".repeat(32);
const context = { params: Promise.resolve({ installationId }) };

function request(body: unknown): Request {
  return new Request(`http://localhost/api/plugins/installations/${installationId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/plugins/installations/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.resolveRole.mockResolvedValue("admin");
    for (const mock of [mocks.upgrade, mocks.rollback, mocks.disable, mocks.enable, mocks.uninstall]) {
      mock.mockResolvedValue({ installationId, revision: 2, status: "enabled", replayed: false });
    }
  });

  it.each([
    ["upgrade", "upgrade", { packageVersionId: "b".repeat(32) }],
    ["rollback", "rollback", { installationVersionId: "c".repeat(32) }],
    ["disable", "disable", {}],
    ["enable", "enable", {}],
    ["uninstall", "uninstall", {}],
  ] as const)("routes %s to the domain command with the expected revision", async (action, mockName, extra) => {
    const response = await PATCH(request({
      commandId: `command-${action}`, companyId: "company_1", action, expectedRevision: 1, ...extra,
    }), context);

    expect(response.status).toBe(200);
    expect(mocks[mockName]).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company_1", installationId, actorUserId: "user_admin", actorRole: "admin", expectedRevision: 1,
    }));
  });

  it("rejects a mixed lifecycle body before calling any command", async () => {
    const response = await PATCH(request({
      commandId: "mixed", companyId: "company_1", action: "disable", expectedRevision: 1,
      packageVersionId: "b".repeat(32),
    }), context);

    expect(response.status).toBe(400);
    expect(mocks.disable).not.toHaveBeenCalled();
    expect(mocks.upgrade).not.toHaveBeenCalled();
  });
});
