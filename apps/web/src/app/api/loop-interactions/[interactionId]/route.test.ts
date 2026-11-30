import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

const mocks = vi.hoisted(() => ({
  readAuthorizedTuiPageInteraction: vi.fn(),
  resolveWorkbenchApiActor: vi.fn(),
}));

vi.mock("@/lib/tui-page-interactions/page-interactions", () => ({
  readAuthorizedTuiPageInteraction: mocks.readAuthorizedTuiPageInteraction,
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));

const context = { params: Promise.resolve({ interactionId: "a".repeat(32) }) };

function request() {
  return new Request(`http://localhost/api/loop-interactions/${"a".repeat(32)}`);
}

describe("GET /api/loop-interactions/:interactionId", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects an anonymous visitor without looking up the interaction", async () => {
    mocks.resolveWorkbenchApiActor.mockRejectedValue(new Error("missing session"));

    const response = await GET(request(), context);

    expect(response.status).toBe(401);
    expect(mocks.readAuthorizedTuiPageInteraction).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
  });

  it("returns the same 404 for a non-member as for a missing interaction", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue(null);

    const response = await GET(request(), context);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ ok: false, errorCode: "not_found" });
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("returns only page metadata to a project member", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.readAuthorizedTuiPageInteraction.mockResolvedValue({
      interactionId: "a".repeat(32),
      projectId: "project_1",
      title: "章节审阅",
      canSubmit: true,
    });

    const response = await GET(request(), context);

    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; interaction: Record<string, unknown> };
    expect(body.interaction).toMatchObject({ title: "章节审阅", canSubmit: true });
    expect(JSON.stringify(body)).not.toContain("<");
  });
});
