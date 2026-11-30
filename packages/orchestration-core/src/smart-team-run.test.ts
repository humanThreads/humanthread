import { describe, expect, it } from "vitest";
import type { SmartTeamDefinition } from "./smart-team-definition";
import { createSmartTeamTemplateDraft } from "./smart-team-templates";
import {
  applySmartTeamRunCommand,
  createSmartTeamRun,
  inspectSmartTeamRun,
  type SmartTeamRun,
  type SmartTeamRunCommand,
  type SmartTeamRunContext,
  type SmartTeamRunEvidence,
} from "./smart-team-run";

const definition = (): SmartTeamDefinition => ({
  name: "运行测试团队",
  roles: [
    { key: "owner", kind: "human", name: "验收", memberIds: ["u1", "u2"] },
    { key: "build", kind: "agent", name: "开发", memberIds: ["e1", "e2"] },
  ],
  steps: [
    { key: "scope", name: "澄清", kind: "human", roleKey: "owner", dependsOn: [], inputs: [], outputs: ["brief"] },
    { key: "left", name: "左支", kind: "agent", roleKey: "build", dependsOn: ["scope"], inputs: ["brief"], outputs: ["retry", "monitor"] },
    { key: "right", name: "右支", kind: "agent", roleKey: "build", dependsOn: ["scope"], inputs: ["brief"], outputs: ["fallback"] },
    { key: "test", name: "测试", kind: "platform", dependsOn: ["left", "right"], inputs: ["retry", "monitor", "fallback"], outputs: ["report"] },
    { key: "review", name: "方案门禁", kind: "gate", roleKey: "owner", dependsOn: ["test"], inputs: ["report"], outputs: ["signed"] },
    { key: "accept", name: "验收", kind: "gate", roleKey: "owner", finalAcceptance: true, dependsOn: ["review"], inputs: ["signed", "monitor"], outputs: [] },
    { key: "handoff", name: "交接", kind: "handoff", dependsOn: ["accept"], inputs: [], outputs: [] },
  ],
});
const now = "2026-11-18T09:00:00.000Z";
const live = { eligibleHumanIds: new Set(["u1", "u2", "unbound"]), readyExecutorIds: new Set(["e1", "e2", "unbound"]), readyPlatformStepKeys: new Set(["test", "test-integration"]) };
const actor = (kind: SmartTeamRunContext["actor"]["kind"], id: string, ctx: Partial<SmartTeamRunContext> = {}): SmartTeamRunContext => ({
  now, ...live, actor: { kind, id }, canOperate: false, ...ctx,
});
const reviewer = actor("human", "u1");
const manager = actor("human", "manager", { canOperate: true });
const agent = actor("executor", "e1");
const platform = actor("platform", "platform");
const evidence = (...keys: string[]): SmartTeamRunEvidence[] => keys.map((key) => ({ key, artifactId: `${key}-artifact`, version: "v1", environment: "test" }));
const node = (run: SmartTeamRun, key: string) => run.steps.find((step) => step.key === key)!;
const token = (run: SmartTeamRun, stepKey: string) => ({ stepKey, round: node(run, stepKey).round, attempt: node(run, stepKey).attempt });
function apply(run: SmartTeamRun, command: SmartTeamRunCommand, ctx: SmartTeamRunContext) {
  const result = applySmartTeamRunCommand(run, command, ctx);
  expect(result).toMatchObject({ ok: true, duplicate: false });
  return result.run;
}
const start = (run: SmartTeamRun, stepKey: string, ctx = agent) => apply(run, {
  type: "start_step", commandId: `start-${stepKey}-${run.revision}`, expectedRevision: run.revision, ...token(run, stepKey),
}, ctx);
const complete = (run: SmartTeamRun, stepKey: string, keys: string[], ctx = agent) => apply(run, {
  type: "complete_step", commandId: `complete-${stepKey}-${run.revision}`, ...token(run, stepKey), outputs: evidence(...keys),
}, ctx);
const fail = (run: SmartTeamRun, stepKey: string, ctx = agent) => apply(run, {
  type: "fail_step", commandId: `fail-${stepKey}-${run.revision}`, ...token(run, stepKey), reason: "测试依赖不可用",
}, ctx);
const approve = (run: SmartTeamRun, stepKey: string, keys: string[] = [], ctx = reviewer) => apply(run, {
  type: "decide_gate", commandId: `approve-${stepKey}-${run.revision}`, expectedRevision: run.revision, ...token(run, stepKey),
  decision: "approve", reviewedEvidence: node(run, stepKey).attempts.at(-1)!.inputs, outputs: evidence(...keys),
}, ctx);
const atBranches = () => complete(start(createSmartTeamRun({ definition: definition(), version: 7 }), "scope", reviewer), "scope", ["brief"], reviewer);
function atReview(): SmartTeamRun {
  let run = atBranches();
  run = complete(start(run, "left"), "left", ["retry", "monitor"]);
  run = complete(start(run, "right"), "right", ["fallback"]);
  return complete(start(run, "test", platform), "test", ["report"], platform);
}

describe("智能团队纯运行状态机", () => {
  it("绑定派发时的定义和版本，JSON 往返不丢状态；实际执行器不由状态机启动", () => {
    const source = definition();
    const run = createSmartTeamRun({ version: 7, definition: source });
    source.roles[0]!.memberIds.push("unbound");
    source.steps[0]!.outputs.length = 0;
    expect(run.definition.roles[0]?.memberIds).toEqual(["u1", "u2"]);
    expect(run.definition.steps[0]?.outputs).toEqual(["brief"]);
    expect(run.version).toBe(7);
    expect(JSON.parse(JSON.stringify(run))).toEqual(run);
    expect(node(run, "scope").status).toBe("queued");
    expect(node(run, "left").status).toBe("pending");
  });

  it("两分支都成功且确实提交三项证据才放行一次；两个回调不共用 run CAS", () => {
    const left = start(atBranches(), "left");
    const both = start(left, "right", actor("executor", "e2"));
    expect(node(both, "left").status).toBe("running");
    expect(node(both, "right").status).toBe("running");
    const partial = { type: "complete_step" as const, commandId: "left-cb", ...token(both, "left"), outputs: evidence("retry") };
    expect(applySmartTeamRunCommand(both, partial, agent)).toMatchObject({ ok: false, code: "evidence_mismatch", run: both });
    expect(applySmartTeamRunCommand(both, { ...partial, outputs: evidence("retry", "monitor", "monitor") }, agent)).toMatchObject({ ok: false, code: "evidence_mismatch" });
    const leftDone = apply(both, { ...partial, outputs: evidence("retry", "monitor") }, agent);
    expect(node(leftDone, "test").status).toBe("pending");
    expect(applySmartTeamRunCommand(leftDone, { type: "start_step", commandId: "before-join", expectedRevision: leftDone.revision, ...token(leftDone, "test") }, platform)).toMatchObject({ ok: false, code: "invalid_transition" });
    const rightCallback = { type: "complete_step" as const, commandId: "right-cb", ...token(both, "right"), outputs: evidence("fallback") };
    const ready = apply(leftDone, rightCallback, actor("executor", "e2"));
    expect(node(ready, "test").status).toBe("queued");
    expect(ready.events.filter((event) => event.type === "step_queued" && event.stepKey === "test")).toHaveLength(1);
    expect(applySmartTeamRunCommand(ready, rightCallback, actor("executor", "e2"))).toEqual({ ok: true, duplicate: true, run: ready });
    expect(applySmartTeamRunCommand(ready, { ...rightCallback, commandId: "same-attempt-other-receipt" }, actor("executor", "e2"))).toEqual({ ok: true, duplicate: true, run: ready });
    expect(applySmartTeamRunCommand(ready, { ...rightCallback, outputs: [{ ...evidence("fallback")[0]!, version: "v2" }] }, actor("executor", "e2"))).toMatchObject({ ok: false, code: "command_conflict" });
    expect(applySmartTeamRunCommand(both, rightCallback, agent)).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("失败时汇合不放行；仅有权限的操作者可重试，旧尝试回调不改变新尝试", () => {
    let run = complete(start(atBranches(), "right"), "right", ["fallback"]);
    run = start(run, "left");
    const old = token(run, "left");
    run = fail(run, "left");
    expect(inspectSmartTeamRun(run, live)).toMatchObject({ status: "blocked" });
    expect(node(run, "test").status).toBe("pending");
    const retry = { type: "retry_step" as const, commandId: "retry", expectedRevision: run.revision, ...old };
    expect(applySmartTeamRunCommand(run, retry, reviewer)).toMatchObject({ ok: false, code: "forbidden" });
    run = start(apply(run, retry, manager), "left");
    expect(node(run, "left").attempt).toBe(old.attempt + 1);
    expect(applySmartTeamRunCommand(run, { type: "complete_step", commandId: "late-attempt", ...old, outputs: evidence("retry", "monitor") }, agent)).toMatchObject({ ok: false, code: "stale_attempt" });
    expect(node(run, "left").attempts[0]).toMatchObject({ status: "failed", reason: "测试依赖不可用" });
    expect(node(complete(run, "left", ["retry", "monitor"]), "test").status).toBe("queued");
  });

  it("人工门禁需要当前有效绑定、同版证据和修订号；人审不可由执行器完成", () => {
    const run = atReview();
    const inputs = node(run, "review").attempts.at(-1)!.inputs;
    const command = { type: "decide_gate" as const, commandId: "decision", expectedRevision: run.revision, ...token(run, "review"),
      decision: "approve" as const, reviewedEvidence: inputs, outputs: evidence("signed") };
    expect(inspectSmartTeamRun(run, live)).toMatchObject({ status: "awaiting_gate" });
    expect(inspectSmartTeamRun(run, { ...live, eligibleHumanIds: new Set(["unbound"]) })).toMatchObject({ status: "blocked" });
    expect(applySmartTeamRunCommand(run, command, actor("human", "unbound"))).toMatchObject({ ok: false, code: "forbidden" });
    expect(applySmartTeamRunCommand(run, command, actor("human", "u1", { eligibleHumanIds: new Set(["u2"]) }))).toMatchObject({ ok: false, code: "forbidden" });
    expect(applySmartTeamRunCommand(run, command, actor("executor", "u1"))).toMatchObject({ ok: false, code: "forbidden" });
    expect(applySmartTeamRunCommand(run, { ...command, expectedRevision: run.revision - 1 }, reviewer)).toMatchObject({ ok: false, code: "stale_revision" });
    expect(applySmartTeamRunCommand(run, { ...command, reviewedEvidence: [{ ...inputs[0]!, version: "old" }] }, reviewer)).toMatchObject({ ok: false, code: "evidence_mismatch" });
    const accepted = apply(run, command, reviewer);
    expect(applySmartTeamRunCommand(accepted, { ...command, commandId: "other-human", expectedRevision: accepted.revision }, actor("human", "u2"))).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(inspectSmartTeamRun(accepted, live)).toMatchObject({ status: "awaiting_acceptance" });
  });

  it("暂停先拒绝新领取，实际停机确认后才显示已暂停，保留完成的节点", () => {
    const run = start(atBranches(), "left");
    const paused = apply(run, { type: "pause", commandId: "pause", expectedRevision: run.revision }, manager);
    expect(inspectSmartTeamRun(paused, live)).toMatchObject({ status: "pausing" });
    expect(applySmartTeamRunCommand(paused, { type: "start_step", commandId: "blocked-claim", expectedRevision: paused.revision, ...token(paused, "right") }, agent)).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(applySmartTeamRunCommand(paused, { type: "resume", commandId: "early-resume", expectedRevision: paused.revision }, manager)).toMatchObject({ ok: false, code: "invalid_transition" });
    const stopped = apply(paused, { type: "acknowledge_pause", commandId: "executor-stopped", ...token(paused, "left") }, agent);
    expect(inspectSmartTeamRun(stopped, live)).toMatchObject({ status: "paused" });
    const resumed = apply(stopped, { type: "resume", commandId: "resume", expectedRevision: stopped.revision }, manager);
    expect(node(resumed, "scope").status).toBe("succeeded");
    expect(node(resumed, "left")).toMatchObject({ status: "queued", attempt: node(run, "left").attempt + 1 });
    expect(node(resumed, "left").attempts.at(-1)).toMatchObject({ status: "stopped" });
    expect(node(resumed, "right").status).toBe("queued");
  });

  it("运行中允许收齐同次真实完成回调，自然收敛到已暂停，不自动通过门禁", () => {
    let run = start(atBranches(), "left");
    run = start(run, "right");
    run = apply(run, { type: "pause", commandId: "pause-two", expectedRevision: run.revision }, manager);
    run = complete(run, "left", ["retry", "monitor"]);
    expect(run.phase).toBe("pausing");
    run = complete(run, "right", ["fallback"]);
    expect(run.phase).toBe("paused");
    expect(node(run, "test").status).toBe("pending");
    run = apply(run, { type: "resume", commandId: "resume-two", expectedRevision: run.revision }, manager);
    expect(node(run, "test").status).toBe("queued");
  });

  it("退回要求关联上游和理由；目标及后继证据失效，平行已成功分支和历史保留", () => {
    const first = approve(atReview(), "review", ["signed"]);
    const command = { type: "decide_gate" as const, commandId: "return", expectedRevision: first.revision, ...token(first, "accept"),
      decision: "return" as const, reviewedEvidence: node(first, "accept").attempts.at(-1)!.inputs, returnTo: "left", reason: "需补监控证据" };
    expect(applySmartTeamRunCommand(first, { ...command, reason: " " }, reviewer)).toMatchObject({ ok: false, code: "invalid_reason" });
    expect(applySmartTeamRunCommand(first, { ...command, returnTo: "handoff" }, reviewer)).toMatchObject({ ok: false, code: "invalid_return_target" });
    let run = apply(first, command, reviewer);
    expect(inspectSmartTeamRun(run, live)).toMatchObject({ status: "rework" });
    expect(node(run, "left")).toMatchObject({ status: "queued", round: 2 });
    expect(node(run, "right")).toEqual(node(first, "right"));
    expect(node(run, "scope")).toEqual(node(first, "scope"));
    expect(node(run, "review")).toMatchObject({ status: "pending", round: 2 });
    expect(node(run, "review").attempts[0]).toMatchObject({ status: "succeeded", invalidatedByRound: 2 });
    expect(node(run, "review").attempts[0]?.outputs[0]).toMatchObject({ key: "signed" });
    expect(node(run, "accept").attempts[0]).toMatchObject({ status: "returned", invalidatedByRound: 2 });
    expect(applySmartTeamRunCommand(run, { type: "complete_step", commandId: "late-round", ...token(first, "left"), outputs: evidence("retry", "monitor") }, agent)).toMatchObject({ ok: false, code: "stale_attempt" });
    run = complete(start(run, "left"), "left", ["retry", "monitor"]);
    run = complete(start(run, "test", platform), "test", ["report"], platform);
    const newReview = node(run, "review").attempts.at(-1)!;
    expect(newReview.inputs[0]?.producerRound).toBe(2);
    expect(newReview.inputs[0]?.producerAttempt).not.toBe(node(first, "review").attempts[0]?.inputs[0]?.producerAttempt);
    expect(applySmartTeamRunCommand(run, { type: "decide_gate", commandId: "old-input", expectedRevision: run.revision, ...token(run, "review"),
      decision: "approve", reviewedEvidence: node(first, "review").attempts[0]!.inputs, outputs: evidence("signed") }, reviewer)).toMatchObject({ ok: false, code: "evidence_mismatch" });
  });

  it("合格人工接管允许失败节点恢复，但不可以接管后跳过人工门禁绑定", () => {
    let run = fail(start(atBranches(), "left"), "left");
    const command = { type: "reassign_step" as const, commandId: "takeover", expectedRevision: run.revision, ...token(run, "left"),
      assigneeId: "unbound", reason: "由项目成员接管" };
    expect(applySmartTeamRunCommand(run, { ...command, assigneeId: "outside" }, manager)).toMatchObject({ ok: false, code: "forbidden" });
    run = apply(run, command, manager);
    expect(run.events.at(-1)).toMatchObject({ type: "step_reassigned", actorId: "manager", reason: "由项目成员接管" });
    expect(applySmartTeamRunCommand(run, { type: "start_step", commandId: "old-agent", expectedRevision: run.revision, ...token(run, "left") }, agent)).toMatchObject({ ok: false, code: "forbidden" });
    run = complete(start(run, "left", actor("human", "unbound")), "left", ["retry", "monitor"], actor("human", "unbound"));
    expect(node(run, "left").attempts.at(-1)).toMatchObject({ actorId: "unbound" });
  });

  it("最终验收只记录交接，无执行者、无部署命令，也不影响历史修订", () => {
    const pending = approve(atReview(), "review", ["signed"]);
    const run = approve(pending, "accept");
    expect(inspectSmartTeamRun(run, live)).toMatchObject({ status: "accepted" });
    expect(run.events.filter((event) => event.type === "handoff_recorded")).toEqual([expect.objectContaining({ stepKey: "handoff" })]);
    expect(node(run, "handoff")).toMatchObject({ status: "recorded", attempts: [] });
    expect(node(pending, "handoff").status).toBe("pending");
    const roundTrip = JSON.parse(JSON.stringify(run)) as SmartTeamRun;
    expect(inspectSmartTeamRun(roundTrip, live)).toEqual(inspectSmartTeamRun(run, live));
  });

  it("平台工序缺少服务端 handler 配置时不显示为可领取；命令失败不能伪造通过", () => {
    let run = atBranches();
    run = complete(start(run, "left"), "left", ["retry", "monitor"]);
    run = complete(start(run, "right"), "right", ["fallback"]);
    const noPlatform = { ...live, readyPlatformStepKeys: new Set<string>() };
    expect(inspectSmartTeamRun(run, noPlatform)).toMatchObject({ status: "blocked", queuedStepKeys: [], blockers: [{ stepKey: "test", code: "executor_not_configured" }] });
    expect(applySmartTeamRunCommand(run, { type: "start_step", commandId: "without-handler", expectedRevision: run.revision, ...token(run, "test") },
      { ...platform, ...noPlatform })).toMatchObject({ ok: false, code: "executor_not_configured" });
    expect(inspectSmartTeamRun(run, live)).toMatchObject({ queuedStepKeys: ["test"] });
  });

  it("失败节点可显式要求上游返工，保留同批未受影响的并行产物", () => {
    let run = atBranches();
    run = complete(start(run, "left"), "left", ["retry", "monitor"]);
    run = complete(start(run, "right"), "right", ["fallback"]);
    run = fail(start(run, "test", platform), "test", platform);
    const request = { type: "return_failed_step" as const, commandId: "integration-return", expectedRevision: run.revision, ...token(run, "test"),
      returnTo: "right", reason: "降级分支需要重做" };
    expect(applySmartTeamRunCommand(run, request, reviewer)).toMatchObject({ ok: false, code: "forbidden" });
    const next = apply(run, request, manager);
    expect(node(next, "right")).toMatchObject({ status: "queued", round: 2 });
    expect(node(next, "left")).toEqual(node(run, "left"));
    expect(node(next, "test").attempts[0]).toMatchObject({ status: "failed", invalidatedByRound: 2 });
    expect(next.events).toContainEqual(expect.objectContaining({ type: "rework_requested", reason: "降级分支需要重做", returnTo: "right", actorId: "manager" }));
  });

  it("发布版本刚创建时绑定对象已冻结，不能被调用方修改", () => {
    const run = createSmartTeamRun({ definition: definition(), version: 7 });
    expect(Object.isFrozen(run.definition)).toBe(true);
    expect(Object.isFrozen(run.definition.roles[0]?.memberIds)).toBe(true);
    expect(Object.isFrozen(run.definition.steps[0]?.outputs)).toBe(true);
  });

  it("使用研发模板时，两个独立开发节点都可领取，三产物全部进入隔离测试集成", () => {
    const template = createSmartTeamTemplateDraft("saas")!;
    for (const role of template.roles) role.memberIds = role.kind === "human" ? ["u1"] : ["e1", "e2"];
    let run = createSmartTeamRun({ definition: template, version: 1 });
    run = complete(start(run, "clarify", reviewer), "clarify", ["requirements"], reviewer);
    run = complete(start(run, "prd"), "prd", ["prd", "acceptance-checklist"]);
    run = approve(run, "approve-prd", ["approved-prd"]);
    run = complete(start(run, "design"), "design", ["technical-design", "rollback-plan"]);
    run = approve(run, "approve-design", ["approved-design"]);
    expect(node(run, "dev-c1").status).toBe("queued");
    expect(node(run, "dev-c2").status).toBe("queued");
    run = complete(start(run, "dev-c1"), "dev-c1", ["retry-change", "monitoring-evidence"]);
    expect(node(run, "test-integration").status).toBe("pending");
    run = complete(start(run, "dev-c2", actor("executor", "e2")), "dev-c2", ["fallback-change"], actor("executor", "e2"));
    run = start(run, "test-integration", platform);
    expect(node(run, "test-integration").attempts[0]?.inputs.map((v) => v.key)).toEqual(["retry-change", "monitoring-evidence", "fallback-change"]);
    expect(node(run, "automated-test").status).toBe("pending");
  });
});
