import { describe, expect, it } from "vitest";
import { loopFailureReasonLabel, loopStatusReasonLabel } from "./loop-status-reason";

describe("Loop status reason labels", () => {
  it("translates runtime safety expiry into an actionable user-facing reason", () => {
    expect(loopStatusReasonLabel("runtime_safety_expired")).toBe("运行安全审批已过期");
  });

  it("uses a safe generic label for an unknown persisted failure reason", () => {
    expect(loopFailureReasonLabel("stage_failed")).toBe("运行失败（平台未提供更多原因）");
  });

  it("explains a run that is parked on a human intervention instead of calling it a failure", () => {
    expect(loopStatusReasonLabel("intervention:manual_request")).toBe("等待人工介入：Agent 已提交需要人决策的问题");
    expect(loopStatusReasonLabel("intervention:provider_error")).toBe("等待人工介入：模型服务调用失败，重试预算已用尽");
    expect(loopStatusReasonLabel("intervention:retry_budget_exhausted")).toBe("等待人工介入：自动重试预算已用尽");
    expect(loopStatusReasonLabel("intervention:some_new_code")).toBe("等待人工介入：some_new_code");
  });

  it("labels branch preparation failures with actionable guidance", () => {
    expect(loopStatusReasonLabel("task_branch_missing")).toBe("任务分支尚未创建，请先运行任务开发 Loop");
    expect(loopStatusReasonLabel("task_branch_head_missing")).toBe("任务分支还没有推送提交，完成任务开发 Loop 后再发布");
  });

  it("explains that a plugin cannot run until its security scan passes", () => {
    expect(loopStatusReasonLabel("plugin_scan_pending"))
      .toBe("插件安全扫描尚未通过，完成后会自动重新调度");
  });

  it("explains automatic repair tasks created after a Loop budget exhaustion", () => {
    expect(loopStatusReasonLabel("subloop_attempt_limit_exceeded"))
      .toBe("执行次数超限，已自动创建修复子任务");
    expect(loopStatusReasonLabel("max_repeat_count_exhausted"))
      .toBe("未检测到有效进展，优化循环已停止并创建修复子任务");
    expect(loopStatusReasonLabel("max_transitions_exhausted"))
      .toBe("流程转换预算耗尽，已创建修复子任务");
    expect(loopStatusReasonLabel("edge_max_traversals_exhausted"))
      .toBe("回边次数超限，已创建修复子任务");
  });
});
