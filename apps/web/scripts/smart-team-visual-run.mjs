import { applySmartTeamRunCommand, createSmartTeamRun, createSmartTeamTemplateDraft, inspectSmartTeamRun } from "@humanthread/orchestration-core";

/** Synthetic, fixed snapshot for same-data screenshots only; never registered as a real runtime. */
export function buildSmartTeamVisualRun(mode = "acceptance") {
  const definition = createSmartTeamTemplateDraft("saas");
  const bindings = { product: [2], architect: [3], developer: [4, 5], tester: [6], reviewer: [7], owner: [1] };
  const fixtureId = (counter) => String(counter).repeat(32);
  for (const role of definition.roles) role.memberIds = bindings[role.key].map(fixtureId);
  const live = { eligibleHumanIds: new Set([fixtureId(1)]), readyExecutorIds: new Set([2, 3, 4, 5, 6, 7].map(fixtureId)), readyPlatformStepKeys: new Set(["test-integration"]) };
  const scenario = { acceptance: ["JT100231", "支付失败率治理", "f", 3], approval: ["JT100232", "登录重构", "e", 2],
    parallel: ["JT100233", "退款流程优化", "d", 1], testing: ["JT100234", "报表导出优化", "c", 1],
    blocked: ["JT100235", "优惠券对账", "b", 2], accepted: ["JT100236", "优惠券核销对账", "9", 0] }[mode];
  if (!scenario) throw new Error(`Unknown visual scenario ${mode}`);
  const [shortId, title, key, priority] = scenario;
  const task = { id: `fixture-${shortId}`, shortId, title, createdAt: "2026-11-17T01:00:00Z", dueAt: "2026-11-20T15:59:59Z", priority, budgetCents: 68000 };
  let state = createSmartTeamRun({ version: 3, definition, now: task.createdAt });
  const artifact = (key) => ({ key, artifactId: `fixture-${key}`, version: key === "prd" ? "v3" : "a71de40", environment: "隔离测试环境" });
  function command(type, stepKey, actor, now, fields = {}) {
    const step = state.steps.find((item) => item.key === stepKey);
    const result = applySmartTeamRunCommand(state, { type, stepKey, round: step.round, attempt: step.attempt,
      commandId: `fixture-${type}-${step.key}`, expectedRevision: state.revision, ...fields }, { ...live, now, actor, canOperate: true });
    if (!result.ok) throw new Error(`Fixture command failed: ${type} ${stepKey} ${result.code}`);
    state = result.run;
  }
  const human = { kind: "human", id: fixtureId(1) };
  const agent = (n) => ({ kind: "executor", id: fixtureId(n) });
  const begin = (k, x, t) => command("start_step", k, x, t);
  const outputs = (k) => definition.steps.find((s) => s.key === k).outputs.map(artifact);
  const done = (k, x, t) => command("complete_step", k, x, t, { outputs: outputs(k) });
  const approve = (k, t) => command("decide_gate", k, human, t, { decision: "approve", outputs: outputs(k), reviewedEvidence: state.steps.find((s) => s.key === k).attempts.at(-1).inputs });
  begin("clarify", human, "2026-11-17T01:10:00Z"); done("clarify", human, "2026-11-17T02:20:00Z");
  begin("prd", agent(2), "2026-11-17T02:20:00Z"); done("prd", agent(2), "2026-11-17T04:05:00Z"); approve("approve-prd", "2026-11-17T04:30:00Z");
  begin("design", agent(3), "2026-11-17T04:45:00Z"); done("design", agent(3), "2026-11-17T08:40:00Z");
  const view = () => ({ state, task, inspection: inspectSmartTeamRun(state, live), now: "2026-11-18T09:00:00Z", assigneeName: "张明", runId: key.repeat(32) });
  if (mode === "approval") return view();
  approve("approve-design", "2026-11-17T09:00:00Z");
  begin("dev-c1", agent(4), "2026-11-17T09:20:00Z"); begin("dev-c2", agent(5), "2026-11-17T09:20:00Z");
  if (mode === "parallel") return view();
  done("dev-c2", agent(5), "2026-11-18T00:45:00Z"); done("dev-c1", agent(4), "2026-11-18T01:10:00Z");
  const platform = { kind: "platform", id: "fixture-platform" };
  begin("test-integration", platform, "2026-11-18T01:10:00Z"); done("test-integration", platform, "2026-11-18T02:10:00Z");
  if (mode === "testing") return view();
  begin("automated-test", agent(6), "2026-11-18T02:10:00Z");
  if (mode === "blocked") {
    command("fail_step", "automated-test", agent(6), "2026-11-18T07:30:00Z", { reason: "测试环境暂不可用" });
    return view();
  }
  done("automated-test", agent(6), "2026-11-18T07:30:00Z");
  begin("independent-review", agent(7), "2026-11-18T07:30:00Z"); done("independent-review", agent(7), "2026-11-18T08:10:00Z");
  if (mode === "accepted") approve("acceptance", "2026-11-18T08:30:00Z");
  return view();
}
