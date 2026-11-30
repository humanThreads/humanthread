import { describe, expect, it, vi } from "vitest";
import { createTaskPageOptionsLoader } from "./task-page-options";

describe("任务页请求内选项复用", () => {
  it("同scope复用进行中promise，异scope及另一请求不共享", async () => {
    const deps = { getWorkbenchProjects: vi.fn().mockResolvedValue([]), getWorkbenchCompanyMembers: vi.fn().mockResolvedValue({ company: null, members: [] }), listTaskLabelDefinitions: vi.fn().mockResolvedValue([]) };
    const loader = createTaskPageOptionsLoader("user", deps);
    const a = loader.projects({ companyId: "a", ownerType: "company" });
    expect(loader.projects({ ownerType: "company", companyId: "a" })).toBe(a);
    expect(loader.members("a")).toBe(loader.members("a"));
    expect(loader.labels("sa")).toBe(loader.labels("sa"));
    await Promise.all([a, loader.projects({ companyId: "b", ownerType: "company" }), loader.members("b"), loader.labels("sb")]);
    expect(deps.getWorkbenchProjects).toHaveBeenCalledTimes(2);
    expect(deps.getWorkbenchCompanyMembers).toHaveBeenCalledTimes(2);
    expect(deps.listTaskLabelDefinitions).toHaveBeenCalledTimes(2);
    await createTaskPageOptionsLoader("other", deps).projects({ companyId: "a", ownerType: "company" });
    expect(deps.getWorkbenchProjects).toHaveBeenLastCalledWith({ userId: "other", companyId: "a", ownerType: "company" });
  });
});
