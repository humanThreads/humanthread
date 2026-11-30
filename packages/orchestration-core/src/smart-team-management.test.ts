import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SmartTeamDefinition } from "./smart-team-definition";
import { smartTeamManagement, type SmartTeamDraft, type SmartTeamRepository } from "./smart-team-management";

const validDefinition = (): SmartTeamDefinition => ({
  name: "文档交付团队",
  roles: [{ key: "editor", name: "编辑", kind: "human", memberIds: ["human-in-project"] }],
  steps: [
    { key: "write", name: "编写", kind: "human", roleKey: "editor", dependsOn: [], inputs: [], outputs: ["draft"] },
    { key: "accept", name: "验收", kind: "gate", roleKey: "editor", finalAcceptance: true, dependsOn: ["write"], inputs: ["draft"], outputs: [] },
  ],
});
const input = { projectId: "project-one", userId: "operator" };

function setup() {
  const draft: SmartTeamDraft = { id: "team-in-one", revision: 3, publishedVersion: 1, definition: validDefinition() };
  const permission = vi.fn<SmartTeamRepository["projectPermission"]>().mockResolvedValue("manage");
  const load = vi.fn<SmartTeamRepository["find"]>().mockImplementation(async (projectId, id) =>
    projectId === input.projectId && id === draft.id ? structuredClone(draft) : null);
  const create = vi.fn<SmartTeamRepository["create"]>().mockResolvedValue({ ...draft, revision: 1, publishedVersion: 0 });
  const save = vi.fn<SmartTeamRepository["save"]>().mockResolvedValue({ ...draft, revision: 4 });
  const insertVersion = vi.fn<SmartTeamRepository["publish"]>().mockResolvedValue(true);
  const remove = vi.fn<SmartTeamRepository["delete"]>().mockResolvedValue("deleted");
  const list = vi.fn<SmartTeamRepository["list"]>().mockResolvedValue([draft]);
  const members = vi.fn<SmartTeamRepository["members"]>().mockResolvedValue([
    { id: "human-in-project", kind: "human", name: "张明", ready: true },
    { id: "worker-unready", kind: "agent", name: "配置中", ready: false },
  ]);
  const repository: SmartTeamRepository = { projectPermission: permission, find: load, list, create, save, publish: insertVersion, delete: remove, members };
  return { draft, permission, create, save, insertVersion, remove, load, list, members, api: smartTeamManagement(repository, (id) => id === "actual-template" ? validDefinition() : undefined) };
}

let test: ReturnType<typeof setup>;
beforeEach(() => { test = setup(); });

describe("项目智能团队管理", () => {
  it("只读允许浏览，阻止写入，且未授权不查询数据", async () => {
    test.permission.mockResolvedValueOnce("read").mockResolvedValueOnce("read").mockResolvedValueOnce(null);
    await expect(test.api.list(input)).resolves.toHaveLength(1);
    await expect(test.api.create(input, { name: "任意" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(test.api.list(input)).rejects.toMatchObject({ code: "forbidden" });
    expect(test.list).toHaveBeenCalledTimes(1);
    expect(test.create).not.toHaveBeenCalled();
  });

  it("模板和空白只创建草稿；拒绝不存在的模板", async () => {
    await expect(test.api.create(input, { name: "新团队", templateId: "missing" })).rejects.toMatchObject({ code: "invalid_template" });
    const row = await test.api.create(input, { name: "定制团队", templateId: "actual-template" });
    expect(row.publishedVersion).toBe(0);
    expect(test.create).toHaveBeenCalledWith(input.projectId, expect.objectContaining({ name: "定制团队", steps: expect.any(Array) }));
    await test.api.create(input, { name: "白板" });
    expect(test.create).toHaveBeenLastCalledWith(input.projectId, { name: "白板", roles: [], steps: [] });
    expect(test.insertVersion).not.toHaveBeenCalled();
  });

  it("按项目查询团队，不允许跨项目读取、保存或发布", async () => {
    const wrong = { ...input, projectId: "project-two" };
    await expect(test.api.get(wrong, test.draft.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(test.api.save(wrong, test.draft.id, 3, validDefinition())).rejects.toMatchObject({ code: "not_found" });
    await expect(test.api.publish(wrong, test.draft.id, 3)).rejects.toMatchObject({ code: "not_found" });
    expect(test.save).not.toHaveBeenCalled();
    expect(test.insertVersion).not.toHaveBeenCalled();
  });

  it("识别未知成员和角色类型；允许加入未就绪但发布不能将其视为可用", async () => {
    const definition = validDefinition();
    definition.roles[0]!.memberIds = ["outside-project"];
    await expect(test.api.save(input, test.draft.id, 3, definition)).rejects.toMatchObject({ code: "invalid_member" });
    definition.roles[0]!.memberIds = ["worker-unready"];
    await expect(test.api.save(input, test.draft.id, 3, definition)).rejects.toMatchObject({ code: "invalid_member" });
    definition.roles.push({ key: "worker", kind: "agent", name: "执行者", memberIds: ["worker-unready"] });
    definition.roles[0]!.memberIds = ["human-in-project"];
    definition.steps[0]!.kind = "agent";
    definition.steps[0]!.roleKey = "worker";
    await expect(test.api.save(input, test.draft.id, 3, definition)).resolves.toMatchObject({ revision: 4 });
    test.load.mockResolvedValue({ ...test.draft, definition });
    await expect(test.api.publish(input, test.draft.id, 3)).rejects.toMatchObject({ code: "invalid_definition", issues: [expect.objectContaining({ code: "executor_not_configured" })] });
    expect(test.save).toHaveBeenCalledTimes(1);
    expect(test.insertVersion).not.toHaveBeenCalled();
  });

  it("无副作用预览发布校验，保存忽略非模型字段且拒绝非法步骤", async () => {
    await expect(test.api.preview(input, test.draft.id)).resolves.toEqual([]);
    expect(test.insertVersion).not.toHaveBeenCalled();
    const definition = validDefinition();
    await expect(test.api.save(input, test.draft.id, 3, { ...definition, steps: [{ ...definition.steps[0], kind: "deploy" }] }))
      .rejects.toMatchObject({ code: "invalid_draft" });
    await test.api.save(input, test.draft.id, 3, { ...definition, projectId: "elsewhere", roles: [{ ...definition.roles[0], administrator: true }] });
    expect(test.save).toHaveBeenCalledExactlyOnceWith(input.projectId, test.draft.id, 3, definition);
  });

  it("提交时二次使用版本条件，草稿更新或占用版本后不能重复发布", async () => {
    await expect(test.api.publish(input, test.draft.id, 2)).rejects.toMatchObject({ code: "stale_revision" });
    await expect(test.api.publish(input, test.draft.id, 3)).resolves.toMatchObject({ version: 2, sourceRevision: 3 });
    expect(test.insertVersion).toHaveBeenCalledWith(input.projectId, test.draft.id, expect.objectContaining({ version: 2, sourceRevision: 3 }));
    test.insertVersion.mockResolvedValue(false);
    await expect(test.api.publish(input, test.draft.id, 3)).rejects.toMatchObject({ code: "stale_revision" });
    test.save.mockResolvedValue(null);
    await expect(test.api.save(input, test.draft.id, 3, test.draft.definition)).rejects.toMatchObject({ code: "stale_revision" });
  });
});
  it("删除团队前校验权限、版本，并保留有历史运行的团队", async () => {
    await expect(test.api.delete(input, test.draft.id, 2)).rejects.toMatchObject({ code: "stale_revision" });
    test.remove.mockResolvedValueOnce("has_runs");
    await expect(test.api.delete(input, test.draft.id, 3)).rejects.toMatchObject({ code: "has_runs" });
    test.remove.mockResolvedValueOnce("deleted");
    await expect(test.api.delete(input, test.draft.id, 3)).resolves.toEqual({ teamId: test.draft.id });
  });
