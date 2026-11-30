import { beforeEach, describe, expect, it, vi } from "vitest";

import { DELETE, PATCH } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));
vi.mock("@humanthread/db", () => ({
  revokeWorkerModelSite: vi.fn(),
  updateWorkerModelSiteModels: vi.fn(),
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerManagementScope: vi.fn(),
}));

describe("DELETE /api/worker-model-sites/:siteId", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    const { resolveWorkerManagementScope } = await import("@/lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_owner" } as never);
    vi.mocked(resolveWorkerManagementScope).mockResolvedValue({
      scope: { ownerType: "personal", ownerUserId: "user_owner", companyId: null },
    } as never);
  });

  it("retires platform model-site deletion", async () => {
    const { revokeWorkerModelSite } = await import("@humanthread/db");
    const response = await DELETE(new Request("http://localhost/api/worker-model-sites/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), {
      params: Promise.resolve({ siteId: "b".repeat(32) }),
    });

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "legacy_worker_path_retired" });
    expect(revokeWorkerModelSite).not.toHaveBeenCalled();
  });

  it("retires platform model catalogue updates", async () => {
    const { updateWorkerModelSiteModels } = await import("@humanthread/db");
    vi.mocked(updateWorkerModelSiteModels).mockResolvedValue({
      id: "b".repeat(32),
      name: "proxy",
      endpoint: "https://codex.example.com/v1",
      models: [{ name: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
      status: "active",
    } as never);

    const response = await PATCH(new Request("http://localhost/api/worker-model-sites/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: [{ name: "gpt-5.6-terra", label: "GPT-5.6 Terra" }] }),
    }), {
      params: Promise.resolve({ siteId: "b".repeat(32) }),
    });

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "legacy_worker_path_retired" });
    expect(updateWorkerModelSiteModels).not.toHaveBeenCalled();
  });
});
