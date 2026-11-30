/**
 * 构造智能团队写回会话的结果消息。
 *
 * 原则：只写模型真实输出。绝不按固定角色名生成模板空话——
 * 那种「XX：本轮职责内内容已提交，等待负责人汇总」是假数据。
 */
export function buildSmartTeamResultMessages(input: {
  succeeded: boolean;
  /** 模型真实输出文本（来自 Worker 执行报告）。 */
  output: string;
}): string[] {
  const output = input.output.trim();
  if (!input.succeeded) {
    return [output
      ? `智能团队本轮执行失败，任务保持进行中。\n\n失败前回传：\n${output}`
      : "智能团队本轮执行失败，任务保持进行中；请查看网关回传原因后重新派发。"];
  }
  if (!output) {
    // 明确说明缺失，不编造内容。
    return ["智能团队已完成本轮执行，但未回传可读结果。请检查 Worker 执行报告或在任务中重新派发。"];
  }
  return [output];
}

/** 多轮执行的一轮产出（来自 Worker 分轮报告）。 */
export interface MultiTurnReportItem {
  id: string;
  kind: "lead_plan" | "role" | "lead_summary";
  success: boolean;
  output: string;
  roleKey?: string;
  roleName?: string;
  speaker: { kind: "smart_team" | "smart_team_lead" | "smart_team_role"; name?: string };
  failureReason?: string;
}

/** 待写回会话的一条消息及其发言人。 */
export interface ResultMessage {
  body: string;
  speaker: MultiTurnReportItem["speaker"];
}

/**
 * 把多轮报告拆成多条消息，每条带自己的发言人。
 *
 * 这是「负责人说的显示负责人、员工说的显示员工」的落地点：
 * 不再把所有内容合并成一条「智能团队」消息。
 */
export function buildMultiTurnResultMessages(input: {
  succeeded: boolean;
  turns: readonly MultiTurnReportItem[];
}): ResultMessage[] {
  const messages: ResultMessage[] = [];
  for (const turn of input.turns) {
    const output = turn.output.trim();
    if (turn.success && !output) continue;
    if (!turn.success) {
      const reason = turn.failureReason?.trim() || "未产出内容";
      messages.push({
        body: `本轮未能完成：${reason}`,
        speaker: turn.speaker,
      });
      continue;
    }
    messages.push({ body: output, speaker: turn.speaker });
  }
  if (messages.length === 0) {
    messages.push({ body: buildSmartTeamResultMessages({ succeeded: input.succeeded, output: "" })[0]!, speaker: { kind: "smart_team" } });
  }
  return messages;
}
