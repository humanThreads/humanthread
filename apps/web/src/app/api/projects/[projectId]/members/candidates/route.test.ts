import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  listProjectMemberCandidates: vi.fn(),
  loadCandidateTeamPaths: vi.fn(),
}));

vi.mock("@/lib/workbench/workbench-api-session", () => ({ resolveWorkbenchApiActor: mocks.actor }));
vi.mock("@/lib/workbench/workbench-project-member-commands", () => ({
  listProjectMemberCandidates: mocks.listProjectMemberCandidates,
  loadCandidateTeamPaths: mocks.loadCandidateTeamPaths,
}));
// 路由会懒加载数据库来补团队路径；测试里给出空实现，避免连接真实数据库。
vi.mock("@humanthread/db", () => ({
  prisma: { project: { findUnique: async () => ({ spaceId: null }) } },
}));

import { GET } from "./route";

const context = { params: Promise.resolve({ projectId: "project_1" }) };

describe("GET project member candidates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ userId: "user_admin" });
    mocks.listProjectMemberCandidates.mockResolvedValue([{ id: "user_2", name: "新成员", email: "new@example.com" }]);
  });

  it("returns eligible company members and forwards the query", async () => {
    const response = await GET(new Request("http://localhost/api/projects/project_1/members/candidates?q=%E6%96%B0"), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, candidates: [{ id: "user_2" }] });
    expect(mocks.listProjectMemberCandidates).toHaveBeenCalledWith({ projectId: "project_1", actorUserId: "user_admin", query: "新" });
  });

  it("maps denied management to 403", async () => {
    mocks.listProjectMemberCandidates.mockRejectedValue(Object.assign(new Error("Project member management denied"), { code: "authorization_denied" }));
    const response = await GET(new Request("http://localhost/api/projects/project_1/members/candidates"), context);

    expect(response.status).toBe(403);
  });
});
