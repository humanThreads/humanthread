import { describe, expect, it, vi } from "vitest";
import { getProjectMemberView, listSpaceProjectMembers } from "./workbench-project-members";

describe("getProjectMemberView", () => {
  it("returns only active membership facts for an accessible Project", async () => {
    const joinedAt = new Date("2026-07-01T08:00:00.000Z");
    const lastSeenAt = new Date("2026-07-29T02:00:00.000Z");
    const findFirst = vi.fn().mockResolvedValue({
      id: "project_1",
      name: "交付中心",
      companyId: "company_1",
      ownerType: "company",
      members: [{
        id: "member_1",
        role: "manager",
        status: "active",
        createdAt: joinedAt,
        user: { id: "user_1", name: "项目经理", email: "manager@example.com", lastSeenAt },
      }],
    });

    const result = await getProjectMemberView({
      projectId: "project_1",
      userId: "viewer_1",
      db: { project: { findFirst } },
    });

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "project_1", AND: expect.any(Array) }),
      select: expect.objectContaining({
        members: expect.objectContaining({ where: { status: "active" } }),
      }),
    }));
    expect(result).toEqual({
      project: { id: "project_1", name: "交付中心", companyId: "company_1", ownerType: "company" },
      members: [{
        id: "member_1",
        role: "manager",
        joinedAt,
        user: { id: "user_1", name: "项目经理", email: "manager@example.com", lastSeenAt },
      }],
    });
  });

  it("returns null when the Project is outside the accessible scope", async () => {
    await expect(getProjectMemberView({
      projectId: "hidden",
      userId: "viewer_1",
      db: { project: { findFirst: vi.fn().mockResolvedValue(null) } },
    })).resolves.toBeNull();
  });

  it("normalises an unknown owner type instead of passing it through", async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: "project_2", name: "个人项目", companyId: null, ownerType: "team", members: [],
    });

    const result = await getProjectMemberView({
      projectId: "project_2",
      userId: "viewer_1",
      db: { project: { findFirst } },
    });

    expect(result?.project).toEqual({ id: "project_2", name: "个人项目", companyId: null, ownerType: null });
  });
});

describe("listSpaceProjectMembers", () => {
  it("keeps each project's own member list inside one space", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "project_humanthread",
        name: "humanthread",
        members: [
          { role: "owner", user: { id: "user_1", name: "caotingyi" } },
          { role: "member", user: { id: "user_2", name: "协作成员" } },
        ],
      },
      {
        id: "project_seedsea",
        name: "seedsea",
        members: [{ role: "manager", user: { id: "user_1", name: "caotingyi" } }],
      },
    ]);

    const result = await listSpaceProjectMembers({
      userId: "viewer_1",
      companyId: "company_1",
      ownerType: "company",
      db: { project: { findMany } },
    });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ AND: expect.any(Array) }),
      select: expect.objectContaining({
        members: expect.objectContaining({ where: { status: "active" } }),
      }),
    }));
    expect(result).toEqual([
      {
        id: "project_humanthread",
        name: "humanthread",
        members: [
          { userId: "user_1", name: "caotingyi", role: "owner" },
          { userId: "user_2", name: "协作成员", role: "member" },
        ],
      },
      {
        id: "project_seedsea",
        name: "seedsea",
        members: [{ userId: "user_1", name: "caotingyi", role: "manager" }],
      },
    ]);
  });

  it("scopes personal spaces without leaking company projects", async () => {
    const findMany = vi.fn().mockResolvedValue([]);

    await listSpaceProjectMembers({
      userId: "viewer_1",
      ownerType: "personal",
      db: { project: { findMany } },
    });

    const call = findMany.mock.calls[0]?.[0] as { where: { AND?: unknown[] } };
    expect(call.where.AND).toHaveLength(2);
    expect(call.where.AND?.[1]).toEqual({ ownerType: "personal" });
  });

  it("keeps the accessible-project guard when no space filter is given", async () => {
    const findMany = vi.fn().mockResolvedValue([]);

    await listSpaceProjectMembers({ userId: "viewer_1", db: { project: { findMany } } });

    const call = findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
    expect(call.where.AND).toBeUndefined();
    expect(call.where).toHaveProperty("OR");
  });
});
