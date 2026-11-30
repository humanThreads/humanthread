/** 负责人路由结果：负责人自己答，或交给指定角色。 */
export type SmartTeamLeadRoute =
  | { kind: "lead" }
  | { kind: "roles"; roleKeys: string[] };

export interface SmartTeamLeadRoleOption {
  key: string;
  name: string;
  description?: string;
}

/**
 * 解析模型输出；只接受紧凑 JSON，坏数据返回 null 由调用方回退。
 *
 * 与 orchestration-core 的 parseLeadRoute 语义一致，网关不引入该包，
 * 因此在这里独立实现并单独测试。
 */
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

/**
 * 团队负责人路由：用一次模型调用判断本轮由谁承接。
 *
 * 这是「主会话」的核心：不属于任何角色的通用问题由负责人自己答，
 * 涉及多角色时输出结构化角色分配。
 */
export interface LeadRouterDeps {
  /** 调用模型并返回纯文本；失败时应抛错或返回 null。 */
  complete(input: { system: string; user: string }): Promise<string | null>;
}

/** 构造路由提示：要求模型只输出紧凑 JSON。 */
export function buildLeadRoutingPrompt(input: {
  message: string;
  roles: readonly SmartTeamLeadRoleOption[];
  mentionedRoleKeys?: readonly string[];
}): { system: string; user: string } {
  const roleLines = input.roles.map((role) => (
    `- ${role.key}：${role.name}${role.description ? `（${role.description}）` : ""}`
  ));
  return {
    system: [
      "你是智能团队的主会话负责人，负责判断用户消息该由谁承接。",
      "只输出一个 JSON 对象，不要输出任何解释、Markdown 或代码块。",
      '输出格式一：{"kind":"lead"} —— 你自己承接（通用问题、说明、决策建议、闲聊）。',
      '输出格式二：{"kind":"roles","roleKeys":["角色key"]} —— 交给指定角色；多角色时按需要并行列出。',
      "判断原则：只有当问题明确属于某个角色的职责范围时才分配角色；否则自己承接。",
    ].join("\n"),
    user: [
      `## 团队角色\n${roleLines.length > 0 ? roleLines.join("\n") : "（暂无角色，一律自己承接）"}`,
      input.mentionedRoleKeys?.length
        ? `## 用户点名\n${input.mentionedRoleKeys.join("、")}`
        : "",
      `## 用户消息\n${input.message}`,
    ].filter(Boolean).join("\n\n"),
  };
}

/**
 * 执行一次路由决策。
 *
 * 任何异常（模型不可用、输出不是合法 JSON）都回退为「负责人自己承接」，
 * 保证会话始终有人回答，不会因为路由失败而沉默。
 */
export async function decideLeadRoute(
  input: {
    message: string;
    roles: readonly SmartTeamLeadRoleOption[];
    mentionedRoleKeys?: readonly string[];
  },
  deps: LeadRouterDeps,
): Promise<SmartTeamLeadRoute> {
  // 没有角色可选时不需要调用模型。
  if (input.roles.length === 0) return { kind: "lead" };
  // 用户点名优先，直接用点名结果，省一次模型调用。
  if (input.mentionedRoleKeys && input.mentionedRoleKeys.length > 0) {
    const known = new Set(input.roles.map((role) => role.key));
    const matched = input.mentionedRoleKeys.filter((key) => known.has(key));
    if (matched.length > 0) return { kind: "roles", roleKeys: [...new Set(matched)] };
  }
  try {
    const prompt = buildLeadRoutingPrompt(input);
    const raw = await deps.complete(prompt);
    const parsed = raw ? parseLeadRoute(raw) : null;
    if (!parsed) return { kind: "lead" };
    const known = new Set(input.roles.map((role) => role.key));
    const roleKeys = parsed.kind === "roles"
      ? [...new Set(parsed.roleKeys.filter((key) => known.has(key)))]
      : [];
    return roleKeys.length > 0 ? { kind: "roles", roleKeys } : { kind: "lead" };
  } catch {
    // 路由失败不能让用户没有回应。
    return { kind: "lead" };
  }
}

/**
 * 通过网关自己的模型中继发起一次路由补全请求。
 *
 * 复用 relay 而不是直连上游：密钥解析、站点选择、审计都留在既有链路里。
 * 任何失败都返回 null，由 decideLeadRoute 回退为负责人承接。
 */
export async function requestLeadRoutingCompletion(input: {
  modelRelay: { handle(request: Request): Promise<Response> } | null;
  model: string;
  prompt: { system: string; user: string };
  fetchImpl: typeof fetch;
  endpoint: string;
  /** 模型密钥：中继强制要求 Bearer，缺少会 401 gateway_model_key_invalid。 */
  apiKey?: string;
  /** 输出上限：规划需要完整 JSON，太小会截断。 */
  maxOutputTokens?: number;
  timeoutMs?: number;
}): Promise<string | null> {
  if (!input.modelRelay) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 30_000);
  try {
    const response = await input.modelRelay.handle(new Request(new URL("/v1/responses", "http://gateway.local"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: input.model,
        input: [
          { role: "system", content: input.prompt.system },
          { role: "user", content: input.prompt.user },
        ],
        // 规划/路由都要求紧凑 JSON；256 token 会把多角色计划截断，
        // 导致 JSON 不完整、解析失败（表现为 steps:0）。
        max_output_tokens: input.maxOutputTokens ?? 1_024,
      }),
      signal: controller.signal,
    }));
    if (!response.ok) {
      // 可观测：非 2xx 时把状态与响应体前缀打出来，便于定位模型中继问题。
      const bodyText = await response.text().catch(() => "");
      console.log(JSON.stringify({ event: "smart_team.relay_non_ok", status: response.status, body: bodyText.slice(0, 300) }));
      return null;
    }
    const payload = await response.json() as { output?: unknown; output_text?: unknown };
    if (typeof payload.output_text === "string") return payload.output_text;
    // Responses API 的 output 是数组，取其中的文本片段。
    if (Array.isArray(payload.output)) {
      const texts: string[] = [];
      for (const item of payload.output) {
        const content = (item as { content?: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") texts.push(text);
        }
      }
      return texts.join("").trim() || null;
    }
    return null;
  } catch (error) {
    console.log(JSON.stringify({ event: "smart_team.relay_error", message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 一轮执行的描述：由网关在派发时生成，Worker 按序驱动。 */
export interface MultiTurnSpec {
  id: string;
  kind: "lead_plan" | "role" | "lead_summary";
  prompt: string;
  roleKey?: string;
  roleName?: string;
}

/** 多轮总轮数上限（规划 + 最多 8 个角色 + 汇总）。 */
const MAX_MULTI_TURN_TOTAL = 10;

/**
 * 由负责人规划结果生成多轮执行计划。
 *
 * 结构固定为：负责人规划轮 → 逐角色轮 → 负责人汇总轮。
 * 没有角色分工时返回空数组（回退单轮整合）。
 */
export function buildMultiTurnTurns(input: {
  objective: string;
  planSteps: ReadonlyArray<{ roleKey: string; roleName: string; task: string }>;
}): MultiTurnSpec[] {
  if (input.planSteps.length === 0) return [];
  const roleSteps = input.planSteps.slice(0, MAX_MULTI_TURN_TOTAL - 2);
  const turns: MultiTurnSpec[] = [];
  turns.push({
    id: "lead_plan",
    kind: "lead_plan",
    prompt: [
      "# 你是智能团队负责人：本轮负责规划",
      "",
      `## 用户需求\n${input.objective}`,
      "",
      "## 已确定的角色分工",
      ...roleSteps.map((step) => `- ${step.roleName}：${step.task}`),
      "",
      "## 要求",
      "- 简述你把这轮工作拆成了哪些角色任务、为什么这样拆。",
      "- 不要输出任何角色内容，后续会由对应角色各自完成。",
    ].join("\n"),
  });
  for (const step of roleSteps) {
    turns.push({
      id: `role:${step.roleKey}`,
      kind: "role",
      roleKey: step.roleKey,
      roleName: step.roleName,
      prompt: [
        `# 本轮你的角色：${step.roleName}`,
        "",
        `## 用户需求\n${input.objective}`,
        `## 你这一轮要完成的事\n${step.task}`,
        "",
        "## 要求",
        `- 只输出你作为「${step.roleName}」这一轮的产出，不要替其他角色发言。`,
        "- 不要写「等待负责人汇总」这类空话，直接给出实质内容。",
        "- 人类成员负责审批与兜底，不要替他们做审批结论。",
      ].join("\n"),
    });
  }
  turns.push({
    id: "lead_summary",
    kind: "lead_summary",
    prompt: [
      "# 你是智能团队负责人：本轮负责汇总",
      "",
      `## 用户需求\n${input.objective}`,
      "",
      "## 要求",
      "- 整合以上各角色产出，给出一份连贯的最终回答。",
      "- 未完成的角色要如实说明，不要假装已完成。",
      "- 人类成员负责审批与兜底，不要替他们做审批结论。",
    ].join("\n"),
  });
  return turns.slice(0, MAX_MULTI_TURN_TOTAL);
}

/** 角色分工计划的提示词；与 orchestration-core 同语义，网关不引该包。 */
export function buildExecutionPlanPrompt(input: {
  objective: string;
  roles: readonly { key: string; name: string }[];
}): { system: string; user: string } {
  return {
    system: [
      "你是智能团队的负责人，负责把用户需求拆解成各角色的具体任务。",
      "只输出一个 JSON 对象，不要输出任何解释或 Markdown 代码块。",
      '输出格式：{"steps":[{"roleKey":"角色key","task":"该角色这一轮要做的具体事情"}]}',
      "- 最多 8 个角色，只安排真正需要的角色",
      "- roleKey 必须来自下面的角色清单",
      "- 每个 task 要具体可执行，不要写「按要求完成」这类空话",
      '- 如果这个需求只需要你自己回答，输出 {"steps":[]}',
    ].join("\n"),
    user: [
      `## 团队角色\n${input.roles.map((role) => `- ${role.key}：${role.name}`).join("\n") || "（无）"}`,
      `## 用户需求\n${input.objective}`,
    ].join("\n\n"),
  };
}

/** 解析负责人计划；坏输入返回空计划，调用方回退单轮。 */
export function parseExecutionPlan(
  raw: string,
  roles: readonly { key: string; name: string }[],
  maxSteps = 8,
): { steps: Array<{ roleKey: string; roleName: string; task: string }> } {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return { steps: [] }; }
  const list = value && typeof value === "object" ? (value as { steps?: unknown }).steps : undefined;
  if (!Array.isArray(list)) return { steps: [] };
  const byKey = new Map(roles.map((role) => [role.key, role]));
  const seen = new Set<string>();
  const steps: Array<{ roleKey: string; roleName: string; task: string }> = [];
  for (const item of list) {
    if (steps.length >= maxSteps) break;
    if (!item || typeof item !== "object") continue;
    const entry = item as { roleKey?: unknown; task?: unknown };
    if (typeof entry.roleKey !== "string" || typeof entry.task !== "string") continue;
    const role = byKey.get(entry.roleKey.trim());
    const task = entry.task.trim();
    if (!role || !task || seen.has(role.key)) continue;
    seen.add(role.key);
    steps.push({ roleKey: role.key, roleName: role.name, task });
  }
  return { steps };
}
