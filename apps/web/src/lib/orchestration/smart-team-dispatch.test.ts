import { describe, expect, it, vi } from "vitest";
import type { SmartTeamDefinition } from "@humanthread/orchestration-core";
import { dispatchSmartTeamTask, type SmartTeamDispatchDependencies, type SmartTeamDispatchRequest } from "./smart-team-dispatch";

const definition: SmartTeamDefinition = { name: "交付", roles: [{ key: "owner", name: "负责人", kind: "human", memberIds: ["u1"] }],
  steps: [
    { key: "work", name: "执行", roleKey: "owner", kind: "human", dependsOn: [], inputs: [], outputs: ["result"] },
    { key: "approve", name: "验收", roleKey: "owner", kind: "gate", finalAcceptance: true, dependsOn: ["work"], inputs: ["result"], outputs: [] },
  ] };
const actor = { userId: "u1", projectId: "p1" };
const request: SmartTeamDispatchRequest = { commandId: "cmd-1", teamId: "a".repeat(32), expectedTeamVersion: 3, milestoneId: "m1", title: "标题", objective: "目标",
  scope: ["一个条目"], acceptanceCriteria: ["一个测试"], priority: 3, dueAt: "2026-11-20", budgetCents: 68000 };

function mocks() {
  const authorize = vi.fn<SmartTeamDispatchDependencies["authorize"]>().mockResolvedValue({ spaceId: "s1" });
  const milestone = vi.fn<SmartTeamDispatchDependencies["milestone"]>().mockResolvedValue({ name: "11月", stage: "2026", status: "active", projectId: "p1" });
  const team = vi.fn<SmartTeamDispatchDependencies["team"]>().mockResolvedValue({ latestVersion: 3, definition });
  const members = vi.fn<SmartTeamDispatchDependencies["members"]>().mockResolvedValue({ eligibleHumanIds: new Set(["u1"]), readyExecutorIds: new Set() });
  const readReceipt = vi.fn<SmartTeamDispatchDependencies["readReceipt"]>().mockResolvedValue(null);
  const save = vi.fn<SmartTeamDispatchDependencies["create"]>().mockImplementation(async (input) => ({ id: input.id, taskId: "task1", checksum: input.checksum }));
  const dependencies: SmartTeamDispatchDependencies = { now: () => new Date("2026-11-18T03:00:00Z"), authorize, milestone, team, members, readReceipt, create: save };
  return { dependencies, authorize, milestone, team, members, readReceipt, save };
}

describe("智能团队派发", () => {
  it("在服务器验证身份、同项目月份与发布版本，再物化 Task 和固定版本快照", async () => {
    const m = mocks();
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).resolves.toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{32}$/), taskId: "task1" });
    expect(m.milestone).toHaveBeenCalledWith(actor.projectId, "m1");
    expect(m.team).toHaveBeenCalledWith(actor.projectId, request.teamId, 3);
    expect(m.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor, spaceId: "s1", request,
      dueAt: new Date("2026-11-20T15:59:59.999Z"), state: expect.objectContaining({ version: 3, definition, revision: 1 }), checksum: expect.stringMatching(/^[a-f0-9]{64}$/) }));
  });
  it("拒绝无权限、跨项目月份、无效日期、过期团队版本和缺执行器", async () => {
    const m = mocks();
    m.authorize.mockResolvedValueOnce(null);
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).rejects.toMatchObject({ code: "forbidden" });
    expect(m.readReceipt).not.toHaveBeenCalled();
    m.milestone.mockResolvedValueOnce({ name: "11月", stage: "2026", status: "active", projectId: "other" });
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).rejects.toMatchObject({ code: "invalid_milestone" });
    await expect(dispatchSmartTeamTask(actor, { ...request, dueAt: "2026-02-30" }, m.dependencies)).rejects.toMatchObject({ code: "invalid_request" });
    m.team.mockResolvedValueOnce({ latestVersion: 4, definition });
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).rejects.toMatchObject({ code: "team_version_changed" });
    m.members.mockResolvedValue({ eligibleHumanIds: new Set(), readyExecutorIds: new Set() });
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).rejects.toMatchObject({ code: "executor_not_configured" });
    expect(m.save).not.toHaveBeenCalled();
  });
  it("相同命令重放返回原任务，不重新选版本；同键换字段和并发异载荷会拒绝", async () => {
    const m = mocks();
    const result = await dispatchSmartTeamTask(actor, request, m.dependencies);
    const first = m.save.mock.calls[0]![0];
    m.readReceipt.mockResolvedValue({ ...result, checksum: first.checksum });
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).resolves.toEqual(result);
    await expect(dispatchSmartTeamTask(actor, { ...request, title: "另一个目标" }, m.dependencies)).rejects.toMatchObject({ code: "command_conflict" });
    expect(m.save).toHaveBeenCalledTimes(1);
    expect(m.team).toHaveBeenCalledTimes(1);
    m.readReceipt.mockResolvedValueOnce(null);
    m.save.mockResolvedValueOnce({ ...result, checksum: "a".repeat(64) });
    await expect(dispatchSmartTeamTask(actor, request, m.dependencies)).rejects.toMatchObject({ code: "command_conflict" });
  });
});
