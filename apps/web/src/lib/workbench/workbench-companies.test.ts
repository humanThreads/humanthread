import { describe, expect, it, vi } from "vitest";
import {
  buildWorkbenchCompanyFilters,
  buildWorkbenchCompanyFiltersCacheTag,
  getWorkbenchCompanyFilters,
} from "./workbench-companies";

describe("getWorkbenchCompanyFilters", () => {
  it("纯映射保留公司授权原序、角色和空个人占位，不修改输入", () => {
    const spaces = Object.freeze([
      { id: "z", type: "company" as const, name: "Zeta", companyId: "cz", ownerUserId: null, role: "viewer" as const },
      { id: "a", type: "company" as const, name: "Alpha", companyId: "ca", ownerUserId: null, role: "admin" as const },
    ]);
    expect(buildWorkbenchCompanyFilters(spaces)).toEqual([
      { key: "all", label: "全部", companyId: null, ownerType: null, spaceId: null, role: null },
      { key: "personal", label: "个人空间", companyId: null, ownerType: "personal", spaceId: null, role: null },
      { key: "cz", label: "Zeta", companyId: "cz", ownerType: "company", spaceId: "z", role: "viewer" },
      { key: "ca", label: "Alpha", companyId: "ca", ownerType: "company", spaceId: "a", role: "admin" },
    ]);
    expect(spaces.map((space) => space.id)).toEqual(["z", "a"]);
  });
  it("returns all, personal and active company filters for a user", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "space_personal", type: "personal", name: "个人空间", status: "active",
        ownerUserId: "user_1", companyId: null, company: null,
      },
      {
        id: "space_company", type: "company", name: "Alpha", status: "active",
        ownerUserId: null, companyId: "company_1",
        company: { members: [{ role: "member", status: "active" }] },
      },
    ]);

    const result = await getWorkbenchCompanyFilters({
      userId: "user_1",
      db: {
        space: {
          findMany,
        },
      },
    });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "active", OR: expect.any(Array) }),
    }));
    expect(result).toEqual([
      {
        key: "all",
        label: "全部",
        companyId: null,
        ownerType: null,
        spaceId: null,
        role: null,
      },
      {
        key: "personal",
        label: "个人空间",
        companyId: null,
        ownerType: "personal",
        spaceId: "space_personal",
        role: "owner",
      },
      {
        key: "company_1",
        label: "Alpha",
        companyId: "company_1",
        ownerType: "company",
        spaceId: "space_company",
        role: "member",
      },
    ]);
  });

  it("builds a stable cache tag for a user's workbench company filters", () => {
    expect(buildWorkbenchCompanyFiltersCacheTag("user_1")).toBe(
      "workbench:company-filters:user_1",
    );
  });
});
