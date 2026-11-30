import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: vi.fn(async () => ({ userId: "user_1" })) }));
vi.mock("@humanthread/db", () => ({
  assertCanReadProject: vi.fn(async () => undefined),
  revealWorkerPoolToken: vi.fn(async () => ({ bootstrapToken: "must-not-be-read" })),
  prisma: { project: { findUnique: vi.fn(async () => ({ workerPoolId: "a".repeat(32) })) } },
}));
vi.mock("../../../../../lib/orchestration/worker-resource-scope", () => ({
  resolveWorkerProjectManagementScope: vi.fn(async () => ({})),
}));

describe("POST /api/projects/:projectId/worker-deployment-commands", () => {
  it("returns a stable retirement response without parsing malformed request bodies", async () => {
    const { POST } = await import("./route");
    const response = await POST(new Request("http://localhost/api/projects/project_1/worker-deployment-commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    }), { params: Promise.resolve({ projectId: "project_1" }) });

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      code: "legacy_worker_path_retired",
      error: "项目 Worker 部署已下线，请在公司管理的执行网关中管理 Worker。",
      repairRoute: "/companies",
    });
  });

  it("does not authenticate, query projects or reveal credentials for retired requests", async () => {
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    const { prisma, revealWorkerPoolToken } = await import("@humanthread/db");
    const { resolveWorkerProjectManagementScope } = await import("../../../../../lib/orchestration/worker-resource-scope");
    vi.mocked(resolveWorkbenchApiActor).mockClear();
    vi.mocked(prisma.project.findUnique).mockClear();
    vi.mocked(revealWorkerPoolToken).mockClear();
    vi.mocked(resolveWorkerProjectManagementScope).mockClear();
    const { POST } = await import("./route");

    const response = await POST(new Request("http://localhost/api/projects/project_1/worker-deployment-commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: "project_1", poolId: "a".repeat(32), runtime: "docker", reauthenticationPassword: "current-password" }),
    }), { params: Promise.resolve({ projectId: "project_1" }) });

    expect(response.status).toBe(410);
    expect(resolveWorkbenchApiActor).not.toHaveBeenCalled();
    expect(prisma.project.findUnique).not.toHaveBeenCalled();
    expect(revealWorkerPoolToken).not.toHaveBeenCalled();
    expect(resolveWorkerProjectManagementScope).not.toHaveBeenCalled();
  });
});
