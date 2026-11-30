import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  submitTuiPageInteraction: vi.fn(),
  resolveWorkbenchApiActor: vi.fn(),
}));

vi.mock("@/lib/tui-page-interactions/page-interactions", () => ({
  submitTuiPageInteraction: mocks.submitTuiPageInteraction,
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: mocks.resolveWorkbenchApiActor,
}));

const interactionId = "a".repeat(32);
const context = { params: Promise.resolve({ interactionId }) };

function request(payload: unknown) {
  return new Request(`http://localhost/api/loop-interactions/${interactionId}/submissions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

describe("POST /api/loop-interactions/:interactionId/submissions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects an anonymous submission", async () => {
    mocks.resolveWorkbenchApiActor.mockRejectedValue(new Error("missing session"));

    const response = await POST(request({ submissionId: "submission_1", answers: {}, body: "" }), context);

    expect(response.status).toBe(401);
    expect(mocks.submitTuiPageInteraction).not.toHaveBeenCalled();
  });

  it("returns pending delivery for an accepted member submission", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.submitTuiPageInteraction.mockResolvedValue({ status: "pending_delivery", submissionId: "submission_1" });

    const response = await POST(request({
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
    }), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      result: { status: "pending_delivery", submissionId: "submission_1" },
    });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("maps a concurrent pending submission to 409", async () => {
    mocks.resolveWorkbenchApiActor.mockResolvedValue({ userId: "user_1" });
    mocks.submitTuiPageInteraction.mockRejectedValue(Object.assign(
      new Error("pending"),
      { code: "interaction_submission_pending" },
    ));

    const response = await POST(request({ submissionId: "submission_2", answers: {}, body: "" }), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ ok: false, errorCode: "interaction_submission_pending" });
  });
});
