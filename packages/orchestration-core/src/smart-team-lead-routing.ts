/**
 * 团队负责人（主会话）的路由决策合同。
 *
 * 负责人承接会话里不属于任何角色的通用问题，并在涉及多角色时
 * 做一次路由判断：自己答、交给某个角色、还是并行交给多个角色。
 */

export interface SmartTeamLeadRoleOption {
  key: string;
  name: string;
  /** 该角色的职责说明，供负责人判断由谁承接。 */
  description?: string;
}

export type SmartTeamLeadRoute =
  | { kind: "lead" }
  | { kind: "roles"; roleKeys: string[] };

export interface SmartTeamLeadRoutingInput {
  message: string;
  roles: readonly SmartTeamLeadRoleOption[];
  /** 用户在会话里点名（@）的角色 key；为空表示没有点名。 */
  mentionedRoleKeys?: readonly string[];
}

/**
 * 归一化负责人给出的路由结果。
 *
 * 规则：
 * - 没有可用角色时一律由负责人自己答；
 * - 被 @ 的角色优先，且 @ 即指定主导角色；
 * - 路由到未知角色视为无效，回退给负责人；
 * - 角色列表去重并保持顺序。
 */
export function normalizeLeadRoute(
  route: SmartTeamLeadRoute | null | undefined,
  roles: readonly SmartTeamLeadRoleOption[],
  mentionedRoleKeys: readonly string[] = [],
): SmartTeamLeadRoute {
  const known = new Set(roles.map((role) => role.key));
  const mentioned = mentionedRoleKeys.filter((key) => known.has(key));
  if (mentioned.length > 0) return { kind: "roles", roleKeys: [...new Set(mentioned)] };
  if (!route || route.kind === "lead") return { kind: "lead" };
  const roleKeys = [...new Set(route.roleKeys.filter((key) => known.has(key)))];
  return roleKeys.length > 0 ? { kind: "roles", roleKeys } : { kind: "lead" };
}

/** 解析负责人输出的 JSON；解析失败回退为负责人自己答。 */
export function parseLeadRoute(raw: string): SmartTeamLeadRoute | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object") return null;
    const record = value as { kind?: unknown; roleKeys?: unknown };
    if (record.kind === "lead") return { kind: "lead" };
    if (record.kind === "roles" && Array.isArray(record.roleKeys)) {
      const roleKeys = record.roleKeys.filter((key): key is string => typeof key === "string" && key.trim().length > 0);
      return roleKeys.length > 0 ? { kind: "roles", roleKeys: roleKeys.map((key) => key.trim()) } : null;
    }
    return null;
  } catch {
    return null;
  }
}
