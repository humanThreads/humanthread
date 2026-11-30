/**
 * 智能团队多轮执行的阶段协议。
 *
 * 负责人先输出一份结构化计划（哪些角色做什么），
 * 系统据此逐角色驱动一轮执行，最后由负责人汇总。
 */

/** 单次执行最多驱动多少个角色轮，防止计划失控。 */
export const MAX_PLAN_STEPS = 8;

export interface ExecutionPlanRole {
  key: string;
  name: string;
}

export interface ExecutionPlanStep {
  roleKey: string;
  roleName: string;
  /** 该角色这一轮要做的具体事情。 */
  task: string;
}

export interface ExecutionPlan {
  steps: ExecutionPlanStep[];
}

/**
 * 解析负责人给出的计划。
 *
 * 容错优先：坏输入返回空计划（调用方回退单轮整合），绝不抛错。
 */
export function parseExecutionPlan(raw: string, roles: readonly ExecutionPlanRole[]): ExecutionPlan {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { steps: [] };
  }
  if (!value || typeof value !== "object") return { steps: [] };
  const list = (value as { steps?: unknown }).steps;
  if (!Array.isArray(list)) return { steps: [] };
  const byKey = new Map(roles.map((role) => [role.key, role]));
  const seen = new Set<string>();
  const steps: ExecutionPlanStep[] = [];
  for (const item of list) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    if (!item || typeof item !== "object") continue;
    const entry = item as { roleKey?: unknown; task?: unknown };
    if (typeof entry.roleKey !== "string" || typeof entry.task !== "string") continue;
    const role = byKey.get(entry.roleKey.trim());
    if (!role) continue;
    const task = entry.task.trim();
    if (!task) continue;
    // 同一角色只执行一轮：重复出现合并，保留第一条任务描述。
    if (seen.has(role.key)) continue;
    seen.add(role.key);
    steps.push({ roleKey: role.key, roleName: role.name, task });
  }
  return { steps };
}

/** 负责人规划失败时的兜底提示，用于回退单轮整合。 */
export function isPlanUsable(plan: ExecutionPlan): boolean {
  return plan.steps.length > 0;
}

/**
 * 负责人规划轮的提示词。
 *
 * 要求只输出紧凑 JSON；计划解析失败会回退单轮整合，因此这里不做过度约束。
 */
export function buildPlanningPrompt(input: {
  objective: string;
  roles: readonly ExecutionPlanRole[];
  /** 用户在会话里点名指定的角色：已点名时跳过规划，但保留接口一致性。 */
  mentionedRoleKeys?: readonly string[];
}): { system: string; user: string } {
  const roleLines = input.roles.map((role) => `- ${role.key}：${role.name}`);
  return {
    system: [
      "你是智能团队的负责人，负责把用户需求拆解成各角色的具体任务。",
      "只输出一个 JSON 对象，不要输出任何解释或 Markdown 代码块。",
      `输出格式：{"steps":[{"roleKey":"角色key","task":"该角色这一轮要做的具体事情"}]}`,
      `- 最多 ${MAX_PLAN_STEPS} 个角色，只安排真正需要的角色`,
      "- roleKey 必须来自下面的角色清单",
      "- 每个 task 要具体可执行，不要写「按要求完成」这类空话",
      "- 如果这个需求只需要你自己回答，输出 {\"steps\":[]}",
    ].join("\n"),
    user: [
      `## 团队角色\n${roleLines.length > 0 ? roleLines.join("\n") : "（无）"}`,
      `## 用户需求\n${input.objective}`,
    ].join("\n\n"),
  };
}
