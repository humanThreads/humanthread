import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  addProjectMember: vi.fn(),
  removeProjectMember: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/workbench/workbench-project-member-commands", () => ({
  addProjectMember: mocks.addProjectMember,
  removeProjectMember: mocks.removeProjectMember,
}));

import { POST } from "./route";

const context = { params: Promise.resolve({ projectId: "project_1" }) };

function request(body: unknown) {
  return new Request("http://localhost/api/projects/project_1/members", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST project members", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.addProjectMember.mockResolvedValue({ membershipId: "a".repeat(32), userId: "user_target", role: "viewer" });
    mocks.removeProjectMember.mockResolvedValue({ membershipId: "pm_1", userId: "user_target" });
  });

  it("adds a company member with the requested role", async () => {
    const response = await POST(request({ action: { type: "add", userId: "user_target", role: "viewer" } }), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, result: { role: "viewer" } });
    expect(mocks.addProjectMember).toHaveBeenCalledWith({ projectId: "project_1", actorUserId: "user_admin", userId: "user_target", role: "viewer" });
  });

  it("removes a membership by id", async () => {
    const response = await POST(request({ action: { type: "remove", membershipId: "pm_1" } }), context);

    expect(response.status).toBe(200);
    expect(mocks.removeProjectMember).toHaveBeenCalledWith({ projectId: "project_1", actorUserId: "user_admin", membershipId: "pm_1" });
  });

  it("rejects ownership as a requested role", async () => {
    const response = await POST(request({ action: { type: "add", userId: "user_target", role: "owner" } }), context);

    expect(response.status).toBe(400);
    expect(mocks.addProjectMember).not.toHaveBeenCalled();
  });

  it("maps denied management to 403", async () => {
    mocks.addProjectMember.mockRejectedValue(Object.assign(new Error("Project member management denied"), { code: "authorization_denied" }));
    const response = await POST(request({ action: { type: "add", userId: "user_target", role: "viewer" } }), context);

    expect(response.status).toBe(403);
  });

  it("maps a missing membership to 404", async () => {
    mocks.removeProjectMember.mockRejectedValue(Object.assign(new Error("Project member not found"), { code: "not_found" }));
    const response = await POST(request({ action: { type: "remove", membershipId: "pm_missing" } }), context);

    expect(response.status).toBe(404);
  });
});
