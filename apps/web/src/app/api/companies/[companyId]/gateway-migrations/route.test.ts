import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST } from "./route";

vi.mock("@humanthread/db", () => ({
  listGatewayMigrationBatches: vi.fn(),
  listGatewayMigrationProjects: vi.fn(),
  prepareGatewayMigrationBatch: vi.fn(),
  dispatchGatewayMigrationBatch: vi.fn(),
  purgeGatewayMigrationBatch: vi.fn(),
  rollbackGatewayMigrationBatch: vi.fn(),
  previewGatewayMigrationManifest: vi.fn(),
}));
vi.mock("@/lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerManagementScope: vi.fn(),
}));
vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));

const companyId = "company_1";
const batchId = "b".repeat(32);

function batch(status: string) {
  return {
    batchId,
    companyId,
    projectId: "project_1",
    haGroupId: "a".repeat(32),
    bindingVersion: 2,
    gatewayId: "c".repeat(32),
    status,
    manifest: {
      projectId: "project_1",
      entries: [],
      blockers: [],
      counts: { modelSites: 0, routes: 0, environmentCredentials: 0, dependencyTasks: 0 },
    },
    receipt: null,
    cleanup: null,
    lastErrorCode: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
  };
}

function request(body?: unknown, query = ""): Request {
  return new Request(`https://example.com/api/companies/${companyId}/gateway-migrations${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("公司网关迁移 API", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    const db = await import("@humanthread/db");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_1" } as never);
    vi.mocked(db.listGatewayMigrationBatches).mockResolvedValue([batch("dispatched")] as never);
    vi.mocked(db.listGatewayMigrationProjects).mockResolvedValue([{
      projectId: "project_1",
      name: "迁移项目",
      haGroupId: "a".repeat(32),
      bindingVersion: 2,
    }] as never);
    vi.mocked(db.previewGatewayMigrationManifest).mockResolvedValue({
      projectId: "project_1",
      entries: [],
      blockers: [],
      counts: { modelSites: 0, routes: 0, environmentCredentials: 0, dependencyTasks: 0 },
    } as never);
  });

  it("lists batches, manifest and candidate projects for a company manager", async () => {
    const response = await GET(request(undefined, "?projectId=project_1"), {
      params: Promise.resolve({ companyId }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.projects).toHaveLength(1);
    expect(body.batches[0].batchId).toBe(batchId);
    expect(body.manifest.projectId).toBe("project_1");
  });

  it("derives a stable 32-char command id for each action", async () => {
    const db = await import("@humanthread/db");
    vi.mocked(db.prepareGatewayMigrationBatch).mockResolvedValue(batch("created") as never);
    vi.mocked(db.dispatchGatewayMigrationBatch).mockResolvedValue(batch("dispatched") as never);
    vi.mocked(db.purgeGatewayMigrationBatch).mockResolvedValue(batch("cleaned") as never);
    vi.mocked(db.rollbackGatewayMigrationBatch).mockResolvedValue(batch("rolled_back") as never);

    for (const payload of [
      { action: "prepare", projectId: "project_1" },
      { action: "dispatch", batchId },
      { action: "cleanup", batchId },
      { action: "rollback", batchId, reason: "网关切换失败" },
    ]) {
      const response = await POST(request(payload), { params: Promise.resolve({ companyId }) });
      expect(response.status, JSON.stringify(payload)).toBe(payload.action === "prepare" ? 201 : 200);
    }
    for (const mocked of [
      db.prepareGatewayMigrationBatch,
      db.dispatchGatewayMigrationBatch,
      db.purgeGatewayMigrationBatch,
      db.rollbackGatewayMigrationBatch,
    ]) {
      const call = vi.mocked(mocked).mock.calls[0]?.[0] as { commandId?: string };
      expect(call.commandId).toMatch(/^[a-f0-9]{32}$/u);
      expect(call.commandId).toBe(vi.mocked(mocked).mock.calls[0]?.[0]?.commandId);
    }
    expect(vi.mocked(db.rollbackGatewayMigrationBatch)).toHaveBeenCalledWith(expect.objectContaining({
      reason: "网关切换失败",
    }));
  });

  it("explains why cleanup is blocked before a verified receipt", async () => {
    const db = await import("@humanthread/db");
    vi.mocked(db.purgeGatewayMigrationBatch).mockRejectedValue(
      Object.assign(new Error("blocked"), { code: "migration_cleanup_blocked" }),
    );
    const response = await POST(request({ action: "cleanup", batchId }), {
      params: Promise.resolve({ companyId }),
    });
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.errorCode).toBe("migration_cleanup_blocked");
    expect(body.message).toContain("暂不能清理");
  });

  it("rejects an unknown action without calling the database", async () => {
    const db = await import("@humanthread/db");
    const response = await POST(request({ action: "explode" }), {
      params: Promise.resolve({ companyId }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).errorCode).toBe("validation_failed");
    expect(db.prepareGatewayMigrationBatch).not.toHaveBeenCalled();
  });
});
