import { describe, expect, it, vi } from "vitest";
import { applySmartTeamRunCommand, createSmartTeamRun, type SmartTeamDefinition } from "@humanthread/orchestration-core";
import { readSmartTeamWorkbench, type SmartTeamWorkbenchDependencies } from "./smart-team-workbench";

const teamId = "a".repeat(32); const dates = "2026-11-18T11:00:00Z";
const projectId = "p1"; const actor = { projectId, userId: "user-one" };
const definition: SmartTeamDefinition = { name: "团队", roles: [{ key: "owner", kind: "human", name: "负责", memberIds: ["member-one"] }], steps: [
  { key: "prepare", kind: "human", roleKey: "owner", name: "完成任务", dependsOn: [], inputs: [], outputs: ["artifact"] },
  { key: "accept", kind: "gate", roleKey: "owner", finalAcceptance: true, name: "验收", dependsOn: ["prepare"], inputs: ["artifact"], outputs: [] },
] };
const policy = { eligibleHumanIds: new Set(["member-one", "unbound-user"]), readyExecutorIds: new Set<string>() };
function readyForReview() {
  const context = { ...policy, actor: { kind: "human" as const, id: "member-one" }, now: dates, canOperate: true };
  const start = createSmartTeamRun({ version: 2, definition, now: dates });
  const token = { stepKey: "prepare", round: 1, attempt: 1 };
  const running = applySmartTeamRunCommand(start, { type: "start_step", expectedRevision: 1, commandId: "start", ...token }, context).run;
  return applySmartTeamRunCommand(running, { type: "complete_step", commandId: "complete", ...token,
    outputs: [{ key: "artifact", artifactId: "artifact-a", version: "v1", environment: "test" }] }, context).run;
}
const row = (id: string, title: string) => ({ id, definitionId: teamId, task: { id: `${id}-task`, shortId: null, title, createdAt: new Date(dates), priority: 3 }, state: readyForReview() });
const options = [{ id: teamId, name: "团队", version: 2, humanCount: 1, agentCount: 0 }];
function setup() {
  const deps: SmartTeamWorkbenchDependencies = { authorize: vi.fn(async () => true), memberKey: () => "member-one",
    teams: vi.fn(async () => options), policy: vi.fn(async () => policy), visibleRuns: vi.fn(async () => ({ runs: [row("b".repeat(32),"任务")], nextCursor: null })) };
  return deps;
}

describe("项目团队工作台读模型", () => {
  it("项目鉴权失败时不查询团队、任务或绑定", async () => {
    const deps = setup(); deps.authorize = vi.fn().mockResolvedValue(false);
    await expect(readSmartTeamWorkbench(actor, deps)).resolves.toBeNull();
    expect(deps.teams).not.toHaveBeenCalled(); expect(deps.visibleRuns).not.toHaveBeenCalled(); expect(deps.policy).not.toHaveBeenCalled();
  });
  it("只显示指定项目团队的获授权运行，状态使用运行快照，待办必须明确绑定给自己", async () => {
    const deps = setup();
    const result = await readSmartTeamWorkbench({ ...actor, teamId }, deps);
    expect(deps.visibleRuns).toHaveBeenCalledExactlyOnceWith({ ...actor, teamId });
    expect(result?.runs).toEqual([expect.objectContaining({ inspection: expect.objectContaining({ status: "awaiting_acceptance" }), ownGateKeys: ["accept"], task: expect.objectContaining({ createdAt: new Date(dates).toISOString() }) })]);
    deps.memberKey = () => "unbound-user";
    expect((await readSmartTeamWorkbench(actor, deps))?.runs[0]?.ownGateKeys).toEqual([]);
    deps.policy = vi.fn().mockResolvedValue({ ...policy, eligibleHumanIds: new Set() }); deps.memberKey = () => "member-one";
    expect((await readSmartTeamWorkbench(actor, deps))?.runs[0]).toMatchObject({ ownGateKeys: [], inspection: { status: "blocked" } });
  });
  it("若团队不存在则拒绝，不将外部游标或项目注入查询", async () => {
    const deps = setup();
    await expect(readSmartTeamWorkbench({ ...actor, teamId: "f".repeat(32) }, deps)).resolves.toBeNull();
    await expect(readSmartTeamWorkbench({ ...actor, cursor: "invalid" }, deps)).resolves.toBeNull();
    expect(deps.visibleRuns).not.toHaveBeenCalled();
  });
  it("声明分页边界；空团队不加载运行", async () => {
    const deps = setup();
    deps.visibleRuns = vi.fn().mockResolvedValue({ runs: [], nextCursor: "b".repeat(32) });
    await expect(readSmartTeamWorkbench({ ...actor, cursor: "c".repeat(32) }, deps)).resolves.toEqual({ teams: options, runs: [], nextCursor: "b".repeat(32) });
    expect(deps.visibleRuns).toHaveBeenCalledExactlyOnceWith({ ...actor, teamId, cursor: "c".repeat(32) });
    deps.teams = vi.fn().mockResolvedValue([]);
    await expect(readSmartTeamWorkbench(actor, deps)).resolves.toEqual({ teams: [], runs: [], nextCursor: null });
    expect(deps.visibleRuns).toHaveBeenCalledTimes(1);
  });
});
