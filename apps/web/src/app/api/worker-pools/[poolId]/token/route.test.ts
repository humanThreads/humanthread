import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-auth", () => ({
  verifyPasswordHash: vi.fn(),
}));

vi.mock("@humanthread/db", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
  },
  revealWorkerPoolToken: vi.fn(),
  rotateWorkerPoolToken: vi.fn(),
}));

const context = { params: Promise.resolve({ poolId: "a".repeat(32) }) };

function request(body: unknown) {
  return new Request("http://localhost/api/worker-pools/pool/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/worker-pools/:poolId/token", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    const { prisma, revealWorkerPoolToken, rotateWorkerPoolToken } = await import("@humanthread/db");
    vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_1" } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: "user_1", status: "active", passwordHash: "hash" } as never);
    vi.mocked(revealWorkerPoolToken).mockResolvedValue({ bootstrapToken: "htwp_revealed" } as never);
    vi.mocked(rotateWorkerPoolToken).mockResolvedValue({ bootstrapToken: "htwp_rotated", tokenVersion: 2 } as never);
  });

  it("retires legacy token reveal before authentication or database access", async () => {
    const { verifyPasswordHash } = await import("@/lib/workbench/workbench-auth");
    const { prisma } = await import("@humanthread/db");
    const { resolveWorkbenchApiActor } = await import("@/lib/workbench/workbench-api-session");
    const { revealWorkerPoolToken } = await import("@humanthread/db");
    vi.mocked(verifyPasswordHash).mockReturnValue(true);

    const response = await POST(request({ action: "reveal", password: "correct-password" }), context);

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      code: "legacy_worker_path_retired",
      error: "Worker 启动凭证已下线，请在公司管理的执行网关中重新接入 Worker。",
      repairRoute: "/companies",
    });
    expect(resolveWorkbenchApiActor).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(verifyPasswordHash).not.toHaveBeenCalled();
    expect(revealWorkerPoolToken).not.toHaveBeenCalled();
  });

  it("retires token rotation without parsing malformed request bodies", async () => {
    const { revealWorkerPoolToken, rotateWorkerPoolToken } = await import("@humanthread/db");

    const response = await POST(new Request("http://localhost/api/worker-pools/pool/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    }), context);

    expect(response.status).toBe(410);
    expect(revealWorkerPoolToken).not.toHaveBeenCalled();
    expect(rotateWorkerPoolToken).not.toHaveBeenCalled();
  });
});
