import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  findFirst: vi.fn(),
  createTicket: vi.fn(),
  siteSettings: vi.fn(),
}));

vi.mock("@humanthread/db", () => ({
  authenticateWorkerPoolSession: mocks.authenticate,
  prisma: { liveSession: { findFirst: mocks.findFirst } },
}));

vi.mock("@/lib/live-session/live-session-ticket", () => ({
  createLiveSessionTicket: mocks.createTicket,
}));

vi.mock("@/lib/workbench/workbench-site-settings", () => ({
  getWorkbenchSiteSettings: mocks.siteSettings,
}));

import { POST } from "./route";

const sessionId = "d".repeat(32);
const poolId = "a".repeat(32);

function request(body: unknown, headers: Record<string, string> = { "x-worker-pool-session": "htwps_session" }): Request {
  return new Request(`https://0.0.0.0:3000/api/worker-pools/live-sessions/${sessionId}/execution-ticket`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const context = { params: Promise.resolve({ sessionId }) };

describe("worker pool live session execution ticket", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticate.mockResolvedValue({
      sessionId: "b".repeat(32),
      workerPoolId: poolId,
      ownerType: "company",
      ownerUserId: null,
      companyId: "company_1",
      instanceId: "worker-1",
    });
    mocks.findFirst.mockResolvedValue({ id: sessionId });
    mocks.createTicket.mockReturnValue({ token: "lst1.execution.token", expiresAt: new Date("2026-10-14T11:00:00.000Z") });
    mocks.siteSettings.mockResolvedValue({ siteBaseUrl: "https://ht.example.com" });
  });

  it("issues a fresh execution ticket and relay url for a session the pool owns", async () => {
    const response = await POST(request({ poolId }), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.result.authorization).toBe("lst1.execution.token");
    expect(body.result.relayUrl).toBe(`wss://ht.example.com/live-session/execution?sessionId=${sessionId}&ticket=lst1.execution.token`);
    expect(mocks.createTicket).toHaveBeenCalledWith(expect.objectContaining({ sessionId, kind: "execution" }));
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: sessionId,
        targetWorkerPoolId: poolId,
        status: { in: ["starting", "running", "detached"] },
      }),
    }));
  });

  it("refuses to mint a ticket for a session owned by another pool", async () => {
    mocks.findFirst.mockResolvedValue(null);
    const response = await POST(request({ poolId: "c".repeat(32) }), context);
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.errorCode).toBe("live_session_not_found");
    expect(mocks.createTicket).not.toHaveBeenCalled();
  });

  it("requires a pool session token", async () => {
    const response = await POST(request({ poolId }, {}), context);
    expect(response.status).toBe(401);
    expect(mocks.createTicket).not.toHaveBeenCalled();
  });
});
