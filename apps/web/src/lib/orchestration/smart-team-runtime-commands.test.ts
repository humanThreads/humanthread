import { describe, expect, it, vi } from "vitest";
import { applySmartTeamRunCommand, createSmartTeamRun, type SmartTeamDefinition, type SmartTeamRunContext } from "@humanthread/orchestration-core";
import { actOnSmartTeamRun, type SmartTeamRuntimeDependencies } from "./smart-team-runtime-commands";

const projectId = "project-one"; const runId = "f".repeat(32);
const user = { projectId, userId: "u1", runId };
const when = "2026-11-18T09:00:00.000Z";
const definition: SmartTeamDefinition = { name: "手工流程", roles: [{ key: "human", name: "成员", kind: "human", memberIds: ["h1"] }], steps: [
  { key: "draft", name: "交付", kind: "human", roleKey: "human", dependsOn: [], inputs: [], outputs: ["document"] },
  { key: "review", name: "批准文档", kind: "gate", roleKey: "human", dependsOn: ["draft"], inputs: ["document"], outputs: ["review-record"] },
  { key: "accept", name: "验收", kind: "gate", roleKey: "human", finalAcceptance: true, dependsOn: ["review"], inputs: ["review-record"], outputs: [] },
  { key: "handoff", name: "交接", kind: "handoff", dependsOn: ["accept"], inputs: [], outputs: [] },
] };
const context: SmartTeamRunContext = { actor: { kind: "human", id: "h1" }, canOperate: true, now: when, eligibleHumanIds: new Set(["h1"]), readyExecutorIds: new Set() };
const initial = () => createSmartTeamRun({ version: 3, definition, now: when });
const draftToken = { stepKey: "draft", round: 1, attempt: 1 };
const start = (state = initial()) => applySmartTeamRunCommand(state, { type: "start_step", commandId: "start", expectedRevision: state.revision, ...draftToken }, context).run;
const finish = (state = start()) => applySmartTeamRunCommand(state, { type: "complete_step", commandId: "finish", ...draftToken,
  outputs: [{ key: "document", artifactId: "artifact-ok", version: "sha1", environment: "test" }] }, context).run;
const setup = (state = initial()) => {
  const load = vi.fn<SmartTeamRuntimeDependencies["load"]>().mockResolvedValue({ state, definitionId: "team", task: { id: "task", version: 1, statusCategory: "todo", projectId } });
  const policy = vi.fn<SmartTeamRuntimeDependencies["policy"]>().mockResolvedValue(context);
  const verifyOutputs = vi.fn<SmartTeamRuntimeDependencies["verifyOutputs"]>().mockImplementation(async (_task, ids) => ({ proofs: [], outputs: ids.map(({ key, artifactId }) => ({ key, artifactId, version: "checksum", environment: "task_artifact" })) }));
  const persist = vi.fn<SmartTeamRuntimeDependencies["persist"]>().mockResolvedValue(true);
  const deps: SmartTeamRuntimeDependencies = { load, policy, verifyOutputs, persist };
  return { deps, load, policy, verifyOutputs, persist };
};

describe("流转与门禁服务", () => {
  it("不存在或无访问权不泄露运行，不触发写入", async () => {
    const m = setup(); m.load.mockResolvedValueOnce(null);
    await expect(actOnSmartTeamRun(user, { type: "pause", commandId: "c", expectedRevision: 1 }, m.deps)).rejects.toMatchObject({ code: "not_found" });
    expect(m.policy).not.toHaveBeenCalled(); expect(m.persist).not.toHaveBeenCalled();
  });
  it("载入真实绑定鉴权；暂停不擅自完成任务，CAS 冲突映射为旧修订", async () => {
    const m = setup();
    m.policy.mockResolvedValueOnce({ ...context, canOperate: false });
    await expect(actOnSmartTeamRun(user, { type: "pause", commandId: "c", expectedRevision: 1 }, m.deps)).rejects.toMatchObject({ code: "forbidden" });
    await expect(actOnSmartTeamRun(user, { type: "pause", commandId: "c", expectedRevision: 1 }, m.deps)).resolves.toMatchObject({ status: "paused" });
    expect(m.persist).toHaveBeenLastCalledWith(expect.objectContaining({ previous: expect.objectContaining({ revision: 1 }), next: expect.objectContaining({ revision: 2, phase: "paused" }), status: "in_progress" }));
    m.persist.mockResolvedValueOnce(false);
    await expect(actOnSmartTeamRun(user, { type: "pause", commandId: "c", expectedRevision: 1 }, m.deps)).rejects.toMatchObject({ code: "stale_revision" });
  });
  it("完成工序只接受属于此 Task 的实存证据，不信任客户端版本", async () => {
    const m = setup(start());
    const command = { type: "complete_step" as const, commandId: "c", ...draftToken, evidence: [{ key: "document", artifactId: "artifact-ok" }] };
    m.verifyOutputs.mockResolvedValueOnce(null);
    await expect(actOnSmartTeamRun(user, command, m.deps)).rejects.toMatchObject({ code: "evidence_mismatch" });
    expect(m.persist).not.toHaveBeenCalled();
    await expect(actOnSmartTeamRun(user, command, m.deps)).resolves.toMatchObject({ status: "awaiting_gate" });
    expect(m.verifyOutputs).toHaveBeenLastCalledWith({ id: "task", projectId }, command.evidence, expect.objectContaining({ actor: user, step: draftToken }));
    const next = m.persist.mock.calls[0]![0].next;
    expect(next.steps[0]!.attempts[0]!.outputs[0]).toMatchObject({ artifactId: "artifact-ok", version: "checksum", environment: "task_artifact" });
  });
  it("先验证实际执行人，验收拒绝不可重验的证据且不提交状态", async () => {
    const started = setup(start());
    started.policy.mockResolvedValue({ ...context, actor: { kind: "human", id: "other" } });
    await expect(actOnSmartTeamRun(user, { type: "complete_step", commandId: "c", ...draftToken, evidence: [] }, started.deps)).rejects.toMatchObject({ code: "forbidden" });
    expect(started.verifyOutputs).not.toHaveBeenCalled();
    const after = finish();
    const approval = setup(after);
    approval.deps.verifyGate = vi.fn().mockResolvedValue(false);
    await expect(actOnSmartTeamRun(user, { type: "decide_gate", commandId: "g", expectedRevision: after.revision, stepKey: "review", round: 1, attempt: 1,
      decision: "approve", reviewedEvidence: after.steps[1]!.attempts[0]!.inputs }, approval.deps)).rejects.toMatchObject({ code: "evidence_mismatch" });
    expect(approval.persist).not.toHaveBeenCalled();
  });
  it("最后验收人不能通过改派取得人工试点的证据提交工序", async () => {
    const model: SmartTeamDefinition = {
      name: "试点", roles: [{ key: "executor", name: "执行", kind: "human", memberIds: ["h1"] }, { key: "reviewer", name: "审核", kind: "human", memberIds: ["h2"] }],
      steps: [{ key: "deliver-evidence", name: "交付", kind: "human", roleKey: "executor", dependsOn: [], inputs: [], outputs: ["manual-proof"] },
        { key: "accept-evidence", name: "验收", kind: "gate", roleKey: "reviewer", finalAcceptance: true, dependsOn: ["deliver-evidence"], inputs: ["manual-proof"], outputs: [] }],
    };
    const policy = { ...context, eligibleHumanIds: new Set(["h1", "h2", "h3"]) };
    const snap = createSmartTeamRun({ version: 1, definition: model, now: when });
    const node = { stepKey: "deliver-evidence", round: 1, attempt: 1 };
    const running = applySmartTeamRunCommand(snap, { type: "start_step", commandId: "start", expectedRevision: 1, ...node }, policy).run;
    const failed = applySmartTeamRunCommand(running, { type: "fail_step", commandId: "fail", reason: "证据暂不可用", ...node }, policy).run;
    const m = setup(failed);
    m.policy.mockResolvedValue(policy);
    const cmd = { type: "reassign_step" as const, commandId: "handover", expectedRevision: failed.revision, reason: "更换执行者", ...node };
    await expect(actOnSmartTeamRun(user, { ...cmd, assigneeId: "h2" }, m.deps)).rejects.toMatchObject({ code: "forbidden" });
    expect(m.persist).not.toHaveBeenCalled();
    await expect(actOnSmartTeamRun(user, { ...cmd, assigneeId: "h3" }, m.deps)).resolves.toMatchObject({ duplicate: false });
  });
  it("门禁通过生成审批记录，重复不重写，最终人审才完成原任务且不发布", async () => {
    const after = finish();
    const m = setup(after);
    const review = { type: "decide_gate" as const, commandId: "r", expectedRevision: after.revision, stepKey: "review", round: 1, attempt: 1,
      decision: "approve" as const, reviewedEvidence: after.steps[1]!.attempts[0]!.inputs };
    await expect(actOnSmartTeamRun(user, review, m.deps)).resolves.toMatchObject({ status: "awaiting_acceptance" });
    const next = m.persist.mock.calls[0]![0].next;
    expect(next.steps[1]!.attempts[0]!.outputs[0]).toMatchObject({ key: "review-record", environment: "human_review", artifactId: expect.any(String) });
    m.load.mockResolvedValue({ state: next, definitionId: "team", task: { id: "task", version: 2, statusCategory: "in_review", projectId } });
    await expect(actOnSmartTeamRun(user, review, m.deps)).resolves.toMatchObject({ duplicate: true });
    expect(m.persist).toHaveBeenCalledTimes(1);
    const gate = { ...review, commandId: "accept", stepKey: "accept", expectedRevision: next.revision, reviewedEvidence: next.steps[2]!.attempts[0]!.inputs };
    await expect(actOnSmartTeamRun(user, gate, m.deps)).resolves.toMatchObject({ status: "accepted" });
    const last = m.persist.mock.calls[1]![0];
    expect(last.status).toBe("completed");
    expect(last.next.events.at(-1)).toMatchObject({ type: "handoff_recorded" });
    expect(last).not.toHaveProperty("deployment");
  });
});
