import { describe, expect, it, vi } from "vitest";
import { getProjectCreateCompanyManagers } from "./project-create-options";

describe("项目创建负责人批量读取", () => {
  it("先批量授权再读取活跃成员，返回最小完整选项", async () => {
    const findMany = vi.fn().mockResolvedValueOnce([{ companyId: "a" }]).mockResolvedValueOnce([
      { companyId: "a", user: { id: "u1", name: "甲" } }, { companyId: "a", user: { id: "u2", name: "乙" } },
    ]);
    const result = await getProjectCreateCompanyManagers({ userId: "me", spaces: [{ companyId: "a", spaceId: "sa" }, { companyId: "denied", spaceId: "sd" }, { companyId: "a", spaceId: "sa" }], db: { companyMember: { findMany } } });
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0]![0]).toEqual({ where: { userId: "me", status: "active", companyId: { in: ["a", "denied"] } }, select: { companyId: true } });
    expect(findMany.mock.calls[1]![0]).toEqual({ where: { companyId: { in: ["a"] }, status: "active" }, orderBy: [{ role: "asc" }, { createdAt: "asc" }], select: { companyId: true, user: { select: { id: true, name: true } } } });
    expect(result).toEqual([{ id: "u1", name: "甲", spaceId: "sa" }, { id: "u2", name: "乙", spaceId: "sa" }]);
  });
  it("无公司或授权失败不读取成员，不跨请求缓存", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    expect(await getProjectCreateCompanyManagers({ userId: "me", spaces: [], db: { companyMember: { findMany } } })).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
    for (const userId of ["one", "two"]) expect(await getProjectCreateCompanyManagers({ userId, spaces: [{ companyId: "a", spaceId: "sa" }], db: { companyMember: { findMany } } })).toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
