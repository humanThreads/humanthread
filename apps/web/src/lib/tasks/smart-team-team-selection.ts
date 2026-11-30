/**
 * 决定一轮执行由哪些团队参与。
 *
 * 规则（按用户确认的多团队协作语义）：
 * 1. 会话里 @ 了团队 → 用 @ 的团队，支持多个团队同时参与；
 * 2. 没 @ 团队 → 回退到项目已授权的团队；
 * 3. @ 了但未授权的团队不采用，避免越权执行；
 * 4. 最终按 @ 顺序去重，保证可预期。
 */
export function selectExecutingTeams(input: {
  grantedTeamIds: readonly string[];
  mentionedTeamIds: readonly string[];
}): string[] {
  const granted = new Set(input.grantedTeamIds);
  if (granted.size === 0) return [];
  const mentioned = [...new Set(input.mentionedTeamIds)].filter((id) => granted.has(id));
  if (mentioned.length > 0) return mentioned;
  // 没点名时按授权顺序取第一个，保持原有单团队行为。
  return [input.grantedTeamIds[0]!];
}
