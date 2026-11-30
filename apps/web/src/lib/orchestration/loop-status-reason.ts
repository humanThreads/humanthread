export function loopStatusReasonLabel(statusReason: string | null | undefined): string | null {
  if (!statusReason) return null;
  if (statusReason === "runtime_safety_expired") return "运行安全审批已过期";
  if (statusReason === "runtime_safety_rejected") return "运行安全审批被拒绝";
  if (statusReason === "task_branch_missing") return "任务分支尚未创建，请先运行任务开发 Loop";
  if (statusReason === "task_branch_head_missing") return "任务分支还没有推送提交，完成任务开发 Loop 后再发布";
  if (statusReason === "intervention_terminated") return "人工介入已终止该运行";
  if (statusReason === "subloop_attempt_limit_exceeded") return "执行次数超限，已自动创建修复子任务";
  if (statusReason === "max_repeat_count_exhausted") return "未检测到有效进展，优化循环已停止并创建修复子任务";
  if (statusReason === "max_transitions_exhausted") return "流程转换预算耗尽，已创建修复子任务";
  if (statusReason === "edge_max_traversals_exhausted") return "回边次数超限，已创建修复子任务";
  if (statusReason === "plugin_scan_pending") return "插件安全扫描尚未通过，完成后会自动重新调度";
  if (statusReason === "intervention:routed_upstream") return "人工介入已回退到上游节点";
  if (statusReason.startsWith("intervention:")) return interventionReasonLabel(statusReason);
  return "运行失败（平台未提供更多原因）";
}

/**
 * A Run waiting on a human is not a failed Run. The platform persists the
 * decision code inside `statusReason`, so the label must name the cause instead
 * of falling through to the generic "platform gave no reason" text.
 */
function interventionReasonLabel(statusReason: string): string {
  const code = statusReason.slice("intervention:".length).trim();
  if (code === "stage_artifact_ambiguous") return "阶段文件路径解析失败，需维护人员修复后从当前节点继续，无需重新确认";
  if (code === "manual_request") return "等待人工介入：Agent 已提交需要人决策的问题";
  if (code === "provider_error") return "等待人工介入：模型服务调用失败，重试预算已用尽";
  if (code === "retry_budget_exhausted") return "等待人工介入：自动重试预算已用尽";
  if (code === "requirement_unclear") return "等待人工介入：阶段需求不明确，需要人确认";
  if (code === "dependency_unavailable") return "等待人工介入：依赖资源不可用，需要人补齐";
  if (code === "permission_or_policy") return "等待人工介入：权限或策略阻止了执行";
  if (code === "non_repeatable_effect") return "等待人工介入：已产生不可重复的副作用，需要人裁决";
  if (code === "unrecognized_failure") return "等待人工介入：执行失败原因未知，需要人裁决";
  if (code.length > 0) return `等待人工介入：${code}`;
  return "等待人工介入";
}

export function loopFailureReasonLabel(statusReason: string | null | undefined): string {
  return loopStatusReasonLabel(statusReason) ?? "运行未能完成";
}
