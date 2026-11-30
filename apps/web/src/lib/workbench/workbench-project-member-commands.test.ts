import { describe, expect, it, vi } from "vitest";
import {
  addProjectMember,
  listProjectMemberCandidates,
  removeProjectMember,
  resolveProjectMemberManagementAccess,
  type ProjectMemberCommandDb,
} from "./workbench-project-member-commands";

function commandDb(overrides: Partial<ProjectMemberCommandDb> = {}): ProjectMemberCommandDb {
  return {
    project: { findFirst: vi.fn().mockResolvedValue({ id: "project_1", name: "交付中心", companyId: "company_1", ownerUserId: null }) },
    companyMember: { findFirst: vi.fn().mockResolvedValue({ id: "cm_1", role: "member", status: "active" }) },
    projectMember: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async (args: unknown) => (args as { data: Record<string, unknown> }).data),
      update: vi.fn(async (args: unknown) => (args as { data: Record<string, unknown> }).data),
    },
    ...overrides,
  };
}

const authorizeManager = vi.fn().mockResolvedValue({ projectId: "project_1", role: "maintainer" });

describe("addProjectMember", () => {
  it("adds an active company member to the project with the requested role", async () => {
    const db = commandDb();
    const result = await addProjectMember({
      projectId: "project_1",
      actorUserId: "user_admin",
      userId: "user_target",
      role: "contributor",
      db,
      authorize: authorizeManager,
    });

    expect(db.companyMember.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: "company_1", userId: "user_target", status: "active" }),
    }));
    expect(db.projectMember.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ projectId: "project_1", userId: "user_target", role: "contributor", status: "active" }),
    }));
    expect(result).toMatchObject({ userId: "user_target", role: "contributor" });
    expect(result.membershipId).toMatch(/^[a-f0-9]{32}$/u);
  });

  it("reactivates a previously removed membership instead of creating a duplicate row", async () => {
    const update = vi.fn(async (args: unknown) => (args as { data: Record<string, unknown> }).data);
    const db = commandDb({
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ id: "pm_existing", status: "revoked", role: "viewer", userId: "user_target" }),
        create: vi.fn(),
        update,
      },
    });

    const result = await addProjectMember({
      projectId: "project_1",
      actorUserId: "user_admin",
      userId: "user_target",
      role: "viewer",
      db,
      authorize: authorizeManager,
    });

    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "pm_existing" },
      data: expect.objectContaining({ status: "active", role: "viewer" }),
    }));
    expect(result.membershipId).toBe("pm_existing");
  });

  it("treats an already-active membership as an idempotent no-op", async () => {
    const create = vi.fn();
    const update = vi.fn();
    const db = commandDb({
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ id: "pm_active", status: "active", role: "maintainer", userId: "user_target" }),
        create,
        update,
      },
    });

    const result = await addProjectMember({ projectId: "project_1", actorUserId: "user_admin", userId: "user_target", role: "maintainer", db, authorize: authorizeManager });

    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(result).toEqual({ membershipId: "pm_active", userId: "user_target", role: "maintainer" });
  });

  it("rejects actors whose project role cannot manage members", async () => {
    const authorize = vi.fn().mockResolvedValue({ projectId: "project_1", role: "contributor" });
    await expect(addProjectMember({ projectId: "project_1", actorUserId: "user_writer", userId: "user_target", role: "viewer", db: commandDb(), authorize }))
      .rejects.toThrow(/member management denied/iu);
  });

  it("rejects ownership as a grantable role", async () => {
    await expect(addProjectMember({ projectId: "project_1", actorUserId: "user_admin", userId: "user_target", role: "owner", db: commandDb(), authorize: authorizeManager }))
      .rejects.toThrow(/role/iu);
  });

  it("rejects targets that are not active members of the project's company", async () => {
    const db = commandDb({ companyMember: { findFirst: vi.fn().mockResolvedValue(null) } });
    await expect(addProjectMember({ projectId: "project_1", actorUserId: "user_admin", userId: "outsider", role: "viewer", db, authorize: authorizeManager }))
      .rejects.toThrow(/company member/iu);
  });

  it("refuses to manage members of a personal-space project", async () => {
    const db = commandDb({ project: { findFirst: vi.fn().mockResolvedValue({ id: "project_personal", name: "个人项目", companyId: null, ownerUserId: "user_owner" }) } });
    await expect(addProjectMember({ projectId: "project_personal", actorUserId: "user_owner", userId: "user_target", role: "viewer", db, authorize: vi.fn().mockResolvedValue({ projectId: "project_personal", role: "owner" }) }))
      .rejects.toThrow(/personal/iu);
  });
});

describe("listProjectMemberCandidates", () => {
  it("returns active company members who are not already in the project", async () => {
    const companyMemberFindMany = vi.fn().mockResolvedValue([
      { user: { id: "user_2", name: "新成员", email: "new@example.com" } },
    ]);
    const db = {
      ...commandDb(),
      companyMember: { findFirst: vi.fn(), findMany: companyMemberFindMany },
      projectMember: { ...commandDb().projectMember, findMany: vi.fn().mockResolvedValue([{ userId: "user_1" }]) },
    };

    const result = await listProjectMemberCandidates({ projectId: "project_1", actorUserId: "user_admin", query: "新", db, authorize: authorizeManager });

    expect(result).toEqual([{ id: "user_2", name: "新成员", email: "new@example.com", teams: [] }]);
    expect(companyMemberFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        companyId: "company_1",
        status: "active",
        userId: { notIn: ["user_1"] },
      }),
    }));
  });

  it("带上候选人的空间团队路径，便于按组织架构选择", async () => {
    const companyMemberFindMany = vi.fn().mockResolvedValue([
      { user: { id: "user_2", name: "新成员", email: "new@example.com" } },
      { user: { id: "user_3", name: "游离成员", email: "free@example.com" } },
    ]);
    const db = {
      ...commandDb(),
      companyMember: { findFirst: vi.fn(), findMany: companyMemberFindMany },
      projectMember: { ...commandDb().projectMember, findMany: vi.fn().mockResolvedValue([]) },
    };
    const subjectTeams = vi.fn().mockImplementation(async ({ subjectId }: { subjectId: string }) =>
      subjectId === "user_2" ? [{ teamId: "t1", teamPath: "Gelsang 团队" }] : []);

    const result = await listProjectMemberCandidates({ projectId: "project_1", actorUserId: "user_admin", db, authorize: authorizeManager, subjectTeams });

    expect(result).toEqual([
      { id: "user_2", name: "新成员", email: "new@example.com", teams: [{ teamId: "t1", teamPath: "Gelsang 团队" }] },
      // 不在任何团队的人仍返回，teams 为空数组，UI 归入「未归属团队」
      { id: "user_3", name: "游离成员", email: "free@example.com", teams: [] },
    ]);
  });

  it("组织架构数据不可用时不影响候选接口，teams 退化为空", async () => {
    const db = {
      ...commandDb(),
      companyMember: { findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([{ user: { id: "user_2", name: "新成员", email: null } }]) },
      projectMember: { ...commandDb().projectMember, findMany: vi.fn().mockResolvedValue([]) },
    };
    const subjectTeams = vi.fn().mockRejectedValue(new Error("org tables unavailable"));

    const result = await listProjectMemberCandidates({ projectId: "project_1", actorUserId: "user_admin", db, authorize: authorizeManager, subjectTeams });

    expect(result).toEqual([{ id: "user_2", name: "新成员", email: null, teams: [] }]);
  });

  it("omits the exclusion clause when nobody is in the project yet", async () => {
    const companyMemberFindMany = vi.fn().mockResolvedValue([]);
    const db = {
      ...commandDb(),
      companyMember: { findFirst: vi.fn(), findMany: companyMemberFindMany },
      projectMember: { ...commandDb().projectMember, findMany: vi.fn().mockResolvedValue([]) },
    };

    await listProjectMemberCandidates({ projectId: "project_1", actorUserId: "user_admin", db, authorize: authorizeManager });

    const where = (companyMemberFindMany.mock.calls[0]?.[0] as { where: Record<string, unknown> }).where;
    expect(where.userId).toBeUndefined();
  });

  it("rejects readers without member-management rights", async () => {
    const db = {
      ...commandDb(),
      companyMember: { findFirst: vi.fn(), findMany: vi.fn() },
      projectMember: { ...commandDb().projectMember, findMany: vi.fn() },
    };

    await expect(listProjectMemberCandidates({ projectId: "project_1", actorUserId: "user_viewer", db, authorize: vi.fn().mockResolvedValue({ projectId: "project_1", role: "viewer" }) }))
      .rejects.toThrow(/denied/iu);
  });
});

describe("removeProjectMember", () => {
  it("revokes the membership instead of deleting the audit row", async () => {
    const update = vi.fn(async (args: unknown) => (args as { data: Record<string, unknown> }).data);
    const db = commandDb({
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ id: "pm_1", status: "active", role: "viewer", userId: "user_target" }),
        create: vi.fn(),
        update,
      },
    });

    const result = await removeProjectMember({ projectId: "project_1", actorUserId: "user_admin", membershipId: "pm_1", db, authorize: authorizeManager });

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "pm_1" }, data: expect.objectContaining({ status: "revoked" }) }));
    expect(result).toEqual({ membershipId: "pm_1", userId: "user_target" });
  });

  it("refuses to remove the project owner", async () => {
    const db = commandDb({
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ id: "pm_owner", status: "active", role: "owner", userId: "user_owner" }),
        create: vi.fn(),
        update: vi.fn(),
      },
    });

    await expect(removeProjectMember({ projectId: "project_1", actorUserId: "user_admin", membershipId: "pm_owner", db, authorize: authorizeManager }))
      .rejects.toThrow(/owner/iu);
  });

  it("rejects memberships that do not belong to the project", async () => {
    const db = commandDb({
      projectMember: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn() },
    });

    await expect(removeProjectMember({ projectId: "project_1", actorUserId: "user_admin", membershipId: "pm_other", db, authorize: authorizeManager }))
      .rejects.toThrow(/not found/iu);
  });

  it("is idempotent when the membership is already revoked", async () => {
    const update = vi.fn();
    const db = commandDb({
      projectMember: {
        findFirst: vi.fn().mockResolvedValue({ id: "pm_1", status: "revoked", role: "viewer", userId: "user_target" }),
        create: vi.fn(),
        update,
      },
    });

    await expect(removeProjectMember({ projectId: "project_1", actorUserId: "user_admin", membershipId: "pm_1", db, authorize: authorizeManager }))
      .resolves.toEqual({ membershipId: "pm_1", userId: "user_target" });
    expect(update).not.toHaveBeenCalled();
  });
});

describe("resolveProjectMemberManagementAccess", () => {
  it("allows owners and maintainers to manage the roster", async () => {
    await expect(resolveProjectMemberManagementAccess({ projectId: "project_1", userId: "user_1", authorize: vi.fn().mockResolvedValue({ projectId: "project_1", role: "owner" }) }))
      .resolves.toEqual({ canManage: true, role: "owner" });
    await expect(resolveProjectMemberManagementAccess({ projectId: "project_1", userId: "user_1", authorize: vi.fn().mockResolvedValue({ projectId: "project_1", role: "maintainer" }) }))
      .resolves.toEqual({ canManage: true, role: "maintainer" });
  });

  it("keeps contributors and viewers read-only", async () => {
    await expect(resolveProjectMemberManagementAccess({ projectId: "project_1", userId: "user_1", authorize: vi.fn().mockResolvedValue({ projectId: "project_1", role: "contributor" }) }))
      .resolves.toEqual({ canManage: false, role: "contributor" });
    await expect(resolveProjectMemberManagementAccess({ projectId: "project_1", userId: "user_1", authorize: vi.fn().mockResolvedValue({ projectId: "project_1", role: "viewer" }) }))
      .resolves.toEqual({ canManage: false, role: "viewer" });
  });

  it("returns no permission when the reader cannot access the project", async () => {
    await expect(resolveProjectMemberManagementAccess({ projectId: "hidden", userId: "user_1", authorize: vi.fn().mockRejectedValue(new Error("Project access denied")) }))
      .resolves.toEqual({ canManage: false, role: null });
  });
});
