import { describe, expect, it, vi } from "vitest";
import { resolveSmartTeamPermission, listSmartTeamProjectMembers, type SmartTeamProjectDirectory } from "./smart-team-project";

const projectId = "project-one";
const directory = (): SmartTeamProjectDirectory => ({
  authorize: vi.fn(async ({ userId, projectId: requested }) => {
    if (requested !== projectId || userId === "former") throw new Error("Project access denied");
    return { projectId, role: userId === "owner" ? "owner" : userId === "read-only" ? "viewer" : "contributor" };
  }),
  humans: vi.fn(async () => ["owner", "member", "read-only", "former"].map((id) => ({ id, name: id }))),
  agentCandidates: vi.fn(async () => [{ id: "agent-one", name: "开发执行配置" }]),
});

describe("智能团队项目权限和成员目录", () => {
  it("只有项目拥有者与维护者能管理，贡献者仅能读定义", async () => {
    const db = directory();
    await expect(resolveSmartTeamPermission({ projectId, userId: "owner" }, db)).resolves.toBe("manage");
    await expect(resolveSmartTeamPermission({ projectId, userId: "member" }, db)).resolves.toBe("read");
    await expect(resolveSmartTeamPermission({ projectId, userId: "read-only" }, db)).resolves.toBe("read");
    await expect(resolveSmartTeamPermission({ projectId: "other", userId: "owner" }, db)).resolves.toBeNull();
  });
  it("不把数据库异常转换成未授权或空目录", async () => {
    const db = directory();
    db.authorize = vi.fn().mockRejectedValue(new Error("connection unavailable"));
    await expect(resolveSmartTeamPermission({ projectId, userId: "owner" }, db)).rejects.toThrow("connection unavailable");
  });
  it("只呈现仍有访问权的成员；只读不能审批；未接通智能体执行器标为未就绪", async () => {
    const db = directory();
    const options = await listSmartTeamProjectMembers(projectId, db);
    expect(options.map(({ name, ready, kind }) => ({ name, ready, kind }))).toEqual([
      { name: "owner", kind: "human", ready: true }, { name: "member", kind: "human", ready: true },
      { name: "read-only", kind: "human", ready: false }, { name: "开发执行配置", kind: "agent", ready: false },
    ]);
    expect(options.every((option) => /^[0-9a-f]{32}$/.test(option.id))).toBe(true);
    expect(db.humans).toHaveBeenCalledWith(projectId);
    expect(db.agentCandidates).toHaveBeenCalledWith(projectId);
  });
});
