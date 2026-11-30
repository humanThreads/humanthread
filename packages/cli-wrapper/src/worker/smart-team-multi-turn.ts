/**
 * 智能团队多轮执行的编排层。
 *
 * 一次 attempt 内分阶段驱动：
 *   负责人规划 → 逐角色执行 → 负责人汇总
 *
 * 本模块只负责提示词与结果归集（纯逻辑，可测）；
 * 真正驱动 turn 的部分在 worker-runtime 里调用。
 */

export interface MultiTurnSpeaker {
  kind: "smart_team" | "smart_team_lead" | "smart_team_role";
  name?: string;
}

export interface MultiTurnResult {
  roleKey: string;
  roleName: string;
  output: string;
  speaker: MultiTurnSpeaker;
}

export interface FailedTurn {
  roleKey: string;
  roleName: string;
  reason: string;
}

/** 角色轮提示词：只做自己被分配的事，并参考上游产出。 */
export function buildRoleTurnPrompt(input: {
  roleName: string;
  task: string;
  objective: string;
  upstream: ReadonlyArray<{ roleName: string; output: string }>;
}): string {
  const upstreamBlock = input.upstream.length > 0
    ? `\n\n## 上游角色产出\n${input.upstream.map((item) => `### ${item.roleName}\n${item.output}`).join("\n\n")}`
    : "";
  return [
    `# 本轮你的角色：${input.roleName}`,
    "",
    `## 用户需求\n${input.objective}`,
    `## 你这一轮要完成的事\n${input.task}`,
    upstreamBlock,
    "",
    "## 要求",
    `- 只输出你作为「${input.roleName}」这一轮的产出，不要替其他角色发言。`,
    "- 不要写「等待负责人汇总」这类空话，直接给出实质内容。",
    "- 人类成员负责审批与兜底，不要替他们做审批结论。",
  ].filter((line) => line !== "").join("\n");
}

/** 汇总轮提示词：整合所有角色产出，并如实说明失败项。 */
export function buildSummaryTurnPrompt(input: {
  objective: string;
  results: readonly MultiTurnResult[];
  failed: readonly FailedTurn[];
}): string {
  const resultBlock = input.results
    .map((item) => `### ${item.roleName}\n${item.output}`)
    .join("\n\n");
  const failedBlock = input.failed.length > 0
    ? `\n\n## 未完成的角色\n${input.failed.map((item) => `- ${item.roleName}：${item.reason}`).join("\n")}`
    : "";
  return [
    "# 汇总本轮智能团队结果",
    "",
    `## 用户需求\n${input.objective}`,
    `## 各角色产出\n${resultBlock}`,
    failedBlock,
    "",
    "## 要求",
    "- 整合成一份连贯的最终回答，不要把各角色内容原样堆叠。",
    "- 未完成的角色要如实说明，不要假装已完成。",
    "- 人类成员负责审批与兜底，不要替他们做审批结论。",
  ].filter((line) => line !== "").join("\n");
}

/** 给单轮执行加超时；超时抛错由调用方记为失败轮。 */
function withTurnTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`turn timeout after ${timeoutMs}ms`)), timeoutMs);
    operation.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** 归集有实质产出的轮次结果，空产出不写回会话。 */
export function collectTurnResults(results: readonly MultiTurnResult[]): MultiTurnResult[] {
  return results.filter((result) => result.output.trim().length > 0);
}

/** 多轮执行的一轮定义。 */
export interface TurnSpec {
  /** 用于日志与归集的标识。 */
  id: string;
  kind: "lead_plan" | "role" | "lead_summary";
  prompt: string;
  roleKey?: string;
  roleName?: string;
}

/** 一轮执行结果。 */
export interface TurnOutcome {
  spec: TurnSpec;
  success: boolean;
  output: string;
  failureReason?: string;
}

/**
 * 驱动多轮执行。
 *
 * 由调用方提供 `runTurn(prompt)`：它复用同一个 codex 线程跑一轮并返回文本。
 * 单轮失败不终止整轮执行，记为失败原因，交给汇总阶段如实说明。
 */
export async function runMultiTurnPlan(input: {
  turns: readonly TurnSpec[];
  runTurn(turn: TurnSpec): Promise<{ success: boolean; output: unknown }>;
  onTurnStart?(turn: TurnSpec, index: number): Promise<void>;
  onTurnEnd?(outcome: TurnOutcome, index: number): Promise<void>;
  /** 最多驱动多少轮，防止计划异常导致失控。 */
  maxTurns?: number;
  /** 单轮超时；超时记为失败并继续后续轮次。 */
  turnTimeoutMs?: number;
  /** 整体超时；超出后停止驱动剩余轮次。 */
  totalTimeoutMs?: number;
}): Promise<{ outcomes: TurnOutcome[]; roleResults: MultiTurnResult[]; failed: FailedTurn[] }> {
  const limit = input.maxTurns ?? 8;
  const turnTimeoutMs = input.turnTimeoutMs ?? 120_000;
  const totalDeadline = input.totalTimeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + input.totalTimeoutMs;
  const outcomes: TurnOutcome[] = [];
  for (const [index, turn] of input.turns.slice(0, limit).entries()) {
    // 整体超时：停止驱动剩余轮次，已产出的结果仍然保留。
    if (Date.now() >= totalDeadline) {
      outcomes.push({
        spec: turn, success: false, output: "",
        failureReason: "整体执行超时，已停止剩余轮次",
      });
      continue;
    }
    await input.onTurnStart?.(turn, index);
    // 不能给一个比配置更大的下限，否则小超时配置会被悄悄抬高、测不出超时。
    const remaining = Math.max(1, Math.min(turnTimeoutMs, totalDeadline - Date.now()));
    try {
      const result = await withTurnTimeout(input.runTurn(turn), remaining);
      const output = typeof result.output === "string"
        ? result.output
        : result.output === null || result.output === undefined
          ? ""
          : JSON.stringify(result.output);
      const outcome: TurnOutcome = {
        spec: turn,
        success: result.success,
        output,
        ...(result.success ? {} : { failureReason: output.trim().slice(0, 200) || "执行失败" }),
      };
      outcomes.push(outcome);
      await input.onTurnEnd?.(outcome, index);
    } catch (error) {
      const outcome: TurnOutcome = {
        spec: turn,
        success: false,
        output: "",
        failureReason: error instanceof Error ? error.message.slice(0, 200) : "执行异常",
      };
      outcomes.push(outcome);
      await input.onTurnEnd?.(outcome, index);
    }
  }
  const roleResults: MultiTurnResult[] = [];
  const failed: FailedTurn[] = [];
  for (const outcome of outcomes) {
    // 只有角色轮的失败进入 failed；负责人轮（规划/汇总）失败由上层降级处理，
    // 不能混进角色失败列表，否则会被当成「某个员工没完成」。
    if (outcome.spec.kind !== "role") continue;
    const roleKey = outcome.spec.roleKey ?? outcome.spec.id;
    const roleName = outcome.spec.roleName ?? roleKey;
    if (outcome.success && outcome.output.trim()) {
      roleResults.push({
        roleKey, roleName, output: outcome.output,
        speaker: { kind: "smart_team_role", name: roleName },
      });
    } else {
      failed.push({ roleKey, roleName, reason: outcome.failureReason ?? "未产出内容" });
    }
  }
  return { outcomes, roleResults, failed };
}

/** 各轮产出的回传形状：平台据此分别写回会话并带发言人。 */
export interface MultiTurnReport {
  turns: Array<{
    id: string;
    kind: TurnSpec["kind"];
    success: boolean;
    output: string;
    roleKey?: string;
    roleName?: string;
    speaker: MultiTurnSpeaker;
    failureReason?: string;
  }>;
}

/**
 * 把各轮产出汇总成回传结构。
 *
 * 发言人规则：负责人轮 → smart_team_lead；角色轮 → smart_team_role + 角色名。
 * 平台据此分条写回会话，不再全部归为「智能团队」。
 */
export function summarizeMultiTurn(
  planned: ReadonlyArray<{ id: string; kind: TurnSpec["kind"]; roleKey?: string; roleName?: string }>,
  outcomes: ReadonlyArray<{ turn: { id: string; kind: TurnSpec["kind"]; roleKey?: string; roleName?: string }; success: boolean; output: string; failureReason?: string }>,
): MultiTurnReport {
  return {
    turns: outcomes.map((outcome) => {
      const source = planned.find((item) => item.id === outcome.turn.id) ?? outcome.turn;
      const speaker: MultiTurnSpeaker = source.kind === "role"
        ? { kind: "smart_team_role", name: source.roleName ?? source.roleKey ?? "智能员工" }
        : { kind: "smart_team_lead" };
      return {
        id: source.id,
        kind: source.kind,
        success: outcome.success,
        output: outcome.output,
        ...(source.roleKey ? { roleKey: source.roleKey } : {}),
        ...(source.roleName ? { roleName: source.roleName } : {}),
        speaker,
        ...(outcome.failureReason ? { failureReason: outcome.failureReason } : {}),
      };
    }),
  };
}
