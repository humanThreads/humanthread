import { describe, expect, it, vi } from "vitest";
import {
  assertCanReadDocument,
  assertCanWriteDocument,
  assertCanReadProject,
  assertCanWriteProject,
  listAccessibleProjects,
  listWritableProjectAccess,
} from "./access-control";

function createProjectAccessDb(input: {
  project?: {
    id: string;
    ownerType: string;
    companyId: string | null;
    ownerUserId: string | null;
    visibility?: string;
    spaceId?: string | null;
    space?: {
      id: string;
      type: string;
      ownerUserId: string | null;
      companyId: string | null;
      name: string;
      status: string;
    } | null;
  } | null;
  projectMembership?: { role: string; status: string } | null;
  companyMembership?: { role: string; status: string } | null;
}) {
  return {
    project: {
      findUnique: vi.fn().mockResolvedValue(input.project ?? null),
      findMany: vi.fn(),
    },
    projectMember: {
      findFirst: vi.fn().mockResolvedValue(input.projectMembership ?? null),
    },
    companyMember: {
      findFirst: vi.fn().mockResolvedValue(input.companyMembership ?? null),
    },
  };
}

describe("批量项目写权限", () => {
  const personal = { id: "space_p", type: "personal", ownerUserId: "user_owner", companyId: null, name: "个人", status: "active" };
  const company = { id: "space_c", type: "company", ownerUserId: null, companyId: "company_1", name: "公司", status: "active" };
  const project = { id: "project_1", visibility: "private", spaceId: company.id, space: company, ownerType: "company", companyId: "company_1", ownerUserId: null };

  it.each([
    ["个人所有者", { ...project, spaceId: personal.id, space: personal }, null, null, "user_owner"],
    ["个人贡献者", { ...project, spaceId: personal.id, space: personal }, "contributor", null, "user_1"],
    ["个人只读成员", { ...project, spaceId: personal.id, space: personal }, "viewer", null, "user_1"],
    ["个人无成员", { ...project, spaceId: personal.id, space: personal }, null, null, "user_1"],
    ["公司所有者", project, null, "owner", "user_1"],
    ["公司管理员", project, "viewer", "admin", "user_1"],
    ["公司成员贡献者", project, "contributor", "member", "user_1"],
    ["公司成员只读", project, "viewer", "member", "user_1"],
    ["公司成员无项目成员", { ...project, visibility: "space" }, null, "member", "user_1"],
    ["公司只读贡献者", project, "contributor", "viewer", "user_1"],
    ["公司只读空间公开", { ...project, visibility: "space" }, null, "viewer", "user_1"],
    ["公司只读私有", project, null, "viewer", "user_1"],
    ["公司无成员", project, "contributor", null, "user_1"],
    ["公司未知角色", project, "contributor", "unknown", "user_1"],
    ["项目未知角色", project, "unknown", "member", "user_1"],
    ["空间停用", { ...project, space: { ...company, status: "disabled" } }, null, "admin", "user_1"],
    ["空间缺失", { ...project, space: null }, null, "admin", "user_1"],
    ["空间错配", { ...project, spaceId: "wrong" }, null, "admin", "user_1"],
    ["空间归属非法", { ...project, space: { ...company, ownerUserId: "other" } }, null, "admin", "user_1"],
    ["旧个人所有者", { ...project, spaceId: null, space: null, ownerType: "personal", ownerUserId: "user_1" }, null, null, "user_1"],
    ["旧项目成员优先管理员", { ...project, spaceId: null, space: null }, "viewer", "admin", "user_1"],
    ["旧项目贡献者无需公司成员", { ...project, spaceId: null, space: null }, "contributor", null, "user_1"],
    ["旧公司管理员", { ...project, spaceId: null, space: null }, null, "admin", "user_1"],
    ["旧公司普通成员", { ...project, spaceId: null, space: null }, null, "member", "user_1"],
  ])("%s与原单项目写权限完全一致", async (_label, row, projectRole, companyRole, userId) => {
    const projectMembership = projectRole ? { role: projectRole, status: "active" } : null;
    const companyMembership = companyRole ? { role: companyRole, status: "active" } : null;
    const expected = await assertCanWriteProject({ userId, projectId: row.id,
      db: createProjectAccessDb({ project: row, projectMembership, companyMembership }),
    }).catch(() => null);
    const db = {
      project: { findMany: vi.fn().mockResolvedValue([row]) },
      projectMember: { findMany: vi.fn().mockResolvedValue(projectMembership ? [{ ...projectMembership, projectId: row.id }] : []) },
      companyMember: { findMany: vi.fn().mockResolvedValue(companyMembership ? [{ ...companyMembership, companyId: "company_1" }] : []) },
    };
    const actual = await listWritableProjectAccess({ userId, projectIds: [row.id], db });
    expect(actual.get(row.id) ?? null).toEqual(expected);
    expect(db.projectMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId, status: "active" }) }));
    expect(db.companyMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId, status: "active" }) }));
  });

  it("多项目只发三次批量查询，重复和缺失项目不扩大授权", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({ ...project, id: `p_${index}` }));
    const db = {
      project: { findMany: vi.fn().mockResolvedValue(rows) },
      projectMember: { findMany: vi.fn().mockResolvedValue([]) },
      companyMember: { findMany: vi.fn().mockResolvedValue([{ companyId: "company_1", role: "admin", status: "active" }]) },
    };
    const result = await listWritableProjectAccess({ userId: "user_1", projectIds: [...rows.map((row) => row.id), "p_0", "missing"], db });
    expect(result.size).toBe(100);
    expect(result.has("missing")).toBe(false);
    for (const model of Object.values(db)) expect(model.findMany).toHaveBeenCalledTimes(1);
  });

  it("空项目列表不查询数据库", async () => {
    const findMany = vi.fn();
    expect(await listWritableProjectAccess({ userId: "user_1", projectIds: [], db: {
      project: { findMany }, projectMember: { findMany }, companyMember: { findMany },
    } })).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each(["projectMember", "companyMember"] as const)("%s批量查询故障也向上传播", async (model) => {
    const db = {
      project: { findMany: vi.fn().mockResolvedValue([project]) },
      projectMember: { findMany: vi.fn().mockResolvedValue([]) },
      companyMember: { findMany: vi.fn().mockResolvedValue([]) },
    };
    db[model].findMany.mockRejectedValue(new Error("成员查询失败"));
    await expect(listWritableProjectAccess({ userId: "user_1", projectIds: [project.id], db })).rejects.toThrow("成员查询失败");
  });

  it("批量查询故障向上传播，禁止默认赋权", async () => {
    const db = {
      project: { findMany: vi.fn().mockRejectedValue(new Error("数据库不可用")) },
      projectMember: { findMany: vi.fn().mockResolvedValue([]) },
      companyMember: { findMany: vi.fn().mockResolvedValue([]) },
    };
    await expect(listWritableProjectAccess({ userId: "user_1", projectIds: ["project_1"], db })).rejects.toThrow("数据库不可用");
  });
});

describe("文档读取权限查询次数", () => {
  function createDocumentDb(projectId: string | null = "project_1") {
    return {
      document: { findUnique: vi.fn().mockResolvedValue({
        id: "doc_1", spaceId: "space_1", projectId, directoryId: "directory_child",
        project: projectId ? { id: projectId, spaceId: "space_1" } : null,
      }) },
      documentDirectory: { findUnique: vi.fn(async (query: { where: { id: string } }) => ({
        id: query.where.id, spaceId: "space_1",
        parentId: query.where.id === "directory_child" ? "directory_parent" : null,
      })) },
      documentPermission: { findMany: vi.fn().mockResolvedValue([]) },
    };
  }

  it.each([
    ["项目只读成员", "project_1", "viewer"],
    ["项目贡献者", "project_1", "contributor"],
    ["空间成员", null, "member"],
  ])("%s基础访问成功时每层目录和permission只查询一次", async (_label, projectId, role) => {
    const db = createDocumentDb(projectId);
    // 较高grant也不改变基础访问返回的角色。
    db.documentPermission.findMany.mockResolvedValue([{ permission: "manage" }]);
    const read = vi.fn().mockResolvedValue({ role });
    await expect(assertCanReadDocument({
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: read, assertCanReadSpace: read },
    })).resolves.toEqual({ documentId: "doc_1", role });
    expect(read).toHaveBeenCalledTimes(1);
    expect(db.documentDirectory.findUnique.mock.calls.map(([query]) => query.where.id))
      .toEqual(["directory_child", "directory_parent"]);
    expect(db.documentPermission.findMany).toHaveBeenCalledTimes(1);
  });

  it("基础访问成功后不再发起可能失败的第二次permission查询", async () => {
    const db = createDocumentDb();
    db.documentPermission.findMany.mockResolvedValueOnce([])
      .mockRejectedValue(new Error("重复查询不应发生"));
    await expect(assertCanReadDocument({
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: vi.fn().mockResolvedValue({ role: "viewer" }) },
    })).resolves.toEqual({ documentId: "doc_1", role: "viewer" });
    expect(db.documentPermission.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["read", "viewer"], ["edit", "maintainer"], ["manage", "maintainer"],
  ])("基础访问拒绝时%s grant保持授权语义且只查询一次", async (permission, role) => {
    const db = createDocumentDb();
    db.documentPermission.findMany.mockResolvedValue([{ permission }]);
    await expect(assertCanReadDocument({
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: vi.fn().mockRejectedValue(new Error("Project access denied")) },
    })).resolves.toEqual({ documentId: "doc_1", role });
    expect(db.documentDirectory.findUnique).toHaveBeenCalledTimes(2);
    expect(db.documentPermission.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([{ grants: [] }, { grants: [{ permission: "invalid" }] }])("基础访问拒绝且无有效grant时仍拒绝 %#", async ({ grants }) => {
    const db = createDocumentDb();
    db.documentPermission.findMany.mockResolvedValue(grants);
    await expect(assertCanReadDocument({
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: vi.fn().mockRejectedValue(new Error("Project access denied")) },
    })).rejects.toThrow("Document access denied");
    expect(db.documentPermission.findMany).toHaveBeenCalledTimes(1);
  });

  it.each(["documentDirectory", "documentPermission"] as const)("首次%s查询错误保持原样传播", async (model) => {
    const db = createDocumentDb();
    const error = new Error("首次权限查询失败");
    if (model === "documentDirectory") db.documentDirectory.findUnique.mockRejectedValueOnce(error);
    else db.documentPermission.findMany.mockRejectedValueOnce(error);
    await expect(assertCanReadDocument({
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: vi.fn().mockResolvedValue({ role: "viewer" }) },
    })).rejects.toBe(error);
  });

  it("独立请求重新查询grant，撤销授权立即生效", async () => {
    const db = createDocumentDb();
    db.documentPermission.findMany.mockResolvedValueOnce([{ permission: "read" }]).mockResolvedValueOnce([]);
    const input = {
      userId: "user_1", documentId: "doc_1", db,
      dependencies: { assertCanReadProject: vi.fn().mockRejectedValue(new Error("Project access denied")) },
    };
    await expect(assertCanReadDocument(input)).resolves.toEqual({ documentId: "doc_1", role: "viewer" });
    await expect(assertCanReadDocument(input)).rejects.toThrow("Document access denied");
    expect(db.documentDirectory.findUnique).toHaveBeenCalledTimes(4);
    expect(db.documentPermission.findMany).toHaveBeenCalledTimes(2);
  });
});

describe("project access control", () => {
  it("allows an explicit active project member to read a project", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
      },
      projectMembership: {
        role: "viewer",
        status: "active",
      },
    });

    await expect(
      assertCanReadProject({
        userId: "user_1",
        projectId: "project_1",
        db,
      }),
    ).resolves.toEqual({
      projectId: "project_1",
      role: "viewer",
    });
  });

  it("allows a company admin to read and write a company project", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
      },
      companyMembership: {
        role: "admin",
        status: "active",
      },
    });

    await expect(
      assertCanWriteProject({
        userId: "user_admin",
        projectId: "project_1",
        db,
      }),
    ).resolves.toEqual({
      projectId: "project_1",
      role: "maintainer",
    });
  });

  it("allows a personal project owner to read and write their project", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_personal",
        ownerType: "personal",
        companyId: null,
        ownerUserId: "user_owner",
      },
    });

    await expect(
      assertCanWriteProject({
        userId: "user_owner",
        projectId: "project_personal",
        db,
      }),
    ).resolves.toEqual({
      projectId: "project_personal",
      role: "owner",
    });
  });

  it("rejects a user without project membership or company admin role", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
      },
      companyMembership: {
        role: "member",
        status: "active",
      },
    });

    await expect(
      assertCanReadProject({
        userId: "user_2",
        projectId: "project_1",
        db,
      }),
    ).rejects.toThrow("Project access denied");
  });

  it("rejects write access for read-only project members", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
      },
      projectMembership: {
        role: "viewer",
        status: "active",
      },
    });

    await expect(
      assertCanWriteProject({
        userId: "user_viewer",
        projectId: "project_1",
        db,
      }),
    ).rejects.toThrow("Project write access denied");
  });

  it("gives company owners implicit maintainer access through the company space", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
        visibility: "private",
        spaceId: "space:company:company_1",
        space: {
          id: "space:company:company_1",
          type: "company",
          ownerUserId: null,
          companyId: "company_1",
          name: "Company",
          status: "active",
        },
      },
      companyMembership: {
        role: "owner",
        status: "active",
      },
    });

    await expect(
      assertCanWriteProject({
        userId: "user_owner",
        projectId: "project_1",
        db,
      }),
    ).resolves.toEqual({
      projectId: "project_1",
      role: "maintainer",
    });
  });

  it("requires company members to have an explicit project membership", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
        visibility: "private",
        spaceId: "space:company:company_1",
        space: {
          id: "space:company:company_1",
          type: "company",
          ownerUserId: null,
          companyId: "company_1",
          name: "Company",
          status: "active",
        },
      },
      companyMembership: {
        role: "member",
        status: "active",
      },
    });

    await expect(
      assertCanReadProject({
        userId: "user_member",
        projectId: "project_1",
        db,
      }),
    ).rejects.toThrow("Project access denied");
  });

  it("keeps company viewers read-only despite a contributor project role", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "project_1",
        ownerType: "company",
        companyId: "company_1",
        ownerUserId: null,
        visibility: "private",
        spaceId: "space:company:company_1",
        space: {
          id: "space:company:company_1",
          type: "company",
          ownerUserId: null,
          companyId: "company_1",
          name: "Company",
          status: "active",
        },
      },
      projectMembership: {
        role: "contributor",
        status: "active",
      },
      companyMembership: {
        role: "viewer",
        status: "active",
      },
    });

    await expect(
      assertCanReadProject({
        userId: "user_viewer",
        projectId: "project_1",
        db,
      }),
    ).resolves.toEqual({
      projectId: "project_1",
      role: "viewer",
    });
    await expect(
      assertCanWriteProject({
        userId: "user_viewer",
        projectId: "project_1",
        db,
      }),
    ).rejects.toThrow("Project write access denied");
  });

  it("retains legacy project authorization when no space is assigned", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "legacy_project",
        ownerType: "personal",
        companyId: null,
        ownerUserId: "user_owner",
        spaceId: null,
        space: null,
      },
    });

    await expect(
      assertCanReadProject({
        userId: "user_owner",
        projectId: "legacy_project",
        db,
      }),
    ).resolves.toEqual({
      projectId: "legacy_project",
      role: "owner",
    });
  });

  it("keeps explicit collaborators on personal-space projects", async () => {
    const db = createProjectAccessDb({
      project: {
        id: "personal_project",
        ownerType: "personal",
        companyId: null,
        ownerUserId: "user_owner",
        visibility: "private",
        spaceId: "space:personal:user_owner",
        space: {
          id: "space:personal:user_owner",
          type: "personal",
          ownerUserId: "user_owner",
          companyId: null,
          name: "Personal",
          status: "active",
        },
      },
      projectMembership: {
        role: "contributor",
        status: "active",
      },
    });

    await expect(
      assertCanWriteProject({
        userId: "user_collaborator",
        projectId: "personal_project",
        db,
      }),
    ).resolves.toEqual({
      projectId: "personal_project",
      role: "contributor",
    });
  });

  it("filters accessible projects by company", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "project_1" }]);
    const result = await listAccessibleProjects({
      userId: "user_1",
      companyId: "company_1",
      db: {
        project: {
          findMany,
        },
      },
    });

    expect(result).toEqual([{ id: "project_1" }]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            {
              OR: [
                { space: { companyId: "company_1" } },
                { spaceId: null, companyId: "company_1" },
              ],
            },
          ]),
        }),
      }),
    );
  });

  it("lists projects through space ownership and membership rules", async () => {
    const findMany = vi.fn().mockResolvedValue([]);

    await listAccessibleProjects({
      userId: "user_1",
      db: { project: { findMany } },
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: expect.arrayContaining([
            {
              space: {
                type: "personal",
                status: "active",
                ownerUserId: "user_1",
              },
            },
            {
              AND: [
                {
                  space: {
                    type: "personal",
                    status: "active",
                  },
                },
                {
                  members: {
                    some: {
                      userId: "user_1",
                      status: "active",
                    },
                  },
                },
              ],
            },
            {
              space: {
                type: "company",
                status: "active",
                company: {
                  members: {
                    some: {
                      userId: "user_1",
                      status: "active",
                      role: { in: ["owner", "admin"] },
                    },
                  },
                },
              },
            },
            {
              AND: expect.arrayContaining([
                {
                  members: {
                    some: {
                      userId: "user_1",
                      status: "active",
                    },
                  },
                },
              ]),
            },
          ]),
        },
      }),
    );
  });

  it("authorizes root documents through their space", async () => {
    const assertCanReadSpace = vi.fn().mockResolvedValue({
      spaceId: "space:company:company_1",
      role: "member",
    });
    const db = {
      document: {
        findUnique: vi.fn().mockResolvedValue({
          id: "doc_root",
          spaceId: "space:company:company_1",
          projectId: null,
        }),
      },
    };

    await expect(
      assertCanReadDocument({
        userId: "user_1",
        documentId: "doc_root",
        db,
        dependencies: { assertCanReadSpace },
      }),
    ).resolves.toEqual({ documentId: "doc_root", role: "member" });
    expect(assertCanReadSpace).toHaveBeenCalledWith({
      userId: "user_1",
      spaceId: "space:company:company_1",
    });
  });

  it("authorizes project documents through the project and rejects cross-space targets", async () => {
    const assertCanWriteProject = vi.fn().mockResolvedValue({
      projectId: "project_1",
      role: "contributor",
    });
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        id: "doc_1",
        spaceId: "space:company:company_1",
        projectId: "project_1",
        project: { id: "project_1", spaceId: "space:company:company_1" },
      })
      .mockResolvedValueOnce({
        id: "doc_invalid",
        spaceId: "space:personal:user_1",
        projectId: "project_1",
        project: { id: "project_1", spaceId: "space:company:company_1" },
      });
    const db = { document: { findUnique } };

    await expect(
      assertCanWriteDocument({
        userId: "user_1",
        documentId: "doc_1",
        db,
        dependencies: { assertCanWriteProject },
      }),
    ).resolves.toEqual({ documentId: "doc_1", role: "contributor" });
    await expect(
      assertCanWriteDocument({
        userId: "user_1",
        documentId: "doc_invalid",
        db,
        dependencies: { assertCanWriteProject },
      }),
    ).rejects.toThrow("Document project belongs to another space");
  });

  it("allows a folder grant to authorize a document without project membership", async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: "doc_folder_grant",
      spaceId: "space:company:company_1",
      projectId: "project_1",
      directoryId: "directory_1",
      project: { id: "project_1", spaceId: "space:company:company_1" },
    });
    const db = {
      document: { findUnique },
      documentDirectory: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ id: "directory_1", parentId: null, spaceId: "space:company:company_1" })
          .mockResolvedValueOnce(null),
      },
      documentPermission: {
        findMany: vi.fn().mockResolvedValue([{ permission: "read", userDigest: "digest", revokedAt: null }]),
      },
    };

    await expect(assertCanReadDocument({
      userId: "user_folder_member",
      documentId: "doc_folder_grant",
      db,
      dependencies: {
        assertCanReadProject: vi.fn().mockRejectedValue(new Error("Project access denied")),
      },
    })).resolves.toEqual({ documentId: "doc_folder_grant", role: "viewer" });
  });

  it("keeps project member access level when a lower document grant also exists", async () => {
    const db = {
      document: { findUnique: vi.fn().mockResolvedValue({
        id: "doc_project_member",
        spaceId: "space:company:company_1",
        projectId: "project_1",
        directoryId: "directory_1",
        project: { id: "project_1", spaceId: "space:company:company_1" },
      }) },
      documentDirectory: { findUnique: vi.fn().mockResolvedValueOnce({ id: "directory_1", parentId: null, spaceId: "space:company:company_1" }) },
      documentPermission: { findMany: vi.fn().mockResolvedValue([{ permission: "read", userDigest: "digest", revokedAt: null }]) },
    };

    await expect(assertCanReadDocument({
      userId: "user_project_member",
      documentId: "doc_project_member",
      db,
      dependencies: { assertCanReadProject: vi.fn().mockResolvedValue({ role: "contributor" }) },
    })).resolves.toEqual({ documentId: "doc_project_member", role: "contributor" });
  });
});
